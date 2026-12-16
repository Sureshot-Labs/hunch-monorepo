// @requires-db
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createIntegrationTestPool } from "./test-database-target.js";
import { POLYMARKET_TAKER_HISTORY_SQL } from "./services/positions-sync.js";

const pool = await createIntegrationTestPool({ max: 1 });
const db = await pool.connect();
const accountId = randomUUID(),
  orderId = randomUUID(),
  actionId = randomUUID();
const first = "0x" + "1".repeat(64),
  second = "0x" + "2".repeat(64);
try {
  await db.query("begin");
  await db.query("insert into users(id,display_name) values ($1,'FOK test')", [
    accountId,
  ]);
  await db.query(
    "insert into orders(id,user_id,venue,side,status) values($1,$2,'polymarket','BUY','matched')",
    [orderId, accountId],
  );
  const complete = async (txs: string[], side = "BUY", raw = "1600000") =>
    (await db.query(POLYMARKET_TAKER_HISTORY_SQL, [orderId, txs, side, raw]))
      .rows[0].complete;
  assert.equal(await complete([first]), false);
  for (const [tradeId, hash] of [
    ["a", first],
    ["b", second],
  ]) {
    await db.query(
      `insert into order_fills(order_id,venue_fill_id,venue_trade_id,fill_side,fill_size,fill_price,filled_at,provider_tx_hash,provider_status)
      values($1,$2,$3,'BUY',0.8,0.85,now(),$4,'CONFIRMED')`,
      [orderId, tradeId + ":taker", tradeId, hash],
    );
  }
  assert.equal(await complete([first, second]), true);
  assert.equal(await complete([first]), false);
  assert.equal(await complete([first, second], "SELL"), false);
  assert.equal(await complete([first, second], "BUY", "1599999"), false);
  await db.query(
    "update order_fills set provider_status='FAILED' where order_id=$1 and venue_trade_id='b'",
    [orderId],
  );
  assert.equal(await complete([first, second]), false);

  await db.query("insert into house_trader_account(user_id) values($1)", [
    accountId,
  ]);
  await db.query(
    "insert into house_telegram_destinations(chat_id,chat_title) values('fixture-a','test'),('fixture-b','test')",
  );
  await db.query(
    `insert into house_trader_actions(id,account_user_id,action_key,kind,state,outcome,revision)
    values($1,$2,'fixture','buy','submitted','NO',1)`,
    [actionId, accountId],
  );
  const checkpoint = async (state: string, result: Record<string, unknown>) =>
    db.query(
      "update house_trader_actions set state=$2,result=result || $3::jsonb where id=$1",
      [actionId, state, result],
    );
  await checkpoint("submitted", {
    observedTransactionHashes: [first, second],
    acknowledgedExecution: true,
  });
  for (let n = 0; n < 2; n++)
    await checkpoint("filled", {
      fillSharesRaw: "1600000",
      cashDeltaRaw: "-1383800",
    });
  await checkpoint("filled", { seenBalance: true });
  const sent = await db.query(
    `select subscription_id,count(*)::int as notices from house_telegram_events
    where action_id=$1 and details->>'state'='filled' and details->>'cash'='-1383800'
      and details->>'shares'='1600000' group by subscription_id`,
    [actionId],
  );
  assert.deepEqual(
    sent.rows.map((row) => row.notices),
    [1, 1],
  );
  console.log(
    "ok - exact FOK history coverage and one Telegram buy event per destination across retries",
  );
} finally {
  await db.query("rollback");
  db.release();
  await pool.end();
}
