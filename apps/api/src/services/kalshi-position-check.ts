import { randomUUID } from "node:crypto";
import { pool } from "../db.js";
import { getRedis } from "../redis.js";
import { resolveVenueLifecyclePolicy } from "./runtime-policies.js";
import { renewHolderResearchRunLock } from "./holder-research-run-lock.js";
import { checkHeldKalshiMarkets } from "../market-active-status-repair.js";

const key = "kalshi:held-market-check:v1";
const intervalMs = 4 * 60 * 60 * 1000;
const retryMs = 15 * 60 * 1000;

export async function runKalshiPositionCheck() {
  const { effective } = await resolveVenueLifecyclePolicy(pool);
  const { lifecycle, indexerMode } = effective.venues.kalshi;
  if (lifecycle !== "exit-only" || indexerMode !== "off") return;
  const redis = await getRedis();
  if (!redis) throw new Error("Redis unavailable");
  const owner = randomUUID();
  if ((await redis.set(key, owner, { NX: true, PX: retryMs })) !== "OK") return;
  const stats = await checkHeldKalshiMarkets(pool, true);
  console.info("[kalshi:held-markets]", JSON.stringify(stats));
  if (!stats.errors)
    await renewHolderResearchRunLock({ redis, key, owner, ttlMs: intervalMs });
}

// The Redis deadline is shared across replicas and survives API restarts.
// If the check or provider failed, a later tick can retry without a restart.
export function startKalshiPositionChecks() {
  let pending: Promise<void> | undefined;
  const tick = () => {
    if (pending) return;
    pending = runKalshiPositionCheck()
      .catch((error: unknown) => {
        console.warn(
          "[kalshi:held-markets] failed",
          error instanceof Error ? error.name : "unknown",
        );
      })
      .finally(() => {
        pending = undefined;
      });
  };
  tick();
  const timer = setInterval(tick, 5 * 60 * 1000);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await pending;
  };
}
