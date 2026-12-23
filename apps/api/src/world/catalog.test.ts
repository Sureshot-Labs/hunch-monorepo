import assert from "node:assert/strict";
import test from "node:test";
import {
  venueHasLifecycleCapability,
  catalogTokenVenue,
  DEFAULT_VENUE_LIFECYCLE_POLICY,
  parseVenueLifecyclePolicy,
  venueLifecycleSnapshot,
  getVenueLifecycleCapabilities,
} from "@hunch/shared";
import { inferPriceRefreshVenue } from "@hunch/infra";
import { computeAcceptingOrders } from "../lib/market-availability.js";
import { CASH, mapMarket, marketSchema, worldId } from "./catalog.js";
import { worldClient } from "./client.js";
import { fixtureEvent, fixtureMarket } from "./fixtures.js";
import { eventSchema, mapEvent } from "./catalog.js";
import { normalizeRedemptionStatus } from "../services/redemption-status.js";

test("World preserves provider rule text without synthesizing absent descriptions", () => {
  const row = fixtureMarket(1);
  const market = marketSchema.parse({
    ...row,
    yesBid: "0.35",
    noAsk: "0.65",
    noBid: null,
    yesAsk: null,
    rulesPrimary: " Main ",
    rulesSecondary: "Details",
    subtitle: "Main",
  });
  assert.equal(mapMarket(market).description, "Main\n\nDetails");
  assert.equal(mapMarket({ ...row, subtitle: null }).description, undefined);
  assert.equal(
    mapEvent({ ...fixtureEvent(1), description: "Event", subtitle: " " })
      .description,
    "Event",
  );
});

test("World renders typed rule dictionaries and names the official settlement sources", () => {
  const parsed = marketSchema.parse({
    ...fixtureMarket(1),
    yesBid: null,
    noBid: null,
    yesAsk: null,
    noAsk: null,
    subtitle: "",
    rulesPrimary: {
      template: "Resolves Yes if {candidate} wins {event}.",
      tokens: {
        candidate: { type: "string", value: "Liverpool" },
        event: { type: "string", value: "Hull City vs Liverpool" },
      },
    },
    rulesSecondary: {
      template: "At {closeTime}.",
      tokens: { closeTime: { type: "timestamp", value: 1798750800 } },
    },
  });
  assert.equal(
    mapMarket(parsed).description,
    "Resolves Yes if Liverpool wins Hull City vs Liverpool.\n\nAt 2026-12-31 21:00:00 UTC.",
  );
  const event = eventSchema.parse({
    ...fixtureEvent(1),
    subtitle: "",
    settlementSources: [
      { name: "Chainlink", url: "https://chain.link/" },
      { name: "NHL" },
      { name: "NHL" },
    ],
  });
  assert.equal(
    mapEvent(event).description,
    "Settlement sources: Chainlink, NHL",
  );
  for (const token of [
    null,
    { type: "timestamp", value: -1 },
    { type: "unknown", value: "x" },
  ]) {
    const book = marketSchema.parse({
      ...fixtureMarket(1),
      yesBid: null,
      noBid: null,
      yesAsk: null,
      noAsk: null,
      rulesPrimary: { template: "If {team} wins.", tokens: { team: token } },
    });
    assert.equal(book.rulesPrimary, undefined);
  }
});

test("legacy policy survives missing World; catalog cannot enable execution", () => {
  const { world, ...venues } = DEFAULT_VENUE_LIFECYCLE_POLICY.venues;
  const legacy = {
    version: 1,
    venues: {
      ...venues,
      limitless: { lifecycle: "exit-only", indexerMode: "maintenance" },
    },
  };
  const policy = parseVenueLifecyclePolicy(legacy);
  assert.ok(policy);
  assert.deepEqual(venueLifecycleSnapshot(policy), legacy);
  const enabled = parseVenueLifecyclePolicy({
    ...legacy,
    venues: {
      ...legacy.venues,
      world: { lifecycle: "read-only", indexerMode: "full" },
    },
  });
  assert.ok(enabled);
  assert.deepEqual(venueLifecycleSnapshot(enabled), enabled);
  assert.deepEqual(policy?.venues.world, world);
  assert.equal(policy?.venues.limitless.lifecycle, "exit-only");
  for (const lifecycle of ["active", "exit-only"]) {
    const trading = parseVenueLifecyclePolicy({
      version: 1,
      venues: { ...venues, world: { lifecycle, indexerMode: "full" } },
    });
    assert.ok(trading);
    assert.equal(
      venueHasLifecycleCapability(trading, "world", "increaseExposure"),
      lifecycle === "active",
    );
    assert.equal(
      venueHasLifecycleCapability(trading, "world", "automation"),
      false,
    );
    assert.equal(
      venueHasLifecycleCapability(trading, "world", "signalDelivery"),
      false,
    );
  }
  const full = parseVenueLifecyclePolicy({
    version: 1,
    venues: { ...venues, world: { ...world, indexerMode: "full" } },
  });
  assert.ok(full);
  assert.ok(
    Object.values(getVenueLifecycleCapabilities(full, "world") ?? {}).every(
      (v) => !v,
    ),
  );
  assert.equal(
    computeAcceptingOrders({
      venue: "world",
      status: "ACTIVE",
      pmAcceptingOrders: true,
    }),
    false,
  );
  assert.equal(
    computeAcceptingOrders({ venue: "limitless", status: "ACTIVE" }),
    true,
  );
});

test("case-sensitive Solana outcome mints do not enter DFlow or Polymarket queues", () => {
  const market = fixtureMarket(1);
  const mint = market.accounts[CASH].yesMint;
  assert.equal(mapMarket(market).token_yes, "world:" + mint);
  assert.equal(catalogTokenVenue(worldId(mint)), "world");
  assert.equal(inferPriceRefreshVenue(worldId(mint)), null);
  assert.equal(inferPriceRefreshVenue("sol:" + mint), "dflow");
  assert.equal(inferPriceRefreshVenue("limitless:2"), "limitless");
  assert.equal(inferPriceRefreshVenue("123"), "polymarket");
  assert.equal(catalogTokenVenue("sol:" + mint), "kalshi");
});

test("dispute, inactive, empty result and 0,1,10000 bps scalars", () => {
  assert.equal(
    normalizeRedemptionStatus({
      venue: "world",
      marketStatus: "SETTLED",
      resolvedOutcome: "YES",
      outcomeSide: "YES",
      rawStatus: "redeemable",
    }).status,
    "resolved_not_redeemable",
  );
  const row = fixtureMarket(1);
  assert.equal(mapMarket({ ...row, status: "inactive" }).best_bid, undefined);
  assert.equal(mapMarket({ ...row, status: "inactive" }).status, "ACTIVE");
  assert.equal(
    mapMarket({ ...row, status: "determined", result: "yes" }).resolved_outcome,
    undefined,
  );
  assert.equal(mapMarket({ ...row, status: "finalized" }).status, "CLOSED");
  for (const scalar of [0, 1, 3300, 10000]) {
    row.accounts[CASH].scalarOutcomePct = scalar;
    const market = mapMarket({
      ...row,
      status: "finalized",
      result: scalar === 1 ? "scalar" : "",
    });
    assert.equal(market.status, "SETTLED");
    assert.equal(market.resolved_outcome_pct, scalar);
  }
  assert.equal(
    mapMarket({ ...row, status: "finalized", result: "no" }).resolved_outcome,
    "NO",
  );
});

test("request shape, cursor, inclusive seconds, repair by raw mint", async () => {
  const calls: string[] = [];
  const raw = {
    ...fixtureMarket(0),
    yesBid: "0.33",
    yesAsk: null,
    noAsk: "0.67",
    noBid: null,
  };
  const reader = worldClient("fixture", async (input, params) => {
    const url = new URL(String(input));
    calls.push(url.pathname);
    assert.equal(url.origin, "https://api.world.xyz");
    assert.equal(params?.redirect, "error");
    if (url.pathname.endsWith("/events")) {
      assert.equal(url.searchParams.get("kind"), "all");
      return Response.json({ events: [] });
    }
    if (params?.method === "POST") {
      assert.equal(url.pathname, "/api/v1/filter_outcome_mints");
      assert.deepEqual(JSON.parse(String(params.body)), {
        addresses: [raw.accounts[CASH].yesMint],
      });
    } else {
      assert.equal(url.searchParams.get("updatedSince"), "123");
      assert.equal(url.searchParams.get("sortBy"), "updatedAt");
      if (!url.searchParams.has("cursor"))
        return Response.json({ markets: [raw], cursor: 200 });
      assert.equal(url.searchParams.get("cursor"), "200");
    }
    return Response.json({ markets: [raw], cursor: null });
  });
  await reader.events({ status: "active" });
  const data = await reader.markets({ since: 123 });
  assert.equal(data.rows.length, 2);
  assert.equal(data.rows[0].yesBid, 0.33);
  assert.equal(mapMarket(data.rows[0]).best_ask, undefined);
  await reader.repair([raw.accounts[CASH].yesMint]);
  assert.equal(calls.length, 4);
  assert.equal(marketSchema.safeParse({ ...raw, accounts: {} }).success, false);
});

test("cursor loop, malformed response or upstream failure cannot mean empty", async () => {
  for (const response of [
    () => Response.json({ events: [], cursor: 1 }),
    () => Response.json({}),
    () => new Response("hidden", { status: 429 }),
  ]) {
    const client = worldClient("fixture", async () => response());
    await assert.rejects(client.events({ since: 123 }), /World/);
  }
});

test("a dense second and large snapshots resume at the returned cursor", async () => {
  const reader = worldClient("fixture", async (input) => {
    const url = new URL(String(input));
    const after = Number(url.searchParams.get("cursor"));
    return Response.json({
      events: [{ ticker: "EV" + after, title: "test", updatedAt: 55 }],
      cursor: after < 12800 ? after + 200 : null,
    });
  });
  for (const filter of [{ since: 10 }, { status: "active" as const }]) {
    const first = await reader.events(filter);
    assert.equal(first.next, 12800);
    const last = await reader.events({ ...filter, cursor: first.next });
    assert.equal(last.rows[0].ticker, "EV12800");
    assert.equal(last.next, undefined);
  }
});
