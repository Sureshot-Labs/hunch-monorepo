// Reporting only. Never used to authorize an order, change a stop or reset a budget.
type Snapshot = Record<string, unknown> | null;
type Period = {
  id: string;
  requestedAt: string;
  asOf?: string;
  closedRaw?: string;
  openRaw?: string | null;
};
const raw = (x: unknown): x is string =>
  typeof x === "string" && /^-?\d{1,78}$/.test(x);
export function readHousePeriod(x: unknown): Period | null {
  const p = x as Period | null;
  return p && typeof p.id === "string" && typeof p.requestedAt === "string"
    ? p
    : null;
}
function openPnl(s: Snapshot, now: number) {
  const v = s?.valuation as
    | {
        pnlRaw?: unknown;
        valuedPositions?: number;
        openPositions?: number;
        validUntil?: string;
      }
    | undefined;
  return v &&
    v.valuedPositions === v.openPositions &&
    typeof v.openPositions === "number" &&
    s?.positionsAwaitingBalance === 0 &&
    raw(v.pnlRaw) &&
    Date.parse(v.validUntil ?? "") > now
    ? v.pnlRaw
    : null;
}
export function baselineHousePeriod(
  p: Period,
  s: Snapshot,
  cycleStart: number,
  now: number,
): Period | null {
  if (
    p.asOf ||
    !(cycleStart >= Date.parse(p.requestedAt)) ||
    typeof s?.asOf !== "string" ||
    !raw(s.periodRealizedRaw)
  )
    return null;
  return {
    ...p,
    asOf: s.asOf,
    closedRaw: s.periodRealizedRaw,
    openRaw: openPnl(s, now),
  };
}
export function housePeriodView(
  p: Period | null,
  s: Snapshot,
  now = Date.now(),
) {
  if (!p) return null;
  const closed =
    raw(p.closedRaw) &&
    raw(s?.periodRealizedRaw) &&
    typeof s.asOf === "string" &&
    Date.parse(s.asOf) >= Date.parse(p.asOf ?? "")
      ? BigInt(s.periodRealizedRaw) - BigInt(p.closedRaw)
      : null;
  const open = openPnl(s, now);
  return {
    id: p.id,
    requestedAt: p.requestedAt,
    startedAt: p.asOf ?? null,
    asOf: s?.asOf ?? null,
    hasOpeningMarks: raw(p.openRaw),
    realizedRaw: closed?.toString() ?? null,
    totalRaw:
      closed !== null && raw(p.openRaw) && open !== null
        ? String(closed + BigInt(open) - BigInt(p.openRaw))
        : null,
  };
}
export const housePortfolioTotalsSql = `with actions as materialized (
       select * from house_trader_actions where account_user_id=$1
     ), exits as (
       select request->>'positionId' as position_id,
         sum((result->>'cashDeltaRaw')::numeric) as proceeds,
         sum((result->>'fillSharesRaw')::numeric) as shares
       from actions where kind in ('sell','redeem') and state='done'
         and result ? 'cashDeltaRaw' and result ? 'fillSharesRaw'
       group by request->>'positionId'
     ), pnl as (
       select count(*) as covered, sum(exits.proceeds + trunc(
         (entry.result->>'cashDeltaRaw')::numeric * exits.shares /
         nullif((entry.result->>'fillSharesRaw')::numeric,0))) as realized
       from exits join actions entry on entry.id::text=exits.position_id and entry.kind='buy'
       where exits.shares <= (entry.result->>'fillSharesRaw')::numeric and entry.result ? 'cashDeltaRaw'
     )
     select (select case when covered>0 then (realized/1000000)::numeric(24,6)::text end from pnl) as "pnlUsd",
       (select case when covered=(select count(*) from exits) and not exists(select 1 from actions where kind in ('sell','redeem') and state='done' and not (result ? 'cashDeltaRaw' and result ? 'fillSharesRaw')) then coalesce(realized,0)::text end from pnl) as "periodRealizedRaw",
       (select coalesce(jsonb_object_agg(buy_row.id, ((buy_row.result->>'fillSharesRaw')::numeric-coalesce(exits.shares,0))::text),'{}'::jsonb)
          from actions buy_row left join exits on exits.position_id=buy_row.id::text
          where buy_row.kind='buy' and buy_row.state='filled') as "openQuantities",
       coalesce(sum(budget_raw) filter(where kind='buy' and state in ('submitting','submitted','filled')),0)::text as "reservedRaw",
       coalesce(sum((result->>'aiChargedRaw')::bigint),0)::text as "aiChargedRaw",
       coalesce(sum((result->>'aiReservedRaw')::bigint) filter(where not result ? 'aiChargedRaw'),0)::text as "aiUnconfirmedRaw"
       from actions`;

// A cached mark belongs to a precise lot size. Quantities and realized P&L
// come from the same ledger statement, even for lots outside this worker page.
export function reconcileHouseMarkedLots<T extends Record<string, unknown>>(
  quantities: Record<string, string | null>,
  shown: Map<string, T>,
) {
  const open: string[] = [];
  for (const [id, remaining] of Object.entries(quantities)) {
    if (remaining === "0") {
      shown.delete(id);
      continue;
    }
    const row = shown.get(id);
    if (
      remaining === null ||
      (row?.sharesRaw !== remaining &&
        !(row?.ledgerSharesRaw === remaining && row.valuation === null))
    )
      shown.delete(id);
    open.push(id);
  }
  return open;
}
