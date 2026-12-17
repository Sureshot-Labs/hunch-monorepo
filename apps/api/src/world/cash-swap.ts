import { z } from "zod";
import {
  createTransferInstruction,
  getAssociatedTokenAddressSync,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import {
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import { CASH } from "./cash.js";
import {
  USDC,
  ensure,
  positive,
  type Terms,
  type WorldOrder,
} from "./trade-contract.js";
import { RELAY_SOLANA_CHAIN_ID } from "../funding-providers/relay/rehearsal.js";
import { RelayClient } from "../funding-providers/relay/client.js";

// Only one reviewed Jupiter v6 route (Orca Whirlpool, USDC -> CASH).
// Rebuild the business instructions locally. Never sign arbitrary Relay bytes.
const jupiter = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
const memo = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const feeAccount = "Q4UmPB9hKMw3ERqksavS9oEpNo2eWG4ffkWg7wHa9j6";
const header = "e517cb977ae3ad2a010000002f0000640001";
const quoteSchema = z.object({
  details: z.object({
    currencyIn: z.object({ amount: positive }),
    currencyOut: z.object({ amount: positive, minimumAmount: positive }),
  }),
  steps: z
    .array(
      z.object({
        data: z.object({
          instructions: z.array(
            z.object({
              programId: z.string(),
              data: z.string(),
              keys: z.array(z.object({ pubkey: z.string() })),
            }),
          ),
        }),
      }),
    )
    .length(1),
});
function le(n: bigint) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(n);
  return b;
}
export function cashSwapInstructions(t: Terms, out: string) {
  ensure(
    t.cashConversion &&
      t.currency === "USDC" &&
      t.inputMint === USDC &&
      t.outputMint === CASH &&
      t.side === "BUY" &&
      t.slippageBps === 100,
    "invalid_conversion",
  );
  const owner = new PublicKey(t.wallet);
  const input = getAssociatedTokenAddressSync(new PublicKey(USDC), owner);
  const output = getAssociatedTokenAddressSync(
    new PublicKey(CASH),
    owner,
    false,
    TOKEN_2022_PROGRAM_ID,
  );
  const amount = BigInt(t.amountRaw),
    fee = amount / 10000n;
  ensure(
    fee > 0n &&
      BigInt(out) * 100n >= amount * 99n &&
      BigInt(out) * 100n <= amount * 101n,
    "quote_mismatch",
  );
  const accounts = [
    TOKEN_2022_PROGRAM_ID,
    owner,
    input,
    output,
    output,
    CASH,
    jupiter,
    "D8cy77BBepLMngZx6ZukaTff5hCt1HrWyKk3Hnd9oitf",
    jupiter,
    "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc",
    TOKEN_2022_PROGRAM_ID,
    TOKEN_PROGRAM_ID,
    memo,
    owner,
    "3wijQvPKm6jHQrAkfPpok5o8WjCWPm1DGG17NmeW8q1w",
    CASH,
    USDC,
    output,
    "8MSJ32fi3d673ASnEUFU9pWZcjP2a3BPM5116VEmLEtz",
    input,
    "Cu5gFQeLBHto2xHewZao834UkzFtJhpS7ZASHQZaUQuT",
    "TpCEkfA6CJYmkJSD8CRtx2BWYB9XxsYGaFGj11NjPHP",
    "6rYkzYfL9xb2tey94Wn7aUJHQLQTonSwzwaxeeFxkUXJ",
    "Goa5k7ULWxd3u1w5KbCDk7S9izM5HkzHhHqSVEe8ycQj",
    "52deQMFrjFHBs9QxYqLFm6GHk9wCY8UhTRbKi51KBQBj",
  ];
  return [
    createTransferInstruction(input, new PublicKey(feeAccount), owner, fee),
    new TransactionInstruction({
      programId: new PublicKey(jupiter),
      keys: accounts.map((p, i) => ({
        pubkey: new PublicKey(p),
        isWritable: [2, 3, 4, 14, 17, 18, 19, 20, 21, 22, 23, 24].includes(i),
        isSigner: i === 1,
      })),
      data: Buffer.concat([
        Buffer.from(header, "hex"),
        le(amount - fee),
        le(BigInt(out)),
        Buffer.from("640000", "hex"),
      ]),
    }),
    new TransactionInstruction({
      programId: new PublicKey(memo),
      keys: [],
      data: Buffer.from(t.requestId),
    }),
  ];
}
export function cashSwapMessage(t: Terms, out: string, blockhash: string) {
  return new TransactionMessage({
    payerKey: new PublicKey(t.wallet),
    recentBlockhash: blockhash,
    instructions: cashSwapInstructions(t, out),
  }).compileToV0Message();
}
export function parseCashQuote(t: Terms, value: unknown) {
  const { details, steps } = quoteSchema.parse(value);
  const out = details.currencyOut.amount;
  const expected = cashSwapInstructions(t, out);
  const raw = steps[0]?.data.instructions ?? [];
  const actions = raw.filter(
    (ix) =>
      ix.programId !== "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL" &&
      ix.programId !== memo,
  );
  ensure(
    details.currencyIn.amount === t.amountRaw &&
      actions.length === 2 &&
      actions.every((ix, i) => {
        const pinned = expected[i];
        return (
          pinned &&
          ix.programId === pinned.programId.toBase58() &&
          ix.data === pinned.data.toString("hex") &&
          ix.keys.length === pinned.keys.length &&
          ix.keys.every(
            (k, j) => k.pubkey === pinned.keys[j]?.pubkey.toBase58(),
          )
        );
      }),
    "unapproved_route",
  );
  const minimum = ((BigInt(out) * 99n) / 100n).toString();
  ensure(
    BigInt(details.currencyOut.minimumAmount) >= BigInt(minimum) &&
      BigInt(details.currencyOut.minimumAmount) <= BigInt(out),
    "quote_mismatch",
  );
  return { out, minimum };
}
export async function cashSwapQuote(
  t: Terms,
  block?: { blockhash: string; lastValidBlockHeight: number },
): Promise<WorldOrder> {
  const client = new RelayClient({ apiKey: process.env.RELAY_API_KEY ?? "" });
  const raw = await client.solanaConversion({
    originChainId: RELAY_SOLANA_CHAIN_ID,
    destinationChainId: RELAY_SOLANA_CHAIN_ID,
    user: t.wallet,
    recipient: t.wallet,
    originCurrency: USDC,
    destinationCurrency: CASH,
    tradeType: "EXACT_INPUT",
    amount: t.amountRaw,
    slippageTolerance: "100",
    useDepositAddress: false,
  });
  const { out, minimum } = parseCashQuote(t, raw);
  return {
    inputMint: USDC,
    outputMint: CASH,
    inAmount: t.amountRaw,
    outAmount: out,
    minOutAmount: minimum,
    otherAmountThreshold: minimum,
    transactionVersion: "v0",
    executionMode: "sync",
    slippageBps: 100,
    priceImpactPct: "0",
    contextSlot: 0,
    ...(block
      ? {
          lastValidBlockHeight: block.lastValidBlockHeight,
          transaction: Buffer.from(
            new VersionedTransaction(
              cashSwapMessage(t, out, block.blockhash),
            ).serialize(),
          ).toString("base64"),
        }
      : {}),
  };
}
