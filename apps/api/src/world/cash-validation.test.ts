import { parseTransactionTransfers } from "../funding/receive/solana-receive-event-scanner.js";
import { spendableCashAccount } from "../services/solana-rpc.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  getAssociatedTokenAddressSync,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  ExtensionType,
} from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";
import { CASH } from "./cash.js";
import {
  cashAccountSize,
  matchesCashDeposit,
} from "../funding-providers/relay/cash-validation.js";
test("Relay CASH deposit binds both Token-2022 ATAs and every account", () => {
  const owner = new PublicKey("YrBwVdWiWkVh8jULZLRdVnaZKuTmDS96VMfUUNQYc4f"),
    signer = owner.toBase58();
  const keys = [
    "Dodg2HifwU8rmaVVyMyUZDGTRbqAJTyVYxXPwcbNpBKc",
    signer,
    signer,
    "7uTT8Xi5RWXzy7h9XL244GRgEycDYDhLjr3ZyNdXi8pZ",
    CASH,
    getAssociatedTokenAddressSync(
      new PublicKey(CASH),
      owner,
      true,
      TOKEN_2022_PROGRAM_ID,
    ).toBase58(),
    "59G9Yf37fUDdfUtyEktgdMbi5WCcVrKvAuxAD8GHuju5",
    TOKEN_2022_PROGRAM_ID.toBase58(),
    "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
    PublicKey.default.toBase58(),
  ];
  assert.ok(matchesCashDeposit(keys, signer));
  for (const i of keys.keys())
    assert.equal(
      matchesCashDeposit(
        keys.map((k, j) => (i === j ? TOKEN_PROGRAM_ID.toBase58() : k)),
        signer,
      ),
      false,
    );
});
test("reject substituted programs, active hooks, fees and wrong CASH decimals", () => {
  const data = Buffer.alloc(234);
  data[44] = 6;
  data[45] = 1;
  data[165] = 1;
  data.writeUInt16LE(ExtensionType.TransferHook, 166);
  data.writeUInt16LE(64, 168);
  const info = {
    owner: TOKEN_2022_PROGRAM_ID,
    lamports: 1,
    executable: false,
    data,
  };
  assert.equal(cashAccountSize(info), 175);
  assert.throws(() => cashAccountSize({ ...info, owner: TOKEN_PROGRAM_ID }));
  data[44] = 9;
  assert.throws(() => cashAccountSize(info));
  data[44] = 6;
  data[233] = 1;
  assert.throws(() => cashAccountSize(info));
  data[233] = 0;
  data.writeUInt16LE(ExtensionType.TransferFeeConfig, 166);
  assert.throws(() => cashAccountSize(info));
});

test("CASH Max excludes auxiliary and frozen accounts", () => {
  const owner = "YrBwVdWiWkVh8jULZLRdVnaZKuTmDS96VMfUUNQYc4f";
  const info = {
    owner,
    mint: CASH,
    state: "initialized",
    tokenAmount: { decimals: 6, amount: "6000000" },
  };
  const account = {
    owner: TOKEN_2022_PROGRAM_ID.toBase58(),
    data: { parsed: { info } },
  };
  const pubkey = getAssociatedTokenAddressSync(
    new PublicKey(CASH),
    new PublicKey(owner),
    true,
    TOKEN_2022_PROGRAM_ID,
  ).toBase58();
  assert.ok(spendableCashAccount({ account, pubkey }, owner));
  assert.ok(!spendableCashAccount({ account, pubkey: owner }, owner));
  info.state = "frozen";
  assert.ok(!spendableCashAccount({ account, pubkey }, owner));
});

test("CASH receive matches only exact transferChecked at Token-2022 ATA", () => {
  const owner = "YrBwVdWiWkVh8jULZLRdVnaZKuTmDS96VMfUUNQYc4f";
  const destination = getAssociatedTokenAddressSync(
    new PublicKey(CASH),
    new PublicKey(owner),
    true,
    TOKEN_2022_PROGRAM_ID,
  ).toBase58();
  const ix = {
    program: "spl-token",
    programId: TOKEN_2022_PROGRAM_ID.toBase58(),
    parsed: {
      type: "transferChecked",
      info: {
        mint: CASH,
        destination,
        source: "source",
        tokenAmount: { amount: "1234567", decimals: 6 },
      },
    },
  };
  const read = () =>
    parseTransactionTransfers(
      { transaction: { message: { instructions: [ix] } }, meta: { err: null } },
      {
        variant: {
          asset: { networkId: "solana:mainnet", assetId: CASH, decimals: 6 },
          destinationAddress: owner,
        },
      },
    );
  assert.equal(read()?.[0]?.rawAmount, 1234567n);
  ix.parsed.info.source = destination;
  assert.equal(read()?.length, 0);
  ix.parsed.info.source = "source";
  ix.programId = TOKEN_PROGRAM_ID.toBase58();
  assert.equal(read()?.length, 0);
});

test("CASH is opt-in for both EVM venues, with no route when paused", async () => {
  const { validateFundingIntentPolicy } =
    await import("../funding/policies/funding-policy-v2.js");
  for (const paused of [true, false]) {
    const policy = validateFundingIntentPolicy({
      version: 2,
      venues: ["polymarket", "limitless"],
      receive: { assets: ["solana:cash"], privy: false },
      paused,
    });
    assert.ok(policy.ok, JSON.stringify(policy.issues));
    const routes = policy.runtimePolicy.routes;
    assert.equal(routes.length, paused ? 0 : 2);
    assert.ok(routes.every((r) => r.sourceAsset.assetId === CASH));
  }
});
