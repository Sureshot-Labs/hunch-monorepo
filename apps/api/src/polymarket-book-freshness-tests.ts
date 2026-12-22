// @isolated-process
import assert from "node:assert/strict";
import type { Pool } from "@hunch/infra";
import { env } from "./env.js";
import { createTradingBookCache } from "./services/trading-book-cache.js";
import { loadPolymarketBook } from "./services/polymarket-book.js";
import { polymarketClient } from "./services/polymarket-client.js";
import {
  loadPolymarketQuoteContext,
  calculatePolymarketQuote,
  assertPolymarketFokDepth,
  PolymarketQuoteError,
} from "./services/polymarket-quote.js";
import {
  findMaxPolymarketMarketBuyUsdForFunds,
  quotePolymarketOrder,
} from "./services/polymarket-trading-service.js";
import {
  assertHouseFokBeforeSubmit,
  assertHouseExitAuthority,
  houseSellExamples,
  decisionSellTerms,
  thinHouseBuyBudget,
  houseBuyTermsPreserved,
  houseSellTermsPreserved,
  indicativeSellQuote,
  sellQuote as houseSellQuote,
} from "./services/house-trader-orders.js";
import { houseTraderDefault } from "./services/house-trader-policy.js";
import {
  houseExecutableBuyMenu,
  houseSizeFailure,
} from "./services/house-trader-buy-menu.js";
import { shouldReviewHouseAiExit } from "./services/house-trader-runner.js";

const realNow = Date.now;
const originalBook = polymarketClient.getOrderBook;
const originalMarketInfo = polymarketClient.getClobMarketInfo;
const originalFetch = globalThis.fetch;
const builderCode = env.polymarketBuilderCode;
let clock = realNow();
const initialTime = clock;
const sourceTime = initialTime - 60_000;
const calls = new Map<string, number>();
let slowMetadata = false;
let slowBook = false;
let failBook = false;
let currentAsk = "0.50";
let currentBid = "0.49";
let bidSize = "100";
let askSize = "100";
let replaceAsk = false;
const book = () => ({
  timestamp: String(sourceTime),
  bids: [
    { price: currentBid, size: bidSize },
    { price: "0.40", size: "1000" },
  ],
  asks: [
    { price: currentAsk, size: askSize },
    { price: "0.60", size: "1000" },
  ],
  tick_size: "0.01",
  min_order_size: "5",
});
const pool = {
  query: async (sql: string) => {
    assert.match(sql.trim(), /^select/i, "context lookup cannot write");
    if (sql.includes("from fee_policy")) {
      if (slowMetadata) clock += 5_001;
      return { rows: [] };
    }
    if (sql.includes("join polymarket_markets"))
      return {
        rows: [
          {
            polymarket_id: "fixture",
            unified_market_id: "polymarket:fixture",
            condition_id: `0x${"1".repeat(64)}`,
            clob_token_ids: null,
            neg_risk: false,
            order_price_min_tick_size: "0.01",
            order_min_size: "5",
            accepting_orders: true,
            market_status: "ACTIVE",
            closed: false,
            taker_fee_bps: "0",
            maker_fee_bps: "0",
          },
        ],
      };
    if (sql.includes("polymarket_asset_bindings")) return { rows: [] };
    throw Error("unexpected context query");
  },
} as unknown as Pool;
try {
  Date.now = () => clock;
  env.polymarketBuilderCode = "";
  globalThis.fetch = async () => {
    throw Error("unexpected external call");
  };
  polymarketClient.getClobMarketInfo = async () => ({ mbf: 0, tbf: 0 });
  polymarketClient.getOrderBook = async (token) => {
    calls.set(token, (calls.get(token) ?? 0) + 1);
    if (failBook) throw Error("fixture provider unavailable");
    if (slowBook) clock += 5_001;
    if (replaceAsk && (calls.get(token) ?? 0) > 1) currentAsk = "0.55";
    return book();
  };
  const [first, coalesced] = await Promise.all([
    loadPolymarketBook("101"),
    loadPolymarketBook("101"),
  ]);
  assert.strictEqual(first, coalesced);
  assert.equal(calls.get("101"), 1);
  assert.equal(first.sourceAsOf, new Date(sourceTime).toISOString());
  assert.equal(first.expiresAt, new Date(initialTime + 5_000).toISOString());
  clock += 1_999;
  assert.strictEqual(await loadPolymarketBook("101"), first);
  clock += 2;
  const refreshed = await loadPolymarketBook("101");
  assert.equal(calls.get("101"), 2);
  assert.equal(refreshed.sourceAsOf, first.sourceAsOf);
  assert.equal(refreshed.expiresAt, new Date(clock + 5_000).toISOString());

  const isolatedCache = createTradingBookCache(() => clock);
  const settled = await isolatedCache.load("same", async () => ({ value: 1 }));
  const failedFok = isolatedCache.load(
    "same",
    async () => {
      throw new Error("refresh failed");
    },
    { fresh: true },
  );
  const resting = isolatedCache.load("same", async () => {
    throw new Error("resting quote should use the settled book");
  });
  assert.strictEqual(await resting, settled);
  await assert.rejects(failedFok, /refresh failed/);
  assert.strictEqual(
    await isolatedCache.load("same", async () => null),
    settled,
  );

  // Other venues retain their stricter source clock policy.
  const otherVenue = await createTradingBookCache(() => clock).load(
    "other",
    async () => book(),
  );
  assert.ok(Date.parse(otherVenue.expiresAt) < clock);
  for (const timestamp of ["bad", String(clock + 60_000)]) {
    const snapshot = await createTradingBookCache(() => clock, 2, {
      sourceTimestampBoundsLifetime: false,
    }).load(timestamp, async () => ({ ...book(), timestamp }));
    assert.equal(snapshot.sourceAsOf, null);
    assert.equal(snapshot.expiresAt, new Date(clock + 5_000).toISOString());
  }

  const context = await loadPolymarketQuoteContext(pool, { tokenId: "102" });
  for (const side of ["BUY", "SELL"] as const) {
    const result = calculatePolymarketQuote({
      tokenId: "102",
      side,
      orderType: "FOK",
      amountType: "shares",
      amountSharesInput: 10,
      slippageBps: 30,
      strictSlippage: true,
      context,
    });
    assert.equal(result.ok, true);
    assert.ok(
      side === "BUY" ? result.price <= 0.5015 : result.price >= 0.48853,
    );
  }
  const beyondDepth = calculatePolymarketQuote({
    tokenId: "102",
    side: "BUY",
    orderType: "FOK",
    amountType: "usd",
    amountUsdInput: 51,
    slippageBps: 100,
    strictSlippage: true,
    context,
  });
  assert.equal(
    beyondDepth.price,
    0.5,
    "strict tick rounding must not widen 0.505 to 0.51",
  );
  const maximum = await findMaxPolymarketMarketBuyUsdForFunds(pool, {
    tokenId: "102",
    executableFundsRaw: 51_000_000n,
    slippageBps: 100,
    context,
  });
  assert.ok(maximum.ok);
  assert.equal(
    maximum.maxAmountUsdRaw,
    "50000000",
    "51 dollars cannot fit 50 dollars of allowed depth",
  );
  clock += 5_000;
  assert.throws(
    () =>
      calculatePolymarketQuote({
        tokenId: "102",
        side: "SELL",
        orderType: "FOK",
        amountType: "shares",
        amountSharesInput: 10,
        context,
      }),
    (e: unknown) =>
      e instanceof PolymarketQuoteError && e.reason === "stale_orderbook",
  );

  slowMetadata = true;
  replaceAsk = true;
  const recovered = await loadPolymarketQuoteContext(pool, { tokenId: "103" });
  assert.equal(calls.get("103"), 2, "one bounded recovery after slow metadata");
  assert.equal(
    recovered.orderbook.asks[0]?.price,
    0.55,
    "use replacement levels, not initial prices",
  );
  assert.ok(recovered.bookSnapshot);
  assert.ok(Date.parse(recovered.bookSnapshot.expiresAt) > clock);

  slowMetadata = false;
  replaceAsk = false;
  slowBook = true;
  await assert.rejects(
    loadPolymarketQuoteContext(pool, { tokenId: "104" }),
    (e: unknown) =>
      e instanceof PolymarketQuoteError && e.reason === "stale_orderbook",
  );
  assert.equal(
    calls.get("104"),
    2,
    "slow source cannot trigger unbounded retries",
  );
  slowBook = false;
  assert.ok(
    await loadPolymarketQuoteContext(pool, { tokenId: "104" }),
    "next request recovers",
  );
  failBook = true;
  await assert.rejects(loadPolymarketBook("105"), /fixture provider/);
  failBook = false;
  assert.ok(await loadPolymarketBook("105"));

  const sell = {
    tokenId: "106",
    side: "SELL" as const,
    orderType: "FOK" as const,
    amountType: "shares" as const,
    amountSharesInput: 100,
  };
  const [quoted, coalescedQuote] = await Promise.all([
    quotePolymarketOrder(pool, sell),
    quotePolymarketOrder(pool, sell),
  ]);
  assert.equal(quoted.price, 0.49);
  assert.deepEqual(quoted, coalescedQuote);
  assert.equal(calls.get(sell.tokenId), 1);
  currentBid = "0.52";
  assert.equal((await quotePolymarketOrder(pool, sell)).price, 0.52);
  assert.equal(calls.get(sell.tokenId), 2);
  bidSize = "10";
  const noLiquidity = (e: unknown) =>
    e instanceof PolymarketQuoteError && e.reason === "no_liquidity";
  await assert.rejects(quotePolymarketOrder(pool, sell), noLiquidity);
  const houseContext = await loadPolymarketQuoteContext(pool, {
    tokenId: sell.tokenId,
    freshBook: true,
  });
  assert.throws(
    () =>
      houseSellQuote(
        houseContext,
        sell.tokenId,
        100_000_000n,
        houseTraderDefault,
      ),
    noLiquidity,
  );
  assert.equal(
    houseSellQuote(houseContext, sell.tokenId, 10_000_000n, houseTraderDefault)
      .makerAmount,
    "10000000",
    "a smaller executable sell can still be priced",
  );
  assert.equal(
    indicativeSellQuote(
      houseContext,
      sell.tokenId,
      100_000_000n,
      houseTraderDefault,
    ).makerAmount,
    "100000000",
    "a shallow top can still inform a fractional AI exit, which is quoted and checked separately",
  );
  const signedHouseSell = houseSellQuote(
    houseContext,
    sell.tokenId,
    10_000_000n,
    houseTraderDefault,
  );
  const fullLot = indicativeSellQuote(
    houseContext,
    sell.tokenId,
    100_000_000n,
    houseTraderDefault,
  );
  const thinBook = () =>
    assertPolymarketFokDepth(houseContext.orderbook, fullLot);
  const deepBook = () =>
    assertPolymarketFokDepth(houseContext.orderbook, signedHouseSell);
  assert.ok(houseContext.bookSnapshot);
  const expiredHouseBook = {
    ...houseContext,
    bookSnapshot: {
      ...houseContext.bookSnapshot,
      expiresAt: new Date(clock - 5001).toISOString(),
    },
  };
  assert.throws(
    () =>
      houseSellExamples(
        expiredHouseBook,
        sell.tokenId,
        100_000_000n,
        houseTraderDefault,
      ),
    (e: unknown) =>
      e instanceof PolymarketQuoteError && e.reason === "stale_orderbook",
    "transient quote expiry reaches the bounded retry lane, not the structural size skip",
  );
  const executableFractions = houseSellExamples(
    houseContext,
    sell.tokenId,
    100_000_000n,
    { ...houseTraderDefault, aiMaxSellBps: 5000 },
  );
  assert.ok(
    executableFractions.some(
      (r) => r.depthVerified && r.sellBps <= 1000 && r.sellBps > 0,
    ),
    "smaller executable fraction when both preset sizes are too large",
  );
  assert.throws(
    () => assertHouseExitAuthority(null, "stop_loss"),
    /exit_trigger_changed/,
    "a signed fractional AI exit cannot replace a newly triggered full stop",
  );
  await assert.rejects(
    assertHouseFokBeforeSubmit(
      expiredHouseBook,
      signedHouseSell,
      async () => houseContext,
      async (book) => {
        assert.equal(book, houseContext);
        assertHouseExitAuthority("stop_loss", null);
      },
    ),
    /exit_trigger_changed/,
    "recovered live market revoked old stop before boundary",
  );
  assert.throws(
    () =>
      houseSellQuote(
        expiredHouseBook,
        sell.tokenId,
        10_000_000n,
        houseTraderDefault,
      ),
    /expir|stale/i,
  );
  assert.equal(
    decisionSellTerms(
      expiredHouseBook,
      sell.tokenId,
      10_000_000n,
      houseTraderDefault,
    ).takerAmount,
    signedHouseSell.takerAmount,
  );
  const slimBook = {
    ...houseContext,
    orderbook: {
      ...houseContext.orderbook,
      asks: [{ price: 0.5, size: 2.2 }],
      tickSize: 0.01,
      minOrderSize: null,
    },
    platformFeeCurveUnavailable: false,
    platformFeeCurve: {
      rate: 0.02,
      exponent: 1,
      takerOnly: true,
      makerBaseFeeBps: 0,
      takerBaseFeeBps: 0,
    },
  };
  const slim = thinHouseBuyBudget(
    slimBook,
    sell.tokenId,
    1_500_000n,
    1_000_000n,
    houseTraderDefault,
  );
  assert.ok(slim !== null && slim > 1_000_000n && slim < 1_250_000n);
  const menu = houseExecutableBuyMenu(
    {
      ...slimBook,
      orderbook: { ...slimBook.orderbook, asks: [{ price: 0.5, size: 12 }] },
    },
    sell.tokenId,
    0.5,
    1_000_000n,
    100_000_000n,
    100_000_000n,
    { ...houseTraderDefault, slippageBps: 0 },
  );
  const options = [...menu.samples.keys()];
  assert.ok(
    options.some((n) => n > 1_000_000n && n <= 1_100_000n),
    "fee-inclusive starter",
  );
  assert.ok(
    options.some((n) => n >= 2_000_000n && n < 5_000_000n),
    "inside available depth",
  );
  assert.ok(!menu.samples.has(100_000_000n));
  for (const [price, minimum] of [
    [0.883, "8830000"],
    [0.958, "4790000"],
    [0.662, "3310000"],
    [0.73, "1460000"],
  ] as const) {
    const failure = (retry: boolean, entry: number = price) =>
      houseSizeFailure(
        "amount_too_small",
        [{ price, size: 200 }],
        entry,
        1500000n,
        { ...houseTraderDefault, slippageBps: 0, maxAdverseBps: 0 },
        retry,
      );
    assert.equal(failure(false).minimumNominalRaw, minimum);
    assert.equal(failure(false).retry, true);
    assert.equal(failure(true).retry, false);
    assert.equal(failure(false, price - 0.01).reason, "price_moved");
    assert.equal(failure(false, price - 0.01).retry, true);
    const moved = (retry: boolean, size: number) =>
      houseSizeFailure(
        "price_moved",
        [{ price, size }],
        price - 0.01,
        1500000n,
        { ...houseTraderDefault, maxAdverseBps: 0 },
        retry,
      );
    assert.equal(moved(false, 100).retry, true);
    assert.equal(moved(true, 100).retry, false);
    assert.equal(moved(false, 0).retry, false);
    assert.equal(moved(false, 100).adverseBps, 100);
  }
  const odd = houseExecutableBuyMenu(
    {
      ...slimBook,
      orderbook: { ...slimBook.orderbook, asks: [{ price: 0.47, size: 1000 }] },
    },
    sell.tokenId,
    0.47,
    1_000_000n,
    100_000_000n,
    100_000_000n,
    { ...houseTraderDefault, slippageBps: 0 },
  );
  assert.ok(
    [...odd.samples.keys()].some((n) => n > 1_000_000n && n <= 1_500_000n),
    "47-cent maker lattice has a small fee-inclusive starter",
  );
  for (const bids of [
    [],
    [{ price: 0, size: 100 }],
    [{ price: 0.5, size: 0 }],
    [{ price: NaN, size: 10 }],
  ]) {
    assert.throws(
      () =>
        indicativeSellQuote(
          { ...houseContext, orderbook: { ...houseContext.orderbook, bids } },
          sell.tokenId,
          10_000_000n,
          houseTraderDefault,
        ),
      /bid/i,
    );
  }
  assert.equal(
    houseBuyTermsPreserved(
      { takerAmount: "1000000", totalRequiredUsdcRaw: "400000" },
      { takerAmount: "1000000", totalRequiredUsdcRaw: "490000" },
    ),
    false,
  );
  assert.equal(
    houseBuyTermsPreserved(
      { takerAmount: "1000000", totalRequiredUsdcRaw: "400000" },
      { takerAmount: "2000000", totalRequiredUsdcRaw: "800000" },
    ),
    true,
  );
  assert.equal(
    houseSellTermsPreserved(
      {
        makerAmount: "1000000",
        takerAmount: "600000",
        totalFeeEstimateRaw: "1000",
      },
      {
        makerAmount: "1000000",
        takerAmount: "400000",
        totalFeeEstimateRaw: "1000",
      },
    ),
    false,
  );
  const noPriceAction = async (): Promise<never> =>
    assert.fail("must not enqueue price SELL");
  assert.equal(
    await shouldReviewHouseAiExit(true, true, thinBook, noPriceAction),
    true,
    "triggered TP/SL on 100 shares, depth for 10: evaluate AI, never queue 10 as a price SELL",
  );
  assert.equal(
    await shouldReviewHouseAiExit(true, false, thinBook, noPriceAction),
    false,
  );
  assert.equal(
    await shouldReviewHouseAiExit(
      true,
      true,
      deepBook,
      async () => "price_cooldown",
    ),
    true,
  );
  assert.equal(
    await shouldReviewHouseAiExit(
      true,
      false,
      deepBook,
      async () => "price_cooldown",
    ),
    false,
  );
  assert.equal(
    await shouldReviewHouseAiExit(true, true, deepBook, async () => "handled"),
    false,
    "full price route or pending exit must never also enqueue an AI exit",
  );
  await assert.rejects(
    shouldReviewHouseAiExit(
      true,
      true,
      () => {
        throw new PolymarketQuoteError(
          502,
          "fixture stale book",
          "stale_orderbook",
        );
      },
      noPriceAction,
    ),
    (e: unknown) =>
      e instanceof PolymarketQuoteError && e.reason === "stale_orderbook",
  );
  const refreshHouseBook = () =>
    loadPolymarketQuoteContext(pool, {
      tokenId: sell.tokenId,
      freshBook: true,
    });
  clock += 5_001;
  bidSize = "9";
  await assert.rejects(
    assertHouseFokBeforeSubmit(houseContext, signedHouseSell, refreshHouseBook),
    noLiquidity,
  );
  bidSize = "10";
  const executable = await refreshHouseBook();
  const buyBeforeFees = calculatePolymarketQuote({
    context: executable,
    tokenId: sell.tokenId,
    side: "BUY",
    orderType: "FOK",
    amountType: "usd",
    amountUsdInput: 2,
    slippageBps: 0,
  });
  for (const signed of [signedHouseSell, buyBeforeFees]) {
    for (const update of [
      { platformFeeCurveUnavailable: true },
      {
        platformFeeCurve: {
          rate: 0.5,
          exponent: 1,
          takerOnly: true,
          makerBaseFeeBps: 0,
          takerBaseFeeBps: 0,
        },
      },
    ]) {
      await assert.rejects(
        assertHouseFokBeforeSubmit(expiredHouseBook, signed, async () => ({
          ...executable,
          ...update,
        })),
        (e: unknown) =>
          e instanceof PolymarketQuoteError && e.reason === "fee_unavailable",
      );
    }
  }
  await assertHouseFokBeforeSubmit(
    houseContext,
    signedHouseSell,
    refreshHouseBook,
  );
  assert.equal(signedHouseSell.makerAmount, "10000000");
  assert.equal(
    (await quotePolymarketOrder(pool, { ...sell, amountSharesInput: 10 })).size,
    10,
  );
  currentBid = "0.49";
  bidSize = "32.01";
  assert.equal(
    (await quotePolymarketOrder(pool, { ...sell, amountSharesInput: 32.0101 }))
      .makerAmount,
    "32010000",
  );
  assert.equal(
    (await quotePolymarketOrder(pool, { ...sell, orderType: "FAK" })).size,
    100,
  );
  assert.equal(
    (
      await quotePolymarketOrder(pool, {
        ...sell,
        orderType: "GTC",
        limitPrice: 0.48,
      })
    ).size,
    100,
  );

  currentAsk = "0.50";
  askSize = "10";
  const buy = {
    tokenId: "107",
    side: "BUY" as const,
    orderType: "FOK" as const,
    amountType: "usd" as const,
    amountUsdInput: 5.01,
  };
  await assert.rejects(quotePolymarketOrder(pool, buy), noLiquidity);
  assert.equal(
    (await quotePolymarketOrder(pool, { ...buy, amountUsdInput: 5 }))
      .makerAmount,
    "5000000",
  );
  askSize = "32.12";
  assert.equal(
    (await quotePolymarketOrder(pool, { ...buy, amountUsdInput: 16.06 }))
      .makerAmount,
    "16060000",
  );
  console.log(
    "ok - quiet books, cache/coalescing, bounded refresh, expiry recovery and strict BUY/SELL price checks",
  );
} finally {
  Date.now = realNow;
  polymarketClient.getOrderBook = originalBook;
  polymarketClient.getClobMarketInfo = originalMarketInfo;
  globalThis.fetch = originalFetch;
  env.polymarketBuilderCode = builderCode;
}
