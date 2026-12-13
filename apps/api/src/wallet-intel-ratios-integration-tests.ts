// @api-integration
import assert from "node:assert/strict";
import { createIntegrationTestPool } from "./test-database-target.js";
import {
  loadWalletMarketRatios,
  WALLET_MARKET_RATIOS_SQL,
} from "./services/wallet-attribution.js";

const pool = await createIntegrationTestPool({ max: 1 });
const client = await pool.connect();
try {
  await client.query("begin");
  await client.query(`create temp table wallet_activity_hourly (
    wallet_id uuid, venue text, market_id text, activity_type text,
    hour_bucket timestamptz, abs_delta_usd numeric, signed_delta_usd numeric
  ) on commit drop`);
  const id = "00000000-0000-4000-8000-000000000001";
  await client.query(
    `insert into wallet_activity_hourly values
 ($1,'polymarket','a','delta',now()-interval '24 hours',2,null),
 ($1,'polymarket','a','trade',now(),null,-3),
 (gen_random_uuid(),'polymarket','a','trade',now(),15,null),
 ($1,'polymarket','b','delta',now(),1,null),
 (gen_random_uuid(),'polymarket','b','delta',now(),9,null),
 (gen_random_uuid(),'polymarket','a','trade',now()-interval '25 hours',40,null),
 ($1,'polymarket','c','holder',now(),10,null),
 ($1,'limitless','a','trade',now(),0,null)`,
    [id],
  );
  const read = async (ids: string[]) =>
    (await client.query(WALLET_MARKET_RATIOS_SQL, [ids])).rows;
  const rows = await read([id, id]);
  assert.equal(rows.length, 2);
  assert.equal(
    Number(
      rows.find((x) => x.venue === "polymarket").max_stake_to_market_vol_ratio,
    ),
    0.25,
  );
  assert.equal(
    rows.find((x) => x.venue === "limitless").max_stake_to_market_vol_ratio,
    null,
  );
  assert.deepEqual(await read([]), []);
  const lookup = await loadWalletMarketRatios(client, [id, id]);
  assert.deepEqual(lookup.get(id), rows);
  assert.equal((await loadWalletMarketRatios(client, [])).size, 0);
} finally {
  await client.query("rollback");
  client.release();
  await pool.end();
}
