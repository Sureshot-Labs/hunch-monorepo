import type { Account, Action } from "./house-trader-store.js";
import type { DbQuery } from "../db.js";
import { readHousePeriod, housePeriodView } from "./house-trader-period.js";

export const houseDecisionWindowSql = `select id,kind,state,created_at,market_id,outcome,reason,
  jsonb_build_object('trigger',request->>'trigger','manualSell',kind='sell' and request ? 'adminId' and not (request @> '{"automatic":true}')) as request,
  jsonb_build_object('decisionReason',result->>'decisionReason','fillSharesRaw',result->>'fillSharesRaw','manualLotBeforeRaw',result->>'manualLotBeforeRaw','cashDeltaRaw',result->>'cashDeltaRaw') as result
  from house_trader_actions where account_user_id=$1
    and kind in ('buy','sell','redeem') and state in ('filled','done','skipped','submitted')
    and created_at > $2::timestamptz order by created_at desc,id desc limit $3`;
export const houseSaveSettingsSql =
  "update house_trader_account set settings=$1,revision=revision+$2::int where singleton";
export async function readHouseContext(db: DbQuery, a: Account) {
  const limit = a.settings?.aiHistoryLimit ?? 8;
  const rows = limit
    ? (
        await db.query<Action>(houseDecisionWindowSql, [
          a.user_id,
          a.settings?.memoryClearedAt ?? "-infinity",
          limit,
        ])
      ).rows
    : [];
  return houseContext(a, rows);
}

const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
const str = (v: unknown, length = 140) =>
  typeof v === "string" ? v.slice(0, length) : null;
const time = (v: unknown) => (v instanceof Date ? v.toISOString() : str(v, 40));

function manualExitMemory(
  r: Pick<Action, "kind" | "request" | "result" | "state">,
) {
  if (
    r.kind !== "sell" ||
    (r.request.manualSell !== true && r.result.decisionReason !== "manual_sell")
  )
    return {};
  const before = r.result.manualLotBeforeRaw,
    filled = r.result.fillSharesRaw;
  const amount = (x: unknown): x is string =>
    typeof x === "string" && /^[0-9]{1,78}$/.test(x);
  if (
    r.state !== "done" ||
    !amount(filled) ||
    !amount(before) ||
    BigInt(filled) <= 0n ||
    BigInt(filled) > BigInt(before)
  )
    return { origin: "operator" };
  const remaining = BigInt(before) - BigInt(filled);
  return {
    origin: "operator",
    positionEffect: remaining === 0n ? "closed" : "reduced",
    remainingTrackedSharesRaw: String(remaining),
  };
}

// Use the same allowlisted projection for the operator and model. Never forward
// raw activity, references, wallet addresses, admin IDs or submission data.
export function houseContext(
  a: Account,
  rows: Pick<
    Action,
    | "id"
    | "kind"
    | "state"
    | "created_at"
    | "request"
    | "result"
    | "market_id"
    | "outcome"
    | "reason"
  >[],
  now = Date.now(),
) {
  const p = a.settings;
  const cutoff = p?.memoryClearedAt ?? null;
  const snap = record(a.snapshot);
  const positions = Array.isArray(snap.positions)
    ? snap.positions.map(record)
    : [];
  const limit = p?.aiHistoryLimit ?? 8;
  const recent = rows
    .filter(
      (r) =>
        (r.kind === "buy" || r.kind === "sell" || r.kind === "redeem") &&
        ["filled", "done", "skipped", "submitted"].includes(r.state) &&
        (!cutoff || Date.parse(time(r.created_at) ?? "") > Date.parse(cutoff)),
    )
    .sort(
      (a, b) =>
        Date.parse(time(b.created_at) ?? "") -
          Date.parse(time(a.created_at) ?? "") || b.id.localeCompare(a.id),
    )
    .slice(0, limit)
    .reverse();
  return {
    memory: {
      limit,
      clearedAt: cutoff,
      decisions: recent.map((r) => ({
        created: time(r.created_at),
        market: str(r.market_id),
        side: str(r.outcome),
        action: r.kind,
        state: r.state,
        reason: str(r.reason ?? r.result.decisionReason ?? r.request.trigger),
        filledSharesRaw: str(r.result.fillSharesRaw),
        cashDeltaRaw: str(r.result.cashDeltaRaw),
        ...manualExitMemory(r),
      })),
    },
    portfolio: {
      asOf: time(snap.asOf),
      cashPusdRaw: str(snap.pusdRaw),
      committedRaw: str(snap.reservedRaw),
      realizedPnlUsd: str(snap.pnlUsd),
      ...(readHousePeriod(a.worker_status?.performancePeriod)
        ? {
            reportingPeriod: housePeriodView(
              readHousePeriod(a.worker_status.performancePeriod),
              snap,
              now,
            ),
          }
        : {}),
      awaitingBalance: snap.positionsAwaitingBalance ?? null,
      knownPositions: positions.length,
      omittedPositions: Math.max(0, positions.length - 20),
      positions: positions.slice(0, 20).map((s) => {
        const v = record(s.valuation);
        const marked =
          s.balanceUnavailable !== true &&
          Date.parse(time(v.validUntil) ?? "") > now;
        return {
          market: str(s.market),
          event: str(s.event),
          title: str(s.title),
          side: str(s.side),
          entryReason: str(s.entryReason),
          sourceMovement: s.sourceMovement ?? null,
          sharesRaw: str(s.sharesRaw),
          costPusdRaw: str(s.costRaw),
          valuePusdRaw: marked ? str(v.valueRaw) : null,
          pnlPusdRaw: marked ? str(v.pnlRaw) : null,
          markSource: marked ? str(v.source) : null,
          checkedAt: time(s.checkedAt),
          balanceUnavailable: s.balanceUnavailable === true,
        };
      }),
    },
    limits: p
      ? {
          capitalPusd: p.capitalUsd,
          dailyBuysPusd: p.dailyBuyUsd,
          perEventPusd: p.eventExposureUsd,
          perBuyPusd: p.maxOrderUsd,
        }
      : null,
  };
}
