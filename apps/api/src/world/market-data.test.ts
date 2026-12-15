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
import { worldCharts } from "./charts.js";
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
