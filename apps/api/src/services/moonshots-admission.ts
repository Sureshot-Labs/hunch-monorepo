import type { Pool } from "@hunch/infra";

// The sweep, not the minute a book arrived, identifies the window. One row
// serializes both models, all replicas and late ticks. Leave room for Sol.
const fresh = `$4::timestamptz BETWEEN statement_timestamp()-interval '15 minutes' AND statement_timestamp()+interval '2 seconds'`;
const advance = `$4::timestamptz > ledger.pass_started_at AND statement_timestamp() >= ledger.pass_started_at + interval '15 minutes'`;
const same = `$4::timestamptz=ledger.pass_started_at`;
const room = `(ledger.budget_day<$3::date OR (ledger.budget_day=$3::date AND cardinality(ledger.request_refs)+$7::int<$2::int))
 AND ((${advance}) OR ((${same}) AND ledger.pass_calls+$7::int<$5::int))`;
export const DURABLE_ADMIT_SQL = `INSERT INTO moonshots_model_admission AS ledger(lane_id,budget_day,request_refs,pass_started_at,pass_calls,pass_stories)
 SELECT 1,$3::date,ARRAY[$1::text],$4::timestamptz,1,ARRAY[$6::text]
 WHERE $7::int>=0 AND $2::int>$7::int AND $5::int>$7::int AND (statement_timestamp() AT TIME ZONE 'UTC')::date=$3::date AND ${fresh}
 ON CONFLICT(lane_id) DO UPDATE SET budget_day=EXCLUDED.budget_day,
 pass_started_at=EXCLUDED.pass_started_at,
 pass_calls=CASE WHEN ${advance} THEN 1 ELSE ledger.pass_calls+1 END,
 pass_stories=CASE WHEN ${advance} THEN EXCLUDED.pass_stories ELSE ledger.pass_stories||EXCLUDED.pass_stories END,
 request_refs=CASE WHEN ledger.budget_day<EXCLUDED.budget_day THEN EXCLUDED.request_refs ELSE ledger.request_refs||EXCLUDED.request_refs END
 WHERE ${room} AND (ledger.budget_day<EXCLUDED.budget_day OR NOT (ledger.request_refs && EXCLUDED.request_refs))
 AND ((${advance}) OR NOT (ledger.pass_stories && EXCLUDED.pass_stories))
 RETURNING lane_id`;
export const CAN_TRY_ALTERNATE_SQL = `SELECT 1 FROM moonshots_model_admission AS ledger WHERE lane_id=1 AND ${fresh}
 AND (statement_timestamp() AT TIME ZONE 'UTC')::date=$3::date AND ${room}
 AND ((ledger.budget_day=$3::date AND $1::text=ANY(ledger.request_refs)) OR ((${same}) AND $6::text=ANY(ledger.pass_stories)))`;
const requestRef = (pass: number, digest: string) =>
  Math.floor(pass / 900000) + ":" + digest;
// Only before dispatch, on a positively known no-send. Never called on a
// provider timeout, crash, lost response or any other ambiguous dispatch.
export const CANCEL_UNSENT_SQL = `UPDATE moonshots_model_admission SET
 request_refs=array_remove(request_refs,$1::text),
 pass_calls=CASE WHEN pass_started_at=$3::timestamptz AND $4::text=ANY(pass_stories) THEN GREATEST(pass_calls-1,0) ELSE pass_calls END,
 pass_stories=CASE WHEN pass_started_at=$3::timestamptz THEN array_remove(pass_stories,$4::text) ELSE pass_stories END
 WHERE lane_id=1 AND budget_day=$2::date AND $1::text=ANY(request_refs)`;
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
  maxReservations: number,
  passStartedAt: number,
  maxCallsPerPass: number,
  story: string,
  selector = false,
) {
  const params = [
    requestRef(passStartedAt, digest),
    maxReservations,
    new Date(at).toISOString().slice(0, 10),
    new Date(passStartedAt).toISOString(),
    maxCallsPerPass,
    story,
    Number(selector),
  ];
  if ((await db.query(DURABLE_ADMIT_SQL, params)).rowCount === 1)
    return "admitted";
  return (await db.query(CAN_TRY_ALTERNATE_SQL, params)).rowCount === 1
    ? "duplicate"
    : "blocked";
}
