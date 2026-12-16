import type { RedisClientType } from "redis";
import {
  enqueuePriceRefreshTokens,
  type PriceRefreshRedis,
} from "@hunch/infra";
import {
  moonDemandKey,
  moonDepthKey,
  moonUrgentDemandKey,
  MOON_URGENT_DEPTH_HINTS_KEY,
  MOON_URGENT_DEPTH_SEC,
} from "@hunch/shared";

// Both consumers ask the existing indexer for the same compact book observation.
// Reuse the same demand marker and high-priority quota even when the requests race.
export async function requestMarketDepth(
  r: RedisClientType,
  op: <T>(fn: () => Promise<T>) => Promise<T>,
  ids: string[],
  cap: number,
  maxQueueSize: number,
  priority: "normal" | "high" = "normal",
  now = Date.now(),
) {
  const tokens = [...new Set(ids)]
    .filter((id) => /^\d+$/.test(id))
    .slice(0, cap);
  if (!tokens.length) return 0;
  // Register demand before enqueuing. Both expire/retry safely if the other
  // process dies in between. The existing sorted set deduplicates all producers.
  const tx = r.multi();
  for (const token of tokens) {
    tx.set(moonDemandKey(token), String(now), { EX: 180 });
    if (priority === "high")
      tx.set(moonUrgentDemandKey(token), "1", {
        EX: MOON_URGENT_DEPTH_SEC,
      });
  }
  await op(() => tx.exec());
  const result = await op(() =>
    enqueuePriceRefreshTokens(r as unknown as PriceRefreshRedis, {
      tokenIds: tokens,
      venue: "polymarket",
      priority,
      nowMs: now,
      urgentPreference:
        priority === "high"
          ? {
              key: MOON_URGENT_DEPTH_HINTS_KEY,
              ttlSeconds: MOON_URGENT_DEPTH_SEC,
            }
          : undefined,
      maxQueueSize,
      maxTokens: cap,
    }),
  );
  return result.enqueued;
}

export function depthReceiptDeadline(
  submitted: number,
  now: number,
  budget: number,
  alreadyWaited: number,
) {
  return Math.min(submitted + budget, now + budget - alreadyWaited);
}

// Demand may be replaced by another consumer before the first claim. Only
// the timestamp of an actual indexer result proves receipt for this wave.
export async function awaitDepthReceipts(
  reader: {
    mGet(keys: string[], timeoutMs: number): Promise<(string | null)[]>;
  },
  ids: readonly string[],
  submittedAt: number,
  deadline: number,
  pollMs: number,
  clock = Date.now,
  pause = (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms)),
) {
  let pending = [...ids];
  while (pending.length) {
    const left = deadline - clock();
    if (left <= 0) break;
    try {
      const results = await reader.mGet(
        pending.map(moonDepthKey),
        Math.min(2000, left),
      );
      pending = pending.filter((token, i) => {
        try {
          const entry = JSON.parse(results[i] ?? "null");
          return (
            entry?.token !== token ||
            !Number.isSafeInteger(entry.at) ||
            entry.at < submittedAt ||
            entry.at > clock()
          );
        } catch {
          return true;
        }
      });
    } catch {
      break;
    }
    const remaining = deadline - clock();
    if (!pending.length || remaining <= 0) break;
    await pause(Math.min(remaining, Math.max(100, pollMs)));
  }
  return pending.length;
}
