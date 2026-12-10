// @requires-db
import assert from "node:assert/strict";
import { env } from "./env.js";
import { createIntegrationTestPool } from "./test-database-target.js";
import { checkHeldKalshiMarkets } from "./market-active-status-repair.js";
import {
  filterIndexedTokens,
  priceRefreshAllowed,
} from "./lib/kalshi-indexing.js";
import { venueLifecycleAllowsTradingAction } from "./services/venue-lifecycle.js";
const db = await createIntegrationTestPool({
  max: 1,
  options: "-c statement_timeout=15000",
});
const original = globalThis.fetch;
try {
  // One disposable session. Shadow all tables touched by the production updater.
  for (const name of [
    "positions",
    "unified_markets",
    "unified_tokens",
    "unified_events",
    "polymarket_markets",
    "runtime_policies",
  ]) {
    await db.query(
      "create temp table " +
        name +
        " (like public." +
        name +
        " including defaults)",
    );
  }
  for (const action of ["SELL", "CANCEL", "REDEEM", "BUY"] as const)
    assert.equal(
      await venueLifecycleAllowsTradingAction(db, "kalshi", action),
      action !== "BUY",
    );
  assert.equal(await priceRefreshAllowed(db, "dflow"), false);
  assert.deepEqual(
    await filterIndexedTokens(db, ["sol:old", "1", "limitless:b"]),
    ["1", "limitless:b"],
  );
  assert.deepEqual(await filterIndexedTokens(db, ["old"], "dflow"), []);
  await db.query(
    `insert into unified_events(id,venue,venue_event_id,title,status) values ('kalshi:E','kalshi','E','Test','ACTIVE')`,
  );
  for (const ticker of [
    "OPEN",
    "FINAL",
    "PENDING",
    "GONE",
    "EMPTY",
    "FOLLOWED",
    "DONE",
    "CLOSED",
    "UNRESOLVED",
  ]) {
    await db.query(
      "insert into unified_markets(id,venue,venue_market_id,event_id,title,status,market_type) values ('kalshi:'||$1,'kalshi',$1,'kalshi:E',$1,$2,'binary')",
      [
        ticker,
        ticker === "DONE" || ticker === "UNRESOLVED"
          ? "SETTLED"
          : ticker === "CLOSED"
            ? "CLOSED"
            : "ACTIVE",
      ],
    );
    await db.query(
      "insert into unified_tokens(token_id,venue,market_id,side) values ('sol:'||$1,'kalshi','kalshi:'||$1,'YES')",
      [ticker],
    );
    await db.query(
      "insert into positions(user_id,venue,token_id,side,size,position_scope) values (gen_random_uuid(),'kalshi','sol:'||$1,'LONG',$2,$3)",
      [
        ticker,
        ticker === "EMPTY" ? 0 : 1,
        ticker === "FOLLOWED" ? "followed" : "own",
      ],
    );
  }
  await db.query(
    "insert into positions(user_id,venue,token_id,side,size,position_scope) values (gen_random_uuid(),'kalshi','sol:OPEN','LONG',1,'own')",
  );
  await db.query(
    "update unified_markets set market_ledger='ledger', resolved_outcome=case when venue_market_id='DONE' then 'YES' end, redemption_status=case when venue_market_id='DONE' then 'open' end",
  );
  let nativeState = "denied";
  const calls: string[][] = [];
  globalThis.fetch = async (url, init) => {
    const path = new URL(String(url));
    if (path.pathname.endsWith("/markets/batch")) {
      assert.equal(init?.method, "POST");
      const { tickers } = JSON.parse(String(init.body)) as {
        tickers: string[];
      };
      calls.push(["dflow", ...tickers]);
      if (nativeState === "denied") return new Response(null, { status: 403 });
      return Response.json({
        markets: tickers.map((ticker) => ({
          ticker,
          status: "finalized",
          result: nativeState === "conflict" ? "no" : "yes",
          accounts: {
            [env.solanaUsdcMint]: {
              redemptionStatus: nativeState === "pending" ? "pending" : "open",
              marketLedger: nativeState === "ledger" ? "other" : "ledger",
              yesMint: nativeState === "wrong" ? "other" : ticker,
              noMint: "no-" + ticker,
            },
          },
        })),
      });
    }
    assert.equal(init?.method ?? "GET", "GET");
    const tickers = path.searchParams.get("tickers")?.split(",") ?? [];
    calls.push(tickers);
    if (path.pathname.includes("historical"))
      return Response.json({ markets: [] });
    return Response.json({
      markets: tickers
        .filter((t) => t !== "GONE")
        .map((ticker) => ({
          ticker,
          status:
            ticker === "OPEN"
              ? "active"
              : ticker === "PENDING"
                ? "determined"
                : "finalized",
          result: "yes",
        })),
    });
  };
  const expected = {
    checked: 6,
    active: 1,
    finalized: 3,
    redemptionPending: 3,
    deferred: 2,
    errors: 0,
    updated: 0,
  };
  assert.deepEqual(await checkHeldKalshiMarkets(db), expected);
  assert.deepEqual(calls, [
    ["CLOSED", "FINAL", "GONE", "OPEN", "PENDING", "UNRESOLVED"],
    ["GONE"],
    ["dflow", "CLOSED", "FINAL", "UNRESOLVED"],
  ]);
  for (nativeState of ["denied", "wrong", "conflict", "pending", "ledger"]) {
    assert.deepEqual(await checkHeldKalshiMarkets(db, true), expected);
    assert.equal(
      (
        await db.query(
          "select count(*)::int as unsafe_count from unified_markets where venue_market_id <> 'DONE' and (resolved_outcome is not null or redemption_status is not null)",
        )
      ).rows[0].unsafe_count,
      0,
    );
  }
  nativeState = "open";
  assert.deepEqual(await checkHeldKalshiMarkets(db, true), {
    ...expected,
    redemptionPending: 0,
    updated: 3,
  });
  assert.equal(
    (
      await db.query(
        "select count(*)::int as open_count from unified_markets where redemption_status='open'",
      )
    ).rows[0].open_count,
    4,
  );
  assert.deepEqual(await checkHeldKalshiMarkets(db, true), {
    ...expected,
    checked: 3,
    redemptionPending: 0,
    finalized: 0,
  });
  assert.deepEqual(
    (
      await db.query(
        "select venue_market_id, resolved_outcome from unified_markets where status='SETTLED' order by venue_market_id",
      )
    ).rows,
    [
      { venue_market_id: "CLOSED", resolved_outcome: "YES" },
      { venue_market_id: "DONE", resolved_outcome: "YES" },
      { venue_market_id: "FINAL", resolved_outcome: "YES" },
      { venue_market_id: "UNRESOLVED", resolved_outcome: "YES" },
    ],
  );
  globalThis.fetch = async () => new Response(null, { status: 403 });
  assert.equal((await checkHeldKalshiMarkets(db, true)).errors, 3);
  assert.equal(
    (await db.query("select count(*)::int as position_count from positions"))
      .rows[0].position_count,
    10,
  );
} finally {
  globalThis.fetch = original;
  await db.end();
}
