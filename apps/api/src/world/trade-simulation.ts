import { PublicKey, SystemProgram } from "@solana/web3.js";
import {
  getAssociatedTokenAddressSync,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
} from "@solana/spl-token";
import { CASH } from "./catalog.js";
import { USDC, ensure, type Terms } from "./trade-contract.js";
import { isRecord } from "../lib/type-guards.js";

export function tradeAccounts(t: Terms) {
  const owner = new PublicKey(t.wallet);
  const mints = [
    t.inputMint,
    t.outputMint,
    ...(t.currency === "USDC" && !t.cashConversion ? [CASH] : []),
  ];
  const accounts = mints.map((mint) => {
    const token = mint === USDC ? TOKEN_PROGRAM_ID : TOKEN_2022_PROGRAM_ID;
    const key = new PublicKey(mint);
    return {
      mint: key,
      program: token.toBase58(),
      ata: getAssociatedTokenAddressSync(key, owner, false, token).toBase58(),
    };
  });
  return { addresses: [t.wallet, ...accounts.map((a) => a.ata)], accounts };
}

// Decoding only the fixed SPL base fields also works for Token-2022 extensions.
// This is a simulation gate, not evidence that an order was actually filled.
export function checkTokenChanges(
  t: Terms,
  min: string,
  before: unknown[],
  after: unknown[],
) {
  const { accounts, addresses } = tradeAccounts(t);
  ensure(
    before.length === addresses.length && after.length === addresses.length,
    "simulation_failed",
  );
  const owner = new PublicKey(t.wallet);
  let spendableRaw = 0n;
  const changes = accounts.map(({ mint, program }, i) => {
    const read = (account: unknown, simulated = false) => {
      if (account === null) return null;
      // The router can open and close a temporary CASH ATA within one
      // swap. RPC may encode the absent post-account as a zero-lamport shell.
      if (
        simulated &&
        i === 2 &&
        before[i + 1] === null &&
        isRecord(account) &&
        account.owner === SystemProgram.programId.toBase58() &&
        account.executable === false &&
        account.lamports === 0 &&
        Array.isArray(account.data) &&
        account.data.length === 2 &&
        account.data[0] === "" &&
        account.data[1] === "base64"
      )
        return null;
      ensure(
        isRecord(account) &&
          account.owner === program &&
          Array.isArray(account.data) &&
          account.data[1] === "base64" &&
          typeof account.data[0] === "string",
        "simulation_failed",
      );
      const bytes = Buffer.from(account.data[0], "base64");
      ensure(
        bytes.length >= 165 &&
          mint.toBuffer().equals(bytes.subarray(0, 32)) &&
          owner.toBuffer().equals(bytes.subarray(32, 64)) &&
          bytes[108] === 1,
        "simulation_failed",
      );
      return bytes;
    };
    const prev = read(before[i + 1]),
      next = read(after[i + 1], true);
    if (i === 0) spendableRaw = prev?.readBigUInt64LE(64) ?? 0n;
    // A first BUY may initialize the new outcome ATA with the market
    // ledger as close authority. No delegate or existing authority may change.
    const newOutcome =
      !prev &&
      i === 1 &&
      t.side === "BUY" &&
      !t.cashConversion &&
      t.tokenId === "world:" + mint.toBase58() &&
      next?.readUInt32LE(129) === 1;
    const expected = prev ?? Buffer.alloc(165);
    if (newOutcome) {
      expected.writeUInt32LE(1, 129);
      new PublicKey(t.marketLedger).toBuffer().copy(expected, 133);
    }
    if (next)
      for (const [start, end] of [
        [72, 108],
        [121, 165],
      ] as const) {
        const prior = expected.subarray(start, end);
        ensure(
          prior.equals(next.subarray(start, end)),
          "simulation_authority_changed",
        );
      }
    return (
      (next?.readBigUInt64LE(64) ?? 0n) - (prev?.readBigUInt64LE(64) ?? 0n)
    );
  });
  ensure(
    changes[0] === -BigInt(t.amountRaw) &&
      (changes[1] ?? 0n) >= BigInt(min) &&
      (changes[2] ?? 0n) === 0n,
    "simulation_amount_mismatch",
  );
  return spendableRaw;
}
