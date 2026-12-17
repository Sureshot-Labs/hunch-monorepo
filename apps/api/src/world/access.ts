import type { DbQuery } from "../db.js";

// A revoked BUY must not remove access to prior funds or pending receipts.
export async function worldAccess(
  db: DbQuery,
  userId: string,
  configured: boolean,
) {
  const worldBuyEnabled =
    configured &&
    (await import("../services/venue-lifecycle.js")
      .then((m) => m.canBuyWorld(db, userId))
      .catch(() => false));
  if (worldBuyEnabled) return { worldBuyEnabled, worldAccountEnabled: true };
  const prior = await db.query(
    "select 1 from world_trade_attempts where user_id=$1 and trade_state not in ('prepared','expired','failed') limit 1",
    [userId],
  );
  return { worldBuyEnabled: false, worldAccountEnabled: prior.rows.length > 0 };
}
