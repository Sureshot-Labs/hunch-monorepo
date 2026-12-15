import test from "node:test";
import assert from "node:assert/strict";
import { upsertUnifiedEvents, upsertUnifiedMarkets } from "@hunch/db";
import { fixtureEvent, fixtureMarket, fixtureTime } from "./fixtures.js";
import { CASH, mapEvent, mapMarket, worldId } from "./catalog.js";
import type { WorldReader } from "./client.js";
import {
  catalogPool,
  syncWorld,
  repairPageSql,
  marketVersionsSql,
  eventVersionsSql,
  rollupSql,
} from "./sync.js";
import { worldCatalogHealth } from "./health.js";
import {
  buildOrderableMarketSql,
  buildStrictIndexedMarketSql,
} from "../lib/market-availability.js";

const connection = process.env.WORLD_TEST_DATABASE_URL;
test("isolated PG16: mixed venues, repository reads, replay, interrupted sync and repair", async (t) => {
  assert.ok(
    connection,
    "Provide an empty, migrated world_unified_fixture database",
  );
  const url = new URL(connection);
  assert.equal(url.hostname, "127.0.0.1");
  assert.match(url.pathname, /^\/world_unified_fixture[0-9]*$/);
  assert.equal(url.search, "");
  const db = catalogPool(connection);
  t.after(() => db.end());
  const info = (
    await db.query(
      "select current_database() as db_name, exists(select 1 from unified_markets) as populated",
    )
  ).rows[0];
  assert.equal(info.db_name, url.pathname.slice(1));
  assert.equal(info.populated, false, "Use a fresh disposable database");
  Object.assign(process.env, {
    HUNCH_RUNTIME_SECRETS_LOADED: "1",
    DATABASE_URL: connection,
    JWT_SECRET: "local-test-only",
    PRIVY_APP_ID: "fixture",
    PRIVY_APP_SECRET: "fixture",
  });
  const repo = await import("../repos/unified-read.js");
  const { feedQuerySchema } = await import("../schemas/feed.js");
  assert.deepEqual(feedQuerySchema.parse({ venue: "world,limitless" }).venue, [
    "limitless",
    "world",
  ]);
  const { mapMarketsByTokenRows } =
    await import("../services/markets-by-token-response.js");
  const events = Array.from({ length: 605 }, (_, i) => fixtureEvent(i));
  const markets = Array.from({ length: 2318 }, (_, i) =>
    fixtureMarket(i, i % 605),
  );
  for (const row of markets.slice(1350)) row.status = "inactive";
  const first = markets[0];
  const event = mapEvent(events[0]);
  const m = mapMarket(first);
  for (const venue of ["kalshi", "polymarket", "limitless"]) {
    const sameTicker = venue === "kalshi";
    const venueId = sameTicker ? first.ticker : venue + "-example";
    const eventId = sameTicker ? events[0].ticker : venue + "-event";
    const eid = venue + ":" + eventId;
    await upsertUnifiedEvents(db, [
      { ...event, id: eid, venue, venue_event_id: eventId },
    ]);
    await upsertUnifiedMarkets(db, [
      {
        ...m,
        venue,
        venue_market_id: venueId,
        id: venue + ":" + venueId,
        event_id: eid,
        token_yes: sameTicker
          ? "sol:" + first.accounts[CASH].yesMint
          : venue === "limitless"
            ? "limitless:12"
            : undefined,
        token_no: sameTicker
          ? "sol:" + first.accounts[CASH].noMint
          : venue === "limitless"
            ? "limitless:13"
            : undefined,
        clob_token_ids:
          venue === "polymarket" ? '["11111","22222"]' : undefined,
      },
    ]);
  }
  const bytes = async () =>
    Number(
      (
        await db.query(`
    select sum(pg_total_relation_size(oid)) as footprint from pg_class
    where relnamespace='public'::regnamespace and relname in ('unified_markets','unified_events','unified_tokens','unified_market_tokens','venue_catalog_progress')`)
      ).rows[0].footprint,
    );
  const base = await bytes();
  const start = (n: number) => new Date((fixtureTime + n) * 1000);
  const reader: WorldReader = {
    async events(filter) {
      return {
        rows: "status" in filter && filter.status === "active" ? events : [],
      };
    },
    async markets(filter) {
      return {
        rows:
          "status" in filter && filter.status === "active"
            ? [...markets, first]
            : [],
      };
    },
    async repair() {
      return [];
    },
  };
  const time = Date.now();
  await assert.rejects(
    syncWorld(
      db,
      {
        ...reader,
        async markets() {
          throw Error("initial outage");
        },
      },
      "full",
      start(-500),
    ),
    /initial outage/,
  );
  assert.equal(await worldCatalogHealth(db), null);
  // Lose the lock during an upstream request. The now-stale writer must
  // neither write through another connection nor advance the checkpoint.
  let disconnect: (() => Promise<void>) | undefined;
  db.once("acquire", (client) => {
    disconnect = async () => {
      client.emit("error", new Error("test transport disconnected"));
      await client.end();
    };
  });
  await assert.rejects(
    syncWorld(
      db,
      {
        ...reader,
        async events() {
          assert.ok(disconnect);
          await disconnect();
          return { rows: events };
        },
      },
      "full",
      start(-200),
    ),
    /lease lost/,
  );
  for (const other of [fixtureMarket(1, 0), fixtureMarket(0, 1)]) {
    await assert.rejects(
      syncWorld(
        db,
        {
          ...reader,
          async markets(filter) {
            return {
              rows: [
                "since" in filter ? { ...other, ticker: first.ticker } : first,
              ],
            };
          },
        },
        "full",
        start(-100),
      ),
      /Conflicting World market identity/,
    );
  }
  assert.equal(await worldCatalogHealth(db), null);
  const actualMarkets = reader.markets;
  reader.markets = async (filter) => {
    if ("since" in filter) assert.equal(filter.since, fixtureTime - 560);
    return actualMarkets(filter);
  };
  const initial = await syncWorld(db, reader, "full", start(0));
  reader.markets = actualMarkets;
  const footprint = (await bytes()) - base;
  assert.equal(initial.marketsChanged, 2318);
  assert.equal(initial.eventsChanged, 605);
  const replayTime = Date.now();
  const replay = await syncWorld(db, reader, "full", start(3601));
  console.log({
    footprint,
    initialMs: replayTime - time,
    replayMs: Date.now() - replayTime,
    initial,
    replay,
  });
  assert.equal(replay.marketsChanged, 0);
  assert.equal(replay.eventsChanged, 0);
  for (const relation of ["unified_tokens", "unified_market_tokens"]) {
    assert.equal(
      (
        await db.query(
          "select count(*)::int as n from " + relation + " where venue='world'",
        )
      ).rows[0].n,
      4636,
    );
  }
  assert.deepEqual(
    (await repo.fetchEventDetails(db, events[0].ticker)).map(
      (r) => r.market_venue,
    ),
    ["kalshi"],
  );
  assert.deepEqual(
    (await repo.fetchMarketDetails(db, first.ticker)).map((r) => r.venue),
    ["kalshi"],
  );
  assert.equal((await repo.fetchEventDetails(db, event.id)).length, 4);
  assert.equal(
    (await repo.fetchMarketDetails(db, m.id))[0].token_yes,
    m.token_yes,
  );
  const { findTradeMarketByRef } =
    await import("../services/api-trading-market-repo.js");
  assert.equal((await findTradeMarketByRef(db, first.ticker))?.venue, "kalshi");
  assert.equal(await findTradeMarketByRef(db, m.id), null);
  assert.ok(m.token_yes && m.token_no);
  assert.equal(await findTradeMarketByRef(db, m.token_yes), null);
  const tokenIds = [
    m.token_yes,
    m.token_no,
    "sol:" + first.accounts[CASH].yesMint,
    "limitless:12",
    "11111",
  ];
  const response = mapMarketsByTokenRows(
    await repo.fetchMarketsByTokenIds(db, { tokenIds }),
  );
  assert.deepEqual(
    response.map((r) => [r.market.venue, r.side]),
    [
      ["world", "YES"],
      ["world", "NO"],
      ["kalshi", "YES"],
      ["limitless", "YES"],
      ["polymarket", "YES"],
    ],
  );
  assert.equal(response[0].market.acceptingOrders, false);
  const { lookupSql, queryArgs } =
    await import("../services/editorial-search.js");
  const editorial = await db.query(lookupSql, [
    ...queryArgs("team", start(0).toISOString(), [], false),
  ]);
  assert.ok(editorial.rows.length > 0);
  assert.ok(editorial.rows.every((row) => row.venue !== "world"));
  const { editorMarkets, readCuratedMarket } =
    await import("../services/curated-feed.js");
  assert.deepEqual(await editorMarkets(db, [m.id]), []);
  await assert.rejects(readCuratedMarket(db, m.id), /curated_market_not_found/);
  const { watchlistMarketSql, fetchWatchlistPage } =
    await import("../repos/watchlist-repo.js");
  assert.equal((await db.query(watchlistMarketSql, [m.id])).rowCount, 0);
  assert.equal(
    (await db.query(watchlistMarketSql, ["kalshi:" + first.ticker])).rowCount,
    1,
  );
  assert.equal(
    (
      await fetchWatchlistPage(db, {
        userId: "00000000-0000-4000-8000-000000000001",
        limit: 10,
        offset: 0,
        includeInactive: true,
      })
    ).total,
    0,
  );
  assert.equal(
    (
      await repo.fetchMarketsByTokenIds(db, {
        tokenIds,
        venue: "world",
        includeTop: false,
      })
    ).length,
    2,
  );
  const args = { marketAlias: "m", eventAlias: "e", nowParam: "$1" };
  const orderable = await db.query(
    `select m.venue, ${buildOrderableMarketSql(args)} as can_trade,
    ${buildStrictIndexedMarketSql(args)} as strict_book from unified_markets m
    join unified_events e on e.id=m.event_id left join polymarket_markets pm on pm.id=m.venue_market_id and m.venue='polymarket'
    where m.id=any($2::text[])`,
    [start(0), [m.id, "limitless:limitless-example"]],
  );
  assert.deepEqual(
    orderable.rows.find((r) => r.venue === "world"),
    { venue: "world", can_trade: false, strict_book: false },
  );
  assert.equal(
    orderable.rows.find((r) => r.venue === "limitless").strict_book,
    true,
  );
  const health = await worldCatalogHealth(db);
  await assert.rejects(
    syncWorld(
      db,
      {
        ...reader,
        async markets() {
          return { rows: [fixtureMarket(43000)] };
        },
      },
      "full",
      start(3605),
      async () => {
        throw Error("World mode changed");
      },
    ),
    /mode changed/,
  );
  assert.equal(
    (await repo.fetchMarketDetails(db, worldId(fixtureMarket(43000).ticker)))
      .length,
    0,
  );
  await assert.rejects(
    syncWorld(
      db,
      {
        ...reader,
        async markets() {
          throw new Error("offline");
        },
      },
      "full",
      start(3610),
    ),
    /offline/,
  );
  assert.equal(
    (await worldCatalogHealth(db))?.lastSuccess.getTime(),
    health?.lastSuccess.getTime(),
  );
  const change = {
    ...first,
    status: "finalized" as const,
    result: "yes",
    updatedAt: fixtureTime + 3620,
  };
  const onlyRepair: WorldReader = {
    async events() {
      throw Error("unexpected discovery");
    },
    async markets() {
      throw Error("unexpected discovery");
    },
    async repair(addresses) {
      return addresses.includes(first.accounts[CASH].yesMint)
        ? [change, fixtureMarket(9999)]
        : [];
    },
  };
  // Advance the existing keyset boundary; no loop over all pages per sync.
  for (let n = 0; n < 12; n++)
    await syncWorld(db, onlyRepair, "maintenance", start(3620 + n));
  const read = async () => (await repo.fetchMarketDetails(db, m.id))[0];
  assert.equal((await read()).resolved_outcome, "YES");
  assert.equal(
    (await repo.fetchMarketDetails(db, worldId(fixtureMarket(9999).ticker)))
      .length,
    0,
  );
  await syncWorld(
    db,
    {
      ...reader,
      async markets(filter) {
        assert.ok("since" in filter && filter.since === fixtureTime + 3541);
        return {
          rows: [
            { ...change, result: "no", updatedAt: change.updatedAt + 25 },
            first,
          ],
        };
      },
    },
    "full",
    start(3650),
  );
  assert.equal((await read()).resolved_outcome, "NO");
  await syncWorld(
    db,
    {
      ...reader,
      async markets() {
        return { rows: [first] };
      },
    },
    "full",
    start(3670),
  );
  assert.equal((await read()).resolved_outcome, "NO");
  const changed = fixtureMarket(1, 1);
  const lateParent = fixtureEvent(91000);
  const lateChild = fixtureMarket(91000);
  const interrupted = await syncWorld(
    db,
    {
      ...reader,
      async events() {
        return { rows: [lateParent] };
      },
      async repair() {
        throw Error("optional repair failed");
      },
      async markets() {
        return {
          rows: [{ ...changed, updatedAt: fixtureTime + 3680, title: "fresh" }],
          next: 12800,
        };
      },
    },
    "full",
    start(3680),
  );
  assert.equal(interrupted.repairErrors, 1);
  assert.equal(interrupted.marketsChanged, 1);
  assert.equal(interrupted.unfinishedWalks, 1);
  const resumed = await syncWorld(
    db,
    {
      ...reader,
      async events() {
        throw Error("already completed");
      },
      async markets(filter) {
        assert.equal(filter.cursor, 12800);
        return { rows: [{ ...lateChild, status: "finalized", result: "yes" }] };
      },
    },
    "full",
    start(3690),
  );
  assert.equal(resumed.unfinishedWalks, 0);
  assert.equal(resumed.missingParents, 0);
  const lateDetails = await repo.fetchEventDetails(
    db,
    worldId(lateParent.ticker),
  );
  assert.equal(lateDetails[0]?.event_title, lateParent.title);
  assert.equal(lateDetails[0]?.market_status, "SETTLED");
  await db.query("analyze unified_markets");
  await db.query("analyze unified_events");
  const client = await db.connect();
  try {
    await client.query("set plan_cache_mode=force_generic_plan");
    for (const [name, sql, params] of [
      ["first", repairPageSql, [""]],
      ["resume", repairPageSql, [markets[1600].ticker]],
      ["tail", repairPageSql, ["Z"]],
      ["market", marketVersionsSql, [[m.id]]],
      ["event", eventVersionsSql, [[event.id]]],
      ["siblings", rollupSql, [[event.id]]],
    ] as const) {
      await client.query("begin");
      await client.query("prepare fixture_" + name + " as " + sql);
      const value =
        typeof params[0] === "string"
          ? "'" + params[0] + "'"
          : "array['" + params[0][0] + "']";
      const plan = (
        await client.query(
          "explain (analyze,buffers,format json) execute fixture_" +
            name +
            "(" +
            value +
            ")",
        )
      ).rows[0]["QUERY PLAN"][0];
      console.log(
        name,
        plan["Execution Time"],
        plan.Plan["Shared Hit Blocks"],
        plan.Plan["Actual Rows"],
        Array.from(
          JSON.stringify(plan.Plan).matchAll(/"Index Name":"([^"]+)"/g),
          (v) => v[1],
        ),
      );
      await client.query("rollback");
    }
  } finally {
    client.release(true);
  }
});
