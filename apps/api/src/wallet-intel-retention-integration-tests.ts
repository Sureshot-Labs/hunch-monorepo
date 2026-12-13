// @api-integration
import assert from "node:assert/strict";
import { createIntegrationTestPool } from "./test-database-target.js";
import {
  sweepExpiredPages,
  WALLET_SWEEP_HEARTBEAT,
} from "./services/wallet-intel-retention.js";

import { clearSelectedMarketHolderSnapshots } from "./wallet-intel-refresh.js";

const db = await createIntegrationTestPool({ max: 1 });
const client = await db.connect();
try {
  await client.query("begin");
  const cutoff = new Date("2026-11-10T00:00Z");
  for (const [table, column] of [
    ["wallet_position_snapshots", "snapshot_at"],
    ["wallet_activity_events", "occurred_at"],
    ["wallet_activity_hourly", "hour_bucket"],
    ["wallet_metrics_snapshots", "as_of"],
  ] as const) {
    await client.query(
      `create temporary table ${table} (${column} timestamptz, payload text) on commit drop`,
    );
    await client.query(`insert into ${table} values ($1,'keep')`, [cutoff]);
    await client.query(
      `insert into ${table} select '2025-01-01',repeat('x',100) from generate_series(1,5000)`,
    );
    let mark: string | null = null;
    let completed = false;
    const store = {
      get: async () => mark,
      set: async (key: string, v: string) => {
        if (key === WALLET_SWEEP_HEARTBEAT)
          completed = Number.isFinite(Date.parse(v));
        else mark = v;
      },
    };
    assert.equal(await sweepExpiredPages(client, table, cutoff, store, 0), 0);
    assert.equal(mark, null);
    let removed = 0;
    for (let i = 0; i < 15; i++) {
      removed += await sweepExpiredPages(
        client,
        table,
        cutoff,
        store,
        Infinity,
      );
      if (mark === "0") break;
    }
    assert.equal(removed, 5000);
    assert.equal(mark, "0");
    assert.equal(completed, table === "wallet_position_snapshots");
    assert.deepEqual(
      (await client.query(`select payload from ${table}`)).rows,
      [{ payload: "keep" }],
    );
    await client.query(
      `insert into ${table} select '2025-01-01','again' from generate_series(1,4500)`,
    );
    assert.equal(
      await sweepExpiredPages(client, table, cutoff, null, Infinity),
      4500,
    );
  }
  await client.query(
    "alter table wallet_position_snapshots add column market_id text, add column venue text, add column metadata jsonb",
  );
  await client.query(
    `insert into wallet_position_snapshots (snapshot_at,market_id,venue,metadata)
    values ($1,'m','polymarket','{"source":"polymarket"}'),($1,'m','other','{"source":"polymarket"}'),($1,'m','polymarket','{"source":"internal"}'),($1,'n','polymarket','{"source":"alchemy"}')`,
    [cutoff],
  );
  assert.equal(
    await clearSelectedMarketHolderSnapshots(client, {
      markets: [{ id: "m", venue: "polymarket" }],
      snapshotAt: cutoff,
    }),
    1,
  );
  assert.equal(
    (
      await client.query(
        "select 1 from wallet_position_snapshots where market_id is not null",
      )
    ).rowCount,
    3,
  );
} finally {
  await client.query("rollback");
  client.release();
  await db.end();
}
