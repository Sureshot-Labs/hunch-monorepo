import type { Pool } from "@hunch/infra";
import { RESERVE_MICROS } from "./moonshots-policy.js";

// The sweep, not the minute a book arrived, identifies the window. The same row
// serializes new reservations and settlements even after Redis loss.
const fresh = `$4::timestamptz BETWEEN statement_timestamp()-interval '15 minutes' AND statement_timestamp()+interval '2 seconds'`;
const advance = `$4::timestamptz > ledger.pass_started_at AND statement_timestamp() >= ledger.pass_started_at + interval '15 minutes'`;
const same = `$4::timestamptz=ledger.pass_started_at`;
const credits = `CASE WHEN ledger.settlement_day=ledger.budget_day THEN ledger.released_micros ELSE 0 END`;
const charged = `(cardinality(ledger.request_refs)::bigint*${RESERVE_MICROS}-(${credits}))`;
// request_refs counts $0.04 budget units. Multiple units for one expensive
// request share a ref; pending_refs, story and pass_calls still count one call.
// Cancellation removes all its units. Settlement uses the actual reservation,
// never a (possibly changed) policy. Pre-upgrade rows have one unit per ref.
const units = "array_fill($1::text, ARRAY[$7::int])";
const reservation = `($7::int * ${RESERVE_MICROS})`;
const room = `(ledger.budget_day<$3::date OR (ledger.budget_day=$3::date AND ${charged}+${reservation}<=$2::bigint))
 AND ((${advance}) OR ((${same}) AND ledger.pass_calls<$5::int))`;
export const DURABLE_ADMIT_SQL = `INSERT INTO moonshots_model_admission AS ledger(lane_id,budget_day,request_refs,pass_started_at,pass_calls,pass_stories,settlement_day,pending_refs)
 SELECT 1,$3::date,${units},$4::timestamptz,1,ARRAY[$6::text],$3::date,ARRAY[$1::text]
 WHERE $7::int>0 AND $2::bigint>=${reservation} AND $5::int>0 AND (statement_timestamp() AT TIME ZONE 'UTC')::date=$3::date AND ${fresh}
 ON CONFLICT(lane_id) DO UPDATE SET budget_day=EXCLUDED.budget_day,
 pass_started_at=EXCLUDED.pass_started_at,
 pass_calls=CASE WHEN ${advance} THEN 1 ELSE ledger.pass_calls+1 END,
 pass_stories=CASE WHEN ${advance} THEN EXCLUDED.pass_stories ELSE ledger.pass_stories||EXCLUDED.pass_stories END,
 request_refs=CASE WHEN ledger.budget_day<EXCLUDED.budget_day THEN EXCLUDED.request_refs ELSE ledger.request_refs||EXCLUDED.request_refs END,
 settlement_day=EXCLUDED.budget_day,
 released_micros=CASE WHEN ledger.budget_day=EXCLUDED.budget_day THEN (${credits}) ELSE 0 END,
 pending_refs=CASE WHEN ledger.settlement_day=EXCLUDED.budget_day THEN ledger.pending_refs||EXCLUDED.pending_refs ELSE EXCLUDED.pending_refs END
 WHERE ${room} AND (ledger.budget_day<EXCLUDED.budget_day OR NOT (ledger.request_refs && EXCLUDED.request_refs))
 AND ((${advance}) OR NOT (ledger.pass_stories && EXCLUDED.pass_stories))
 RETURNING lane_id`;
export const CAN_TRY_ALTERNATE_SQL = `SELECT 1 FROM moonshots_model_admission AS ledger WHERE lane_id=1 AND ${fresh}
 AND (statement_timestamp() AT TIME ZONE 'UTC')::date=$3::date AND ${room}
 AND ((ledger.budget_day=$3::date AND $1::text=ANY(ledger.request_refs)) OR ((${same}) AND $6::text=ANY(ledger.pass_stories)))`;
const requestRef = (pass: number, digest: string) =>
  Math.floor(pass / 900000) + ":" + digest;
export const ADMISSION_STATUS_SQL = `SELECT extract(epoch FROM pass_started_at)*1000 AS pass_ms, pass_calls, pass_stories,
 CASE WHEN budget_day=(statement_timestamp() AT TIME ZONE 'UTC')::date THEN ${charged} ELSE 0 END AS charged_micros
 FROM moonshots_model_admission AS ledger WHERE lane_id=1`;
// Only before dispatch, on a positively known no-send. Never called on a
// provider timeout, crash, lost response or any other ambiguous dispatch.
export const CANCEL_UNSENT_SQL = `UPDATE moonshots_model_admission SET
 request_refs=array_remove(request_refs,$1::text),
 pending_refs=array_remove(pending_refs,$1::text),
 pass_calls=CASE WHEN pass_started_at=$3::timestamptz AND $4::text=ANY(pass_stories) THEN GREATEST(pass_calls-1,0) ELSE pass_calls END,
 pass_stories=CASE WHEN pass_started_at=$3::timestamptz THEN array_remove(pass_stories,$4::text) ELSE pass_stories END
 WHERE lane_id=1 AND budget_day=$2::date AND settlement_day=$2::date AND $1::text=ANY(pending_refs)`;
// The pending membership makes credit idempotent. Unknown costs enter as the
// full reserve; a lost response or worker crash cannot reopen that allowance.
export const SETTLE_COST_SQL = `UPDATE moonshots_model_admission SET
 released_micros=released_micros+cardinality(array_positions(request_refs,$1::text))::bigint*${RESERVE_MICROS}-$3::bigint,
 pending_refs=array_remove(pending_refs,$1::text)
 WHERE lane_id=1 AND budget_day=$2::date AND settlement_day=$2::date AND $1::text=ANY(pending_refs) AND $3::bigint>=0`;
export async function settleCost(
  db: Pick<Pool, "query">,
  date: string,
  pass: number,
  digest: string,
  cost: number,
) {
  if (!Number.isSafeInteger(cost) || cost < 0) return;
  await db.query(SETTLE_COST_SQL, [requestRef(pass, digest), date, cost]);
}
export async function cancelUnsent(
  db: Pick<Pool, "query">,
  date: string,
  pass: number,
  digest: string,
  story: string,
) {
  await db.query(CANCEL_UNSENT_SQL, [
    requestRef(pass, digest),
    date,
    new Date(pass).toISOString(),
    story,
  ]);
}
export async function durableAdmit(
  db: Pick<Pool, "query">,
  at: number,
  digest: string,
  budgetMicros: number,
  passStartedAt: number,
  maxCallsPerPass: number,
  story: string,
  reserve = RESERVE_MICROS,
) {
  const params = [
    requestRef(passStartedAt, digest),
    budgetMicros,
    new Date(at).toISOString().slice(0, 10),
    new Date(passStartedAt).toISOString(),
    maxCallsPerPass,
    story,
    Math.ceil(reserve / RESERVE_MICROS),
  ];
  if ((await db.query(DURABLE_ADMIT_SQL, params)).rowCount === 1)
    return "admitted";
  return (await db.query(CAN_TRY_ALTERNATE_SQL, params)).rowCount === 1
    ? "duplicate"
    : "blocked";
}
