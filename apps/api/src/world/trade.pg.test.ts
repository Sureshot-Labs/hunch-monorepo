import { PublicKey } from "@solana/web3.js";
import { tradeAccounts } from "./trade-simulation.js";
import { resolveTradeMarketOutcomeIdentity } from "../services/api-trading-market-repo.js";
import { worldAccess } from "./access.js";
import { program } from "./trade-signing.js";
import { WorldError } from "./trade-contract.js";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { fixtureTime } from "./fixtures.js";
import { catalogPool } from "./sync.js";
import { upsertUnifiedMarkets } from "@hunch/db";
import { listSocialProfileTrades } from "../services/social-profile-trades.js";
import { readFilledOrderThesisSnapshot } from "../services/social-thesis-purchase.js";
import { CASH, worldId, mapMarket } from "./catalog.js";
import { assertWorldOwner } from "./trade-host.js";
import { stableWalletAssetLocationIdentity } from "../account-value/canonical.js";
import { checkQuoteSourceReservations } from "../funding/persistence/funding-operation-repository.js";
import { tradeStore } from "./trade-store.js";
import { worldCore, type CoreOptions } from "./trade-core.js";
import { registerWorldRoutes } from "./trade-routes.js";
import { sample } from "./trade-fixtures.js";
import { fetchUserFinancialLifecycleSummary } from "../services/user-financial-lifecycle.js";

test("PG16: concurrent signing, lost ack, restart, exact receipt and retention", async (t) => {
  const connection = process.env.WORLD_CORE_TEST_DATABASE_URL;
  assert.ok(connection);
  const url = new URL(connection);
  assert.equal(url.hostname, "127.0.0.1");
  assert.match(url.pathname, /^\/world_core_fixture[0-9]*$/);
  assert.equal(url.search, "");
  const db = catalogPool(connection);
  t.after(() => db.end());
  assert.equal(
    (await db.query("select current_database() as db_name")).rows[0].db_name,
    url.pathname.slice(1),
  );
  const f = sample(),
    { scope, intent, market } = f,
    id = intent.requestId;
  const store = tradeStore(db);
  assert.deepEqual(await worldAccess(db, scope.userId, false), {
    worldBuyEnabled: false,
    worldAccountEnabled: false,
  });
  await db.query("insert into users(id) values($1)", [scope.userId]);
  await assert.rejects(assertWorldOwner(db, scope), /not_allowed/);
  await db.query(
    "insert into user_wallets(user_id,wallet_type,wallet_address,is_verified) values($1,'solana',$2,true)",
    [scope.userId, scope.wallet],
  );
  await assertWorldOwner(db, scope);
  await assert.rejects(
    assertWorldOwner(db, { ...scope, wallet: sample().scope.wallet }),
    /not_allowed/,
  );
  await db.query(
    `insert into unified_events(id,venue,venue_event_id,title,status)
    values ($1,'world',$2,'event','ACTIVE') on conflict do nothing`,
    [worldId(market.eventTicker), market.eventTicker],
  );
  await upsertUnifiedMarkets(db, [
    {
      ...mapMarket(market),
      open_time: new Date(Date.now() + 60_000),
      close_time: new Date(Date.now() + 300_000),
      expiration_time: undefined,
    },
  ]);
  const identity = (marketContextId: string) =>
    resolveTradeMarketOutcomeIdentity(db, {
      marketId: intent.marketId,
      venue: "world",
      marketContextId,
    });
  const { WALLET_INTEL_TOP_MARKETS_SQL } =
    await import("../services/wallet-intel-market-eligibility.js");
  const inHolderSelection = async (venues: string[], threshold = 0) => {
    const selection = await db.query(WALLET_INTEL_TOP_MARKETS_SQL, [
      threshold,
      100,
      new Date(),
      venues,
    ]);
    return selection.rows.some((entry) => entry.id === intent.marketId);
  };
  assert.equal(await inHolderSelection(["world"]), false);
  assert.equal(await identity(intent.tokenId.slice(6)), null);
  await db.query(
    "update unified_markets set open_time=now()-interval '1 minute',volume_24h=2000000 where id=$1",
    [intent.marketId],
  );
  assert.equal(await inHolderSelection(["world"], 2), true);
  assert.equal(await inHolderSelection(["world"], 100), false);
  const { loadWalletPositionApproxMetrics } =
    await import("../services/wallet-position-approx.js");
  const noPosition = {
    walletId: scope.userId,
    marketId: intent.marketId,
    outcomeSide: "NO",
    shares: 10,
    price: 0.3,
    bestBid: 0.65,
    bestAsk: 0.75,
    lastPrice: null,
    resolvedOutcome: null,
  };
  for (const noAsk of [0.3, null]) {
    await db.query(
      "update unified_markets set metadata=(metadata-'noBid')||jsonb_build_object('noAsk',$2::numeric) where id=$1",
      [intent.marketId, noAsk],
    );
    const noMetrics = await loadWalletPositionApproxMetrics(db, [noPosition]);
    const no = noMetrics.values().next().value;
    if (noAsk == null) assert.equal(no?.openPnlUsd, null);
    else assert.ok(no?.openPnlUsd != null && Math.abs(no.openPnlUsd) < 1e-8);
  }
  assert.equal(await inHolderSelection(["polymarket", "limitless"]), false);
  assert.equal((await identity(intent.tokenId.slice(6)))?.side, "YES");
  assert.equal((await identity(market.accounts[CASH].noMint))?.side, "NO");
  assert.equal(await identity(intent.tokenId), null);
  assert.equal(await identity("unknown"), null);
  let height = 499,
    sends = 0,
    allowed = true;
  let evidence: unknown = null;
  const options: CoreOptions = {
    store,
    admit: async (s) => {
      assert.deepEqual(s, scope);
    },
    budget: async () => ({
      spendableRaw: 2000000n,
      availableLamports: 0n,
      requiredLamports: 0n,
    }),
    policy: {
      ...f.policy,
      verifyRoute: async (input) => allowed && f.policy.verifyRoute(input),
    },
    now: () => fixtureTime * 1000,
    chain: {
      account: f.account,
      holdings: async () => [
        { mint: f.terms.inputMint, amount: 2000000n, decimals: 6 },
        {
          mint: f.terms.outputMint,
          amount: evidence === f.receipt ? 1990123n : 100n,
          decimals: 6,
        },
      ],
      height: async () => height,
      receipt: async () => evidence,
    },
    provider: {
      market: async () => market,
      order: async () => f.order,
      land: async () => {
        sends++;
        throw Error("dropped");
      },
      positions: async () => ({ positions: [] }),
      activity: async () => ({ activity: [] }),
    },
  };
  const core = worldCore(options);
  assert.equal((await core.account(scope)).positions[0].title, market.title);
  assert.equal((await core.prepare(scope, intent)).state, "prepared");
  assert.equal((await core.quote(scope, intent)).minOutAmount, "1980000");
  const accountSet = tradeAccounts(f.terms).accounts;
  const networkQuote = async (includeAll: boolean) => {
    const preview = worldCore({
      ...options,
      chain: {
        ...options.chain,
        existingAccountCost: async () => 905880n,
        account: async (id) => {
          const entry = accountSet.find((item) => item.ata === id);
          if (!entry) return f.account();
          if (!includeAll && entry === accountSet[1]) return null;
          const data = Buffer.alloc(165);
          entry.mint.toBuffer().copy(data, 0);
          new PublicKey(scope.wallet).toBuffer().copy(data, 32);
          data[108] = 1;
          return { owner: entry.program, data };
        },
      },
    });
    const result = await preview.quote(scope, intent, true);
    return "minimumWalletLamports" in result
      ? result.minimumWalletLamports
      : undefined;
  };
  assert.equal(await networkQuote(true), "905880");
  assert.equal(await networkQuote(false), undefined);
  assert.equal(sends, 0);
  await assert.rejects(
    core.prepare(scope, { ...intent, amountRaw: "3" }),
    /request_conflict/,
  );
  assert.equal(await store.find({ ...scope, userId: randomUUID() }, id), null);
  const invalid = await core.prepare(scope, {
    ...intent,
    requestId: randomUUID(),
  });
  allowed = false;
  await assert.rejects(
    core.submit(scope, invalid.requestId, f.sig),
    /unapproved_route/,
  );
  assert.equal((await core.status(scope, invalid.requestId)).state, "expired");
  assert.equal(
    (await core.status(scope, invalid.requestId)).stopReason,
    "preflight_failed",
  );
  allowed = true;
  const lagged = await core.prepare(scope, {
    ...intent,
    requestId: randomUUID(),
  });
  const delayed = worldCore({
    ...options,
    budget: async () => {
      throw new WorldError("simulation_not_ready");
    },
  });
  await assert.rejects(
    delayed.submit(scope, lagged.requestId, f.sig),
    /simulation_not_ready/,
  );
  const retired = await core.status(scope, lagged.requestId);
  assert.equal(retired.state, "expired");
  assert.equal(retired.stopReason, "simulation_not_ready");
  assert.equal(retired.signature, null);
  assert.equal(retired.transaction, undefined);
  assert.equal(
    (await core.submit(scope, lagged.requestId, f.sig)).stopReason,
    "simulation_not_ready",
  );
  assert.equal(sends, 0);
  const unavailable = worldCore({
    ...options,
    chain: {
      ...options.chain,
      holdings: async () => {
        throw Error("offline");
      },
    },
  });
  assert.equal((await unavailable.account(scope)).availableUsdcRaw, null);
  const noReserve = await core.prepare(scope, {
    ...intent,
    requestId: randomUUID(),
    fundingOperationId: randomUUID(),
    fundingReservationId: randomUUID(),
  });
  await assert.rejects(
    core.submit(scope, noReserve.requestId, f.sig),
    /funding_conflict/,
  );
  assert.equal(
    (await core.status(scope, noReserve.requestId)).state,
    "expired",
  );
  const more = { ...intent, requestId: randomUUID() };
  const second = await core.prepare(scope, more);
  assert.equal(second.state, "prepared");
  const old = await store.find(scope, more.requestId);
  assert.ok(old?.state === "prepared");
  const spend = {
    revision: await store.revision(scope),
    approvedUntil: Date.now() + 60000,
    spendableRaw: 1500000n,
    availableLamports: 0n,
    requiredLamports: 0n,
  };
  const other = {
    ...f.terms,
    requestId: randomUUID(),
    outcome: "NO" as const,
    tokenId: worldId(market.accounts[CASH].noMint),
    outputMint: market.accounts[CASH].noMint,
  };
  // Keep the other outcome valid across the expiry sweep for the late debit check.
  await store.save(scope, {
    ...old.ticket,
    terms: other,
    lastValidBlockHeight: 502,
  });
  let reads = 0;
  const staleSnapshot = worldCore({
    ...options,
    store: { ...store, revision: async () => "stale-test-revision" },
    budget: async (...args) => ({
      ...(await options.budget(...args)),
      spendableRaw: ++reads === 1 ? 1500000n : 500000n,
    }),
  });
  const rejectedId = randomUUID();
  await core.prepare(scope, { ...intent, requestId: rejectedId });
  await assert.rejects(
    staleSnapshot.submit(scope, rejectedId, f.sig),
    /insufficient_balance/,
  );
  assert.deepEqual({ reads, sends }, { reads: 2, sends: 0 });
  assert.equal((await core.status(scope, rejectedId)).state, "expired");
  assert.equal((await core.submit(scope, rejectedId, f.sig)).state, "expired");
  assert.equal(sends, 0);
  const submissions = await Promise.all([
    core.submit(scope, id, f.sig),
    core.submit(scope, id, f.sig),
  ]);
  assert.ok(submissions.every((x) => x.state === "submitted"));
  assert.deepEqual(await worldAccess(db, scope.userId, false), {
    worldBuyEnabled: false,
    worldAccountEnabled: true,
  });
  await store.recent(scope);
  const reserved = await store.held(scope, [f.terms.inputMint]);
  assert.equal(reserved(f.terms.inputMint), BigInt(intent.amountRaw));
  assert.equal(reserved("other"), 0n);
  const split = worldCore({
    ...options,
    chain: {
      ...options.chain,
      holdings: async () => [
        {
          mint: f.terms.inputMint,
          decimals: 6,
          amount: 2000000n,
          associatedRaw: "1200000",
        },
      ],
    },
  });
  const splitAccount = await split.account(scope);
  assert.equal(splitAccount.usdcRaw, "2000000");
  assert.equal(splitAccount.availableUsdcRaw, "200000");
  const asset = {
    assetId: f.terms.inputMint,
    decimals: 6,
    networkId: "solana:mainnet",
  };
  const location = stableWalletAssetLocationIdentity({
    accountId: scope.userId,
    address: scope.wallet,
    asset,
    balanceClass: "wallet",
  });
  const hold = {
    ...location,
    assetId: asset.assetId,
    networkId: asset.networkId,
    assetDecimals: 6,
    mode: "subtract_available",
    rawAmount: "1",
    segmentOrdinal: null,
    expiresAt: new Date(Date.now() + 30000).toISOString(),
  };
  await assert.rejects(
    checkQuoteSourceReservations(
      db,
      scope.userId,
      { reservations: [hold] } as unknown as Parameters<
        typeof checkQuoteSourceReservations
      >[2],
      async () => {
        throw Error("unexpected verification");
      },
    ),
    /pending World settlement/,
  );
  assert.equal(sends, 1);
  assert.equal(
    (await core.pending(scope, f.terms.outputMint)).attempt?.requestId,
    id,
  );
  await assert.rejects(
    store.claim(
      scope,
      other.requestId,
      f.sig,
      old.ticket.messageHash,
      other,
      spend,
    ),
    /insufficient_balance/,
  );
  await assert.rejects(
    store.claim(
      scope,
      more.requestId,
      f.sig,
      old.ticket.messageHash,
      old.ticket.terms,
      { ...spend, spendableRaw: 3000000n },
    ),
    /attempt_in_progress/,
  );
  assert.equal((await store.find(scope, id))?.ticket.transaction, undefined);
  assert.ok(
    (
      await fetchUserFinancialLifecycleSummary(db, [scope.userId])
    ).activeReasons.includes("active_world_trade"),
  );
  const restart = worldCore(options);
  evidence = {
    ...f.receipt,
    meta: {
      ...f.receipt.meta,
      preTokenBalances: f.receipt.meta.preTokenBalances.slice(0, 1),
    },
  };
  assert.equal((await restart.status(scope, id)).state, "submitted");
  height = 500;
  assert.equal(await restart.expireUnsigned(), 0);
  assert.equal((await store.find(scope, more.requestId))?.state, "prepared");
  height = 501;
  const submitting = await db.connect();
  try {
    await submitting.query("begin");
    await submitting.query(
      "select 1 from world_trade_attempts where user_id=$1 and request_id=$2 for update",
      [scope.userId, more.requestId],
    );
    await restart.expireUnsigned();
    assert.equal((await store.find(scope, more.requestId))?.state, "prepared");
  } finally {
    await submitting.query("rollback");
    submitting.release();
  }
  assert.equal(await restart.expireUnsigned(), 1);
  assert.equal(await restart.expireUnsigned(), 0);
  const cleaned = await store.find(scope, more.requestId);
  assert.equal(cleaned?.state, "expired");
  assert.equal(cleaned?.ticket.transaction, undefined);
  assert.equal(cleaned?.ticket.stopReason, "quote_expired");
  assert.equal((await store.find(scope, id))?.state, "submitted");
  assert.equal((await restart.prepare(scope, more)).state, "expired");
  assert.equal(
    (await restart.prepare(scope, more)).stopReason,
    "quote_expired",
  );
  await restart.recover();
  assert.equal((await restart.status(scope, id)).state, "review");
  assert.equal(
    (await restart.pending(scope, f.terms.outputMint)).attempt?.state,
    "review",
  );
  // The previous signer reviewed 'more' before release, never let old bytes be used.
  const staleId = randomUUID();
  const staleTerms = { ...old.ticket.terms, requestId: staleId };
  await store.save(scope, { ...old.ticket, terms: staleTerms });
  assert.equal((await restart.acknowledge(scope, id)).state, "reviewed");
  spend.revision = await store.revision(scope);
  assert.equal(
    await store.claim(
      scope,
      staleId,
      f.sig,
      old.ticket.messageHash,
      staleTerms,
      spend,
    ),
    false,
  );
  assert.equal(
    (await restart.pending(scope, f.terms.outputMint)).attempt,
    null,
  );
  await store.sync(
    scope,
    await store.revision(scope),
    (await core.account(scope)).positions.map((p) => ({
      ...p,
      sizeRaw: "1990123",
    })),
    [],
  );
  evidence = f.receipt;
  assert.equal((await restart.status(scope, id)).actualOutput, "1990123");
  // Snapshot taken before late settlement cannot authorize another debit.
  await assert.rejects(
    store.claim(
      scope,
      other.requestId,
      f.sig,
      old.ticket.messageHash,
      other,
      spend,
    ),
    /world_budget_changed/,
  );
  assert.equal(
    await store.claim(
      scope,
      other.requestId,
      f.sig,
      old.ticket.messageHash,
      other,
      { ...spend, revision: await store.revision(scope), approvedUntil: 1 },
    ),
    false,
  );
  assert.equal((await restart.submit(scope, id, f.sig)).state, "filled");
  assert.equal(sends, 1);
  assert.equal((await restart.account(scope)).attempts[0].state, "filled");
  assert.equal((await restart.history(scope)).items.length, 0);

  assert.equal(
    Number(
      (
        await db.query("select size from positions where user_id=$1", [
          scope.userId,
        ])
      ).rows[0].size,
    ),
    1.990123,
  );
  const { fetchUnifiedOrders } = await import("../repos/unified-orders.js");
  const history = await fetchUnifiedOrders(db, {
    userId: scope.userId,
    walletAddresses: [scope.wallet],
    venue: "world",
    limit: 20,
    offset: 0,
  });
  assert.equal(history.total, 1);
  assert.equal(history.rows[0].tx_signature, f.sig);
  assert.equal(history.rows[0].outcome, "YES");
  assert.equal(
    (
      await db.query(
        "select filled_at from orders where user_id=$1 and venue='world'",
        [scope.userId],
      )
    ).rows[0].filled_at,
    null,
  );
  const beforeTime = await db.query(
    "select id from orders where user_id=$1 and venue='world'",
    [scope.userId],
  );
  assert.equal(
    await readFilledOrderThesisSnapshot(db, {
      userId: scope.userId,
      orderId: beforeTime.rows[0].id,
    }),
    null,
  );
  evidence = { ...f.receipt, blockTime: fixtureTime };
  await restart.recover();
  assert.equal(
    (
      await db.query(
        "select filled_at from orders where user_id=$1 and venue='world'",
        [scope.userId],
      )
    ).rows[0].filled_at.getTime(),
    fixtureTime * 1000,
  );
  const publicPage = await listSocialProfileTrades(db, null, scope.userId, {
    limit: 1,
  });
  assert.equal(publicPage.items[0]?.venue, "world");
  assert.equal(publicPage.items[0]?.side, "BUY");
  assert.equal(publicPage.items[0]?.tokenId, intent.tokenId);
  assert.ok(publicPage.items[0]);
  const proof = await readFilledOrderThesisSnapshot(db, {
    userId: scope.userId,
    orderId: publicPage.items[0].id,
  });
  assert.equal(
    proof?.snapshot.canonicalPurchaseKey,
    "world:solana:mainnet:" + f.sig,
  );
  const journal = await db.query(
    "select venue,price,size from orders where user_id=$1",
    [scope.userId],
  );
  assert.equal(journal.rows.length, 1);
  assert.equal(Number(journal.rows[0].size), 1.990123);
  const event = {
    signature: f.sig,
    eventIndex: 0,
    blockTimestamp: fixtureTime,
    marketTitle: market.title,
    marketTicker: market.ticker,
    eventTicker: market.eventTicker,
    outcome: "yes" as const,
    outcomeMint: f.terms.outputMint,
    settlementMint: CASH as typeof CASH,
    kind: "redeem" as const,
    side: "redeem_yes",
    outcomeAmount: "1990123",
    isAutoRedeem: true,
    receiver: scope.wallet,
    realizedPnlUsd: "990123",
    totalUsd: "1990000",
  };
  let ready = false;
  const entry = (accountIndex: number, mint: string, amount: string) => ({
    accountIndex,
    mint,
    owner: scope.wallet,
    uiTokenAmount: { amount, decimals: 6 },
  });
  const settled = worldCore({
    ...options,
    provider: {
      ...options.provider,
      activity: async () => ({ activity: [event] }),
    },
    chain: {
      ...options.chain,
      settlementReceipt: async (signature) =>
        ready
          ? {
              transaction: {
                signatures: [signature],
                message: { instructions: [{ programId: program.toBase58() }] },
              },
              meta: {
                err: null,
                preBalances: [10, 5],
                postBalances: [0, 5],
                preTokenBalances: [
                  entry(0, event.outcomeMint, event.outcomeAmount),
                  entry(1, CASH, "5"),
                ],
                postTokenBalances: [entry(1, CASH, "1990128")],
              },
            }
          : null,
      holdings: async () => [{ mint: CASH, amount: 1990128n, decimals: 6 }],
    },
  });
  assert.equal((await settled.settle(scope)).items[0]?.creditedRaw, null);
  assert.equal(
    (await store.priorCredits(scope, [worldId(f.sig + ":0")])).length,
    0,
  );
  // A provisional provider quantity can be corrected only by the exact credit.
  await db.query(
    "update world_wallet_events set quantity_raw=quantity_raw-1,pending_pnl_raw=1 where user_id=$1 and credited_raw is null",
    [scope.userId],
  );
  ready = true;
  await settled.recover();
  // Background checks cannot guess a different debit. Refresh gets the corrected quantity.
  assert.equal(
    (await store.priorCredits(scope, [worldId(f.sig + ":0")])).length,
    0,
  );
  const correctedPnl = event.realizedPnlUsd;
  Reflect.deleteProperty(event, "realizedPnlUsd");
  assert.equal((await settled.settle(scope)).items[0]?.creditedRaw, "1990123");
  assert.equal(
    (
      await db.query(
        "select accounted_pnl_raw from world_wallet_events where user_id=$1",
        [scope.userId],
      )
    ).rows[0].accounted_pnl_raw,
    null,
  );
  event.realizedPnlUsd = correctedPnl;
  assert.equal(
    (await store.priorCredits(scope, [worldId(f.sig + ":0")]))[0]?.creditedRaw,
    "1990123",
  );
  assert.equal((await settled.history(scope)).items[0]?.creditedRaw, "1990123");
  const firstSettlement = await settled.settle(
    scope,
    undefined,
    event.outcomeMint,
  );
  assert.equal(firstSettlement.cashRaw, "1990128");
  assert.equal(firstSettlement.partial, false);
  assert.equal(firstSettlement.items[0]?.creditedRaw, "1990123");
  assert.equal((await settled.settle(scope)).positions.length, 0);
  assert.equal(
    (
      await db.query("select * from world_wallet_events where user_id=$1", [
        scope.userId,
      ])
    ).rows.length,
    1,
  );
  const siblings = worldCore({
    ...options,
    provider: {
      ...options.provider,
      activity: async () => ({
        activity: [event, { ...event, eventIndex: 1 }],
      }),
    },
  });
  assert.deepEqual(
    (await siblings.history(scope)).items.map((item) => item.creditedRaw),
    [null, null],
  );
  event.eventIndex = 1;
  const duplicate = await settled.settle(scope);
  assert.equal(duplicate.items[0]?.creditedRaw, null);
  assert.equal(duplicate.payoutIncomplete, true);
  const closed = (
    await db.query("select size,realized_pnl from positions where user_id=$1", [
      scope.userId,
    ])
  ).rows[0];
  assert.equal(Number(closed.size), 0);
  assert.equal(Number(closed.realized_pnl), 0.990123);
  const warnings: string[] = [];
  const app = Fastify({
    logger: {
      level: "warn",
      stream: {
        write: (line: string) => {
          warnings.push(line);
        },
      },
    },
  });
  t.after(() => app.close());
  registerWorldRoutes(app, restart, async (req) => {
    if (req.headers["x-hunch-wallet"] === scope.wallet)
      Object.assign(req, {
        user: { id: scope.userId },
        walletAddress: scope.wallet,
      });
  });
  const path = "/trade/world/orders/" + id;
  const badQuote = await app.inject({
    url: "/trade/world/quote",
    method: "POST",
    headers: { "x-hunch-wallet": scope.wallet },
    payload: { ...intent, amountRaw: "invalid", signature: "never-log-this" },
  });
  assert.equal(badQuote.statusCode, 409);
  const lastWarning = () => {
    const line = warnings.at(-1);
    assert.ok(line);
    return JSON.parse(line);
  };
  const diagnostic = lastWarning();
  assert.equal(diagnostic.userId, scope.userId);
  assert.equal(diagnostic.marketId, intent.marketId);
  assert.equal(diagnostic.tradeRequestId, id);
  assert.equal(diagnostic.stage, "quote");
  assert.equal(diagnostic.reason, "bad_request");
  await app.inject({
    url: "/trade/world/prepare",
    method: "POST",
    headers: { "x-hunch-wallet": scope.wallet },
    payload: {
      ...intent,
      marketId: "world:" + scope.wallet,
      amountRaw: "invalid",
    },
  });
  assert.equal(lastWarning().marketId, undefined);
  assert.ok(!warnings.join("").includes(scope.wallet));
  assert.ok(!warnings.join("").includes("never-log-this"));
  assert.equal((await app.inject({ url: path })).statusCode, 401);
  const status = await app.inject({
    url: path,
    headers: { "x-hunch-wallet": scope.wallet },
  });
  assert.equal(status.json().state, "filled");
  assert.equal(status.headers["cache-control"], "private, no-store");
  Object.assign(process.env, {
    HUNCH_RUNTIME_SECRETS_LOADED: "1",
    DATABASE_URL: connection,
    JWT_SECRET: "local-test-only",
    PRIVY_APP_ID: "fixture",
    PRIVY_APP_SECRET: "fixture",
  });
  const { deliverWorldFills } = await import("./fill-delivery.js");
  let published = 0;
  const deliver = () =>
    deliverWorldFills(db, async (userId, payload) => {
      assert.equal(payload.type, "order_filled");
      if (userId === scope.userId) published++;
    });
  assert.deepEqual(await Promise.all([deliver(), deliver()]), [0, 0]);
  assert.equal(published, 1);
  assert.equal(
    (
      await db.query(
        "select source_id from volume_events where user_id=$1 and venue='world'",
        [scope.userId],
      )
    ).rows.length,
    1,
  );
  const authorId = randomUUID();
  await db.query("insert into users(id) values($1)", [authorId]);
  assert.ok(proof);
  const thesisId = randomUUID();
  await db.query(
    `insert into user_theses (id,author_id,canonical_purchase_key,order_id,market_id,event_id,token_id,outcome,
    instrument_generation,body,buy_snapshot,policy_revision,qualifying_notional,idempotency_key,payload_hash)
    values ($1,$2,$3,$4,$5,$6,$7,'YES',$8,'World fixture',$9,'fixture',1,$10,'test')`,
    [
      thesisId,
      authorId,
      proof.snapshot.canonicalPurchaseKey,
      publicPage.items[0].id,
      intent.marketId,
      worldId(market.eventTicker),
      intent.tokenId,
      proof.snapshot.instrument.generation,
      proof.snapshot,
      randomUUID(),
    ],
  );
  const { retainWorldCopy, finishWorldCopy, failWorldCopy } =
    await import("./trade-copy.js");
  const sourceRef = { kind: "thesis" as const, id: thesisId };
  const copy = {
    ...f.terms,
    sourceRef,
    copyExpiry: proof.snapshot.instrument.expiry,
  };
  const c = await db.connect();
  try {
    await assert.rejects(
      retainWorldCopy(
        c,
        { ...scope, userId: authorId },
        copy,
        f.sig,
        "fixture",
      ),
      /self_copy/,
    );
    await assert.rejects(
      retainWorldCopy(
        c,
        scope,
        { ...copy, copyExpiry: new Date().toISOString() },
        f.sig,
        "fixture",
      ),
      /copy_instrument_mismatch/,
    );
    await assert.rejects(
      retainWorldCopy(c, scope, { ...copy, outcome: "NO" }, f.sig, "fixture"),
      /copy_instrument_mismatch/,
    );
    await retainWorldCopy(c, scope, copy, f.sig, "fixture");
    await finishWorldCopy(c, scope, f.sig);
    const pendingCopy = await c.query(
      "update copy_attributions set repair_due_at=now() where copier_user_id=$1 returning state",
      [scope.userId],
    );
    assert.equal(pendingCopy.rows[0]?.state, "pending");
    const awaitingTime = await store.dueCopies();
    assert.ok(awaitingTime.some((row) => row.signature === f.sig));
    await finishWorldCopy(c, scope, f.sig, Math.floor(Date.now() / 1000));
    await failWorldCopy(c, scope, f.sig);
    const saved = await c.query(
      "select state,order_id from copy_attributions where copier_user_id=$1",
      [scope.userId],
    );
    assert.deepEqual(saved.rows, [
      { state: "confirmed", order_id: publicPage.items[0].id },
    ]);
  } finally {
    c.release();
  }
  const { protectedRefsSql } = await import("../market-retention-selector.js");
  const pins = await db.query(
    `with sample_markets as (select id as market_id,event_id,venue,venue_market_id from unified_markets where id=$1),
   sample_tokens as (select id as market_id,token_yes as token_id from unified_markets where id=$1)
   select * from (${protectedRefsSql("sample_markets", "sample_tokens")}) pinned_market where reason='world_trade_attempts'`,
    [intent.marketId],
  );
  assert.equal(pins.rows.length, 1);

  const {
    beginNetworkPayment,
    findNetworkPayment,
    recordNetworkSignature,
    startNetworkDispatch,
    expireUnsentNetworkPayments,
  } = await import("./network-payments.js");
  const revision = await store.revision(scope);
  const deposit = (key: string, deadline = new Date(Date.now() + 60_000)) =>
    beginNetworkPayment(
      db,
      scope,
      key,
      "encrypted-fixture",
      CASH,
      "230990",
      "3465000",
      { input: 1000000n, lamports: 1500000n, fee: 5000n, revision },
      deadline,
    );
  const setVerified = (value: boolean) =>
    db.query(
      "update user_wallets set is_verified=$3 where user_id=$1 and wallet_type='solana' and wallet_address=$2",
      [scope.userId, scope.wallet, value],
    );
  await setVerified(false);
  await assert.rejects(deposit("revoked"), /not_allowed/);
  await setVerified(true);
  await deposit("unsent", new Date(Date.now() - 1000));
  await assert.rejects(
    startNetworkDispatch(db, scope, "unsent"),
    /network_check_required/,
  );
  await expireUnsentNetworkPayments(db);
  assert.equal(
    (await findNetworkPayment(db, scope, "unsent"))?.payment_state,
    "failed",
  );
  // Crash after the dispatch gate: expiry alone is not a rejection.
  const { readFileSync } = await import("node:fs");
  const repairSql = readFileSync(
    new URL("../../../../ops/world-network-no-broadcast.sql", import.meta.url),
    "utf8",
  );
  async function reviewNoSend(review: string) {
    const row = (
      await db.query(
        "select payment_key,dispatch_started_at::text as dispatched_at from world_network_payments where wallet_address=$1 and payment_state='pending'",
        [scope.wallet],
      )
    ).rows[0];
    const fields: Record<string, string> = {
      payment_key: row.payment_key,
      wallet_address: scope.wallet,
      account_id: scope.userId,
      source_mint: CASH,
      source_raw: "230990",
      dispatch_started_at: row.dispatched_at,
      confirm_privy_no_broadcast: row.payment_key,
      reviewer_id: "fixture-review",
      provider_case: "fixture-case",
      evidence_sha256: review,
    };
    const values: string[] = [];
    const sql = repairSql.replace(/:'([a-z0-9_]+)'/g, (_, key: string) => {
      assert.ok(fields[key]);
      values.push(fields[key]);
      return "$" + values.length;
    });
    return (await db.query(sql, values)).rowCount;
  }
  await deposit("interrupted");
  await startNetworkDispatch(db, scope, "interrupted");
  const evidenceDigest = "a".repeat(64);
  assert.equal(await reviewNoSend(evidenceDigest), 0);
  await db.query(
    "update world_network_payments set dispatch_deadline=now() where wallet_address=$1 and payment_state='pending'",
    [scope.wallet],
  );
  await expireUnsentNetworkPayments(db);
  assert.equal(await reviewNoSend("missing"), 0);
  assert.equal(await reviewNoSend(evidenceDigest), 1);
  assert.equal(
    (await findNetworkPayment(db, scope, "interrupted"))?.payment_state,
    "failed",
  );
  await assert.rejects(
    startNetworkDispatch(db, scope, "interrupted"),
    /network_check_required/,
  );
  const requests = await Promise.allSettled([deposit("tab1"), deposit("tab2")]);
  assert.equal(requests.filter((r) => r.status === "fulfilled").length, 1);
  const successful = requests[0]?.status === "fulfilled" ? "tab1" : "tab2";
  await startNetworkDispatch(db, scope, successful);
  await assert.rejects(
    startNetworkDispatch(db, scope, successful),
    /network_check_required/,
  );
  await db.query(
    "update world_network_payments set dispatch_deadline=now() where wallet_address=$1 and payment_state='pending'",
    [scope.wallet],
  );
  await expireUnsentNetworkPayments(db);
  assert.equal(
    (await findNetworkPayment(db, scope, successful))?.payment_state,
    "pending",
  );
  await recordNetworkSignature(db, scope, successful, f.sig);
  assert.equal(await reviewNoSend(evidenceDigest), 0);
  assert.equal((await findNetworkPayment(db, scope))?.source_signature, f.sig);
  assert.equal(
    (await findNetworkPayment(db, scope, successful))?.payment_state,
    "pending",
  );
  assert.equal((await store.held(scope, [CASH]))(CASH), 230990n);
  await assert.rejects(deposit("new-device"), /network_check_required/);
  const cashLocation = stableWalletAssetLocationIdentity({
    accountId: scope.userId,
    address: scope.wallet,
    asset: { ...asset, assetId: CASH },
    balanceClass: "world",
  });
  const reserveWithdrawal = (requested = 1000000n) =>
    checkQuoteSourceReservations(
      db,
      scope.userId,
      {
        reservations: [
          {
            ...hold,
            ...cashLocation,
            assetId: CASH,
            rawAmount: requested.toString(),
          },
        ],
      } as unknown as Parameters<typeof checkQuoteSourceReservations>[2],
      async ([shared]) => {
        assert.equal(shared.heldRaw, "230990");
        assert.equal(shared.projectedHeldRaw, shared.heldRaw);
        if (
          BigInt(shared.reservation.rawAmount) + BigInt(shared.heldRaw) >
          100000000n
        )
          throw Error("capacity exceeded");
      },
    );
  await reserveWithdrawal();
  await assert.rejects(reserveWithdrawal(100000000n), /capacity exceeded/);
  const { finishNetworkPayment, refuseNetworkPayment } =
    await import("./network-payments.js");
  const { SOLANA_NATIVE } =
    await import("../funding-providers/relay/rehearsal.js");
  assert.equal(
    (await store.held(scope, [SOLANA_NATIVE]))(SOLANA_NATIVE),
    5000n,
  );
  await refuseNetworkPayment(db, scope, successful);
  const payment = await findNetworkPayment(db, scope);
  assert.ok(payment);
  const { classifyOwnedRouteCanonicalDestinationEvents: classifyNetwork } =
    await import("../funding/reconciliation/owned-route-destination-observer.js");
  const dest = sample().sig;
  const receive = async (hash: string, mint = SOLANA_NATIVE as string) => {
    const classified = await classifyNetwork(db, {
      userId: scope.userId,
      referenceCodec: { fingerprint: (value) => value },
      events: [
        {
          asset: {
            networkId: "solana:mainnet",
            assetId: mint,
            decimals: mint === SOLANA_NATIVE ? 9 : 6,
          },
          networkId: "solana:mainnet",
          destinationAddress: scope.wallet,
          sourceAddress: null,
          rawAmount: "3465000",
          transactionHash: hash,
          eventIndex: "0",
          blockHash: hash,
          ledgerHeight: "1",
          observedAt: new Date(),
        },
      ],
    });
    return [...classified.values()][0];
  };
  assert.deepEqual(await receive(dest), {
    kind: "recovery_required",
    reason: "owned_route_destination_correlation_pending",
  });
  await finishNetworkPayment(db, payment, {
    state: "confirmed",
    source: f.sig,
    destination: dest,
  });
  assert.deepEqual(await receive(dest), {
    kind: "recovery_required",
    reason: "internal_owned_route_destination_suppressed",
  });
  assert.deepEqual(await receive(dest, CASH), { kind: "external" });
  assert.deepEqual(await receive(sample().sig), { kind: "external" });
  await assert.rejects(deposit("stale"), /world_budget_changed/);
  assert.equal((await store.held(scope, [SOLANA_NATIVE]))(SOLANA_NATIVE), 0n);
  await beginNetworkPayment(
    db,
    scope,
    "denied",
    "fixture",
    CASH,
    "230990",
    "3465000",
    {
      input: 1000000n,
      lamports: 0n,
      fee: 0n,
      revision: await store.revision(scope),
    },
    new Date(Date.now() + 60_000),
  );
  await setVerified(false);
  await assert.rejects(
    startNetworkDispatch(db, scope, "denied"),
    /not_allowed/,
  );
  await setVerified(true);
  await refuseNetworkPayment(db, scope, "denied");
  assert.equal(
    (await findNetworkPayment(db, scope, "denied"))?.payment_state,
    "failed",
  );
  await reserveWithdrawal();
  const {
    classifyOwnedRouteCanonicalDestinationEvents,
    OwnedRouteDestinationObserver,
  } =
    await import("../funding/reconciliation/owned-route-destination-observer.js");
  const checks = await classifyOwnedRouteCanonicalDestinationEvents(db, {
    userId: scope.userId,
    referenceCodec: { fingerprint: () => "test-only" },

    events: [
      {
        asset,
        networkId: asset.networkId,
        destinationAddress: scope.wallet,
        sourceAddress: scope.wallet,
        rawAmount: "2123134",
        transactionHash: f.sig,
        eventIndex: "0",
        blockHash: f.sig,
        ledgerHeight: "1",
        observedAt: new Date(),
      },
    ],
  });
  assert.equal([...checks.values()][0]?.kind, "external");
  assert.equal(
    (await new OwnedRouteDestinationObserver().pollOperation(db, randomUUID()))
      .destinationsPolled,
    0,
  );
});
