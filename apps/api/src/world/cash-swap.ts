import { z } from "zod";
import {
  createTransferCheckedInstruction,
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

// Single-hop Jupiter v6 only: the pinned Whirlpool or Manifest CASH/USDC book.
// Rebuild the business instructions locally. Never sign arbitrary Relay bytes.
const jupiter = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
const memo = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const feeAccount = "EKU7y2YzswRA8NVLZScPRr8YocuR9MeknNR7Xuen9gS8";
const cashFeeAccount = "FnU6azKphqPfSyXV6aFHtgWxkfCW39s6Yjv3k7G4qgjs";
const reverseHeader = "e517cb977ae3ad2a010000002f0100640001";
const header = "e517cb977ae3ad2a010000002f0000640001";
export const manifestProgram = "MNFSTqtC93rEfYHB6hF82sKdZpUDFWkViLByLd1k1Ms";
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
type CashRoute = "whirlpool" | "manifest";
export function cashSwapInstructions(
  t: Terms,
  out: string,
  route: CashRoute = "whirlpool",
) {
  const reverse = t.currency === "CASH";
  ensure(
    t.cashConversion &&
      t.inputMint === (reverse ? CASH : USDC) &&
      t.outputMint === (reverse ? USDC : CASH) &&
      t.side === "BUY" &&
      t.slippageBps === 100,
    "invalid_conversion",
  );
  const owner = new PublicKey(t.wallet);
  const usdcAccount = getAssociatedTokenAddressSync(new PublicKey(USDC), owner);
  const cashAccount = getAssociatedTokenAddressSync(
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
  const input = reverse ? cashAccount : usdcAccount;
  const output = reverse ? usdcAccount : cashAccount;
  const accounts = [
    reverse ? TOKEN_PROGRAM_ID : TOKEN_2022_PROGRAM_ID,
    owner,
    input,
    output,
    output,
    t.outputMint,
    jupiter,
    "D8cy77BBepLMngZx6ZukaTff5hCt1HrWyKk3Hnd9oitf",
    jupiter,
    ...(route === "manifest"
      ? [
          manifestProgram,
          owner,
          owner,
          "E1XDrrALLZJuzicaw7xBfQeSsFCWsZ6tY3dthWuB7GiU", // CASH/USDC book
          "11111111111111111111111111111111",
          cashAccount,
          usdcAccount,
          "2foKAwvuvKfHjuVK6NjFG94cCTPCYWxbKRDjva9CtiJj", // CASH vault
          "6EcioYG5g5svhRS3dL28JKp7VytCf86WPe9dNWVY95oJ", // USDC vault
          TOKEN_2022_PROGRAM_ID,
          CASH,
          TOKEN_PROGRAM_ID,
          USDC,
          // Output mint's global account and vault, direction-specific.
          reverse
            ? "4SMRzaLXsuvTi2B5cSVs4LuCUUqQhB2uByTWUvbixjfF"
            : "CEVSvJaTqjw5L6XbLKZU47icRhCBdeQFW3wgrkdHuJ5r",
          reverse
            ? "6KzHa7L1MDTkaUb4qGiJqMvnmAy1qztGDeLvSHdS9ooU"
            : "8xfHvnXttXuePBdWcHmrp6EJ79obnMF7ZPNW49ibj6L1",
        ]
      : [
          "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc",
          TOKEN_2022_PROGRAM_ID,
          TOKEN_PROGRAM_ID,
          memo,
          owner,
          "3wijQvPKm6jHQrAkfPpok5o8WjCWPm1DGG17NmeW8q1w",
          CASH,
          USDC,
          cashAccount,
          "8MSJ32fi3d673ASnEUFU9pWZcjP2a3BPM5116VEmLEtz",
          usdcAccount,
          "Cu5gFQeLBHto2xHewZao834UkzFtJhpS7ZASHQZaUQuT",
          "TpCEkfA6CJYmkJSD8CRtx2BWYB9XxsYGaFGj11NjPHP",
          reverse
            ? "4j8LcpALdstyPiRuQsrJvV4kyFt9AB7TU9mJSVhftpr3"
            : "6rYkzYfL9xb2tey94Wn7aUJHQLQTonSwzwaxeeFxkUXJ",
          reverse
            ? "GbCunwX2nVa4KguhnvJN5YhsjNNyrUYpno2F98rX1gAu"
            : "Goa5k7ULWxd3u1w5KbCDk7S9izM5HkzHhHqSVEe8ycQj",
          "52deQMFrjFHBs9QxYqLFm6GHk9wCY8UhTRbKi51KBQBj",
        ]),
  ];
  const writable =
    route === "manifest"
      ? [2, 3, 4, 10, 12, 14, 15, 16, 17, 22, 23]
      : [2, 3, 4, 14, 17, 18, 19, 20, 21, 22, 23, 24];
  const routeHeader =
    route === "manifest"
      ? reverse
        ? "e517cb977ae3ad2a010000007401640001"
        : "e517cb977ae3ad2a010000007400640001"
      : reverse
        ? reverseHeader
        : header;
  return [
    reverse
      ? createTransferCheckedInstruction(
          input,
          new PublicKey(CASH),
          new PublicKey(cashFeeAccount),
          owner,
          fee,
          6,
          [],
          TOKEN_2022_PROGRAM_ID,
        )
      : createTransferInstruction(input, new PublicKey(feeAccount), owner, fee),
    new TransactionInstruction({
      programId: new PublicKey(jupiter),
      keys: accounts.map((p, i) => ({
        pubkey: new PublicKey(p),
        isWritable: writable.includes(i),
        isSigner: i === 1,
      })),
      data: Buffer.concat([
        Buffer.from(routeHeader, "hex"),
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
export function cashSwapMessage(
  t: Terms,
  out: string,
  blockhash: string,
  route: CashRoute = "whirlpool",
) {
  return new TransactionMessage({
    payerKey: new PublicKey(t.wallet),
    recentBlockhash: blockhash,
    instructions: cashSwapInstructions(t, out, route),
  }).compileToV0Message();
}
export function parseCashQuote(t: Terms, value: unknown) {
  const { details, steps } = quoteSchema.parse(value);
  const out = details.currencyOut.amount;
  const raw = steps[0]?.data.instructions ?? [];
  const actions = raw.filter(
    (ix) =>
      ix.programId !== "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL" &&
      ix.programId !== memo,
  );
  const route: CashRoute =
    actions[1]?.keys[9]?.pubkey === manifestProgram ? "manifest" : "whirlpool";
  const expected = cashSwapInstructions(t, out, route);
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
  return { out, minimum, route };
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
    originCurrency: t.inputMint,
    destinationCurrency: t.outputMint,
    tradeType: "EXACT_INPUT",
    amount: t.amountRaw,
    slippageTolerance: "100",
    useDepositAddress: false,
  });
  const { out, minimum, route } = parseCashQuote(t, raw);
  return {
    inputMint: t.inputMint,
    outputMint: t.outputMint,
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
              cashSwapMessage(t, out, block.blockhash, route),
            ).serialize(),
          ).toString("base64"),
        }
      : {}),
  };
}
