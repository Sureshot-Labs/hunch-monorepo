import { VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";
import { z } from "zod";
import { atoms, ensure } from "./trade-contract.js";
import { sha } from "./trade-signing.js";
import type { Attempt, Outcome } from "./trade-store.js";

const token = z.object({
  accountIndex: z.int().nonnegative(),
  mint: z.string(),
  owner: z.string(),
  uiTokenAmount: z.object({ amount: atoms, decimals: z.int().nonnegative() }),
});
const receipt = z.object({
  transaction: z.tuple([z.string().max(1644), z.literal("base64")]),
  meta: z.object({
    err: z.union([z.null(), z.string(), z.object({}).passthrough()]),
    preBalances: z.array(z.number().nonnegative()).optional(),
    postBalances: z.array(z.number().nonnegative()).optional(),
    preTokenBalances: z.array(token).optional(),
    postTokenBalances: z.array(token).optional(),
  }),
});

// Confirm the exact original transaction and compute the user's net changes,
// never a quote, a market-wide activity match or an intermediate CASH leg.
export function outcome(row: Attempt, value: unknown): Outcome | null {
  if (value == null) return null;
  const { meta, transaction } = receipt.parse(value);
  const tx = VersionedTransaction.deserialize(
    Buffer.from(transaction[0], "base64"),
  );
  ensure(
    sha(tx.message.serialize()) === row.ticket.messageHash &&
      bs58.encode(tx.signatures[0]) === row.signature,
    "receipt_mismatch",
  );
  if (meta.err !== null) return { state: "failed" };
  if (!meta.preTokenBalances || !meta.postTokenBalances) return null;
  const t = row.ticket.terms;
  const net = new Map<string, bigint>();
  function add(
    list: z.infer<typeof token>[],
    opposite: z.infer<typeof token>[],
    oppositeLamports: number[] | undefined,
    sign: bigint,
  ) {
    const unique = new Set<number>();
    for (const entry of list) {
      ensure(!unique.has(entry.accountIndex), "duplicate_balance");
      unique.add(entry.accountIndex);
      if (entry.owner !== t.wallet) continue;
      const peer = opposite.find((x) => x.accountIndex === entry.accountIndex);
      ensure(
        peer
          ? peer.owner === entry.owner && peer.mint === entry.mint
          : oppositeLamports?.[entry.accountIndex] === 0,
        "incomplete_balance_pair",
      );
      if (entry.mint === t.inputMint || entry.mint === t.outputMint)
        ensure(entry.uiTokenAmount.decimals === 6, "wrong_units");
      net.set(
        entry.mint,
        (net.get(entry.mint) ?? 0n) + sign * BigInt(entry.uiTokenAmount.amount),
      );
    }
  }
  add(meta.preTokenBalances, meta.postTokenBalances, meta.postBalances, -1n);
  add(meta.postTokenBalances, meta.preTokenBalances, meta.preBalances, 1n);
  const actual = net.get(t.outputMint) ?? 0n;
  if (
    net.get(t.inputMint) !== -BigInt(t.amountRaw) ||
    actual < BigInt(row.ticket.minOutAmount) ||
    [...net].some(
      ([mint, delta]) =>
        mint !== t.inputMint && mint !== t.outputMint && delta !== 0n,
    )
  )
    return { state: "review" };
  return { state: "filled", amount: actual.toString() };
}
