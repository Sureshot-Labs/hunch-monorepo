/** Emit a transactional PG16 test for psql on a named disposable database only. */
import { readFileSync } from "node:fs";
import {
  DURABLE_ADMIT_SQL,
  CAN_TRY_ALTERNATE_SQL,
  CANCEL_UNSENT_SQL,
  SETTLE_COST_SQL,
  ADMISSION_STATUS_SQL,
} from "./services/moonshots-admission.js";
import {
  DEFAULT_MOONSHOTS_POLICY,
  moonBudget,
  RESERVE_MICROS,
} from "./services/moonshots-policy.js";
const max = moonBudget(DEFAULT_MOONSHOTS_POLICY).micros,
  today = "(statement_timestamp() AT TIME ZONE 'UTC')::date";
const passTime = "(now()-interval '10 minutes')";
const admit = (
  id: string,
  n: number,
  day = today,
  passCap = 100,
  story = id,
  pass = passTime,
  units = 1,
) =>
  "EXECUTE admit('" +
  id +
  "'," +
  n +
  "," +
  day +
  "," +
  pass +
  "," +
  passCap +
  ",'" +
  story +
  "'," +
  units +
  ");";
import {
  EVENT_MARKETS_SQL,
  LISTINGS_SQL,
  NOTES_SQL,
} from "./services/moonshots-source.js";
import {
  MOON_EVENT_ROUTE_SQL,
  MOON_REROUTE_EVENT_SQL,
} from "./services/moonshots-retrieval.js";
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
    readFileSync(
      new URL(
        "../../../packages/db/migrations/0307_moonshots_pass_stories.sql",
        import.meta.url,
      ),
      "utf8",
    ),
    readFileSync(
      new URL(
        "../../../packages/db/migrations/0308_moonshots_budget_settlement.sql",
        import.meta.url,
      ),
      "utf8",
    ),
    check("to_regclass('pg_temp.moonshots_model_admission') IS NOT NULL"),
    "PREPARE admit AS " + DURABLE_ADMIT_SQL + ";",
    "PREPARE cancel_unsent AS " + CANCEL_UNSENT_SQL + ";",
    "PREPARE settle_cost AS " + SETTLE_COST_SQL + ";",
    admit("no-send", max, today, 1, "story"),
    "EXECUTE cancel_unsent('no-send'," + today + "," + passTime + ",'story');",
    check(
      "(SELECT cardinality(request_refs)=0 AND pass_calls=0 AND cardinality(pass_stories)=0 FROM pg_temp.moonshots_model_admission)",
    ),
    "TRUNCATE pg_temp.moonshots_model_admission;",
    admit("astra", 159999, today, 3, "story", passTime, 4),
    check("NOT EXISTS(SELECT 1 FROM pg_temp.moonshots_model_admission)"),
    admit("astra", 160000, today, 3, "story", passTime, 4),
    check(
      "(SELECT cardinality(request_refs)=4 AND pass_calls=1 AND cardinality(pending_refs)=1 FROM pg_temp.moonshots_model_admission)",
    ),
    "EXECUTE settle_cost('astra'," + today + ",9000);",
    "EXECUTE settle_cost('astra'," + today + ",0);",
    admit("sol", 49000, today, 3),
    check(
      "(SELECT cardinality(request_refs)=5 AND pass_calls=2 AND released_micros=151000 FROM pg_temp.moonshots_model_admission)",
    ),
    "TRUNCATE pg_temp.moonshots_model_admission;",
    admit("disabled", 0),
    admit("midnight", max, today + "-1"),
    check("NOT EXISTS(SELECT 1 FROM pg_temp.moonshots_model_admission)"),
    admit("first", max, today, 1),
    ...[
      ["first", max, 2, true],
      ["other", max, 2, false],
      ["first", RESERVE_MICROS, 2, false],
      ["first", max, 1, false],
    ].map(([ref, dayCap, cap, expected]) => {
      const bindings = [
        "'" + ref + "'",
        String(dayCap),
        today,
        passTime,
        String(cap),
        "'" + ref + "'",
        "1",
      ];
      const query = CAN_TRY_ALTERNATE_SQL.replace(
        /\$(\d+)/g,
        (_, n) => bindings[Number(n) - 1],
      );
      return check((expected ? "" : "NOT ") + "EXISTS(" + query + ")");
    }),
    admit("after-redis-loss", max, today, 1),
    admit("different-article-same-story", max, today, 3, "first"),
    admit("obsolete", max, today, 3, "obsolete", "now()-interval '16 minutes'"),
    check(
      "(SELECT request_refs=ARRAY['first'] AND pass_calls=1 FROM pg_temp.moonshots_model_admission)",
    ),
    "UPDATE pg_temp.moonshots_model_admission SET budget_day=budget_day-1;",
    admit("newday-same-window", max, today, 1),
    check(
      "(SELECT request_refs=ARRAY['first'] FROM pg_temp.moonshots_model_admission)",
    ),
    "UPDATE pg_temp.moonshots_model_admission SET pass_started_at=statement_timestamp()-interval '16 minutes';",
    ...Array.from({ length: max / RESERVE_MICROS + 2 }, (_, i) =>
      admit("ref" + i, max),
    ),
    admit("ref0", max),
    admit("lowered", RESERVE_MICROS),
    admit("disabled", 0),
    check(
      "(SELECT cardinality(request_refs) FROM pg_temp.moonshots_model_admission)=" +
        max / RESERVE_MICROS,
    ),
    admit("raised", max + RESERVE_MICROS),
    admit("raised", max + 2 * RESERVE_MICROS),
    check(
      "(SELECT cardinality(request_refs) FROM pg_temp.moonshots_model_admission)=" +
        (max / RESERVE_MICROS + 1),
    ),
    "UPDATE pg_temp.moonshots_model_admission SET budget_day=budget_day-1;",
    admit("new", max),
    admit("new", max),
    check(
      "(SELECT request_refs=ARRAY['new'] FROM pg_temp.moonshots_model_admission)",
    ),
    "TRUNCATE pg_temp.moonshots_model_admission;",
    // Simulate deployment on an existing ledger row written by the old API.
    "INSERT INTO pg_temp.moonshots_model_admission(lane_id,budget_day,request_refs,pass_started_at,pass_calls,pass_stories) VALUES (1," +
      today +
      ",ARRAY['legacy']," +
      passTime +
      ",1,ARRAY['legacy']);",
    "EXECUTE settle_cost('legacy'," + today + ",1000);",
    admit("too-expensive", 79999),
    admit("paid", 80000),
    admit("too-soon", 80000),
    "EXECUTE settle_cost('paid'," + today + ",1000);",
    "EXECUTE settle_cost('paid'," + today + ",1000);",
    "EXECUTE cancel_unsent('paid'," + today + "," + passTime + ",'paid');",
    check(
      "(SELECT charged_micros FROM (" +
        ADMISSION_STATUS_SQL +
        ") AS ledger_status)=41000",
    ),
    admit("short-by-one", 80999),
    admit("reopened", 81000),
    check(
      "(SELECT charged_micros FROM (" +
        ADMISSION_STATUS_SQL +
        ") AS ledger_status)=81000",
    ),
    "EXECUTE settle_cost('reopened'," + today + ",40000);",
    "UPDATE pg_temp.moonshots_model_admission SET budget_day=budget_day-1,settlement_day=settlement_day-1;",
    admit("fresh-day", 40000),
    "EXECUTE settle_cost('paid'," + today + "-1,0);",
    check(
      "(SELECT charged_micros FROM (" +
        ADMISSION_STATUS_SQL +
        ") AS ledger_status)=40000",
    ),
    "EXPLAIN (ANALYZE, BUFFERS) " + ADMISSION_STATUS_SQL + ";",
    "CREATE TEMP TABLE ai_notes(id bigint primary key, model_meta jsonb, note_type text, status text, created_at timestamptz, producer_type text);",
    "CREATE TEMP TABLE ai_note_targets(note_id bigint, target_kind text, target_id text);",
    "PREPARE news AS " + NOTES_SQL + ";",
    "EXECUTE news(now());",
    "CREATE TEMP TABLE unified_events(id text primary key,end_date timestamptz);",
    "CREATE TEMP TABLE unified_markets(id text primary key,event_id text,venue text,status text,resolved_outcome text,expiration_time timestamptz);",
    "INSERT INTO unified_events VALUES ('soon',now()),('future',now()+interval '100 days'),('unknown',NULL),('crowded',NULL);",
    "INSERT INTO unified_markets SELECT eid,eid,'polymarket','ACTIVE',NULL,now()+interval '100 days' FROM unnest(ARRAY['soon','future','unknown','missing']) AS members(eid);",
    "INSERT INTO unified_markets SELECT 'many'||n,'crowded','polymarket','ACTIVE',NULL,now()+interval '100 days' FROM generate_series(1,180) AS numbers(n);",
    "PREPARE events AS " + EVENT_MARKETS_SQL + ";",
    "EXECUTE events(ARRAY[]::text[],now());",
    "CREATE TEMP TABLE result_scope AS EXECUTE events(ARRAY['soon','future','unknown','missing','crowded'],now()+interval '90 days');",
    check("(SELECT count(*) FROM result_scope WHERE event_id='crowded')=161"),
    check(
      "(SELECT array_agg(id ORDER BY id) FROM result_scope WHERE event_id <> 'crowded')=ARRAY['future','missing','unknown']",
    ),
    "ALTER TABLE pg_temp.unified_events ADD COLUMN status text DEFAULT 'ACTIVE', ADD COLUMN venue text DEFAULT 'polymarket';",
    "ALTER TABLE pg_temp.unified_markets ADD COLUMN venue_market_id text, ADD COLUMN resolved_outcome_pct numeric, ADD COLUMN close_time timestamptz;",
    "CREATE TEMP TABLE polymarket_markets(id text primary key, accepting_orders boolean, closed boolean, archived boolean, active boolean);",
    "CREATE TEMP TABLE unified_market_tokens(market_id text, outcome_side text, token_id text, updated_at timestamptz);",
    "CREATE TEMP TABLE unified_token_top_latest(token_id text primary key,best_ask numeric,best_bid numeric);",
    "INSERT INTO unified_events(id,end_date) VALUES ('reroute',now()+interval '100 days');",
    "INSERT INTO unified_markets(id,event_id,venue,status,expiration_time,venue_market_id) SELECT sample_id,'reroute','polymarket','ACTIVE',now()+interval '90 days',sample_id FROM unnest(ARRAY['cheap','unquoted','costly','disabled','closed_soon']) AS fixtures(sample_id);",
    "UPDATE unified_markets SET close_time=now()+interval '6 days' WHERE id='closed_soon';",
    "INSERT INTO polymarket_markets SELECT id,id <> 'disabled',false,false,true FROM unified_markets WHERE event_id='reroute';",
    "INSERT INTO unified_market_tokens SELECT market_row.id,side_row.outcome_side,market_row.id||side_row.outcome_side,now() FROM unified_markets AS market_row CROSS JOIN unnest(ARRAY['YES','NO']) AS side_row(outcome_side) WHERE market_row.event_id='reroute';",
    "INSERT INTO unified_token_top_latest VALUES ('cheapYES',0.02,0.019),('cheapNO',0.981,0.98),('costlyYES',0.8,0.79),('costlyNO',0.21,0.2);",
    "PREPARE reverse_ordinary AS " + MOON_EVENT_ROUTE_SQL + ";",
    "PREPARE reverse_reroute AS " + MOON_REROUTE_EVENT_SQL + ";",
    "CREATE TEMP TABLE ordinary_routes AS EXECUTE reverse_ordinary(ARRAY['reroute'],now()+interval '7 days');",
    "CREATE TEMP TABLE factual_routes AS EXECUTE reverse_reroute(ARRAY['reroute'],now()+interval '7 days');",
    check(
      "(SELECT array_agg(id ORDER BY id) FROM ordinary_routes)=ARRAY['cheap']",
    ),
    check(
      "(SELECT array_agg(id ORDER BY id) FROM factual_routes)=ARRAY['cheap','unquoted']",
    ),
    "EXPLAIN (ANALYZE, BUFFERS) EXECUTE reverse_reroute(ARRAY['reroute'],now()+interval '7 days');",
    "ALTER TABLE pg_temp.unified_events ADD COLUMN title text;",
    "ALTER TABLE pg_temp.unified_markets ADD COLUMN created_at_db timestamptz;",
    "PREPARE listing AS " + LISTINGS_SQL + ";",
    "EXECUTE listing(now(),'');",
    "ROLLBACK;",
  ].join("\n"),
);
