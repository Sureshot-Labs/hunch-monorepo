import type { WorldDepth } from "./depth.js";

// World volume is micro-CASH; open interest is micro-shares. The DB holds
// provider counters (including historical data); scale exactly once at read.
export const WORLD_SCALE = 1_000_000;
export function catalogValue(venue: unknown, value: unknown) {
  const n = Number(value ?? 0);
  return venue === "world" ? n / WORLD_SCALE : n;
}

type Row = {
  volume_total?: unknown;
  volume_24h: unknown;
  open_interest?: unknown;
  liquidity: unknown;
  token_yes: unknown;
  token_no: unknown;
  market_status: unknown;
  market_metadata?: unknown;
  open_time?: unknown;
  close_time?: unknown;
};

export function marketMetrics(
  venue: unknown,
  id: string,
  row: Row,
  depth?: WorldDepth,
) {
  const totals = {
    volumeTotal: catalogValue(venue, row.volume_total),
    volume24h: catalogValue(venue, row.volume_24h),
    openInterest: catalogValue(venue, row.open_interest),
  };
  if (venue !== "world")
    return { ...totals, liquidity: Number(row.liquidity ?? 0) };
  const level = depth?.get(id);
  const metadata = row.market_metadata;
  const now = Date.now();
  const matched =
    level &&
    row.market_status === "ACTIVE" &&
    (metadata == null ||
      (typeof metadata === "object" &&
        "status" in metadata &&
        metadata.status === "active")) &&
    (row.open_time == null ||
      new Date(String(row.open_time)).getTime() <= now) &&
    (row.close_time == null ||
      new Date(String(row.close_time)).getTime() > now) &&
    row.token_yes === level.yes &&
    row.token_no === level.no
      ? level
      : null;
  return {
    ...totals,
    liquidity: matched?.amount ?? 0,
    liquidityAsOf: matched?.asOf ?? null,
  };
}

export function eventMetrics(
  venue: unknown,
  total: unknown,
  daily: unknown,
  interest: unknown,
  liquidity: unknown,
  measuredDepth = 0,
) {
  return {
    eventVolume: catalogValue(venue, total),
    eventVolume24h: catalogValue(venue, daily),
    eventOpenInterest: catalogValue(venue, interest),
    // World event liquidity is a placeholder, not a measured order book.
    eventLiquidity: venue === "world" ? measuredDepth : Number(liquidity ?? 0),
  };
}
