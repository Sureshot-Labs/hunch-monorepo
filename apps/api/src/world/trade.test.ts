import test from "node:test";
import assert from "node:assert/strict";
import {
  ComputeBudgetProgram,
  Keypair,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import bs58 from "bs58";
import { CASH } from "./catalog.js";
import { fixtureTime } from "./fixtures.js";
import {
  termsFor,
  tradeIntent,
  validateOrder,
  USDC,
} from "./trade-contract.js";
import {
  program,
  assertMarket,
  inspectOrder,
  sizeWorldCashBuy,
  assemble,
} from "./trade-signing.js";
import {
  positionPage,
  activityPage,
  activityRows,
  portfolio,
} from "./trade-portfolio.js";
import { worldProvider } from "./trade-provider.js";
import { sample } from "./trade-fixtures.js";
import { verifyBudget } from "./trade-policy.js";
import { simulateSolanaPayer } from "../services/solana-rpc.js";
import type { Store, Ticket } from "./trade-store.js";
import { verifyRedemptions, worldCore } from "./trade-core.js";
import { outcome, redemptionCredit } from "./trade-receipt.js";

test("direct CASH Buy makes room for Janus without increasing the quoted priority fee", () => {
  const f = sample(false, { currency: "CASH" });
  const msg = TransactionMessage.decompile(f.msg);
  const cost = 6363n;
  msg.instructions.unshift(
    ComputeBudgetProgram.setComputeUnitLimit({ units: 200000 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: cost }),
  );
  const tx = new VersionedTransaction(msg.compileToV0Message());
  const quote = {
    ...f.order,
    transaction: Buffer.from(tx.serialize()).toString("base64"),
  };
  const sized = sizeWorldCashBuy(f.terms, quote);
  const decoded = VersionedTransaction.deserialize(
    Buffer.from(sized.transaction!, "base64"),
  );
  const [limitIx, priceIx] = decoded.message.compiledInstructions;
  const units = BigInt(Buffer.from(limitIx!.data).readUInt32LE(1));
  assert.ok(units >= 262242n);
  assert.ok(
    units * Buffer.from(priceIx!.data).readBigUInt64LE(1) <= 200000n * cost,
  );
  assert.deepEqual(
    decoded.message.compiledInstructions.slice(2),
    VersionedTransaction.deserialize(
      tx.serialize(),
    ).message.compiledInstructions.slice(2),
  );
  assert.equal(sizeWorldCashBuy(f.terms, sized), sized);
  assert.equal(
    sizeWorldCashBuy({ ...f.terms, currency: "USDC" }, quote),
    quote,
  );
  assert.equal(sizeWorldCashBuy({ ...f.terms, side: "SELL" }, quote), quote);
  assert.equal(
    sizeWorldCashBuy({ ...f.terms, cashConversion: true }, quote),
    quote,
  );
  tx.signatures[0]![0] = 1;
  const signed = {
    ...quote,
    transaction: Buffer.from(tx.serialize()).toString("base64"),
  };
  assert.equal(sizeWorldCashBuy(f.terms, signed), signed);
});

test("World Max distinguishes empty balances from unavailable sources and preserves local funds", async () => {
  const f = sample(false, { currency: "USDC", side: "BUY" });
  let unavailable = false;
  let local = 0n;
  const core = worldCore({
    policy: f.policy,
    admit: async () => {},
    now: () => fixtureTime * 1000,
    sources: async () => {
      if (unavailable) throw Error("offline");
      return [];
    },
    store: {
      recent: async () => [],
      held: async () => () => 0n,
    } as unknown as Store,
    provider: {
      ...worldProvider("fixture"),
      market: async () => f.market,
      positions: async () => {
        throw Error("offline");
      },
      order: async () => f.order,
    },
    chain: {
      account: f.account,
      holdings: async () => [{ mint: USDC, amount: local, decimals: 6 }],
      height: async () => 499,
      receipt: async () => null,
    },
    budget: async () => {
      throw Error("unexpected execution");
    },
  });
  const max = () => core.capacity(f.scope, f.intent, "max", []);
  assert.equal((await max()).plan, null);
  unavailable = true;
  await assert.rejects(max(), /portfolio_unavailable/);
  local = BigInt(f.intent.amountRaw);
  assert.ok((await max()).plan);
});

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

test("real World fractional micro-USD marks don't invalidate positions; burns and redirected redemptions stay distinct", () => {
  const f = sample();
  const market = {
    marketTicker: "WXPRESNOM-28R-JVAN",
    eventTicker: "WXPRESNOM-28R",
    marketTitle: "Presidential nominee",
    outcomeMint: f.terms.tokenId.slice(6),
    outcome: "yes",
    settlementMint: CASH,
  };
  const row = {
    ...market,
    size: "28696987",
    avgEntryPrice: "0.348468",
    costBasisUsd: "10000000",
    marketValueUsd: "9040059.98954938",
    markPrice: "0.31501774",
    status: "active",
  };
  const p = positionPage.parse({ positions: [row] }).positions[0];
  assert.ok(p);
  assert.equal(p.marketValueUsd, "9040060");
  assert.equal(p.size, "28696987");
  assert.equal(
    positionPage.safeParse({ positions: [{ ...row, size: "0.9" }] }).success,
    false,
  );
  const e = { ...market, signature: f.sig, blockTimestamp: fixtureTime };
  const rows = activityRows(
    activityPage.parse({
      activity: [
        {
          ...e,
          kind: "burn",
          eventIndex: 0,
          side: "burn_yes",
          outcomeAmount: "4369336",
          totalUsd: "0",
          realizedPnlUsd: "-1999999.9999999999999999999999",
        },
        {
          ...e,
          kind: "redeem",
          eventIndex: 1,
          side: "redeem_yes",
          outcomeAmount: "11323178",
          totalUsd: "11323178",
          receiver: USDC,
          isAutoRedeem: true,
          realizedPnlUsd: "6323177.9999999999999999999998",
        },
      ],
    }),
  ).items;
  assert.equal(rows[0]?.creditedRaw, "0");
  assert.equal(rows[1]?.creditedRaw, null);
  assert.equal(rows[0]?.action, "BURN");
  assert.equal(rows[1]?.receiver, USDC);
  assert.equal(rows[1]?.settlementRaw, "11323178");
  assert.notEqual(rows[1]?.receiver, f.scope.wallet);
});

test("World settlement reaches later targeted receipts, limits parallelism and fails closed on gaps", async () => {
  const items = Array.from({ length: 9 }, (_, i) => ({
    kind: "redeem" as const,
    receiver: "owner",
    tokenId: "world:mint",
    sharesRaw: "1",
    signature: String(i),
    creditedRaw: null,
  }));
  let active = 0,
    peak = 0;
  const seen: string[] = [];
  const lookup = async (sig: string) => {
    seen.push(sig);
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    if (sig === "1") throw Error("unavailable");
    return null;
  };
  assert.equal(
    await verifyRedemptions(items, "owner", undefined, lookup),
    true,
  );
  assert.equal(seen.length, 4);
  seen.length = 0;
  const firstItem = items[0];
  assert.ok(firstItem);
  assert.equal(
    await verifyRedemptions(
      [...items, { ...firstItem, tokenId: "world:other" }],
      "owner",
      "mint",
      lookup,
    ),
    true,
  );
  assert.deepEqual(seen, ["1", "2", "3", "4", "5", "6", "7", "8"]);
  assert.equal(peak, 4);
  const unidentified = { ...firstItem, receiver: null };
  assert.equal(
    await verifyRedemptions([unidentified], "owner", "mint", lookup),
    true,
  );
  assert.equal(
    await verifyRedemptions([unidentified], "owner", "other", lookup),
    false,
  );
  assert.equal(await verifyRedemptions(items, "other", "mint", lookup), false);
});

test("redemption credit never assigns a combined CASH delta to two different outcomes", async () => {
  const f = sample();
  const { wallet } = f.scope;
  const entry = (accountIndex: number, mint: string, amount: string) => ({
    accountIndex,
    mint,
    owner: wallet,
    uiTokenAmount: { amount, decimals: 6 },
  });
  const tx = {
    transaction: {
      signatures: [f.sig],
      message: { instructions: [{ programId: program.toBase58() }] },
    },
    meta: {
      err: null,
      preBalances: [10, 5, 8],
      postBalances: [0, 5, 0],
      preTokenBalances: [entry(0, f.terms.outputMint, "11323178")],
      postTokenBalances: [entry(1, CASH, "11323178")],
    },
  };
  const item = {
    kind: "redeem" as const,
    tokenId: f.terms.tokenId,
    sharesRaw: "11323178",
    receiver: wallet,
    signature: f.sig,
  };
  assert.equal(
    redemptionCredit(wallet, item, {
      ...tx,
      meta: { ...tx.meta, preBalances: [10, 0, 8] },
    }),
    "11323178",
  );
  assert.equal(redemptionCredit(wallet, { ...item, receiver: USDC }, tx), null);
  tx.meta.preBalances[1] = 0;
  const later = Array.from({ length: 5 }, (_, i) => ({
    ...item,
    signature: i === 4 ? item.signature : String(i),
    creditedRaw: null as string | null,
  }));
  assert.equal(
    await verifyRedemptions(
      later,
      wallet,
      item.tokenId.slice(6),
      async (sig) => (sig === item.signature ? tx : null),
    ),
    true,
  );
  assert.equal(later[4]?.creditedRaw, "11323178");
  tx.meta.preTokenBalances.push(
    entry(2, Keypair.generate().publicKey.toBase58(), "12"),
  );
  assert.equal(redemptionCredit(wallet, item, tx), null);
});

test("confirmed simulation waits out RPC lag or a fresh blockhash without changing the quote", async (t) => {
  const calls: string[] = [];
  let reason:
    | "lag"
    | "blockhash"
    | "crossedBlockhash"
    | "crossed"
    | "skew"
    | "failed"
    | "other"
    | "stale" = "lag";
  const input = {
    rpcUrls: ["https://example.invalid"],
    timeoutMs: 2000,
    addresses: ["payer"],
    transaction: "unsigned",
    walletAtaCreations: [undefined],
    minContextSlot: 100,
  };
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: string, init: RequestInit) => {
      const { method, params } = JSON.parse(String(init.body));
      const first = calls.length < 2;
      calls.push(method);
      assert.equal(params[1].commitment, "confirmed");
      assert.equal(params[1].minContextSlot, 100);
      const pre = method === "getMultipleAccounts";
      if (!pre) {
        assert.equal(method, "simulateTransaction");
        assert.equal(params[0], input.transaction);
        assert.equal(params[1].sigVerify, false);
        assert.equal(params[1].innerInstructions, true);
        assert.equal(params[1].replaceRecentBlockhash, undefined);
      }
      if (
        (first && reason === "lag") ||
        reason === "other" ||
        reason === "stale"
      ) {
        return Response.json({
          error: {
            code: reason === "other" ? -32602 : -32016,
            message: "provider error",
          },
        });
      }
      const slot =
        (reason === "skew" && pre && calls.length <= 4) ||
        (first &&
          ((pre && reason === "crossed") ||
            (!pre && reason === "crossedBlockhash")))
          ? 101
          : 102;
      return Response.json({
        result: {
          context: { slot },
          value: pre
            ? [{ lamports: 50000 }]
            : {
                err:
                  reason === "failed"
                    ? { InstructionError: [0, "InvalidArgument"] }
                    : first &&
                        (reason === "blockhash" ||
                          reason === "crossedBlockhash")
                      ? "BlockhashNotFound"
                      : null,
                fee: 10000,
                accounts: [{ lamports: 40000 }],
              },
        },
      });
    },
  );
  for (reason of ["lag", "blockhash", "crossedBlockhash", "crossed"] as const) {
    calls.length = 0;
    const value = await simulateSolanaPayer(input);
    assert.ok(value && typeof value === "object" && value.cost === 10000n);
    assert.deepEqual(calls, [
      "getMultipleAccounts",
      "simulateTransaction",
      "getMultipleAccounts",
      "simulateTransaction",
    ]);
  }
  reason = "skew";
  calls.length = 0;
  const converged = await simulateSolanaPayer(input);
  assert.ok(
    converged && typeof converged === "object" && converged.cost === 10000n,
  );
  assert.equal(calls.length, 6);
  calls.length = 0;
  assert.equal(
    await simulateSolanaPayer({ ...input, timeoutMs: 100 }),
    "simulation_not_ready",
  );
  assert.equal(calls.length, 4);
  reason = "failed";
  calls.length = 0;
  assert.equal(await simulateSolanaPayer(input), null);
  assert.equal(calls.length, 2);
  reason = "other";
  calls.length = 0;
  await assert.rejects(simulateSolanaPayer(input), /provider error/);
  assert.equal(calls.length, 2);
  reason = "stale";
  calls.length = 0;
  assert.equal(await simulateSolanaPayer(input), "simulation_not_ready");
  assert.equal(calls.length, 6);
  calls.length = 0;
  assert.equal(
    await simulateSolanaPayer({ ...input, timeoutMs: 100 }),
    "simulation_not_ready",
  );
  assert.equal(calls.length, 2);
});

test("prepare refreshes an inconsistent CASH leg once, never a save or a dispatch", async () => {
  for (const side of ["BUY", "SELL"] as const) {
    const f = sample(false, { side });
    const invalid = {
      ...f.order,
      routePlan: [
        {
          inputMint: f.terms.inputMint,
          outputMint: CASH,
          inAmount: f.intent.amountRaw,
          outAmount: "1000000",
        },
        {
          inputMint: CASH,
          outputMint: f.terms.outputMint,
          inAmount: "1000003",
          outAmount: f.order.outAmount,
        },
      ],
    };
    let quotes = 0,
      saves = 0,
      dispatches = 0;
    let saved: Ticket | undefined;
    const store = {
      find: async () =>
        saved
          ? {
              ticket: saved,
              state: "prepared",
              actualOutput: null,
              signature: null,
            }
          : null,
      held: async () => () => 0n,
      save: async (_scope: unknown, ticket: Ticket) => {
        saves++;
        saved = ticket;
        return {
          ticket,
          state: "prepared",
          actualOutput: null,
          signature: null,
        };
      },
    } as unknown as Store;
    const core = worldCore({
      store,
      policy: f.policy,
      admit: async () => {},
      now: () => fixtureTime * 1000,
      provider: {
        ...worldProvider("fixture"),
        market: async () => f.market,
        order: async (t) => {
          assert.deepEqual(t, f.terms);
          return ++quotes === 4
            ? {
                ...f.order,
                contextSlot: 125,
                routePlan: invalid.routePlan.map((leg, i) =>
                  i === 0 ? leg : { ...leg, inAmount: "1000000" },
                ),
              }
            : invalid;
        },
        land: async () => {
          dispatches++;
        },
      },
      chain: {
        account: f.account,
        holdings: async () => [
          { mint: f.terms.inputMint, amount: 2000000n, decimals: 6 },
        ],
        height: async () => 499,
        receipt: async () => null,
      },
      budget: async () => ({
        spendableRaw: 2000000n,
        availableLamports: 10000n,
        requiredLamports: 10000n,
      }),
    });
    await assert.rejects(core.prepare(f.scope, f.intent), /quote_mismatch/);
    assert.deepEqual([quotes, saves, dispatches], [2, 0, 0]);
    assert.equal((await core.prepare(f.scope, f.intent)).state, "prepared");
    assert.deepEqual([quotes, saves, dispatches], [4, 1, 0]);
    assert.equal(saved?.cashLeg, "1000000");
    assert.equal(saved?.contextSlot, 125);
  }
});
