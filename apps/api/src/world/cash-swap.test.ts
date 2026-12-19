import test from "node:test";
import assert from "node:assert/strict";
import { VersionedTransaction } from "@solana/web3.js";
import { sha, inspectOrder } from "./trade-signing.js";
import { CASH } from "./cash.js";
import { USDC } from "./trade-contract.js";
import {
  cashSwapMessage,
  cashSwapInstructions,
  parseCashQuote,
} from "./cash-swap.js";
const terms = {
  requestId: "bfef99ba-24d2-48f5-8a72-e484dc01c703",
  wallet: "YrBwVdWiWkVh8jULZLRdVnaZKuTmDS96VMfUUNQYc4f",
  amountRaw: "5000000",
  inputMint: USDC,
  outputMint: CASH,
  cashConversion: true,
  currency: "USDC",
  slippageBps: 100,
  side: "BUY",
  marketId: "world:test",
  tokenId: "world:token",
  marketLedger: "ledger",
  outcome: "YES",
} as const;
const out = "5000191";
test("CASH → USDC binds Token-2022 fee, direction, tick arrays and output account", () => {
  const reverse = {
    ...terms,
    currency: "CASH",
    inputMint: CASH,
    outputMint: USDC,
  } as const;
  const message = cashSwapMessage(
    reverse,
    "4997812",
    "11111111111111111111111111111111",
  );
  assert.equal(
    sha(message.serialize()),
    "ddab14a17f2edc12c38601a4299dbf0406f5be87feb55634e3e453f05bd8933b",
  );
  const instructions = cashSwapInstructions(reverse, "4997812")
    .slice(0, 2)
    .map((ix) => ({
      programId: ix.programId.toBase58(),
      data: ix.data.toString("hex"),
      keys: ix.keys.map((k) => ({ pubkey: k.pubkey.toBase58() })),
    }));
  assert.equal(instructions[0]?.data, "0cf40100000000000006");
  const raw = {
    details: {
      currencyIn: { amount: "5000000" },
      currencyOut: { amount: "4997812", minimumAmount: "4947834" },
    },
    steps: [{ data: { instructions } }],
  };
  assert.equal(parseCashQuote(reverse, raw).out, "4997812");
  assert.throws(() => parseCashQuote(terms, raw), /unapproved_route/);
  instructions[0]!.keys[2]!.pubkey = terms.wallet;
  assert.throws(() => parseCashQuote(reverse, raw), /unapproved_route/);
});
test("Conversion binds wallet fee, single pool, limit and nonce independently of Lander", async () => {
  const message = cashSwapMessage(
    terms,
    out,
    "11111111111111111111111111111111",
  );
  assert.equal(
    sha(message.serialize()),
    "072f86be5937245eefdbfb0ef5f89081633a496ad28d75b5221d7798b843c6bb",
  );
  const instructions = cashSwapInstructions(terms, out)
    .slice(0, 2)
    .map((ix) => ({
      programId: ix.programId.toBase58(),
      keys: ix.keys.map((k) => ({ pubkey: k.pubkey.toBase58() })),
      data: ix.data.toString("hex"),
    }));
  const value = {
    details: {
      currencyIn: { amount: terms.amountRaw },
      currencyOut: { amount: out, minimumAmount: "4950190" },
    },
    steps: [{ data: { instructions } }],
  };
  const { minimum } = parseCashQuote(terms, value);
  assert.equal(minimum, "4950189");
  const tx = new VersionedTransaction(message);
  const inspect = () =>
    inspectOrder(
      terms,
      {
        transaction: Buffer.from(tx.serialize()).toString("base64"),
        outAmount: out,
        minOutAmount: minimum,
        lastValidBlockHeight: 1,
      },
      async () => null,
      { lander: "unused", verifyRoute: async () => false },
    );
  await inspect();
  const first = message.compiledInstructions[0];
  assert.ok(first);
  first.data[1] = 0;
  await assert.rejects(inspect(), /invalid_conversion/);
  const recipient = instructions[0]?.keys[1];
  assert.ok(recipient);
  recipient.pubkey = terms.wallet;
  assert.throws(() => parseCashQuote(terms, value), /unapproved_route/);
  assert.throws(
    () => cashSwapInstructions({ ...terms, side: "SELL" }, out),
    /invalid_conversion/,
  );
});
