import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { WebSocket, WebSocketServer } from "ws";
import { createRedisClient } from "@hunch/infra";
import { catalogPool } from "./sync.js";
import { streamSession } from "./stream.js";
import { publishWorldBooks } from "./prices.js";
import { worldCharts } from "./charts.js";
import { WorldDepthSampler, publishDepth } from "./depth.js";

// Requires the disposable local fixture left by catalog.pg.test and an empty disposable Redis.
test(
  "World -> WebSocket -> Redis and PG -> discovery, history and detail reads",
  { timeout: 20000 },
  async (t) => {
    const url = new URL(process.env.WORLD_TEST_DATABASE_URL ?? "");
    const cache = new URL(process.env.WORLD_TEST_REDIS_URL ?? "");
    for (const endpoint of [url, cache]) {
      assert.equal(endpoint.hostname, "127.0.0.1");
      assert.ok(endpoint.port);
      assert.equal(endpoint.search, "");
    }
    assert.equal(cache.protocol, "redis:");
    assert.equal(url.protocol, "postgresql:");
    assert.match(url.pathname, /^\/world_unified_fixture[0-9]*$/);
    const db = catalogPool(url.toString());
    t.after(() => db.end());
    assert.equal(
      (await db.query("select current_database() as db_name")).rows[0].db_name,
      url.pathname.slice(1),
    );
    Object.assign(process.env, {
      HUNCH_RUNTIME_SECRETS_LOADED: "1",
      DATABASE_URL: url.toString(),
      JWT_SECRET: "local-test-only",
      PRIVY_APP_ID: "fixture",
      PRIVY_APP_SECRET: "fixture",
      WORLD_API_KEY: "local-fixture",
      REDIS_URL: cache.toString(),
    });
    const repo = await import("../repos/unified-read.js");
    const { fetchWorldDiscovery } = repo;
    const redis = createRedisClient({ url: cache.toString() });
    await redis.connect();
    const sub = redis.duplicate();
    await sub.connect();
    t.after(() => {
      sub.destroy();
      redis.destroy();
    });
    assert.equal(await redis.dbSize(), 0, "use a fresh local Redis");
    const fixture = "world:FOOTBALL-MATCH-20261214-";
    const updated = await db.query(
      `update unified_markets set open_time=now()-interval '1 hour',close_time=now()+interval '1 hour',
  expiration_time=now()+interval '2 hours' where venue='world' and id like $1 and status='ACTIVE' and metadata->>'status'='active'`,
      [fixture + "%"],
    );
    assert.ok(Number(updated.rowCount) > 1200);
    const i = {
      view: "events" as const,
      minVol: 0,
      minLiquidity: 0,
      limit: 10,
      offset: 0,
      nowParam: "",
      sevenDaysAgo: "",
      sevenDaysFromNow: "",
    };
    const first = await fetchWorldDiscovery(db, i);
    const second = await fetchWorldDiscovery(db, { ...i, offset: 10 });
    const ids = new Set(first.map((r) => r.event_id));
    assert.equal(ids.size, 10);
    assert.ok(second.length >= 10 && second.every((r) => !ids.has(r.event_id)));
    // The parent title contains "December"; the two sibling markets do not.
    const grouped = {
      ...i,
      q: "December 482",
      categories: ["SPORTS"],
      eventScope: "grouped" as const,
      limit: 1,
    };
    const siblings = await fetchWorldDiscovery(db, grouped);
    assert.deepEqual(siblings.map((r) => r.market_uuid).sort(), [
      fixture + "1087",
      fixture + "482",
    ]);
    assert.ok(siblings.every((r) => r.event_id === "world:MATCH-20261214-482"));
    assert.deepEqual(
      await fetchWorldDiscovery(db, { ...grouped, offset: 1 }),
      [],
    );
    assert.deepEqual(
      await fetchWorldDiscovery(db, { ...grouped, categories: ["politics"] }),
      [],
    );
    const matches = await fetchWorldDiscovery(db, {
      ...i,
      q: "team 1087 score",
      category: "sports",
      view: "markets",
    });
    assert.equal(matches.length, 1);
    const m = matches[0];
    const yes = String(m.token_yes),
      no = String(m.token_no);
    assert.equal(m.market_uuid, fixture + "1087");
    const dated = {
      ...i,
      q: "team 1087 score",
      view: "markets" as const,
      sevenDaysAgo: new Date(Date.now() - 7 * 86400000).toISOString(),
      sevenDaysFromNow: new Date(Date.now() + 7 * 86400000).toISOString(),
    };
    for (const filter of ["newest", "endingsoon"]) {
      const recent = await fetchWorldDiscovery(db, { ...dated, filter });
      assert.equal(recent.length, 1);
      assert.deepEqual(recent[0].end_date, m.market_close_time);
      const outside = await fetchWorldDiscovery(db, {
        ...dated,
        filter,
        sevenDaysAgo: new Date().toISOString(),
        sevenDaysFromNow: new Date().toISOString(),
      });
      assert.equal(outside.length, 0);
    }
    assert.equal(m.venue, "world");
    await redis.zAdd("hot:tokens:stream:world", {
      score: Date.now(),
      value: no,
    });
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(server, "listening");
    t.after(() => {
      for (const socket of server.clients) socket.terminate();
      server.close();
    });
    const address = server.address();
    assert.ok(address && typeof address === "object");
    let subscribed: string[] = [];
    server.on("connection", (ws) =>
      ws.on("message", (raw) => {
        const action = JSON.parse(raw.toString());
        if (action.type !== "subscribe") return;
        subscribed = action.tickers;
        ws.send(
          JSON.stringify({
            channel: "world_prices",
            type: "ticker",
            market_ticker: m.venue_market_id,
            timestamp: Math.floor(Date.now() / 1000),
            slot: 77,
            yes_bid: "0.33",
            yes_ask: "0.37",
            no_bid: "0.61",
            no_ask: "0.69",
          }),
        );
      }),
    );
    let mode = "full";
    const notifications: (number | null)[] = [];
    const signals = new EventEmitter();
    const cleared = once(signals, "clear");
    await sub.subscribe("prices:" + yes, (msg) => {
      const tick = JSON.parse(msg);
      notifications.push(tick.best_bid);
      if (tick.best_bid === 0.33) mode = "off";
      if (tick.best_bid === null) signals.emit("clear");
    });
    const session = streamSession(
      db,
      redis,
      async () => mode,
      AbortSignal.timeout(12000),
      { repair: async () => [] },
      () => new WebSocket("ws://127.0.0.1:" + address.port),
    );
    await session;
    await cleared;
    assert.equal(subscribed[0], m.venue_market_id);
    assert.ok(subscribed.length <= 200);
    assert.deepEqual(notifications, [0.33, null]);
    assert.equal(await redis.get("top:" + yes), null);
    const stop = new AbortController();
    const stopped = once(signals, "clear");
    const stopOnPrice = (msg: string) => {
      if (JSON.parse(msg).best_bid === 0.33) stop.abort();
    };
    await sub.subscribe("prices:" + yes, stopOnPrice);
    await streamSession(
      db,
      redis,
      async () => "full",
      stop.signal,
      { repair: async () => [] },
      () => new WebSocket("ws://127.0.0.1:" + address.port),
    ).catch((error) => {
      if (error.name !== "AbortError") throw error;
    });
    await stopped;
    assert.ok(stop.signal.aborted);
    assert.equal(await redis.get("top:" + yes), null);
    assert.deepEqual(notifications, [0.33, null, 0.33, null]);
    const filtered = await fetchWorldDiscovery(db, {
      ...i,
      minProb: 0.34,
      maxProb: 0.36,
      maxSpread: 0.05,
      eventScope: "single",
    });
    assert.equal(filtered[0]?.market_uuid, m.market_uuid);
    // Filtering the spread needs only YES, but the result must keep both sides.
    const spreadOnly = await fetchWorldDiscovery(db, { ...i, maxSpread: 0.04 });
    assert.deepEqual(
      spreadOnly.map((r) => r.market_uuid),
      [m.market_uuid],
    );
    assert.equal(Number(spreadOnly[0].best_bid_no), 0.61);
    assert.deepEqual(await fetchWorldDiscovery(db, { ...i, maxSpread: 0 }), []);
    const detail = async () =>
      (await repo.fetchMarketDetails(db, m.market_uuid))[0];
    const byToken = async () =>
      (
        await repo.fetchMarketsByTokenIds(db, {
          tokenIds: [yes],
          includeTop: true,
          venue: "world",
        })
      )[0];
    const event = async () =>
      (await repo.fetchEventDetails(db, m.event_id)).find(
        (row) => row.market_id === m.market_uuid,
      );
    assert.equal(Number((await detail()).best_bid_yes), 0.33);
    assert.equal(Number((await event())?.best_bid_no), 0.61);
    assert.equal(Number((await byToken()).best_ask_yes), 0.37);
    const tick = {
      token_id: yes,
      ts: Date.now(),
      best_bid: 0.29,
      best_ask: 0.38,
    };
    await publishWorldBooks(db, redis, [tick]);
    await publishWorldBooks(db, redis, [{ ...tick, best_bid: 0.3 }]);
    const raw = await db.query(
      "select best_bid from unified_book_top where token_id=$1 and ts=$2",
      [yes, new Date(tick.ts)],
    );
    assert.equal(raw.rowCount, 1);
    assert.equal(Number(raw.rows[0].best_bid), 0.3);
    assert.equal(Number((await detail()).best_bid_yes), 0.3);
    const endTs = Math.floor(Date.now() / 1000);
    for (const period of [1, 60]) {
      const empty = await worldCharts(
        db,
        {
          id: m.market_uuid,
          ticker: m.venue_market_id,
          kind: "market",
          rows: [
            {
              row: {
                market_id: m.market_uuid,
                venue_market_id: m.venue_market_id,
                token_yes: yes,
                token_no: no,
              },
            },
          ],
          startTs: endTs - 7200,
          endTs,
          requestedMinutes: period,
          side: "BOTH",
        },
        async () => null,
      );
      assert.ok("series" in empty);
      assert.notEqual(empty.series.NO?.source, "venue");
    }
    const expire = (token: string) =>
      db.query(
        "update unified_token_top_latest set ts=now()-interval '90 seconds' where venue='world' and token_id=$1",
        [token],
      );
    await expire(yes);
    // A fresh NO midpoint can supply probability, never the YES spread.
    const probability = { ...i, minProb: 0.35, maxProb: 0.35 };
    const noOnly = await fetchWorldDiscovery(db, probability);
    assert.deepEqual(
      noOnly.map((r) => r.market_uuid),
      [m.market_uuid],
    );
    assert.equal(noOnly[0].best_ask_yes, null);
    assert.equal(Number(noOnly[0].best_ask_no), 0.69);
    assert.deepEqual(
      await fetchWorldDiscovery(db, { ...probability, maxSpread: 1 }),
      [],
    );
    await expire(no);
    assert.deepEqual(await fetchWorldDiscovery(db, probability), []);
    assert.equal((await detail()).best_bid_yes, null);
    assert.equal((await event())?.best_bid_no, null);
    assert.equal((await byToken()).best_ask_yes, null);
    const sampler = new WorldDepthSampler(async () => ({
      status: "active",
      yesMint: yes.slice(6),
      noMint: no.slice(6),
      yes: {
        ts: Math.floor(Date.now() / 1000),
        bid: 0.31,
        ask: 0.4,
        askQty: 25,
      },
      no: null,
    }));
    await sampler.refresh(
      [{ ticker: m.market_uuid.slice(6), yes, no, eventId: m.event_id }],
      (key, value, ttl, changes) =>
        publishDepth(redis, key, value, ttl, changes),
      new AbortController().signal,
    );
    for (const token of [yes, no]) {
      const update = JSON.parse(
        (await redis.get("market_update:" + token)) ?? "{}",
      );
      assert.equal(update.liquidity, 10);
      assert.equal(update.market_id, m.market_uuid);
      assert.equal(update.token_id, token);
    }
    await assertApi(cache, url, m.market_uuid, m.event_id);
  },
);

async function assertApi(
  cache: URL,
  url: URL,
  marketId: string,
  eventId: string,
) {
  const { DEFAULT_VENUE_LIFECYCLE_POLICY } = await import("@hunch/shared");
  const { pool } = await import("../db.js");
  const { env } = await import("../env.js");
  assert.equal(env.dbUrl, url.toString());
  assert.equal(env.redisUrl, cache.toString());
  const { buildApp } = await import("../app.js");
  const { clearVenueLifecyclePolicyCache } =
    await import("../services/runtime-policies.js");
  const original = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = async (input) => {
    const request = new URL(String(input));
    assert.equal(request.origin, "https://api.world.xyz");
    calls.push(request.pathname);
    const candle = { open: 0.31, high: 0.44, low: 0.25, close: 0.4 };
    const candlesticks = [
      { ts: 1300, ...candle },
      { ts: 1600, ...candle },
    ];
    return Response.json(
      request.pathname.includes("/event/")
        ? {
            eventTicker: eventId.slice(6),
            markets: [{ ticker: marketId.slice(6), candlesticks }],
          }
        : { candlesticks },
    );
  };
  const app = await buildApp();
  await pool.query(
    `insert into runtime_policies(policy_key,effective_at,payload,created_by)
    values ('venue_lifecycle',clock_timestamp()-interval '2 milliseconds',$1::jsonb,null)`,
    [JSON.stringify(DEFAULT_VENUE_LIFECYCLE_POLICY)],
  );
  clearVenueLifecyclePolicyCache(pool);
  const read = async (path: string) => {
    const res = await app.inject({ method: "GET", url: path });
    assert.equal(res.statusCode, 200, path + " " + res.body.slice(0, 128));
    return res.json();
  };
  try {
    const path =
      "/feed?venue=world&view=markets&sort=trending&limit=10&min_total_volume=0&q=team%201087%20score";
    assert.equal((await read(path)).data.length, 0);
    const series =
      "/candlesticks?format=extended&sides=BOTH&startTs=1000&endTs=1600&periodInterval=5";
    await read("/markets/" + marketId + series);
    assert.equal(calls.length, 0);
    await pool.query(
      `insert into runtime_policies(policy_key,effective_at,payload,created_by)
      values ('venue_lifecycle',clock_timestamp()-interval '1 millisecond',$1::jsonb,null)`,
      [
        JSON.stringify({
          version: 1,
          venues: {
            ...DEFAULT_VENUE_LIFECYCLE_POLICY.venues,
            world: { lifecycle: "read-only", indexerMode: "full" },
          },
        }),
      ],
    );
    clearVenueLifecyclePolicyCache(pool);
    assert.deepEqual((await read("/meta/categories")).catalogVenues, ["world"]);
    const feed = await read(path);
    assert.ok(Date.parse(feed.data[0]?.endTime) > Date.now());
    assert.equal(
      (
        await app.inject({
          method: "GET",
          url: "/feed?venue=world&q=" + "a".repeat(257),
        })
      ).statusCode,
      400,
    );
    const market = feed.data[0]?.markets[0];
    assert.equal(market?.marketId, marketId);
    assert.equal(market.acceptingOrders, false);
    assert.equal(market.volumeTotal, 0.00045);
    assert.equal(market.openInterest, 0.000111);
    assert.equal(market.liquidityDisplay, 10);
    assert.equal(feed.data[0].eventLiquidity, 10);
    assert.ok(market.liquidityAsOf > 0);
    assert.equal((await read(path + "&min_liquidity=9")).data.length, 1);
    assert.equal((await read(path + "&min_liquidity=11")).data.length, 0);
    assert.equal(
      (await read(path.replace("min_total_volume=0", "min_total_volume=1")))
        .data.length,
      0,
    );
    const detail = (await read("/events/" + eventId)).markets.find(
      (m: { marketId: string }) => m.marketId === marketId,
    );
    const single = await read("/markets/" + marketId);
    for (const result of [detail, single]) {
      assert.equal(result.volumeTotal, market.volumeTotal);
      assert.equal(result.openInterest, market.openInterest);
      assert.equal(result.liquidity, 10);
    }
    assert.equal((await read("/markets/" + marketId)).acceptingOrders, false);
    const history = await read(
      "/markets/" + marketId + series.replace("1000", "1010"),
    );
    assert.equal(history.series.YES.candles[0].c, 0.4);
    assert.equal(history.series.NO.candles[0].l, 1 - 0.44);
    const event = await read("/events/" + eventId + series);
    assert.equal(
      event.markets.find(
        (row: { marketId: string }) => row.marketId === marketId,
      )?.series.YES.candles.length,
      2,
    );
    assert.equal(calls.length, 2);
  } finally {
    globalThis.fetch = original;
    await app.close();
  }
}
