import { checkTokenChanges, tradeAccounts } from "./trade-simulation.js";
import { worldCashLeg } from "./trade-contract.js";
import { buildRelayPlanningQuote } from "../funding-providers/relay/operation-plan.js";
import { createRelayReferenceCodec } from "../funding-providers/relay/reference-codec.js";
import solUsdc from "./fixtures/relay-sol-usdc.json" with { type: "json" };
import { RelayClient } from "../funding-providers/relay/client.js";
import { RelayWalletQuoteAdapter } from "../funding-providers/relay/wallet-adapter.js";
import { worldRelayQuote } from "../funding-providers/relay/world-quote-v3.js";
import quotes from "./world-relay.live.json" with { type: "json" };
import assert from "node:assert/strict";
import test from "node:test";
import { authority, program } from "./trade-signing.js";
import { pinnedWorldPolicy } from "./trade-host.js";
import orders from "./world-orders.live.json" with { type: "json" };
import hourly from "./fixtures/world-btc-hourly.json" with { type: "json" };
import { CASH } from "./catalog.js";
import { tradeIntent } from "./trade-contract.js";
import { withRelayClientSourceDebitPostcondition } from "../funding/execution/relay-client-source-debit.js";
import {
  RELAY_DEPOSITORY_V2,
  RELAY_APPROVAL_PROXY_V3,
} from "../funding-providers/relay/rehearsal.js";
import { RELAY_ROUTE_SPECS } from "../funding-providers/relay/mappings.js";
import {
  Keypair,
  TransactionInstruction,
  ComputeBudgetProgram,
} from "@solana/web3.js";
import {
  getAssociatedTokenAddressSync,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
} from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";
import {
  validateFundingIntentPolicy,
  fundingVenueReceiveEnabled,
} from "../funding/policies/funding-policy-v2.js";
import { observeSolanaRelayCredit } from "../funding/reconciliation/relay-destination-receipts.js";
import { buildSignalBotBuyStartParam } from "../services/signal-bot-mini-app-links.js";
import { USDC } from "./trade-contract.js";

function required<T>(value: T | undefined): T {
  if (value === undefined) throw Error("Missing World fixture data");
  return value;
}
// Unsigned 2026-12-21 WXBTC60M samples, synthetic wallet, opaque RecordId
// erased. Only the relevant prefixes of the public pool accounts are kept.
test("World hourly BTC: bind both pools, their vaults, action order and fees for BUY and SELL", async () => {
  const policy = pinnedWorldPolicy({
    lander: "LanderCPY8SMqLtqft8QHJSWe1efUTo8BSsqyGM6jXA",
    router: "dflow-v4",
    maxLamports: "1000000",
  });
  const states = new Map<string, { owner: string; data: Buffer }>();
  for (const { address, owner, bytes, prefix } of hourly.accounts) {
    const data = Buffer.alloc(bytes);
    Buffer.from(prefix, "base64").copy(data);
    states.set(address, { owner, data });
  }
  for (const [address, owner] of Object.entries(hourly.feeOwners)) {
    const data = Buffer.alloc(175);
    new PublicKey(CASH).toBuffer().copy(data);
    new PublicKey(owner).toBuffer().copy(data, 32);
    data[108] = 1;
    states.set(address, { owner: TOKEN_2022_PROGRAM_ID.toBase58(), data });
  }
  for (const o of hourly.orders) {
    const terms = { ...o.terms, ...tradeIntent.strip().parse(o.terms) };
    const keys = o.keys.split(" ").map((i) => {
      const meta = required(hourly.keys[Number(i)]);
      return {
        pubkey: new PublicKey(meta.slice(2)),
        isSigner: meta[0] === "s",
        isWritable: meta[1] === "w",
      };
    });
    const data = Buffer.from(o.hex, "hex");
    const route = new TransactionInstruction({
      programId: required(keys[5]).pubkey,
      keys,
      data,
    });
    const verify = () =>
      policy.verifyRoute({
        instructions: [route],
        terms,
        feePayer: terms.wallet,
        messageHash: "local",
        minOut: o.min,
        quotedOut: o.out,
        cashLeg: o.cashLeg,
        readAccount: async (key) => states.get(key) ?? null,
      });
    assert.equal(
      await verify(),
      true,
      terms.side + terms.currency + terms.outcome,
    );
    const start = o.cashLeg && terms.side === "BUY" ? 36 : 12;
    for (const index of [
      7, 10, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24,
    ]) {
      const meta = required(keys[start + index]);
      const original = meta.pubkey;
      meta.pubkey = PublicKey.default;
      assert.equal(await verify(), false, "account " + index);
      meta.pubkey = original;
    }
    for (const [index, offset] of [
      [3, 136],
      [13, 48],
      [17, 48],
      [20, 40],
      [20, 72],
      [10, 0],
    ] as const) {
      const state = required(
        states.get(required(keys[start + index]).pubkey.toBase58()),
      );
      const saved = Buffer.from(state.data);
      state.data.writeUInt8(state.data.readUInt8(offset) ^ 1, offset);
      assert.equal(await verify(), false, "binding " + index);
      state.data = saved;
      const owner = state.owner;
      state.owner = PublicKey.default.toBase58();
      assert.equal(await verify(), false, "owner " + index);
      state.owner = owner;
    }
    const candidate = data.indexOf(
      Buffer.from("390200000000000200", "hex"),
      89,
    );
    assert.ok(candidate >= 89);
    for (const offset of [5, 6, 7, 8, 9, 17, 18, 20]) {
      const old = data.readUInt8(candidate + offset);
      data.writeUInt8(old ^ 1, candidate + offset);
      assert.equal(await verify(), false, "route " + offset);
      data.writeUInt8(old, candidate + offset);
    }
  }
});

test("World v0 direct and multi-hop BUY/SELL: captured unsigned DFlow messages bind actual tokens and limits", async () => {
  const policy = pinnedWorldPolicy({
    lander: "LanderCPY8SMqLtqft8QHJSWe1efUTo8BSsqyGM6jXA",
    router: "dflow-v4",
    maxLamports: "1000000",
  });
  for (const o of orders.orders) {
    const terms = { ...o.terms, ...tradeIntent.strip().parse(o.terms) };
    const route = new TransactionInstruction({
      programId: new PublicKey(required(orders.keys[5]).slice(2)),
      data: Buffer.from(o.hex, "hex"),
      keys: o.keys.split(" ").map((k) => {
        const meta = required(orders.keys[Number(k)]);
        return {
          pubkey: new PublicKey(meta.slice(2)),
          isSigner: meta[0] === "s",
          isWritable: meta[1] === "w",
        };
      }),
    });
    const budget = o.budget.map(
      (data) =>
        new TransactionInstruction({
          programId: ComputeBudgetProgram.programId,
          keys: [],
          data: Buffer.from(data, "hex"),
        }),
    );
    const input = {
      instructions: [...budget, route],
      terms,
      feePayer: terms.wallet,
      messageHash: "local",
      minOut: o.min,
      quotedOut: o.out,
      cashLeg: o.cashLeg,
    };
    const verify = (
      p: Partial<Parameters<typeof policy.verifyRoute>[0]> = {},
    ) => policy.verifyRoute({ ...input, ...p });
    assert.equal(
      await verify(),
      true,
      terms.side + terms.currency + terms.outcome,
    );
    if (o.keys.split(" ").length === (o.cashLeg ? 56 : 32)) {
      // Model the extra JanusFi group in both direct and USDC routes.
      const worldStart = o.cashLeg && terms.side === "BUY" ? 36 : 12;
      const group = Buffer.alloc(123 + 36 * 3);
      Buffer.from("d1f9d03fb659bafe", "hex").copy(group);
      authority.toBuffer().copy(group, 8);
      new PublicKey(CASH).toBuffer().copy(group, 40);
      required(route.keys[worldStart + 7])
        .pubkey.toBuffer()
        .copy(group, 72);
      group.writeBigUInt64LE(1234n, 104);
      group.writeUInt32LE(3, 119);
      new PublicKey(terms.marketLedger).toBuffer().copy(group, 123 + 36);
      const [pubkey, bump] = PublicKey.findProgramAddressSync(
        [
          Buffer.from("group"),
          authority.toBuffer(),
          new PublicKey(CASH).toBuffer(),
          group.subarray(104, 112),
        ],
        program,
      );
      group[112] = bump;
      const meta = { pubkey, isWritable: false, isSigner: false };
      const keys = [...route.keys];
      keys.splice(worldStart + 20, 0, meta);
      const data = Buffer.from(route.data);
      const candidate = data.indexOf(Buffer.from("39010000000100", "hex"), 89);
      assert.ok(candidate >= 89);
      data[candidate + 6] = 1;
      data.writeUInt16LE(50, candidate + 18);
      const groupedRoute = new TransactionInstruction({ ...route, data, keys });
      const groupedInput = {
        instructions: [...budget, groupedRoute],
        readAccount: async (key: string) =>
          key === pubkey.toBase58()
            ? { owner: program.toBase58(), data: group }
            : null,
      };
      assert.equal(await verify(groupedInput), true);
      assert.equal(
        await verify({ ...groupedInput, readAccount: async () => null }),
        false,
      );
      for (const offset of [0, 8, 40, 72, 104, 112, 119, 123 + 36]) {
        group[offset] = required(group[offset]) ^ 1;
        assert.equal(await verify(groupedInput), false);
        group[offset] = required(group[offset]) ^ 1;
      }
      meta.isWritable = true;
      assert.equal(await verify(groupedInput), false);
      meta.isWritable = false;
      for (const field of [6, 16, 18]) {
        data[candidate + field] = required(data[candidate + field]) ^ 1;
        assert.equal(await verify(groupedInput), false);
        data[candidate + field] = required(data[candidate + field]) ^ 1;
      }
    }
    assert.equal(await verify({ minOut: "1" }), false);
    if (o.cashLeg) {
      assert.equal(await verify({ cashLeg: "1" }), false);
      const plan = [
        {
          inputMint: terms.inputMint,
          outputMint: CASH,
          inAmount: terms.amountRaw,
          outAmount: required(o.firstOut),
        },
        {
          inputMint: CASH,
          outputMint: terms.outputMint,
          inAmount: o.cashLeg,
          outAmount: o.out,
        },
      ];
      assert.equal(
        worldCashLeg(terms, { outAmount: o.out, routePlan: plan }),
        o.cashLeg,
      );
      const edited = Buffer.from(route.data);
      edited.writeBigUInt64LE(1n, terms.side === "BUY" ? 94 : 103);
      assert.equal(
        await verify({
          instructions: [
            new TransactionInstruction({ ...route, data: edited }),
          ],
        }),
        false,
      );
      const changed = Buffer.from(route.data);
      changed.writeBigUInt64LE(
        999999999n,
        terms.side === "BUY" ? changed.length - 25 : changed.length - 21,
      );
      assert.equal(
        await verify({
          instructions: [
            new TransactionInstruction({ ...route, data: changed }),
          ],
        }),
        false,
      );
    }
    const vault = route.keys.findIndex((k) =>
      k.pubkey.toBase58().startsWith("JanusX"),
    );
    assert.ok(vault >= 0);
    const old = required(route.keys[vault + 6]).pubkey;
    required(route.keys[vault + 6]).pubkey = required(route.keys[13]).pubkey;
    assert.equal(await verify(), false);
    required(route.keys[vault + 6]).pubkey = old;
    assert.equal(await verify({ terms: { ...terms, amountRaw: "1" } }), false);
    assert.equal(
      await verify({ terms: { ...terms, marketLedger: terms.wallet } }),
      false,
    );
    assert.equal(await verify({ instructions: [route, route] }), false);
    assert.equal(
      await verify({
        instructions: [
          ComputeBudgetProgram.setComputeUnitPrice({
            microLamports: 99999999999n,
          }),
          route,
        ],
      }),
      false,
    );
    for (const offset of [
      8,
      12,
      89,
      route.data.length - 12,
      route.data.length - 4,
      route.data.length - 1,
    ]) {
      const data = Buffer.from(route.data);
      data[offset] = required(data[offset]) ^ 1;
      assert.equal(
        await verify({
          instructions: [new TransactionInstruction({ ...route, data })],
        }),
        false,
      );
    }
    const dst = route.keys.find((k) =>
      k.pubkey.equals(
        getAssociatedTokenAddressSync(
          new PublicKey(terms.outputMint),
          new PublicKey(terms.wallet),
          false,
          terms.outputMint === USDC ? TOKEN_PROGRAM_ID : TOKEN_2022_PROGRAM_ID,
        ),
      ),
    );
    assert.ok(dst);
    dst.pubkey = Keypair.generate().publicKey;
    assert.equal(await verify(), false);
  }
});
test("World debit evidence is scoped to the validated V2 deposit; V3 is not assumed to be the receiver", () => {
  const routeId = "polygon-pusd-to-solana-usdc",
    asset = RELAY_ROUTE_SPECS[routeId].source;
  const receipt = (to: string, worldDestination: boolean) =>
    withRelayClientSourceDebitPostcondition({
      routeId,
      sourceAmount: { asset, raw: "1" },
      worldDestination,
      actionValidationResult: {
        signerAddress: "0x1111111111111111111111111111111111111111",
      },
      action: {
        kind: "evm_transaction",
        networkId: asset.networkId,
        to,
        actionId: "relay:deposit",
      } as Parameters<
        typeof withRelayClientSourceDebitPostcondition
      >[0]["action"],
    });
  assert.equal(receipt(RELAY_DEPOSITORY_V2, true).expectedSourceRaw, "1");
  assert.equal(
    receipt(RELAY_APPROVAL_PROXY_V3, true).expectedSourceRaw,
    undefined,
  );
  assert.equal(
    receipt(RELAY_DEPOSITORY_V2, false).expectedSourceRaw,
    undefined,
  );
});
test("World funding is opt-in and permits no delegation", () => {
  const policy = validateFundingIntentPolicy({
    version: 2,
    venues: ["world"],
    receive: {
      assets: ["solana:usdc", "polygon:pusd", "polygon:usdc", "base:usdc"],
      privy: false,
    },
    paused: false,
  });
  assert.ok(policy.ok, JSON.stringify(policy.issues));
  const runtime = policy.runtimePolicy;
  assert.equal(fundingVenueReceiveEnabled(runtime, "world"), true);
  assert.equal(runtime.venues[0]?.delegatedExecutionEnabled, false);
  assert.equal(runtime.routes.length, 3);
  assert.ok(runtime.routes.every((r) => r.destinationAsset.assetId === USDC));
  assert.ok(
    runtime.walletPreparation.every((w) => w.signerPath === "web_client"),
  );
  const start = buildSignalBotBuyStartParam({
    eventId: "world:BTC",
    marketId: "world:BTC-5",
    side: "NO",
    amountUsd: 5,
  });
  assert.equal(
    start,
    "b_" + Buffer.from("w:BTC|BTC-5|N|5").toString("base64url"),
  );
});
test("Relay credits only matched finalized Solana receipt, correct owner, signature, mint and delta", async () => {
  const owner = Keypair.generate().publicKey;
  const wallet = owner.toBase58();
  const ata = getAssociatedTokenAddressSync(
    new PublicKey(USDC),
    owner,
  ).toBase58();
  const sig = "A".repeat(87);
  const tx = {
    slot: 11,
    transaction: {
      signatures: [sig],
      message: { accountKeys: [ata], instructions: [{}] },
    },
    meta: {
      err: null,
      preTokenBalances: [],
      postTokenBalances: [
        {
          accountIndex: 0,
          mint: USDC,
          owner: wallet,
          uiTokenAmount: { amount: "100", decimals: 6 },
        },
      ],
      innerInstructions: [
        {
          index: 0,
          instructions: [
            {
              program: "spl-token",
              parsed: {
                type: "transfer",
                info: { amount: "100", source: "source", destination: ata },
              },
            },
          ],
        },
      ],
    },
  };
  const input = {
    asset: { networkId: "solana:mainnet", assetId: USDC, decimals: 6 },
    now: new Date(),
    transactionHashes: [sig, sig],
    destinationAddress: wallet,
  };
  const rpc = {
    transaction: async (request: {
      maxSupportedTransactionVersion?: number;
    }) => {
      // Equivalent to getTransaction returning -32015 for the v1 payout.
      assert.equal(request.maxSupportedTransactionVersion, 1);
      return { ...tx, version: 1 };
    },
    blockhash: async () => "block",
  };
  const events = await observeSolanaRelayCredit(input, rpc);
  assert.equal(events.length, 1);
  assert.equal(events[0].eventIndex, "inner:0:0");
  assert.equal(events[0].rawAmount, "100");
  for (const bad of [
    { ...input, destinationAddress: ata },
    { ...input, transactionHashes: ["B".repeat(87)] },
    { ...input, asset: { ...input.asset, assetId: wallet } },
  ])
    assert.deepEqual(await observeSolanaRelayCredit(bad, rpc), []);
  // A new USDC ATA followed by an outer transfer (Relay v1) is still
  // subject to exact owner, delta, finalized block and transfer checks.
  const source = tx.meta.innerInstructions[0].instructions[0];
  const direct = {
    ...tx,
    version: 1,
    transaction: {
      ...tx.transaction,
      message: {
        ...tx.transaction.message,
        instructions: [
          {
            program: "spl-associated-token-account",
            parsed: { type: "create" },
          },
          source,
        ],
      },
    },
    meta: { ...tx.meta, innerInstructions: [] },
  };
  const directRpc = { ...rpc, transaction: async () => direct };
  const [credit] = await observeSolanaRelayCredit(input, directRpc);
  assert.equal(credit?.eventIndex, "outer:1");
  assert.equal(credit?.rawAmount, "100");
  assert.deepEqual(
    await observeSolanaRelayCredit(input, {
      ...directRpc,
      blockhash: async () => null,
    }),
    [],
  );
  assert.deepEqual(
    await observeSolanaRelayCredit(input, {
      ...directRpc,
      transaction: async () => ({
        ...direct,
        meta: { ...direct.meta, err: "failed" },
      }),
    }),
    [],
  );
  tx.meta.postTokenBalances[0].uiTokenAmount.amount = "99";
  assert.deepEqual(await observeSolanaRelayCredit(input, rpc), []);
});

test("World Relay V3 preserves request and V2 deposit, recipient and fee semantics", async () => {
  const ids = [
    "base-usdc-to-solana-usdc",
    "polygon-usdc-to-solana-usdc",
    "polygon-pusd-to-solana-usdc",
  ] as const;
  for (const [index, { q, body }] of quotes.entries()) {
    const route = {
      ...RELAY_ROUTE_SPECS[required(ids[index % 3])],
      quoteMode:
        body.tradeType === "EXACT_INPUT"
          ? ("exact_input" as const)
          : ("expected_output" as const),
    };
    const client = new RelayClient({
      apiKey: "offline",
      quoteVersion: "world-v3",
      fetchImpl: async (url) => {
        assert.equal(String(url), "https://api.relay.link/quote/v3");
        return Response.json(q);
      },
    });
    const adapter = new RelayWalletQuoteAdapter(client);
    if (body.tradeType === "EXPECTED_OUTPUT")
      await assert.rejects(
        client.quote({
          ...body,
          tradeType: "EXPECTED_OUTPUT",
          amount: "4000000",
        }),
        /failed the pinned schema/,
      );
    const source = {
      kind: "owned_location" as const,
      location: {
        kind: "wallet",
        accountId: "test",
        locationId: "source",
        asset: route.source,
        details: { walletId: "test", address: body.user },
      },
    };
    const destination = {
      kind: "owned_location" as const,
      location: {
        kind: "venue_account",
        accountId: "test",
        locationId: "dest",
        asset: route.destination,
        details: { walletId: "test", address: body.recipient },
      },
    };
    const result = await adapter.quote({
      route,
      userAddress: body.user,
      recipientAddress: body.recipient,
      senderWalletId: "test",
      source,
      destination,
      sourceAmount: { asset: route.source, raw: q.details.currencyIn.amount },
      minimumOutput: {
        asset: route.destination,
        raw: body.tradeType === "EXACT_INPUT" ? "1" : "4950000",
      },
      quoteCorrelationId: "fixture-order",
      deadline: new Date(Date.now() + 30000),
    });
    assert.equal(result.routeShape, "relay-depository-v2-erc20");
    assert.equal(result.requestId, q.requestId);
    assert.equal(
      result.candidate.minimumOutput.raw,
      q.details.currencyOut.minimumAmount,
    );
    assert.equal(result.actions.length, 2);
    const bad = structuredClone(q);
    required(bad.protocol.v2.orderData.output.payments[0]).recipient =
      body.user;
    assert.equal(worldRelayQuote(bad), null);
    const zeroFee = structuredClone(q);
    zeroFee.fees.execution.usd = "-0.000001";
    assert.equal(worldRelayQuote(zeroFee), null);
    const noExecution = structuredClone(q);
    noExecution.fees.execution.amount = "0";
    noExecution.fees.execution.usd = "0";
    assert.equal(worldRelayQuote(noExecution), null);
    const corrupt = structuredClone(q);
    corrupt.protocol.v2.orderData.salt = "0x" + "59".repeat(32);
    assert.equal(worldRelayQuote(corrupt), null);
    const changed = structuredClone(q);
    required(changed.steps[0]).data.data += "aabb";
    assert.equal(worldRelayQuote(changed), null);
    const gas = structuredClone(q);
    gas.originGas.amount = "0";
    assert.equal(worldRelayQuote(gas), null);
    assert.equal(
      worldRelayQuote({ ...q, steps: [...q.steps, q.steps[0]] }),
      null,
    );
    assert.throws(() => worldRelayQuote({ ...q, gasless: true }));
  }
});

test("World simulation accepts exact token deltas and rejects any extra debit of existing CASH", () => {
  for (const o of orders.orders) {
    const terms = { ...o.terms, ...tradeIntent.strip().parse(o.terms) };
    const { accounts } = tradeAccounts(terms);
    const snapshot = (amounts: bigint[]) => [
      {},
      ...accounts.map(({ mint, program }, i) => {
        const b = Buffer.alloc(165);
        mint.toBuffer().copy(b);
        new PublicKey(terms.wallet).toBuffer().copy(b, 32);
        b.writeBigUInt64LE(required(amounts[i]), 64);
        b[108] = 1;
        return { owner: program, data: [b.toString("base64"), "base64"] };
      }),
    ];
    const before = snapshot([BigInt(terms.amountRaw), 0n, 99n]);
    checkTokenChanges(terms, o.min, before, snapshot([0n, BigInt(o.out), 99n]));
    if (terms.side === "BUY" && o.cashLeg) {
      const pre: unknown[] = [...before];
      pre[2] = null;
      pre[3] = null;
      const after = snapshot([0n, BigInt(o.out), 0n]);
      const dest = required(after[2]);
      assert.ok("data" in dest && Array.isArray(dest.data));
      const bytes = Buffer.from(required(dest.data[0]), "base64");
      bytes.writeUInt32LE(1, 129);
      new PublicKey(terms.marketLedger).toBuffer().copy(bytes, 133);
      const shell = {
        owner: "11111111111111111111111111111111",
        lamports: 0,
        executable: false,
        data: ["", "base64"],
      };
      const post = () => [
        ...after.slice(0, 2),
        { ...dest, data: [bytes.toString("base64"), "base64"] },
        shell,
      ];
      checkTokenChanges(terms, o.min, pre, post());
      const changedShell = [...post().slice(0, 3), { ...shell, lamports: 1 }];
      assert.throws(
        () => checkTokenChanges(terms, o.min, pre, changedShell),
        /simulation_failed/,
      );
      const existing = [...pre];
      existing[2] = before[2];
      assert.throws(
        () => checkTokenChanges(terms, o.min, existing, post()),
        /simulation_authority_changed/,
      );
      for (const field of [72, 121, 129, 133]) {
        bytes[field] = required(bytes[field]) ^ 1;
        assert.throws(
          () => checkTokenChanges(terms, o.min, pre, post()),
          /simulation_authority_changed/,
        );
        bytes[field] = required(bytes[field]) ^ 1;
      }
    }
    assert.throws(
      () => checkTokenChanges(terms, o.min, before, snapshot([0n, 1n, 99n])),
      /simulation_amount_mismatch/,
    );
    if (o.cashLeg)
      assert.throws(
        () =>
          checkTokenChanges(
            terms,
            o.min,
            before,
            snapshot([0n, BigInt(o.out), 98n]),
          ),
        /simulation_amount_mismatch/,
      );
  }
});

test("SOL-only World review freezes one exact, user-paid local conversion before Buy", async () => {
  const policy = validateFundingIntentPolicy({
    version: 2,
    venues: ["world"],
    receive: { assets: ["solana:sol", "solana:usdc"], privy: false },
    paused: false,
  });
  assert.ok(policy.ok, JSON.stringify(policy.issues));
  const spec = RELAY_ROUTE_SPECS["solana-sol-to-solana-usdc"];
  const route = policy.runtimePolicy.routes.find(
    (r) => r.routeId === spec?.routeId,
  );
  assert.ok(route && spec);
  const client = new RelayClient({
    apiKey: "offline",
    quoteVersion: "world-v3",
    fetchImpl: async (url, init) => {
      assert.equal(String(url), "https://api.relay.link/quote/v3");
      const body = JSON.parse(String(init?.body));
      assert.equal(body.amount, "20000000");
      assert.equal(body.refundTo, solUsdc.details.sender);
      assert.equal(body.tradeType, "EXACT_INPUT");
      return Response.json(solUsdc);
    },
  });
  const clock = new Date(
    (required(required(solUsdc.protocol.v2.orderData.inputs[0]).refunds[0])
      .deadline -
      120) *
      1000,
  );
  const owner = solUsdc.details.sender;
  const details = { walletId: "test", address: owner };
  const source = {
    kind: "owned_location" as const,
    location: {
      kind: "wallet",
      accountId: "test",
      locationId: "source",
      asset: spec.source,
      details,
    },
  };
  const target = {
    kind: "owned_location" as const,
    location: {
      kind: "venue_account",
      accountId: "test",
      locationId: "destination",
      asset: spec.destination,
      details: { ...details, venueId: "world" },
    },
  };
  const sourceAmount = { asset: spec.source, raw: "20000000" };
  const quoteCorrelationId = "world-native-test";
  const quote = await new RelayWalletQuoteAdapter(client, () => clock).quote({
    route: spec,
    userAddress: owner,
    recipientAddress: owner,
    senderWalletId: "test",
    source,
    destination: target,
    sourceAmount,
    minimumOutput: { asset: spec.destination, raw: "1000000" },
    quoteCorrelationId,
    deadline: new Date(clock.getTime() + 30000),
  });
  const request: Parameters<typeof buildRelayPlanningQuote>[0] = {
    destination: {
      target,
      venueId: "world",
      destinationId: "dest",
      externalRecipientId: null,
      recipientAddress: null,
      destinationLocationPatternId: route.destinationLocationPatternId,
      requiredAsset: spec.destination,
      spendability: null,
      venueBindingOption: null,
    },
    policyRevision: "test",
    profile: {
      walletId: "test",
      address: owner,
      networkId: "solana:mainnet",
      source: "embedded",
      signingModes: ["privy_authorization"],
      serverWalletRef: "test",
      sponsorshipPolicyIds: [],
    },
    quote,
    quoteCorrelationId,
    route,
    source: {
      componentId: "sol",
      sourceLocationPatternId: route.sourceLocationPatternId,
      safeLabel: "SOL",
      source,
      quoteInputAmount: sourceAmount,
      maximumSourceRaw: "21000000",
      maximumSlippageBps: 100,
      estimatedUsd: null,
      transferable: true,
      riskEligible: true,
      walletExecutionReady: true,
      nativeGasReady: true,
      freshness: "fresh",
    },
    codec: createRelayReferenceCodec({
      encryptionKey: Buffer.alloc(32, 1),
      lookupHmacKey: "a".repeat(64),
      keyVersion: 1,
    }),
  };
  const { commitPlan } = await buildRelayPlanningQuote(request);
  assert.equal(commitPlan.steps.length, 1);
  assert.equal(commitPlan.steps[0]?.payerRequirement, "user");
  assert.equal(commitPlan.steps[0]?.executorId, "wallet_profile_svm_v1");
  assert.equal(commitPlan.reservations[0]?.rawAmount, sourceAmount.raw);
  assert.equal(quote.candidate.minimumOutput.raw, "1111832");
  await assert.rejects(
    buildRelayPlanningQuote({
      ...request,
      route: { ...route, routeId: "other" },
    }),
    /Unsupported World Relay receipt/,
  );
});
