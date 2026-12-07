// @requires-db
import assert from "node:assert/strict";
import type { DbQuery } from "./db.js";
import { socialProfileTradesResponse } from "./schemas/social.js";
import { listSocialProfileTrades } from "./services/social-profile-trades.js";
import { createIntegrationTestPool } from "./test-database-target.js";

const pool = await createIntegrationTestPool({
  max: 1,
  options: "-c statement_timeout=5000",
});
const client = await pool.connect();
const db: DbQuery = { query: client.query.bind(client) as DbQuery["query"] };
const trader = "00000000-0000-4000-8000-000000000001";
const viewer = "00000000-0000-4000-8000-000000000002";
const empty = "00000000-0000-4000-8000-000000000003";
const embedded = "0x0000000000000000000000000000000000000001";
const external = "0x0000000000000000000000000000000000000002";
const at = "2026-12-01 10:00:00.123456+00";
const older = "2026-12-01 10:00:00.123455+00";

try {
  const version = (await client.query("show server_version_num")).rows[0];
  assert.equal(Math.floor(Number(version.server_version_num) / 10_000), 16);
  await client.query("begin");
  await client.query(`
    create temporary table users(id uuid primary key,is_active boolean,social_suspended_at timestamptz);
    create temporary table user_blocks(blocker_user_id uuid,blocked_user_id uuid,primary key(blocker_user_id,blocked_user_id));
    create temporary table user_wallets(user_id uuid,wallet_address text,wallet_type text,is_verified boolean);
    create temporary table orders(id uuid primary key,user_id uuid,venue text,token_id text,side text,status text,
      filled_at timestamptz,filled_size numeric,average_fill_price numeric,size numeric,price numeric,venue_order_id text,
      order_hash text,order_payload jsonb,wallet_address text,signer_address text);
    create index on orders(user_id);
    create temporary table positions(user_id uuid,position_scope text,venue text,token_id text,
      is_hidden boolean,hidden_reason text,wallet_address text);
    create index on positions(user_id,venue,token_id);
    create temporary table order_fills(id uuid primary key,order_id uuid,fill_side text,fill_price numeric,fill_size numeric,
      filled_at timestamptz,provider_status text,venue_trade_id text);
    create index on order_fills(order_id);
    create temporary table unified_market_tokens(token_id text primary key,venue text,outcome_side text,market_id text);
    create temporary table unified_markets(id text primary key,venue text,event_id text,title text,outcomes text);
  `);
  await client.query(
    "insert into users values ($1,true,null),($2,true,null),($3,true,null)",
    [trader, viewer, empty],
  );
  await client.query(
    "insert into user_wallets values($1,$2,'ethereum',true),($1,$3,'ethereum',true)",
    [trader, embedded, external],
  );
  await client.query(`
    insert into unified_markets values
      ('polymarket:1','polymarket','polymarket:2','Team A vs Team B','["Team A","Team B"]'),
      ('limitless:1','limitless',null,'Crystal Palace','["Yes","No"]');
    insert into unified_market_tokens values
      ('101','polymarket','NO','polymarket:1'),
      ('102','polymarket','YES','polymarket:1'),
      ('limitless:103','limitless','YES','limitless:1');
  `);
  // Two real fills on one Buy at identical timestamps, and one external
  // venue history execution with no Hunch submission or thesis.
  await client.query(
    `
    insert into orders values
      (md5('buy')::uuid,$1,'polymarket','101','BUY','partially_filled',$4,3,null,100,null,'venue-buy',null,null,$2,$2),
      (md5('hidden')::uuid,$1,'polymarket','102','BUY','filled',$4,1,null,1,null,'venue-hidden',null,null,$2,$2),
      (md5('external')::uuid,$1,'limitless','limitless:103','SELL','filled',$5,0,null,2.50,0.3,'history:external','0x'||repeat('a',64),'{"orderId":"venue-sell"}',$3,$3),
      (md5('alias')::uuid,$1,'limitless','limitless:103','SELL','filled',$5,2.50,0.3,100,null,'venue-sell',null,null,$3,$3),
      (md5('unfilled')::uuid,$1,'limitless','limitless:103','SELL','submitted',null,0,null,100,0.8,'pending',null,null,$3,$3);
    `,
    [trader, embedded, external, at, older],
  );
  await client.query(
    `
    insert into order_fills values
      (md5('buy-f1')::uuid,md5('buy')::uuid,'BUY',0.1250001,1.1234567,$1,'CONFIRMED','a'),
      (md5('buy-f2')::uuid,md5('buy')::uuid,'BUY',0.1250002,2.0000001,$1,'MINED','b'),
      (md5('unsettled')::uuid,md5('buy')::uuid,'BUY',0.3,80,$1,'FAILED','c'),
      (md5('hidden-fill')::uuid,md5('hidden')::uuid,'BUY',0.1,1,$1,'CONFIRMED','d');
    `,
    [at],
  );
  await client.query(
    `
    insert into positions values
      ($1,'own','polymarket','101',true,'auto_lost',$2),
      ($1,'own','polymarket','102',true,'user',$2),
      ($1,'own','limitless','limitless:103',true,'user',$2)
    `,
    [trader, embedded],
  );
  const first = socialProfileTradesResponse.parse(
    await listSocialProfileTrades(db, null, trader, { limit: 1 }),
  );
  assert.equal(first.items.length, 1);
  assert.ok(first.nextCursor);
  assert.equal(first.items[0]?.outcomeLabel, "Team B");
  assert.equal(first.items[0]?.eventId, "polymarket:2");
  assert.equal(first.items[0]?.executedAt, "2026-12-01T10:00:00.123456Z");
  const second = socialProfileTradesResponse.parse(
    await listSocialProfileTrades(db, viewer, trader, {
      limit: 2,
      cursor: first.nextCursor,
    }),
  );
  assert.deepEqual(
    second.items.map((row) => row.side),
    ["BUY", "SELL"],
  );
  assert.equal(second.items[1]?.shares, "2.50");
  assert.equal(second.items[1]?.eventId, null);
  assert.equal(second.items[1]?.tokenId, "limitless:103");
  assert.equal(second.nextCursor, null);
  const trades = [...first.items, ...second.items];
  assert.equal(new Set(trades.map((row) => row.id)).size, 3);
  assert.deepEqual(
    trades
      .filter((row) => row.venue === "polymarket")
      .map((row) => row.shares)
      .sort(),
    ["1.1234567", "2.0000001"],
  );
  assert.ok(!trades.some((row) => row.tokenId === "102"));
  const aliasId = second.items[1]?.id;
  await client.query("delete from orders where id=md5('alias')::uuid");
  assert.equal(
    (await listSocialProfileTrades(db, viewer, trader, { limit: 10 })).items[2]
      ?.id,
    aliasId,
  );
  await assert.rejects(
    listSocialProfileTrades(db, null, empty, {
      limit: 20,
      cursor: first.nextCursor,
    }),
    /invalid_cursor/,
  );
  assert.deepEqual(
    await listSocialProfileTrades(db, null, empty, { limit: 20 }),
    {
      items: [],
      nextCursor: null,
      coverage: { status: "partial", basis: "detected_executions" },
    },
  );
  for (const [by, target] of [
    [trader, viewer],
    [viewer, trader],
  ]) {
    await client.query("insert into user_blocks values ($1,$2)", [by, target]);
    await assert.rejects(
      listSocialProfileTrades(db, viewer, trader, { limit: 20 }),
      /profile_not_found/,
    );
    await client.query(
      "delete from user_blocks where blocker_user_id=$1 and blocked_user_id=$2",
      [by, target],
    );
  }
  await client.query(
    "update user_wallets set is_verified=false where user_id=$1 and wallet_address=$2",
    [trader, external],
  );
  assert.equal(
    (await listSocialProfileTrades(db, null, trader, { limit: 20 })).items
      .length,
    2,
  );
  await client.query("update users set social_suspended_at=now() where id=$1", [
    trader,
  ]);
  await assert.rejects(
    listSocialProfileTrades(db, null, trader, { limit: 20 }),
    /profile_not_found/,
  );
  console.log(
    "Public Trades: cross-venue, no thesis, actual partial, external history and alias, exact cursor, hides and access passed",
  );
} finally {
  await client.query("rollback");
  client.release();
  await pool.end();
}
