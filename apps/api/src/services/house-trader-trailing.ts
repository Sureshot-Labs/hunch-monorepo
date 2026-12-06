import type { HouseTraderPolicy } from "./house-trader-policy.js";

type TrailingSettings = Pick<
  HouseTraderPolicy,
  "trailArmBps" | "trailDrawdownBps"
>;

export function readHouseTrail(
  value: unknown,
  revision: number,
): number | null {
  const v = value as { revision?: unknown; multipleBps?: unknown } | null;
  return v?.revision === revision &&
    typeof v.multipleBps === "number" &&
    Number.isSafeInteger(v.multipleBps) &&
    v.multipleBps > 10000
    ? v.multipleBps
    : null;
}

// Compare net liquidation value per unit of *remaining cost*. A partial sale is
// not itself a drawdown. No historical highs are synthesized after enabling.
export function houseTrail(
  net: bigint,
  cost: bigint,
  peak: number | null,
  settings: TrailingSettings,
) {
  if (
    settings.trailArmBps == null ||
    settings.trailDrawdownBps == null ||
    net <= 0n ||
    cost <= 0n
  )
    return { newPeak: null, triggered: false };
  const multiple = Number((net * 10000n) / cost);
  const newPeak =
    Number.isSafeInteger(multiple) &&
    multiple >= 10000 + settings.trailArmBps &&
    multiple > (peak ?? 0)
      ? multiple
      : null;
  return {
    newPeak,
    triggered:
      peak !== null &&
      net * 10000n * 10000n <=
        cost * BigInt(peak) * BigInt(10000 - settings.trailDrawdownBps),
  };
}

// Per-lot CAS prevents a stale scan from lowering a high. Do not touch the fill's
// updated_at, journal, execution state or immutable receipt when observing a mark.
export const advanceHouseTrailSql = `update house_trader_actions as position_row
  set result=jsonb_set(position_row.result,'{trailingPeak}',$4::jsonb)
  where position_row.id=$1 and position_row.account_user_id=$2 and position_row.kind='buy' and position_row.state='filled'
    and (position_row.result->'trailingPeak') is not distinct from $5::jsonb
    and exists (select 1 from house_trader_account as trader_account where trader_account.user_id=$2 and trader_account.active and trader_account.revision=$3)`;
