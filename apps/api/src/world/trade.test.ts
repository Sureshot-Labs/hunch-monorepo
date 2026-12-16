import test from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import { CASH } from "./catalog.js";
import { fixtureTime } from "./fixtures.js";
import {
  termsFor,
  tradeIntent,
  validateOrder,
  USDC,
} from "./trade-contract.js";
import { assertMarket, inspectOrder, assemble } from "./trade-signing.js";
import { activityPage, activityRows, portfolio } from "./trade-portfolio.js";
import { worldProvider } from "./trade-provider.js";
import { sample } from "./trade-fixtures.js";
import { verifyBudget } from "./trade-policy.js";
import { outcome } from "./trade-receipt.js";

test("SELL uses actual CASH/USDC credit, not quote; failure and missing data remain distinct", async () => {
  for (const currency of ["CASH", "USDC"] as const) {
    const f = sample(false, { currency, side: "SELL", outcome: "NO" });
    const inspected = await inspectOrder(f.terms, f.order, f.account, f.policy);
    const row = {
      state: "submitted" as const,
      signature: f.sig,
      actualOutput: null,
      ticket: {
        terms: f.terms,
        outAmount: f.order.outAmount,
        minOutAmount: f.order.minOutAmount,
        userIndex: inspected.userIndex,
        lastValidBlockHeight: inspected.lastValidBlockHeight,
        messageHash: inspected.messageHash,
      },
    };
    assert.deepEqual(outcome(row, f.receipt), {
      state: "filled",
      amount: "1990123",
    });
    assert.equal(outcome(row, null), null);
    assert.deepEqual(
      outcome(row, {
        ...f.receipt,
        meta: { err: { InstructionError: [0, "Custom"] } },
      }),
      { state: "failed" },
    );
    f.receipt.meta.postTokenBalances[1].uiTokenAmount.amount = "101";
    assert.deepEqual(outcome(row, f.receipt), { state: "review" });
    assert.throws(
      () => outcome({ ...row, signature: "unrelated" }, f.receipt),
      /receipt_mismatch/,
    );
  }
});

test("SOL and separate reservations", () => {
  const f = sample();
  const budget = {
    spendableRaw: 1000000n,
    requiredLamports: 12n,
    availableLamports: 12n,
  };
  verifyBudget(f.terms, budget);
  assert.throws(
    () => verifyBudget(f.terms, { ...budget, availableLamports: 11n }),
    /insufficient_gas/,
  );
  assert.throws(
    () => verifyBudget(f.terms, { ...budget, spendableRaw: 999999n }),
    /insufficient_balance/,
  );
});

test("exact native routes and base units for YES/NO BUY/SELL and CASH/USDC", () => {
  for (const currency of ["USDC", "CASH"] as const)
    for (const outcome of ["YES", "NO"] as const)
      for (const side of ["BUY", "SELL"] as const) {
        const { intent, terms, market, order } = sample(false, {
          currency,
          outcome,
          side,
        });
        const cash = currency === "CASH" ? CASH : USDC;
        assert.equal(
          terms.inputMint,
          side === "BUY" ? cash : intent.tokenId.slice(6),
        );
        assert.equal(
          terms.outputMint,
          side === "SELL" ? cash : intent.tokenId.slice(6),
        );
        validateOrder(terms, order);
        assert.throws(() =>
          validateOrder(terms, {
            ...order,
            minOutAmount: "1",
            otherAmountThreshold: "1",
          }),
        );
        assert.throws(() =>
          validateOrder(terms, { ...order, inAmount: "1000001" }),
        );
        assert.throws(() =>
          termsFor({ ...intent, tokenId: "world:wrong" }, market, fixtureTime),
        );
        assert.throws(() =>
          termsFor(intent, { ...market, status: "inactive" }, fixtureTime),
        );
        assert.throws(() => termsFor(intent, market, market.closeTime));
        for (const amountRaw of [
          "0",
          "-1",
          "1.1",
          "1e9",
          "18446744073709551616",
        ])
          assert.equal(
            tradeIntent.safeParse({ ...intent, amountRaw }).success,
            false,
          );
      }
});

test("World PDA, authority, unsigned message, reject extra signers", async () => {
  const bad = sample(true);
  await assert.rejects(
    inspectOrder(bad.terms, bad.order, bad.account, bad.policy),
    /invalid_signers/,
  );
  {
    const f = sample();
    await assertMarket(f.market, f.account);
    f.data[8] ^= 1;
    await assert.rejects(assertMarket(f.market, f.account), /invalid_market/);
    const a = await inspectOrder(f.terms, f.order, f.account, f.policy);
    assert.equal(a.userIndex, 0);
    const sent = await assemble(
      a.transaction,
      f.intent.wallet,
      a.messageHash,
      f.sig,
      f.policy,
    );
    assert.notEqual(sent.encoded, a.transaction);
    await assert.rejects(
      assemble(a.transaction, f.intent.wallet, "wrong", f.sig, f.policy),
      /message_changed/,
    );
    await assert.rejects(
      assemble(
        a.transaction,
        f.intent.wallet,
        a.messageHash,
        bs58.encode(Buffer.alloc(64)),
        f.policy,
      ),
      /invalid_signature/,
    );
    await assert.rejects(
      inspectOrder(f.terms, f.order, f.account, {
        ...f.policy,
        lander: Keypair.generate().publicKey.toBase58(),
      }),
      /invalid_signers/,
    );
    await assert.rejects(
      inspectOrder(f.terms, f.order, f.account, {
        ...f.policy,
        verifyRoute: async () => false,
      }),
      /unapproved_route/,
    );
  }
});

test("provider uses only fixed hosts, never requests a sponsor, rejects wrong mints and never retries Lander", async () => {
  const f = sample(true);
  let sends = 0;
  const provider = worldProvider("local-only", async (url, init) => {
    const u = new URL(String(url));
    assert.equal(init?.redirect, "error");
    if (u.hostname === "lander.world.xyz") {
      sends++;
      const body = JSON.parse(String(init?.body));
      assert.equal(body.method, "sendTransaction");
      assert.equal(body.params[1].skipPreflight, true);
      throw new Error("lost response");
    }
    assert.equal(u.origin, "https://quote-api.world.xyz");
    assert.equal(u.searchParams.get("userPublicKey"), f.scope.wallet);
    assert.equal(u.searchParams.get("sponsor"), null);
    return Response.json(f.order);
  });
  await provider.order(f.terms, true);
  await assert.rejects(
    provider.land("local", "unavailable"),
    /world_unavailable/,
  );
  assert.equal(sends, 1);
  const wrong = worldProvider("local-only", async () =>
    Response.json({ ...f.order, inputMint: CASH }),
  );
  await assert.rejects(wrong.order(f.terms, false), /quote_mismatch/);
});

test("CASH is not USDC, missing marks remain null, delayed positions use actual holdings", async () => {
  const { scope, terms } = sample();
  const assets = async () => [
    { mint: CASH, amount: 1230001n, decimals: 6 },
    { mint: USDC, amount: 55n, decimals: 6 },
    { mint: terms.outputMint, amount: 1000009n, decimals: 6 },
  ];
  const account = await portfolio(
    { positions: async () => ({ positions: [] }) },
    scope.wallet,
    assets,
    [terms, terms],
  );
  assert.equal(account.cashRaw, "1230001");
  assert.equal(account.usdcRaw, "55");
  assert.equal(account.partial, true);
  assert.equal(account.positions.length, 1);
  assert.equal(account.positions[0].sizeRaw, "1000009");
  assert.equal(account.positions[0].valueRaw, null);
  const event = {
    signature: bs58.encode(Buffer.alloc(64, 5)),
    eventIndex: 0,
    blockTimestamp: 12,
    marketTicker: "M",
    eventTicker: "E",
    marketTitle: "Market",
    outcome: "yes",
    outcomeMint: terms.outputMint,
    settlementMint: CASH,
    kind: "redeem",
    side: "redeem_yes",
    outcomeAmount: "1000009",
    isAutoRedeem: true,
    receiver: scope.wallet,
  };
  const history = activityRows(
    activityPage.parse({
      activity: [
        event,
        event,
        { ...event, kind: "burn", side: "burn_yes", eventIndex: 1 },
      ],
      cursor: "next",
    }),
  );
  assert.deepEqual(
    history.items.map((r) => r.action),
    ["REDEEM", "BURN"],
  );
  assert.equal(history.items[0].settlementRaw, null);
  assert.equal(history.nextCursor, "next");
});
