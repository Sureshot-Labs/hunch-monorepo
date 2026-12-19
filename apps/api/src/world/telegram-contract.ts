import { z } from "zod";
import { address, positive } from "./trade-contract.js";

export const worldHandoffTrade = z
  .object({
    venue: z.literal("world"),
    action: z.enum(["buy", "sell"]),
    side: z.enum(["YES", "NO"]),
    marketId: z.string().regex(/^world:[^:\s]+$/),
    outcomeTokenId: z
      .string()
      .startsWith("world:")
      .refine((v) => address.safeParse(v.slice(6)).success),
    controllerWalletAddress: address,
    currency: z.enum(["CASH", "USDC"]),
    amountRaw: positive,
    minimumReceiveRaw: positive,
    maxSlippageBps: z.int().min(0).max(500),
    amountUsd: z.number().optional(),
    maxSpendUsd: z.number().optional(),
    sharesRaw: positive.optional(),
  })
  .refine((t) =>
    t.action === "buy"
      ? t.amountUsd === t.maxSpendUsd &&
        Number.isSafeInteger(Number(t.amountRaw)) &&
        Number(t.amountRaw) / 1e6 === t.amountUsd
      : t.sharesRaw === t.amountRaw && t.currency === "USDC",
  );
