import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DEFAULT_VENUE_LIFECYCLE_POLICY } from "@hunch/shared";
import { upsertUnifiedMarkets } from "@hunch/db";

test("PG16 World Telegram V2: exact wallet and outcome, single atomic claim and receipt", async (t) => {
  const secret = randomUUID();
  process.env.DATABASE_URL = process.env.WORLD_CORE_TEST_DATABASE_URL;
  process.env.JWT_SECRET = randomUUID();
  process.env.PRIVY_APP_ID = "local-test";
  process.env.PRIVY_APP_SECRET = randomUUID();
  process.env.HUNCH_SIGNAL_BOT_TELEGRAM_MINI_APP_LINK_BASE =
    "https://t.me/fixturebot/app";
  process.env.HUNCH_TELEGRAM_BOT_TOKEN = secret;
  const { catalogPool } = await import("./sync.js");
  const { sample } = await import("./trade-fixtures.js");
  const { worldId, mapMarket, CASH } = await import("./catalog.js");
  const { telegramAppHandoffProjectionSchema } =
    await import("../schemas/telegram.js");
  const { worldTelegramScope, currentWorldTelegramIntent } =
    await import("./telegram-scope.js");
  const { claimWorldHandoff, finishWorldHandoff } =
    await import("./telegram-claim.js");
  const {
    claimTelegramAppHandoff,
    buildTelegramAppHandoffStartParamForIntent,
  } = await import("../services/telegram-app-handoff.js");
  const {
    materializeTelegramAppHandoffV2Funding,
    resolveTelegramAppHandoffV2Execution,
  } = await import("../services/telegram-app-handoff-v2.js");
  const {
    buildTelegramBotTradingMarketMessage,
    loadTelegramAppHandoffProjection,
  } = await import("../services/telegram-bot-trading.js");
  assert.ok(process.env.WORLD_CORE_TEST_DATABASE_URL);
  const url = new URL(process.env.WORLD_CORE_TEST_DATABASE_URL);
  assert.equal(url.hostname, "127.0.0.1");
  assert.match(url.pathname, /^\/world_core_fixture[0-9]*$/);
  assert.equal(url.search, "");
  const db = catalogPool(url.toString());
  t.after(() => db.end());
  const f = sample(),
    { market, scope } = f,
    { userId, wallet } = scope,
    telegramUserId = String(Date.now()),
    tokenSecret = secret;
  await db.query("insert into users(id) values($1)", [userId]);
  await db.query(
    "insert into user_wallets(user_id,wallet_type,wallet_address,is_verified) values($1,'solana',$2,true)",
    [userId, wallet],
  );
  await db.query(
    "insert into user_telegram_accounts(user_id,privy_user_id,telegram_user_id) values ($1,$2,$3)",
    [userId, "fixture:" + userId, telegramUserId],
  );
  const lifecycle = structuredClone(DEFAULT_VENUE_LIFECYCLE_POLICY);
  lifecycle.venues.world = {
    lifecycle: "active",
    indexerMode: "full",
    buyAccess: [userId],
  };
  await db.query(
    "insert into runtime_policies(policy_key,effective_at,payload) values('venue_lifecycle',clock_timestamp(),$1),('signal_bot',clock_timestamp(),$2)",
    [
      lifecycle,
      {
        miniAppHandoffMode: "always",
        miniAppHandoffContractVersion: 2,
        tradingEnabled: true,
        tradingActions: ["buy", "sell"],
        buyContinuationEnabled: true,
        fundingReceiveEnabled: true,
        maxSlippageBps: 100,
        buyAmountPresetsUsd: [1],
      },
    ],
  );
  market.ticker = "TEST" + randomUUID();
  market.accounts[CASH].yesMint = sample().scope.wallet;
  market.accounts[CASH].noMint = sample().scope.wallet;
  await db.query(
    "insert into unified_events(id,venue,venue_event_id,title,status) values($1,'world',$2,'event','ACTIVE') on conflict do nothing",
    [worldId(market.eventTicker), market.eventTicker],
  );
  await upsertUnifiedMarkets(db, [
    {
      ...mapMarket(market),
      open_time: new Date(Date.now() - 60000),
      close_time: new Date(Date.now() + 300000),
      best_ask: 0.6,
      best_bid: 0.5,
    },
  ]);
  const marketId = worldId(market.ticker);
  const scopeLive = await worldTelegramScope(db, telegramUserId, "buy");
  assert.ok(scopeLive, "linked scope missing");
  const message = await buildTelegramBotTradingMarketMessage({
    worldQuote: async (s, request) => {
      assert.equal(s.wallet, wallet);
      assert.equal(request.currency, "USDC");
      return { outAmount: "1625000", minOutAmount: "1608750" };
    },
    marketRef: marketId,
    db,
    telegramUserId,
    chatId: telegramUserId,
    telegramMiniAppEnabled: true,
    appBaseUrl: "https://example.test",
  });
  const intent = (
    await db.query(
      "select id from telegram_trade_intents where user_id=$1 and action='buy' and side='YES'",
      [userId],
    )
  ).rows[0];
  assert.ok(intent, message.text);
  assert.ok((message.reply_markup?.inline_keyboard.length ?? 0) > 1);
  telegramAppHandoffProjectionSchema.parse(
    await loadTelegramAppHandoffProjection(db, {
      userId,
      telegramUserId,
      tradeIntentId: intent.id,
    }),
  );
  const token = buildTelegramAppHandoffStartParamForIntent({
    tradeIntentId: intent.id,
    userId,
    telegramUserId,
    tokenSecret,
  }).slice("handoff_".length);
  const context = { db, userId, telegramUserId, token };
  const handoff = await claimTelegramAppHandoff(context);
  const { planFingerprint } = handoff;
  const committed = await materializeTelegramAppHandoffV2Funding({
    ...context,
    currentAuthorityFingerprint: scopeLive.authorityFingerprint,
    currentPolicyRevision: scopeLive.policyRevision,
    planFingerprint,
    assertCurrentScope: (sealed) =>
      currentWorldTelegramIntent(sealed.db, sealed),
    runtime: {} as never,
  });
  assert.equal(committed.execution.kind, "direct_trade_continuation_required");

  const read = () =>
    resolveTelegramAppHandoffV2Execution({
      db,
      userId,
      handoff: committed.handoff,
    });
  const expired = await resolveTelegramAppHandoffV2Execution({
    db,
    userId,
    handoff: { ...committed.handoff, expiresAt: new Date(0).toISOString() },
  });
  assert.equal(expired.kind, "trade_terminal");
  const terms = {
    ...f.terms,
    marketId,
    tokenId: worldId(market.accounts[CASH].yesMint),
    outputMint: market.accounts[CASH].yesMint,
    handoffId: handoff.id,
    planFingerprint,
  };
  const client = await db.connect();
  try {
    await client.query("begin");
    const { expireStaleTelegramAppHandoffs } =
      await import("../services/telegram-app-handoff.js");
    await client.query("savepoint expiry_check");
    await expireStaleTelegramAppHandoffs(client, {
      telegramUserId,
      now: new Date(Date.now() + 86400000),
    });
    assert.equal(
      (
        await client.query(
          "select status from telegram_trade_intents where id=$1",
          [intent.id],
        )
      ).rows[0].status,
      "expired",
    );
    await client.query("rollback to expiry_check");
    await client.query(
      `insert into world_trade_attempts(user_id,wallet_address,request_id,market_id,outcome_mint,attempt_data,trade_state,tx_signature)
      values($1,$2,$3,$4,$5,$6,'submitted',$7)`,
      [
        userId,
        wallet,
        terms.requestId,
        marketId,
        terms.tokenId.slice(6),
        { terms, minOutAmount: "1650000" },
        f.sig,
      ],
    );
    await assert.rejects(
      claimWorldHandoff(client, scope, { ...terms, outcome: "NO" }, f.sig),
      /invalid_handoff/,
    );
    await claimWorldHandoff(client, scope, terms, f.sig);
    await assert.rejects(
      claimWorldHandoff(client, scope, terms, f.sig),
      /invalid_handoff/,
    );
    await client.query("commit");
    assert.equal((await read()).kind, "direct_trade_in_flight");
    await client.query(
      "update telegram_trade_intents set status='submitted',error_code='reconcile_required' where id=$1",
      [intent.id],
    );
    await finishWorldHandoff(client, scope, handoff.id, f.sig, "filled");
    assert.equal((await read()).kind, "trade_terminal");
    // Disabling new buys must preserve access to prior funds for exits.
    lifecycle.venues.world.buyAccess = [];
    await db.query(
      "insert into runtime_policies(policy_key,effective_at,payload) values('venue_lifecycle',clock_timestamp(),$1)",
      [lifecycle],
    );
    assert.equal(await worldTelegramScope(db, telegramUserId, "buy"), null);
    assert.ok(await worldTelegramScope(db, telegramUserId, "sell"));
  } finally {
    client.release(true);
  }
});
