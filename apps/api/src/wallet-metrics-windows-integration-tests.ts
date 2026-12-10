// @api-integration
import assert from "node:assert/strict";
import type { PoolClient } from "pg";
import { createIntegrationTestPool } from "./test-database-target.js";
import { refreshWalletMetrics } from "./services/wallet-metrics-refresh.js";

const pool = await createIntegrationTestPool({ max: 1 });
const client = await pool.connect();
try {
  await client.query("begin");
  const wallet = "11111111-1111-4111-8111-111111111111";
  const empty = "22222222-2222-4222-8222-222222222222";
  const asOf = new Date("2026-12-10T18:00:00Z");
  await client.query(`
 create temp table wallet_metrics_snapshots (like public.wallet_metrics_snapshots including all);
 create temp table wallet_activity_events (wallet_id uuid, market_id text, outcome_side text, "action" text, delta_shares numeric, size_usd numeric, price numeric, occurred_at timestamptz, created_at timestamptz,id bigint,activity_type text,"source" text);
 create temp table unified_markets(id text primary key, event_id text, resolved_outcome text, resolved_outcome_pct numeric,best_ask numeric,best_bid numeric,last_price numeric,close_time timestamptz,expiration_time timestamptz);
 create temp table unified_events(id text primary key,end_date timestamptz);
 insert into unified_markets(id,resolved_outcome) values ('a','YES');
 `);
  await client.query(
    `
 insert into wallet_activity_events
 select $1::uuid,market_id,side_code,'BUY',10,notional,notional / 10.0,$2::timestamptz-age_delta,null,ordinal_id,'trade',origin_kind
 from (values
 (1,'a','YES',2,interval '24 hours','provider'),
 (2,'a','YES',3,interval '168 hours','provider'),
 (3,'a','NO',4,interval '720 hours','provider'),
 (4,'a','YES',5,interval '720 hours 1 microsecond','provider'),
 (5,'a',null,7,interval '0 hours','provider'),
 (6,'a','YES',8,interval '-1 microsecond','provider'),
 (7,'missing','YES',9,interval '0 hours','snapshot_delta')
 ) fixture_rows(ordinal_id,market_id,side_code,notional,age_delta,origin_kind)
 `,
    [wallet, asOf],
  );
  let scans = 0,
    marks = 0;
  const tracked = {
    query: async (sql: string, args: unknown[]) => {
      if (sql.includes("from wallet_activity_events wa")) scans++;
      if (sql.includes("from unified_markets um")) marks++;
      return client.query(sql, args);
    },
  } as unknown as Pick<PoolClient, "query">;
  await refreshWalletMetrics(tracked, { walletIds: [wallet, empty], asOf });
  assert.equal(scans, 2);
  assert.equal(marks, 1);
  const result = await client.query(
    `select "period", trades_count,volume_usd::float8 as vol,pnl_usd::float8 as pnl,win_rate::float8 as wins
 from pg_temp.wallet_metrics_snapshots where wallet_id=$1 order by trades_count`,
    [wallet],
  );
  assert.deepEqual(result.rows, [
    { period: "1d", trades_count: 2, vol: 9, pnl: 8, wins: 1 },
    { period: "7d", trades_count: 3, vol: 12, pnl: 15, wins: 1 },
    { period: "30d", trades_count: 4, vol: 16, pnl: 11, wins: 2 / 3 },
    { period: "all", trades_count: 5, vol: 21, pnl: 16, wins: 3 / 4 },
  ]);
  assert.equal(
    (
      await client.query(
        "select count(*)::int as n from pg_temp.wallet_metrics_snapshots where wallet_id=$1 and trades_count=0 and volume_usd=0 and win_rate is null",
        [empty],
      )
    ).rows[0].n,
    4,
  );
  console.log(
    "ok - four independent rolling wallet windows, exact boundaries, two activity reads",
  );
} finally {
  await client.query("rollback");
  client.release();
  await pool.end();
}
