import { resolveTradeMarketOutcomeIdentity } from "../services/api-trading-market-repo.js";
import { worldAccess } from "./access.js";
import { program } from "./trade-signing.js";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { fixtureTime } from "./fixtures.js";
import { catalogPool } from "./sync.js";
import { CASH, worldId } from "./catalog.js";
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
  await db.query(
    `insert into unified_markets(id,venue,venue_market_id,event_id,title,status,market_type,token_yes,token_no)
    values ($1,'world',$2,$3,'market','ACTIVE','binary',$4,$5) on conflict do nothing`,
    [
      intent.marketId,
      market.ticker,
      worldId(market.eventTicker),
      intent.tokenId,
      worldId(market.accounts[CASH].noMint),
    ],
  );
  await db.query(
    `update unified_markets set is_initialized=true,metadata='{"status":"active"}',
    open_time=now()+interval '1 minute',close_time=now()+interval '5 minutes' where id=$1`,
    [intent.marketId],
  );
  const identity = (marketContextId: string) =>
    resolveTradeMarketOutcomeIdentity(db, {
      marketId: intent.marketId,
      venue: "world",
      marketContextId,
    });
  assert.equal(await identity(intent.tokenId.slice(6)), null);
  await db.query(
    "update unified_markets set open_time=now()-interval '1 minute' where id=$1",
    [intent.marketId],
  );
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
  assert.equal((await core.account(scope)).positions[0].title, "market");
  assert.equal((await core.prepare(scope, intent)).state, "prepared");
  assert.equal((await core.quote(scope, intent)).minOutAmount, "1980000");
  await assert.rejects(
    core.prepare(scope, { ...intent, amountRaw: "3" }),
    /request_conflict/,
  );
  assert.equal(await store.find({ ...scope, userId: randomUUID() }, id), null);
  allowed = false;
  await assert.rejects(core.submit(scope, id, f.sig), /unapproved_route/);
  allowed = true;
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
  await store.save(scope, { ...old.ticket, terms: other });
  let reads = 0;
  const staleSnapshot = worldCore({
    ...options,
    store: { ...store, revision: async () => "stale-test-revision" },
    budget: async (...args) => ({
      ...(await options.budget(...args)),
      spendableRaw: ++reads === 1 ? 1500000n : 500000n,
    }),
  });
  await assert.rejects(
    staleSnapshot.submit(scope, id, f.sig),
    /insufficient_balance/,
  );
  assert.deepEqual({ reads, sends }, { reads: 2, sends: 0 });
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
  height = 501;
  assert.equal((await restart.prepare(scope, more)).state, "expired");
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
  ready = true;
  const firstSettlement = await settled.settle(
    scope,
    undefined,
    event.outcomeMint,
  );
  assert.equal(firstSettlement.cashRaw, "1990128");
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
  const closed = (
    await db.query("select size,realized_pnl from positions where user_id=$1", [
      scope.userId,
    ])
  ).rows[0];
  assert.equal(Number(closed.size), 0);
  assert.equal(Number(closed.realized_pnl), 0.990123);
  const app = Fastify();
  t.after(() => app.close());
  registerWorldRoutes(app, restart, async (req) => {
    if (req.headers["x-hunch-wallet"] === scope.wallet)
      Object.assign(req, {
        user: { id: scope.userId },
        walletAddress: scope.wallet,
      });
  });
  const path = "/trade/world/orders/" + id;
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
  const { protectedRefsSql } = await import("../market-retention-selector.js");
  const pins = await db.query(
    `with sample_markets as (select id as market_id,event_id,venue,venue_market_id from unified_markets where id=$1),
   sample_tokens as (select id as market_id,token_yes as token_id from unified_markets where id=$1)
   select * from (${protectedRefsSql("sample_markets", "sample_tokens")}) pinned_market where reason='world_trade_attempts'`,
    [intent.marketId],
  );
  assert.equal(pins.rows.length, 1);
});
