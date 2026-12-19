import { z } from "zod";
// Only finalized RPC responses reach this parser. Require an actual system
// transfer into the wallet as well as a matching credited balance.
export const parsedReceipt = z.object({
  transaction: z.object({
    signatures: z.array(z.string()),
    message: z.object({
      accountKeys: z.array(z.object({ pubkey: z.string() })),
      instructions: z.array(z.unknown()),
    }),
  }),
  meta: z.object({
    err: z.null(),
    preBalances: z.array(z.number().nonnegative()),
    postBalances: z.array(z.number().nonnegative()),
    innerInstructions: z
      .array(z.object({ instructions: z.array(z.unknown()) }))
      .nullish(),
  }),
});
const transfer = z.object({
  programId: z.literal("11111111111111111111111111111111"),
  parsed: z.object({
    type: z.literal("transfer"),
    info: z.object({
      source: z.string(),
      destination: z.string(),
      lamports: z.number().int().positive().safe(),
    }),
  }),
});
export function networkCreditLamports(
  owner: string,
  id: string,
  receipt: unknown,
) {
  const read = parsedReceipt.safeParse(receipt);
  if (!read.success || read.data.transaction.signatures[0] !== id) return false;
  const {
    meta,
    transaction: { message },
  } = read.data;
  const index = message.accountKeys.findIndex((k) => k.pubkey === owner);
  const pre = meta.preBalances[index],
    post = meta.postBalances[index];
  if (
    pre == null ||
    post == null ||
    !Number.isSafeInteger(pre) ||
    !Number.isSafeInteger(post) ||
    post <= pre
  )
    return false;
  const calls = [
    ...message.instructions,
    ...(meta.innerInstructions ?? []).flatMap((batch) => batch.instructions),
  ];
  let total = 0n;
  for (const ix of calls) {
    const checked = transfer.safeParse(ix);
    if (!checked.success) continue;
    const info = checked.data.parsed.info;
    if (info.destination === owner && info.source !== owner)
      total += BigInt(info.lamports);
  }
  return total === BigInt(post) - BigInt(pre) ? total : false;
}
