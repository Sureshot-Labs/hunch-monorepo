/** Emit a transactional PG16 test for psql on a named disposable database only. */
import { readFileSync } from "node:fs";
import { DURABLE_ADMIT_SQL } from "./services/moonshots-admission.js";
import {
  DEFAULT_MOONSHOTS_POLICY,
  moonBudget,
} from "./services/moonshots-policy.js";
const max = moonBudget(DEFAULT_MOONSHOTS_POLICY).maxReservations,
  today = "(statement_timestamp() AT TIME ZONE 'UTC')::date";
const admit = (id: string, n: number, day = today, passCap = 100) =>
  "EXECUTE admit('" +
  id +
  "'," +
  n +
  "," +
  day +
  ",statement_timestamp()," +
  passCap +
  ");";
import {
  EVENT_MARKETS_SQL,
  LISTINGS_SQL,
  NOTES_SQL,
} from "./services/moonshots-source.js";
const migration = readFileSync(
  new URL(
    "../../../packages/db/migrations/0306_moonshots_model_admission.sql",
    import.meta.url,
  ),
  "utf8",
);
const check = (condition: string) =>
  "SELECT 1 / CASE WHEN (" + condition + ") THEN 1 ELSE 0 END AS assertion_ok;";
if (!process.argv.includes("--emit-sql"))
  throw Error("Use --emit-sql and pipe to psql on a disposable test database");
console.log(
  [
    "\\set ON_ERROR_STOP on",
    "BEGIN;",
    check(
      "current_database() LIKE '%test%' AND current_setting('server_version_num')::int/10000=16",
    ),
    "SET LOCAL statement_timeout='5s';",
    "CREATE TEMP TABLE moonshot_test_scope (test_id int);",
    "SET LOCAL search_path=pg_temp,public;",
    migration,
    check("to_regclass('pg_temp.moonshots_model_admission') IS NOT NULL"),
    "PREPARE admit AS " + DURABLE_ADMIT_SQL + ";",
    admit("disabled", 0),
    admit("midnight", max, today + "-1"),
    check("NOT EXISTS(SELECT 1 FROM pg_temp.moonshots_model_admission)"),
    admit("first", max, today, 1),
    admit("after-redis-loss", max, today, 1),
    check(
      "(SELECT request_refs=ARRAY['first'] AND pass_calls=1 FROM pg_temp.moonshots_model_admission)",
    ),
    "UPDATE pg_temp.moonshots_model_admission SET budget_day=budget_day-1;",
    admit("newday-same-window", max, today, 1),
    check(
      "(SELECT request_refs=ARRAY['first'] FROM pg_temp.moonshots_model_admission)",
    ),
    "UPDATE pg_temp.moonshots_model_admission SET pass_started_at=statement_timestamp()-interval '16 minutes';",
    ...Array.from({ length: max + 2 }, (_, i) => admit("ref" + i, max)),
    admit("ref0", max),
    admit("lowered", 1),
    admit("disabled", 0),
    check(
      "(SELECT cardinality(request_refs) FROM pg_temp.moonshots_model_admission)=" +
        max,
    ),
    admit("raised", max + 1),
    admit("raised", max + 2),
    check(
      "(SELECT cardinality(request_refs) FROM pg_temp.moonshots_model_admission)=" +
        (max + 1),
    ),
    "UPDATE pg_temp.moonshots_model_admission SET budget_day=budget_day-1;",
    admit("new", max),
    admit("new", max),
    check(
      "(SELECT request_refs=ARRAY['new'] FROM pg_temp.moonshots_model_admission)",
    ),
    "PREPARE news AS " + NOTES_SQL + ";",
    "EXECUTE news(now());",
    "PREPARE events AS " + EVENT_MARKETS_SQL + ";",
    "EXECUTE events(ARRAY[]::text[],now());",
    "PREPARE listing AS " + LISTINGS_SQL + ";",
    "EXECUTE listing(now(),'');",
    "ROLLBACK;",
  ].join("\n"),
);
