import { walletAtaRentShortfall } from "../services/solana-rpc.js";
import { SOLANA_MAINNET_CAIP2 } from "../lib/chain-identifiers.js";
import { findPrivySource } from "./network-payments.js";
import {
  instructionHash,
  absentExternalDeposit,
  inspectNetworkSettlement,
  readNetworkReceipt,
  type Payment,
} from "./network-payments.js";
test("expired external deposit needs consistent negative Relay and chain evidence", async () => {
  const missing = async () => null;
  let observed = 0;
  const waiting = { status: "waiting", requestId: "example" } as const;
  const check = (
    patch: Partial<Parameters<typeof absentExternalDeposit>[1]> = {},
    height = 101,
    history: () => Promise<{ confirmationStatus: string } | null> = missing,
    readAgain: () => Promise<unknown> = missing,
  ) =>
    absentExternalDeposit(
      "example",
      { ...waiting, ...patch },
      100,
      async () => height,
      history,
      readAgain,
      async () => {
        observed++;
      },
    );
  assert.equal(await check(), true);
  assert.equal(await check({}, 100), false);
  assert.equal(await check({ status: "success" }), false);
  assert.equal(await check({ requestId: "unrelated" }), false);
  assert.equal(await check({ inTxHashes: ["deposit"] }), false);
  assert.equal(await check({ txHashes: ["delivery"] }), false);
  assert.equal(
    await check({}, 101, async () => ({ confirmationStatus: "processed" })),
    false,
  );
  assert.equal(
    await check({}, 101, missing, async () => ({ slot: 10 })),
    false,
  );
  assert.equal(observed, 1);
  assert.equal(
    await check({}, 101, async () => ({ confirmationStatus: "finalized" })),
    false,
  );
  assert.equal(observed, 2);
  await assert.rejects(
    check({}, 101, async () => {
      throw Error("timeout");
    }),
    /timeout/,
  );
});
import { findWithdrawalOwner } from "../funding/reconciliation/relay-destination-receipts.js";
import bs58 from "bs58";
import { solanaConversionQuote } from "../funding-providers/relay/world-quote-v3.js";
import { validateRelaySolanaDirectQuote } from "../funding-providers/relay/solana-rehearsal.js";
import {
  RELAY_ROUTE_SPECS,
  resolveRelaySolanaDirectDestinationContract,
} from "../funding-providers/relay/mappings.js";
import { CASH } from "./cash.js";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  readNetworkPayment,
  signExternalNetworkPayment,
  unavailableNetworkRoute,
} from "./network-relay.js";
import { RelayClientError } from "../funding-providers/relay/client.js";

test("only an unavailable route suggests a different source or SOL deposit", () => {
  const http = (status: number) =>
    new RelayClientError("response", "http_error", status === 429, status);
  assert.equal(unavailableNetworkRoute(http(400)), true);
  assert.equal(unavailableNetworkRoute(http(401)), false);
  assert.equal(unavailableNetworkRoute(http(429)), false);
  assert.equal(unavailableNetworkRoute(new Error("timeout")), false);
});
import {
  Keypair,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import { solanaPrefundExecuteBodySchema } from "../schemas/embedded-wallets.js";

test("external network payment binds the wallet, message, and signature mode", () => {
  const payer = Keypair.generate();
  const wallet = payer.publicKey.toBase58();
  const build = () =>
    new VersionedTransaction(
      new TransactionMessage({
        payerKey: payer.publicKey,
        recentBlockhash: Keypair.generate().publicKey.toBase58(),
        instructions: [],
      }).compileToV0Message(),
    );
  const encode = (tx: VersionedTransaction) =>
    Buffer.from(tx.serialize()).toString("base64");
  const tx = build();
  const unsigned = encode(tx);
  tx.sign([payer]);
  const signature = bs58.encode(tx.signatures[0]);
  assert.equal(
    signExternalNetworkPayment(unsigned, wallet, signature),
    encode(tx),
  );
  assert.throws(() =>
    signExternalNetworkPayment(encode(build()), wallet, signature),
  );
  assert.throws(() =>
    signExternalNetworkPayment(
      unsigned,
      Keypair.generate().publicKey.toBase58(),
      signature,
    ),
  );
  assert.throws(() =>
    signExternalNetworkPayment(encode(tx), wallet, signature),
  );
  const body = { executionKey: "test", signedRequests: [] };
  const embedded = {
    ...body,
    signedRequests: [{ id: "id", signature: "embedded" }],
  };
  assert.equal(solanaPrefundExecuteBodySchema.safeParse(body).success, false);
  assert.equal(
    solanaPrefundExecuteBodySchema.safeParse(embedded).success,
    true,
  );
  assert.equal(
    solanaPrefundExecuteBodySchema.safeParse({
      ...body,
      externalSignature: signature,
    }).success,
    true,
  );
  assert.equal(
    solanaPrefundExecuteBodySchema.safeParse({
      ...embedded,
      externalSignature: signature,
    }).success,
    false,
  );
});
import { isRelaySolanaSponsorAction } from "../funding-providers/relay/solana-sponsorship.js";

// Unsigned V3 responses: public sample wallet, no credentials, signatures
// or live status references. Protocol terms are retained to check the hash.
for (const currency of ["USDC", "CASH"] as const) {
  const read = () =>
    JSON.parse(
      readFileSync(
        new URL(
          "./fixtures/relay-" + currency.toLowerCase() + "-sol.json",
          import.meta.url,
        ),
        "utf8",
      ),
    );
  const request = {
    currency,
    wallet: read().details.sender,
    spendCap: 500000n,
    target: 3500000n,
    floor: 3000000n,
    maxOutput: 4000000n,
  };
  test(currency + " -> SOL only prepares one pinned Relay deposit", () => {
    const raw = read();
    const { action, quote } = readNetworkPayment(request, raw);
    assert.equal(quote.sourceAmountRaw, BigInt(raw.details.currencyIn.amount));
    assert.equal(quote.minimumOutputRaw, 3465000n);
    assert.equal(action.instructions.length, 1);
    for (const field of ["topupGas", "depositFeePayer", "gasless"]) {
      assert.throws(() =>
        readNetworkPayment(request, {
          ...raw,
          details: { ...raw.details, [field]: false },
        }),
      );
    }
    const broken = read();
    broken.requestId = "missing";
    broken.steps[0].check.endpoint = "/intents/status/v3?requestId=missing";
    assert.throws(
      () => readNetworkPayment(request, broken),
      /status reference/,
    );
    for (const index of [0, 3, 6]) {
      const altered = read();
      altered.steps[0].data.instructions[0].keys[index].pubkey = request.wallet;
      assert.throws(() => readNetworkPayment(request, altered));
    }
    assert.equal(isRelaySolanaSponsorAction(action, request.wallet), true);
    assert.throws(() =>
      readNetworkPayment(
        { ...request, spendCap: quote.sourceAmountRaw - 1n },
        raw,
      ),
    );
    assert.throws(() =>
      readNetworkPayment(
        { ...request, floor: quote.minimumOutputRaw + 1n },
        raw,
      ),
    );
    assert.throws(() =>
      readNetworkPayment(
        { ...request, currency: currency === "CASH" ? "USDC" : "CASH" },
        raw,
      ),
    );
  });
  test(
    currency +
      " -> SOL rejects extra instructions, wrong refund and stale order hashes",
    () => {
      const extra = read();
      extra.steps[0].data.instructions.push(
        extra.steps[0].data.instructions[0],
      );
      assert.throws(() => readNetworkPayment(request, extra));
      const wrong = read();
      wrong.protocol.v2.orderData.inputs[0].refunds[1].recipient =
        wrong.steps[0].data.instructions[0].keys[3].pubkey;
      assert.throws(() => readNetworkPayment(request, wrong));
      const hash = read();
      hash.protocol.v2.orderData.output.deadline++;
      assert.throws(() => readNetworkPayment(request, hash), /order hash/);
    },
  );
}

test("World native SOL funding pins signer, vault, gross debit, USDC floor and refund", () => {
  const raw = JSON.parse(
    readFileSync(
      new URL("./fixtures/relay-sol-usdc.json", import.meta.url),
      "utf8",
    ),
  );
  const route = RELAY_ROUTE_SPECS["solana-sol-to-solana-usdc"];
  assert.ok(route?.worldFundingOnly);
  const sol = "11111111111111111111111111111111";
  const request = {
    quote: raw,
    user: raw.details.sender,
    recipient: raw.details.recipient,
    destination: resolveRelaySolanaDirectDestinationContract(route),
    sourceCurrency: sol,
    authorizedSourceAmountRaw: 20000000n,
    minimumOutputFloorRaw: 1000000n,
    expectedOutputTargetRaw: 1000000n,
    amountMode: "exact_input",
  } as const;
  const parsed = validateRelaySolanaDirectQuote(request);
  assert.equal(parsed.minimumOutputRaw, 1111832n);
  const quote = solanaConversionQuote(raw, sol);
  assert.equal(quote.fees?.relayer?.amount, "1266984");
  assert.equal(quote.fees?.relayer?.amountUsd, "0.075948");
  const missingFees = structuredClone(raw);
  for (const name of ["execution", "platform", "swap"])
    missingFees.fees[name].amount = "0";
  assert.throws(() => solanaConversionQuote(missingFees, sol));
  assert.throws(() => solanaConversionQuote(raw, CASH));
  assert.throws(() =>
    validateRelaySolanaDirectQuote({ ...request, recipient: CASH }),
  );
  assert.throws(() =>
    validateRelaySolanaDirectQuote({
      ...request,
      authorizedSourceAmountRaw: 19999999n,
    }),
  );
  for (const index of [0, 3]) {
    const changed = structuredClone(raw);
    changed.steps[0].data.instructions[0].keys[index].pubkey = CASH;
    assert.throws(() =>
      validateRelaySolanaDirectQuote({ ...request, quote: changed }),
    );
  }
  raw.protocol.v2.orderData.inputs[0].refunds[0].recipient = CASH;
  assert.throws(() => validateRelaySolanaDirectQuote(request));
});

test("Relay withdrawal pins exact CASH, destination USDC and both controlled refunds", () => {
  const raw = JSON.parse(
    readFileSync(
      new URL("./fixtures/relay-cash-usdc.json", import.meta.url),
      "utf8",
    ),
  );
  const route = RELAY_ROUTE_SPECS["solana-cash-to-solana-usdc"];
  assert.ok(route);
  const quote = solanaConversionQuote(raw, CASH);
  const request = {
    quote: raw,
    user: raw.details.sender,
    recipient: raw.details.recipient,
    destination: resolveRelaySolanaDirectDestinationContract(route),
    sourceCurrency: CASH,
    authorizedSourceAmountRaw: 2200000n,
    minimumOutputFloorRaw: 2000000n,
    expectedOutputTargetRaw: 2000000n,
    amountMode: "exact_input",
  } as const;
  assert.equal(
    validateRelaySolanaDirectQuote(request).expectedOutputRaw,
    2123134n,
  );
  assert.equal(quote.fees?.relayer?.amount, "76866");
  assert.equal(quote.fees?.relayer?.amountUsd, "0.076866");
  const misleading = structuredClone(raw);
  misleading.details.currencyOut.amountUsd =
    misleading.details.currencyIn.amountUsd;
  for (const fee of ["execution", "swap", "platform"])
    misleading.fees[fee].usd = "0";
  assert.equal(
    solanaConversionQuote(misleading, CASH).fees?.relayer?.amountUsd,
    "0.076866",
  );
  assert.throws(() =>
    validateRelaySolanaDirectQuote({ ...request, recipient: CASH }),
  );
  assert.throws(() =>
    validateRelaySolanaDirectQuote({
      ...request,
      authorizedSourceAmountRaw: 2200001n,
    }),
  );
  raw.protocol.v2.orderData.inputs[0].refunds[1].recipient = CASH;
  assert.throws(() => validateRelaySolanaDirectQuote(request));
});

test("Relay credits require matched source, system transfer and exact recipient; refund is not a Buy", async () => {
  const source = bs58.encode(Buffer.alloc(64, 1)),
    destination = bs58.encode(Buffer.alloc(64, 2));
  const owner = bs58.encode(Buffer.alloc(32, 3)),
    solver = bs58.encode(Buffer.alloc(32, 4));
  const row: Payment = {
    payment_key: "fixture",
    wallet_address: owner,
    source_mint: CASH,
    source_raw: "230989",
    minimum_lamports: "3465000",
    request_ciphertext: "unused",
    source_signature: source,
    payment_state: "pending",
  };
  const amounts = (amount: string) => [
    {
      mint: CASH,
      owner,
      accountIndex: 1,
      uiTokenAmount: { amount, decimals: 6 },
    },
  ];
  const accountKeys = [{ pubkey: owner }, { pubkey: solver }];
  const instruction = {
    programId: solver,
    accounts: [owner, solver],
    data: "deposit",
  };
  const expected = {
    requestId: "fixture",
    instructionHash: instructionHash(instruction),
  };
  const deposit = {
    slot: 1,
    transaction: {
      signatures: [source],
      message: { accountKeys, instructions: [instruction] },
    },
    meta: {
      err: null,
      preBalances: [0, 0],
      postBalances: [0, 0],
      preTokenBalances: amounts(row.source_raw),
      postTokenBalances: amounts("0"),
    },
  };
  const info = { destination: owner, source: solver, lamports: 3500000 };
  const credit = {
    version: 1,
    slot: 2,
    transaction: {
      signatures: [destination],
      message: {
        accountKeys,
        instructions: [
          {
            programId: "11111111111111111111111111111111",
            parsed: { type: "transfer", info },
          },
        ],
      },
    },
    meta: { err: null, preBalances: [0, 3500000], postBalances: [3500000, 0] },
  };
  const inspect = (
    receipt: unknown,
    status: "success" | "refund" | "failure" = "success",
  ) =>
    inspectNetworkSettlement(
      row,
      expected,
      { status, inTxHashes: [source], txHashes: [destination] },
      (id) =>
        readNetworkReceipt(
          { rpcUrls: [], timeoutMs: 1500 },
          id,
          async (request) => {
            if (request.signature === source) return deposit;
            assert.equal(request.signature, destination);
            assert.equal(request.maxSupportedTransactionVersion, 1);
            return receipt;
          },
        ),
    );
  assert.equal((await inspect(credit))?.state, "confirmed");
  assert.equal(
    await inspect({ ...credit, meta: { ...credit.meta, err: "failed" } }),
    null,
  );
  assert.equal(
    await inspect({
      ...credit,
      meta: { ...credit.meta, postBalances: [3500001, 0] },
    }),
    null,
  );
  assert.equal(await inspect(null), null);
  row.source_signature = null;
  instruction.data = "unrelated";
  assert.equal(await inspect(credit), null);
  instruction.data = "deposit";
  assert.equal((await inspect(credit))?.state, "confirmed");
  info.destination = solver;
  assert.equal(await inspect(credit), null);
  const refund = {
    ...deposit,
    transaction: { ...deposit.transaction, signatures: [destination] },
    meta: {
      ...deposit.meta,
      preTokenBalances: amounts("0"),
      postTokenBalances: amounts("230988"),
    },
  };
  assert.equal(await inspect(refund, "failure"), null);
  assert.equal((await inspect(refund, "refund"))?.state, "partial_refund");
  assert.equal(await inspect(refund), null);
  refund.meta.postTokenBalances = amounts(row.source_raw);
  assert.equal((await inspect(refund, "refund"))?.state, "refunded");
  const proof = {
    fingerprint: "fixture",
    matchesAddress: (value: string) => value === owner,
  };
  assert.equal(findWithdrawalOwner(refund.meta, CASH, proof), owner);
  assert.equal(findWithdrawalOwner(refund.meta, solver, proof), null);
  assert.equal(
    findWithdrawalOwner(refund.meta, CASH, {
      ...proof,
      matchesAddress: () => false,
    }),
    null,
  );
});

test("Privy source recovery accepts only one transaction bound to this wallet, network and reference", () => {
  const record = {
    wallet_id: "w",
    reference_id: "k",
    transaction_hash: bs58.encode(Buffer.alloc(64, 3)),
    caip2: SOLANA_MAINNET_CAIP2,
    status: "broadcasted",
  };
  assert.deepEqual(findPrivySource([record], "w", "k"), record);
  for (const rows of [
    [],
    [record, record],
    [{ ...record, caip2: "other" }],
    [{ ...record, wallet_id: "other" }],
    [{ ...record, reference_id: "other" }],
  ])
    assert.equal(findPrivySource(rows, "w", "k"), null);
});

test("World USDC Max: distinguish router-created CASH ATA rent from swap failures", () => {
  const err = { InstructionError: [2, { Custom: 1 }] };
  const system = "11111111111111111111111111111111";
  const logs = [
    "Program " + system + " invoke [3]",
    "Transfer: insufficient lamports 413363, need 780225",
    "Program " + system + " failed: custom program error: 0x1",
  ];
  const ata = {
    stackHeight: 2,
    programId: "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
    parsed: {
      type: "create",
      info: { wallet: "owner", source: "owner", account: "cash" },
    },
  };
  const create = {
    stackHeight: 3,
    programId: system,
    parsed: {
      type: "createAccount",
      info: { source: "owner", newAccount: "cash", lamports: 780225 },
    },
  };
  const matches = (instructions: unknown[], index = 2, cash: unknown = null) =>
    walletAtaRentShortfall(
      err,
      logs,
      ["owner", "usdc", "shares", "cash"],
      [{}, {}, null, cash],
      [undefined, undefined, undefined],
      [{ index, instructions }],
    );
  const trace = [ata, { stackHeight: 3 }, create];
  assert.ok(matches(trace));
  assert.equal(matches(trace, 1), false);
  assert.equal(matches(trace, 2, {}), false);
  assert.equal(matches([create]), false);
  assert.equal(matches([ata, create, {}]), false);
  assert.equal(matches([{ ...ata, programId: "other" }, create]), false);
  for (const change of [
    { source: "pool" },
    { newAccount: "shares" },
    { lamports: 1 },
  ])
    assert.equal(
      matches([
        ata,
        {
          ...create,
          parsed: {
            ...create.parsed,
            info: { ...create.parsed.info, ...change },
          },
        },
      ]),
      false,
    );
});

test("Only a validated missing wallet ATA with a failed System rent transfer requests SOL", () => {
  const err = { InstructionError: [1, { Custom: 1 }] };
  const system = "Program 11111111111111111111111111111111";
  const logs = [
    system + " invoke [2]",
    "Transfer: insufficient lamports 1400000, need 2039280",
    system + " failed: custom program error: 0x1",
  ];
  const args = [
    ["owner", "missing"],
    [{}, null],
    [undefined, "missing"],
  ] as const;
  assert.ok(walletAtaRentShortfall(err, logs, ...args));
  assert.equal(walletAtaRentShortfall(err, [], ...args), false);
  assert.equal(
    walletAtaRentShortfall(err, logs, args[0], [{}, {}], args[2]),
    false,
  );
  assert.equal(
    walletAtaRentShortfall(err, logs, args[0], args[1], ["missing", undefined]),
    false,
  );
});
