// @requires-db
import assert from "node:assert/strict";
import { createClient } from "redis";
import {
  createPgPool,
  enqueuePriceRefreshTokens,
  claimDuePriceRefreshTokens,
  claimDueUrgentPriceRefreshWithPreference,
  requeuePriceRefreshTokens,
  type PriceRefreshRedis,
} from "@hunch/infra";
import { fetchTradableTokenIdsForSnapshot } from "./bootstrap.js";
const databaseUrl = process.env.HUNCH_TEST_DATABASE_URL;
const expectedDatabase = process.env.HUNCH_TEST_EXPECT_DATABASE;
assert.ok(
  databaseUrl && expectedDatabase,
  "Explicit disposable DB URL/name required",
);
assert.equal(
  decodeURIComponent(new URL(databaseUrl).pathname.slice(1)),
  expectedDatabase,
);
const redisUrl = process.env.HUNCH_TEST_REDIS_URL;
assert.ok(redisUrl, "Explicit disposable Redis URL required");
assert.equal(new URL(redisUrl).hostname, "127.0.0.1");
assert.equal(new URL(redisUrl).port, "56643");
const pool = createPgPool({
  connectionString: databaseUrl,
  max: 1,
  options: "-c statement_timeout=10000",
});
const client = await pool.connect();
const redis = createClient({ url: redisUrl });
const key = "price-refresh:tokens:polymarket";
const hints = "test:urgent-price-refresh:preferred-depth";
try {
  assert.equal(
    (await client.query("select current_database()")).rows[0].current_database,
    expectedDatabase,
  );
  assert.equal(
    Math.floor(
      Number(
        (await client.query("show server_version_num")).rows[0]
          .server_version_num,
      ) / 10000,
    ),
    16,
  );
  await client.query("begin");
  await client.query(`
    create temporary table unified_markets(id text primary key,venue text,venue_market_id text,status text);
    create temporary table unified_market_tokens(market_id text,token_id text,venue text);
    create temporary table unified_tokens(market_id text,token_id text,venue text);
    create temporary table polymarket_markets(id text primary key,closed boolean,archived boolean,enable_order_book boolean,accepting_orders boolean);
    insert into unified_markets values ('m','polymarket','native','ACTIVE'),('closed','polymarket','closed','CLOSED'),('disabled','polymarket','disabled','ACTIVE');
    insert into unified_market_tokens values ('m','1','polymarket'),('m','2','polymarket'),('closed','4','polymarket'),('disabled','5','polymarket');
    insert into unified_tokens values ('m','old','polymarket');
    insert into polymarket_markets values ('native',false,false,true,true),('closed',true,false,true,false),('disabled',false,false,true,false);
  `);
  let sql = "";
  let params: unknown[] = [];
  const db = {
    query: async (statement: string, values: unknown[]) => {
      sql = statement;
      params = values;
      return client.query(statement, values);
    },
  };
  const ids = ["2", "1", "old", "4", "5"];
  assert.deepEqual(
    await fetchTradableTokenIdsForSnapshot(ids, true, db as never),
    ["2", "1"],
  );
  const plan = await client.query(
    `explain (analyze,buffers,format json) ${sql}`,
    params,
  );
  assert.ok(plan.rows[0]["QUERY PLAN"][0].Plan);
  assert.deepEqual(await fetchTradableTokenIdsForSnapshot(ids, false, client), [
    "2",
    "1",
    "old",
  ]);
  assert.deepEqual(
    await fetchTradableTokenIdsForSnapshot(["absent"], true, client),
    [],
  );
  await redis.connect();
  assert.equal(await redis.zCard(key), 0, "Disposable queue must start empty");
  const queue = redis as unknown as PriceRefreshRedis;
  const now = Date.now();
  await enqueuePriceRefreshTokens(queue, {
    venue: "polymarket",
    priority: "high",
    tokenIds: ["1", "2"],
    nowMs: now,
  });
  await enqueuePriceRefreshTokens(queue, {
    venue: "polymarket",
    tokenIds: ["3"],
    nowMs: now,
  });
  assert.deepEqual(
    await claimDuePriceRefreshTokens(queue, {
      venue: "polymarket",
      priority: "normal",
      limit: 100,
      nowMs: now + 1,
    }),
    ["3"],
  );
  const high = await claimDuePriceRefreshTokens(queue, {
    venue: "polymarket",
    priority: "high",
    limit: 20,
    nowMs: now + 1,
  });
  assert.deepEqual(high, ["1", "2"]);
  await requeuePriceRefreshTokens(queue, {
    venue: "polymarket",
    tokenIds: high,
    delayMs: 0,
    nowMs: now + 2,
  });
  assert.deepEqual(
    await claimDuePriceRefreshTokens(queue, {
      venue: "polymarket",
      priority: "high",
      limit: 20,
      nowMs: now + 3,
    }),
    [],
  );
  assert.deepEqual(
    await claimDuePriceRefreshTokens(queue, {
      venue: "polymarket",
      priority: "normal",
      limit: 100,
      nowMs: now + 3,
    }),
    ["1", "2"],
  );
  await enqueuePriceRefreshTokens(queue, {
    venue: "polymarket",
    priority: "high",
    tokenIds: ["1"],
    nowMs: now + 4,
  });
  assert.deepEqual(
    await claimDuePriceRefreshTokens(queue, {
      venue: "polymarket",
      limit: 100,
      nowMs: now + 5,
    }),
    ["1"],
  );
  assert.equal(await redis.exists(hints), 0);
  const background = Array.from({ length: 6500 }, (_, i) => String(10_000 + i));
  const depth = Array.from({ length: 6 }, (_, i) => String(100 + i));
  for (let i = 0; i < background.length; i += 500) {
    await enqueuePriceRefreshTokens(queue, {
      venue: "polymarket",
      priority: "high",
      tokenIds: background.slice(i, i + 500),
      nowMs: now + 100,
    });
  }
  const next = now + 61_000;
  await redis.zAdd(hints, [
    { value: "69", score: now }, // expired
    { value: "70", score: next - 20 }, // marker before enqueue
    { value: "71", score: next - 19 }, // normal queue only
    { value: "72", score: next - 18 }, // high priority, but not due
  ]);
  await enqueuePriceRefreshTokens(queue, {
    venue: "polymarket",
    tokenIds: ["71", ...depth],
    nowMs: next - 1,
  });
  await enqueuePriceRefreshTokens(queue, {
    venue: "polymarket",
    priority: "high",
    tokenIds: ["72"],
    nowMs: next,
    delayMs: 1000,
  });
  await enqueuePriceRefreshTokens(queue, {
    venue: "polymarket",
    priority: "high",
    tokenIds: depth,
    nowMs: next,
    urgentPreference: { key: hints, ttlSeconds: 60 },
  });
  assert.ok((await redis.ttl(hints)) > 0);
  const claimPreferred = (nowMs: number, limit = 20) =>
    claimDueUrgentPriceRefreshWithPreference(queue, {
      venue: "polymarket",
      limit,
      preferenceKey: hints,
      preferenceLimit: 4,
      preferenceMaxAgeMs: 60_000,
      nowMs,
    });
  const waves = await Promise.all([
    claimPreferred(next + 10),
    claimPreferred(next + 10),
  ]);
  assert.deepEqual(waves, [
    {
      tokenIds: [...depth.slice(0, 4), ...background.slice(0, 16)],
      preferredClaimed: 4,
    },
    {
      tokenIds: [...depth.slice(4), ...background.slice(16, 34)],
      preferredClaimed: 2,
    },
  ]);
  assert.deepEqual(await redis.zRange(hints, 0, -1), ["70", "71", "72"]);
  assert.equal(await redis.zCard(key), 6468);

  // An orphaned hint can be picked when its real queue job arrives, and a
  // timed-out hint never drops the underlying ordinary job.
  await enqueuePriceRefreshTokens(queue, {
    venue: "polymarket",
    priority: "high",
    tokenIds: ["70"],
    nowMs: next + 20,
  });
  assert.deepEqual(await claimPreferred(next + 21, 1), {
    tokenIds: [background[34]],
    preferredClaimed: 0,
  });
  assert.deepEqual(await claimPreferred(next + 22, 2), {
    tokenIds: ["70", background[35]],
    preferredClaimed: 1,
  });
  assert.deepEqual(await claimPreferred(next + 60_000, 2), {
    tokenIds: background.slice(36, 38),
    preferredClaimed: 0,
  });
  assert.equal(await redis.zCard(hints), 0);
  assert.notEqual(await redis.zScore(key, "71"), null);
  assert.notEqual(await redis.zScore(key, "72"), null);
  await redis.set(hints, "wrong-type", { EX: 60 });
  await enqueuePriceRefreshTokens(queue, {
    venue: "polymarket",
    priority: "high",
    tokenIds: ["73"],
    nowMs: next + 60_001,
    urgentPreference: { key: hints, ttlSeconds: 60 },
  });
  assert.deepEqual(await claimPreferred(next + 60_001, 4), {
    tokenIds: background.slice(38, 42),
    preferredClaimed: 0,
  });
  assert.notEqual(await redis.zScore(key, "73"), null);
  assert.equal(await redis.get(hints), "wrong-type");

  // Mixed rollout: a legacy claimant and preferred claimant on separate
  // connections must never take the same shared job, whichever acts first.
  await redis.del([key, hints]);
  await enqueuePriceRefreshTokens(queue, {
    venue: "polymarket",
    priority: "high",
    tokenIds: ["80"],
    nowMs: next + 60_010,
    urgentPreference: { key: hints, ttlSeconds: 60 },
  });
  const legacyRedis = redis.duplicate();
  await legacyRedis.connect();
  try {
    const [preferred, legacy] = await Promise.all([
      claimPreferred(next + 60_011, 4),
      claimDuePriceRefreshTokens(legacyRedis as unknown as PriceRefreshRedis, {
        venue: "polymarket",
        priority: "high",
        limit: 4,
        nowMs: next + 60_011,
      }),
    ]);
    assert.deepEqual([...preferred.tokenIds, ...legacy], ["80"]);
    assert.equal(await redis.zCard(key), 0);
  } finally {
    await legacyRedis.quit();
  }
  console.log(
    "[urgent-price-refresh-integration-tests] PG16 canonical SQL and Redis atomic priority, 6500-item backlog, ordinary capacity, expiry and recovery passed",
  );
} finally {
  await client.query("rollback");
  client.release();
  await pool.end();
  if (redis.isOpen) {
    await redis.del([key, hints]);
    await redis.quit();
  }
}
