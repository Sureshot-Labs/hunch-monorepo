import type { RedisClientType } from "redis";
import {
  enqueuePriceRefreshTokens,
  type PriceRefreshRedis,
} from "@hunch/infra";
import {
  moonDemandKey,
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
) {
  const tokens = [...new Set(ids)]
    .filter((id) => /^\d+$/.test(id))
    .slice(0, cap);
  if (!tokens.length) return 0;
  // Register demand before enqueuing. Both expire/retry safely if the other
  // process dies in between. The existing sorted set deduplicates all producers.
  const tx = r.multi(),
    now = Date.now();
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
