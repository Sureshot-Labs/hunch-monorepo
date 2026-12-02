import type { Pool } from "@hunch/infra";
// Store a worst-case authorization, not a usage estimate. Never refund a lost/ambiguous request.
// Only one row; on the first request of the next UTC day PostgreSQL atomically replaces its array.
const nextPass =
  "statement_timestamp() >= ledger.pass_started_at + interval '15 minutes'";
export const DURABLE_ADMIT_SQL = `INSERT INTO moonshots_model_admission AS ledger(lane_id,budget_day,request_refs,pass_started_at,pass_calls)
 SELECT 1,(statement_timestamp() AT TIME ZONE 'UTC')::date,ARRAY[$1::text],LEAST($4::timestamptz,statement_timestamp()),1
 WHERE $2::int>0 AND $5::int>0 AND (statement_timestamp() AT TIME ZONE 'UTC')::date=$3::date AND $4::timestamptz>=statement_timestamp()-interval '4 minutes'
 ON CONFLICT(lane_id) DO UPDATE SET budget_day=EXCLUDED.budget_day,
 pass_started_at=CASE WHEN ${nextPass} THEN GREATEST(EXCLUDED.pass_started_at,ledger.pass_started_at+interval '15 minutes') ELSE ledger.pass_started_at END,
 pass_calls=CASE WHEN ${nextPass} THEN 1 ELSE ledger.pass_calls+1 END,
 request_refs=CASE WHEN ledger.budget_day<EXCLUDED.budget_day THEN EXCLUDED.request_refs
 ELSE ledger.request_refs||EXCLUDED.request_refs END
 WHERE (${nextPass} OR ledger.pass_calls<$5::int) AND
 (ledger.budget_day<EXCLUDED.budget_day OR (ledger.budget_day=EXCLUDED.budget_day
 AND cardinality(ledger.request_refs)<$2::int AND NOT (ledger.request_refs && EXCLUDED.request_refs)))
 RETURNING lane_id`;
// Only diagnose an existing denial. This SELECT cannot authorize spending:
// the alternate must still obtain its own atomic Redis + SQL admissions.
export const CAN_TRY_ALTERNATE_SQL = `SELECT 1 FROM moonshots_model_admission AS ledger
 WHERE ledger.lane_id=1 AND ledger.budget_day=$3::date AND ledger.budget_day=(statement_timestamp() AT TIME ZONE 'UTC')::date
 AND $1::text=ANY(ledger.request_refs) AND cardinality(ledger.request_refs)<$2::int
 AND $4::timestamptz>=statement_timestamp()-interval '4 minutes' AND (${nextPass} OR ledger.pass_calls<$5::int)`;
export async function durableAdmit(
  db: Pick<Pool, "query">,
  at: number,
  digest: string,
  maxReservations: number,
  passStartedAt: number,
  maxCallsPerPass: number,
) {
  const params = [
    Math.floor(at / 900000) + ":" + digest,
    maxReservations,
    new Date(at).toISOString().slice(0, 10),
    new Date(passStartedAt).toISOString(),
    maxCallsPerPass,
  ];
  if ((await db.query(DURABLE_ADMIT_SQL, params)).rowCount === 1)
    return "admitted";
  return (await db.query(CAN_TRY_ALTERNATE_SQL, params)).rowCount === 1
    ? "duplicate"
    : "blocked";
}
