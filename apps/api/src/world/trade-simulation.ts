import { PublicKey } from "@solana/web3.js";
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
    const read = (account: unknown) => {
      if (account === null) return null;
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
      next = read(after[i + 1]);
    if (i === 0) spendableRaw = prev?.readBigUInt64LE(64) ?? 0n;
    // Never allow a new approval/close authority as a side effect.
    if (next)
      for (const [start, end] of [
        [72, 108],
        [121, 165],
      ] as const) {
        const prior = prev?.subarray(start, end) ?? Buffer.alloc(end - start);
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
