// @requires-db
import assert from "node:assert/strict";
import { createIntegrationTestPool } from "./test-database-target.js";
import { rollupWalletHours } from "./services/wallet-intel-hourly.js";
import {
  refreshSystemTags,
  refreshWalletActivityHourly,
} from "./wallet-intel-refresh.js";

const pool = await createIntegrationTestPool({ max: 1 });
const client = await pool.connect();
try {
  await client.query("begin");
  await client.query(`
    set local timezone='UTC';
    set local statement_timeout='15s';
    create temp table wallets(id uuid primary key, first_seen_at timestamptz, chain text);
    create temp table wallet_tag_map(wallet_id uuid, tag_id uuid, "source" text, primary key(wallet_id,tag_id));
    create temp table wallet_activity_hourly (like public.wallet_activity_hourly including all);
    create temp table wallet_activity_events(wallet_id uuid, venue text, market_id text, outcome_side text,
      activity_type text, occurred_at timestamptz, "action" text, "source" text,
      size_usd numeric, delta_shares numeric, price numeric, metadata jsonb);
    create temp table unified_markets(id text primary key,event_id text,close_time timestamptz,expiration_time timestamptz);
    create temp table unified_events(id text primary key,end_date timestamptz);
    insert into wallets select md5(i::text)::uuid,null,'evm' from generate_series(1,6) i;
    insert into unified_markets values ('m','e',null,null);
    insert into unified_events values ('e','2026-12-10 15:00Z');
    insert into wallet_activity_events
      select md5(i::text)::uuid,'polymarket','m','YES',kind,ts::timestamptz,'BUY',origin_kind,
        null,10,null,'{"prevShares":"0","currShares":"10"}'::jsonb
      from (values
        (1,'trade','2026-11-10 18:00Z','provider'),
        (2,'trade','2026-11-10 17:59:59.999999Z','provider'),
        (3,'delta','2026-12-10 15:00Z','snapshot_delta'),
        (4,'holder','2026-12-10 17:00Z','provider'),
        (5,'delta','2026-12-10 14:59Z','snapshot_delta'),
        (5,'delta','2026-12-10 16:00Z','snapshot_delta')
      ) as sample_rows(i,kind,ts,origin_kind);
  `);
  const walletIds = (
    await client.query<{ id: string }>(
      "select id from pg_temp.wallets order by id",
    )
  ).rows.map((r) => r.id);
  const asOf = new Date("2026-12-10T18:00Z");
  const tagIds = { dormant: "11111111-1111-4111-8111-111111111111" };
  const tag = () =>
    refreshSystemTags(client, {
      walletIds,
      asOf,
      tagIds,
      freshDays: 7,
      dormantDays: 30,
      whaleUsd: 100,
      whaleUsdSolana: 100,
    });
  await tag();
  const dormant = async () =>
    (
      await client.query(`select i from generate_series(1,6) i
    join pg_temp.wallet_tag_map tm on tm.wallet_id=md5(i::text)::uuid order by i`)
    ).rows.map((r) => r.i);
  assert.deepEqual(await dormant(), [2, 3, 4, 6]);

  const one = (await client.query("select md5('1')::uuid as id")).rows[0].id;
  const refresh = () =>
    refreshWalletActivityHourly(client, {
      walletIds: [one, one],
      since: new Date("2025-12-10T18:00Z"),
      enteredLateHours: 24,
    });
  const hour = async () => {
    const { rows } =
      await client.query(`select ctid::text as tuple_id, event_count,volume_usd,last_price,
      entered_late,counts_opened,counts_reduced,last_change_action, signed_delta_usd
      from pg_temp.wallet_activity_hourly`);
    assert.equal(rows.length, 1);
    return rows[0];
  };
  await refresh();
  const initial = await hour();
  assert.equal(initial.volume_usd, null);
  assert.equal(initial.counts_opened, 1);
  assert.equal(initial.entered_late, false);
  await refresh();
  assert.deepEqual(
    await hour(),
    initial,
    "no tuple rewrite, including null measures",
  );
  await client.query(
    "update pg_temp.wallet_activity_events set price=0.4,size_usd=4 where wallet_id=$1",
    [one],
  );
  await refresh();
  const corrected = await hour();
  assert.notEqual(corrected.tuple_id, initial.tuple_id);
  assert.equal(corrected.last_price, "0.4");
  assert.equal(corrected.volume_usd, "4");
  await client.query(
    "update pg_temp.unified_markets set close_time='2026-11-11 13:00Z'",
  );
  await refresh();
  assert.equal((await hour()).entered_late, true);
  await client.query(
    `insert into pg_temp.wallet_activity_events values
    ($1,'polymarket','m','YES','trade','2026-11-10 18:01Z','SELL','provider',1,2,0.5,'{"prevShares":"10","currShares":"8"}')`,
    [one],
  );
  await refresh();
  const late = await hour();
  assert.equal(late.event_count, 2);
  assert.equal(late.counts_reduced, 1);
  assert.equal(late.last_change_action, "REDUCED");
  assert.equal(late.signed_delta_usd, "3");
  await refresh();
  assert.deepEqual(await hour(), late);
  let saved: string | null = null;
  const progress = {
    get: async () => saved,
    set: async (_key: string, v: string) => {
      saved = v;
    },
  };
  const current = new Date("2026-11-20T14:37Z");
  const ids = [
    ...Array.from(
      { length: 11 },
      (_, i) => "00000000-0000-0000-0000-" + String(i).padStart(12, "0"),
    ),
    one,
  ];
  const roll = (walletIds: string[], since: Date) =>
    refreshWalletActivityHourly(client, {
      walletIds,
      since,
      enteredLateHours: 24,
    });
  assert.deepEqual(await rollupWalletHours(ids, current, progress, roll), {
    full: 12,
    recent: 0,
  });
  const checkpoint = saved;
  await assert.rejects(
    rollupWalletHours(ids, current, progress, async () => {
      throw Error("interrupt");
    }),
    /interrupt/,
  );
  assert.equal(saved, checkpoint);
  await client.query(
    "update pg_temp.wallet_activity_events set size_usd=7 where wallet_id=$1",
    [one],
  );
  const covered = new Set<string>();
  for (let n = 1; n <= 12; n++) {
    // Repeated hourly cycles can share the same six-hour snapshot.
    const time = new Date(current.getTime() + Math.floor(n / 6) * 6 * 3600_000);
    const coverage = await rollupWalletHours(
      ids,
      time,
      progress,
      async (batch, since) => {
        if (batch.length === 1) covered.add(batch[0]!);
        else
          assert.equal(
            since.getTime(),
            Math.floor(time.getTime() / 3600_000) * 3600_000 - 48 * 3600_000,
          );
        await roll(batch, since);
      },
    );
    assert.deepEqual(coverage, { full: 1, recent: 11 });
  }
  assert.equal(covered.size, 12);
  assert.equal(Number((await hour()).volume_usd), 14);
  await client.query(
    "update pg_temp.wallet_activity_events set size_usd=9 where wallet_id=$1",
    [one],
  );
  const backfilled = await rollupWalletHours(
    ids,
    new Date("2026-11-21T03:00Z"),
    progress,
    roll,
    new Set([one]),
  );
  assert.deepEqual(backfilled, { full: 2, recent: 10 });
  assert.equal(Number((await hour()).volume_usd), 18);
  const returned = await rollupWalletHours(
    [...ids, "00000000-0000-0000-0000-000000000022"],
    new Date("2026-11-21T03:00Z"),
    progress,
    roll,
  );
  assert.deepEqual(returned, { full: 2, recent: 11 });
  for (const state of [null, "broken", checkpoint]) {
    saved = state;
    const repaired = await rollupWalletHours(
      ids,
      new Date("2026-11-24T11:00Z"),
      progress,
      roll,
    );
    assert.equal(repaired.full, 12);
  }
  await tag();
  assert.deepEqual(await dormant(), [2, 3, 4, 5, 6]);
  console.log(
    "ok - unchanged hours, late fills, corrections, eligibility and dormant boundary",
  );
} finally {
  await client.query("rollback");
  client.release();
  await pool.end();
}
