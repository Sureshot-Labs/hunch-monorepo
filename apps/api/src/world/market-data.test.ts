import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_VENUE_LIFECYCLE_POLICY,
  parseVenueLifecyclePolicy,
  getVenueLifecycleCapabilities,
} from "@hunch/shared";
import { CASH, worldId } from "./catalog.js";
import { fixtureMarket } from "./fixtures.js";
import { WorldBooks } from "./prices.js";
import {
  bookSchema,
  measureDepth,
  readWorldDepth,
  WorldDepthSampler,
} from "./depth.js";
import { marketMetrics, eventMetrics } from "./metrics.js";
import { worldCharts, readWorldHistory } from "./charts.js";
import { worldRequest } from "./client.js";
import { trendingWindow, catalogHighlights } from "./discovery.js";
import { discoveryQuerySchema } from "../schemas/discovery.js";

const market = fixtureMarket(5),
  { yesMint, noMint } = market.accounts[CASH];
const binding = {
  ticker: market.ticker,
  yes: worldId(yesMint),
  no: worldId(noMint),
};
const now = 1800000000000;
test("World totals use micro-CASH and micro-shares, not the book quantity scale", async () => {
  const raw = {
    volume_total: "4679281651",
    volume_24h: 1989051302,
    open_interest: 4058421977,
    liquidity: 15,
    token_yes: binding.yes,
    token_no: binding.no,
    market_status: "ACTIVE",
  };
  const id = worldId(binding.ticker);
  const book = bookSchema.parse({
    status: "active",
    yesMint,
    noMint,
    yes: {
      ts: now / 1000,
      bid: 0.76871702,
      ask: 0.78372101,
      askQty: 12.762941,
    },
    no: { ts: now / 1000, bid: 0.21626998, ask: 0.23128302, askQty: 43.248246 },
  });
  const measured = measureDepth(binding, book, now);
  assert.ok(measured);
  assert.ok(Math.abs(measured.amount - 20) < 0.02);
  const redis = { get: async () => JSON.stringify([measured]) };
  const depth = await readWorldDepth(redis, now);
  const metrics = marketMetrics("world", id, raw, depth);
  assert.deepEqual(metrics, {
    volumeTotal: 4679.281651,
    volume24h: 1989.051302,
    openInterest: 4058.421977,
    liquidity: measured.amount,
    liquidityAsOf: now,
  });
  assert.equal(
    eventMetrics("world", 5345479408, 0, 9135804694, 0).eventVolume,
    5345.479408,
  );
  assert.equal(
    marketMetrics("world", id, { ...raw, token_yes: "different" }, depth)
      .liquidity,
    0,
  );
  assert.equal(
    marketMetrics("world", id, { ...raw, market_status: "CLOSED" }, depth)
      .liquidity,
    0,
  );
  assert.equal((await readWorldDepth(redis, now + 76000)).size, 0);
  assert.equal(measureDepth(binding, book, now - 1), null);
  assert.equal(measureDepth(binding, { ...book, yesMint: noMint }, now), null);
  assert.equal(
    measureDepth(binding, { ...book, yes: null, no: null }, now),
    null,
  );
  assert.equal(
    measureDepth(binding, { ...book, no: null }, now)?.amount,
    Number((0.78372101 * 12.762941).toFixed(12)),
  );
  for (const venue of ["limitless", "polymarket"]) {
    assert.equal(marketMetrics(venue, id, raw, depth).liquidity, 15);
    assert.equal(marketMetrics(venue, id, raw, depth).volumeTotal, 4679281651);
  }
});
test("World samples books in bounded non-overlapping batches and recovers after a failed read", async () => {
  const reads: string[] = [];
  const sampler = new WorldDepthSampler(async (ticker) => {
    reads.push(ticker);
    if (ticker === "1") throw Error("unavailable");
    return {
      yesMint,
      noMint,
      status: "active",
      yes: {
        ts: Math.floor(Date.now() / 1000),
        bid: null,
        ask: 0.25,
        askQty: 4,
      },
      no: null,
    };
  });
  const rows = ["1", "2", "3"].map((ticker) => ({ ...binding, ticker }));
  const signal = new AbortController().signal;
  let raw = "";
  const run = () =>
    sampler.refresh(
      rows,
      async (_key, value) => {
        raw = value;
      },
      signal,
    );
  await Promise.all([run(), run()]);
  assert.deepEqual(reads, ["1", "2"]);
  await run();
  assert.deepEqual(reads, ["1", "2", "3"]);
  assert.equal((await readWorldDepth({ get: async () => raw })).size, 2);
});
const frame = {
  market_ticker: market.ticker,
  type: "ticker",
  channel: "world_prices",
  timestamp: now / 1000,
  slot: 45,
  yes_bid: "0.30000000",
  yes_ask: "0.42000000",
  no_bid: "0.57000000",
  no_ask: null,
};

test("mixed trending pages preserve both orders and fill sparse tails without duplicates", () => {
  for (const n of [0, 1, 2, 5, 27, 105]) {
    const regular = Array.from({ length: n }, (_, i) => "trade:" + i);
    for (const count of [0, 1, 3, catalogHighlights]) {
      const picks = Array.from({ length: count }, (_, i) => "world:" + i);
      const expected = regular.slice();
      picks.forEach((v, i) => expected.splice(2 + i * 5, 0, v));
      for (const size of [1, 3, 5, 7, 10, 50]) {
        const actual: string[] = [];
        for (let cursor = 0; cursor < expected.length + size; cursor += size) {
          const page = trendingWindow(cursor, size, catalogHighlights);
          const result = page.merge(
            regular.slice(page.offset, page.offset + page.limit),
            picks,
          );
          assert.deepEqual(result, expected.slice(cursor, cursor + size));
          actual.push(...result);
        }
        assert.deepEqual(actual, expected);
      }
    }
  }
});

test("only explicit full read-only permits catalog discovery; no execution or signals", () => {
  for (const indexerMode of ["off", "maintenance", "full"]) {
    const policy = parseVenueLifecyclePolicy({
      version: 1,
      venues: {
        ...DEFAULT_VENUE_LIFECYCLE_POLICY.venues,
        world: { lifecycle: "read-only", indexerMode },
      },
    });
    assert.ok(policy);
    assert.deepEqual(
      Object.entries(getVenueLifecycleCapabilities(policy, "world") ?? {})
        .filter(([, v]) => v)
        .map(([k]) => k),
      indexerMode === "full" ? ["discovery"] : [],
    );
  }
  assert.ok(
    discoveryQuerySchema.safeParse({ venues: "world,polymarket" }).success,
  );
  assert.ok(!discoveryQuerySchema.safeParse({ venues: "other" }).success);
});

test("independent outcomes; partial book, crossed/invalid frames, stale slots and repair race", () => {
  const books = new WorldBooks();
  assert.equal(books.ingest(frame, now), false);
  books.select([binding]);
  assert.ok(books.snapshot(market, now + 111));
  assert.ok(books.ingest(frame, now));
  for (const patch of [
    { slot: 44 },
    { timestamp: now / 1000 - 1 },
    { timestamp: now / 1000 + 6 },
    { yes_bid: "1.1" },
    { yes_bid: "0.6" },
    { yes_ask: undefined },
    { market_ticker: "elsewhere" },
    { channel: "live" },
  ]) {
    assert.equal(books.ingest({ ...frame, ...patch }, now), false);
  }
  assert.equal(books.snapshot(market, now - 1), false);
  assert.equal(
    books.snapshot({ ...fixtureMarket(4), ticker: market.ticker }, now + 1000),
    false,
  );
  assert.deepEqual(books.drain(), [
    { token_id: binding.yes, best_bid: 0.3, best_ask: 0.42, ts: now },
    { token_id: binding.no, best_bid: 0.57, best_ask: null, ts: now },
  ]);
  assert.deepEqual(books.select([]).cleared, [binding.yes, binding.no]);
  books.select([binding]);
  books.seed(binding, now);
  assert.ok(!books.ingest({ ...frame, timestamp: frame.timestamp - 1 }, now));
  assert.ok(
    books.ingest({ ...frame, timestamp: frame.timestamp + 1 }, now + 1000),
  );
});

test("burst coalesces into one paired write, including empty updates", () => {
  const books = new WorldBooks();
  books.select([binding]);
  const start = performance.now();
  for (let i = 0; i < 50000; i++) books.ingest({ ...frame, slot: i }, now);
  assert.ok(
    books.ingest(
      { ...frame, slot: 50000, yes_bid: null, yes_ask: null, no_bid: null },
      now,
    ),
  );
  const result = books.drain();
  console.log("50k ticks ms", Math.round(performance.now() - start));
  assert.equal(result.length, 2);
  assert.ok(result.every((t) => t.best_bid === null && t.best_ask === null));
  assert.equal(books.drain().length, 0);
});

const chart = {
  kind: "market" as const,
  id: "world:M",
  ticker: "M",
  startTs: 1000,
  endTs: 4600,
  requestedMinutes: 30,
  side: "BOTH",
  rows: [
    {
      row: {
        market_id: "world:M",
        venue_market_id: "M",
        token_yes: binding.yes,
        token_no: binding.no,
      },
    },
  ],
};
test("closed interval, inclusive endpoint, duplicate timestamps, NO extrema, request coalescing", async () => {
  let reads = 0;
  const loader = async () => {
    reads++;
    return new Map([
      [
        "M",
        [1900, 2800, 3700, 4600, 4600].map((t, index) => ({
          t,
          o: 0.4,
          c: 0.5,
          h: 0.5 + index / 10,
          l: 0.25,
        })),
      ],
    ]);
  };
  const db = {
    query: () => {
      throw new Error("unexpected fallback");
    },
  };
  const results = await Promise.all(
    Array.from({ length: 20 }, () => worldCharts(db, chart, loader)),
  );
  assert.equal(reads, 1);
  const a = results[0];
  assert.ok("series" in a);
  assert.deepEqual(
    a.series.YES?.candles.map((c) => c.t),
    [2800, 4600],
  );
  assert.equal(a.series.NO?.candles[0].h, 0.75);
  assert.equal(a.series.YES?.candles[1].h, 0.9);
  assert.equal(a.series.NO?.derived, true);
  assert.equal(a.interval.baseMinutes, 15);
});

test("World event cap only: fetch ranked market histories once, keep successful siblings", async () => {
  const calls: string[] = [];
  const input = {
    ...chart,
    kind: "event" as const,
    ticker: "E",
    rows: ["A", "B", "A", "C"].map((ticker) => ({
      row: {
        market_id: "world:" + ticker,
        venue_market_id: ticker,
        token_yes: null,
        token_no: null,
      },
    })),
  };
  const request = worldRequest("fixture", async (url) => {
    const path = new URL(String(url)).pathname;
    calls.push(path);
    if (path.includes("/event/"))
      return Response.json(
        { msg: "event has 32 markets (cap is 25); fetch per-market instead" },
        { status: 400 },
      );
    if (path.includes("/B/")) return new Response(null, { status: 429 });
    return Response.json({
      ...(path.includes("/C/") ? { ticker: "A" } : {}),
      candlesticks: [{ ts: 1900, open: 0.35, close: 0.4, high: 0.4, low: 0.3 }],
    });
  });
  const result = await readWorldHistory(input, 15, request);
  assert.deepEqual(calls, [
    "/api/v1/event/E/candlesticks",
    "/api/v1/market/A/candlesticks",
    "/api/v1/market/B/candlesticks",
    "/api/v1/market/C/candlesticks",
  ]);
  assert.deepEqual([...result.keys()], ["A"]);
  assert.equal(result.get("A")?.[0]?.c, 0.4);
  const response = await worldCharts(
    {
      query: () => {
        throw new Error("unexpected DB request");
      },
    },
    { ...input, requestedMinutes: 15 },
    async () => result,
  );
  assert.ok("markets" in response);
  assert.equal(response.fallbackReason, "upstream_error");
  assert.equal(response.markets[0]?.series.YES?.source, "venue");
  for (const index of [1, 3]) {
    assert.equal(
      response.markets[index]?.series.YES?.fallbackReason,
      "upstream_error",
    );
    assert.equal(response.markets[index]?.series.YES?.candles.length, 0);
  }
  for (const status of [400, 401, 429, 503]) {
    let count = 0;
    await assert.rejects(
      readWorldHistory(
        input,
        15,
        worldRequest("fixture", async () => {
          count++;
          return Response.json({ msg: "Other failure" }, { status });
        }),
      ),
      /World metadata HTTP/,
    );
    assert.equal(count, 1);
  }
});
