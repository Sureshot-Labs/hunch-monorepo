import bs58 from "bs58";
import { socialSourceRefSchema } from "../schemas/social-trade.js";
import { z } from "zod";
import { CASH, worldId, type WorldMarket } from "./catalog.js";
import { RELAY_PINNED_ASSETS } from "../funding-providers/relay/mappings.js";

export const USDC = RELAY_PINNED_ASSETS.solanaUsdc;
export const address = z
  .string()
  .min(32)
  .max(44)
  .regex(/^[1-9A-HJ-NP-Za-km-z]+$/)
  .refine((s) => bs58.decode(s).length === 32);
export const signature = z
  .string()
  .min(64)
  .max(88)
  .regex(/^[1-9A-HJ-NP-Za-km-z]+$/)
  .refine((s) => bs58.decode(s).length === 64);
export const atoms = z
  .string()
  .regex(/^(0|[1-9]\d{0,19})$/)
  .pipe(z.string().refine((s) => BigInt(s) < 1n << 64n));
export const positive = atoms.refine((s) => s !== "0");
export const tradeIntent = z.strictObject({
  requestId: z.uuid(),
  wallet: address,
  marketId: z
    .string()
    .max(262)
    .regex(/^world:[^\s:\p{Cc}]+$/u),
  tokenId: z.string().max(50).startsWith("world:"),
  outcome: z.enum(["YES", "NO"]),
  side: z.enum(["BUY", "SELL"]),
  cashConversion: z.literal(true).optional(),
  sourceRef: socialSourceRefSchema.optional(),
  handoffId: z.uuid().optional(),
  planFingerprint: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  fundingOperationId: z.uuid().optional(),
  fundingReservationId: z.uuid().optional(),
  currency: z.enum(["USDC", "CASH"]),
  amountRaw: positive,
  slippageBps: z.int().min(0).max(500),
});
export type Intent = z.infer<typeof tradeIntent>;
export type Terms = Intent & {
  inputMint: string;
  outputMint: string;
  marketLedger: string;
  copyExpiry?: string | null;
};

export class WorldError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}
export function ensure(condition: unknown, code: string): asserts condition {
  if (!condition) throw new WorldError(code);
}

export function termsFor(
  intent: Intent,
  market: WorldMarket,
  now: number,
): Terms {
  ensure(
    (!intent.fundingOperationId && !intent.fundingReservationId) ||
      (intent.fundingOperationId &&
        intent.fundingReservationId &&
        intent.side === "BUY" &&
        intent.currency === "USDC" &&
        !intent.cashConversion),
    "invalid_funding",
  );
  ensure(
    !intent.sourceRef || (intent.side === "BUY" && !intent.cashConversion),
    "invalid_copy",
  );
  const account = market.accounts[CASH];
  ensure(
    market.status === "active" &&
      account.isInitialized &&
      market.closedAt == null &&
      market.openTime <= now &&
      now < market.closeTime &&
      (market.expirationTime == null || now < market.expirationTime),
    "market_closed",
  );
  ensure(
    Boolean(intent.handoffId) === Boolean(intent.planFingerprint) &&
      (!intent.handoffId ||
        (!intent.sourceRef &&
          !intent.cashConversion &&
          !intent.fundingOperationId)),
    "invalid_handoff",
  );
  const mint = intent.outcome === "YES" ? account.yesMint : account.noMint;
  ensure(
    worldId(market.ticker) === intent.marketId &&
      worldId(mint) === intent.tokenId,
    "market_changed",
  );
  if (intent.cashConversion) {
    ensure(
      intent.side === "BUY" && intent.slippageBps === 100,
      "invalid_conversion",
    );
    return {
      ...intent,
      inputMint: intent.currency === "USDC" ? USDC : CASH,
      outputMint: intent.currency === "USDC" ? CASH : USDC,
      marketLedger: account.marketLedger,
    };
  }
  const currency = intent.currency === "USDC" ? USDC : CASH;
  const [inputMint, outputMint] =
    intent.side === "BUY" ? [currency, mint] : [mint, currency];
  return {
    ...intent,
    ...(intent.sourceRef
      ? {
          copyExpiry:
            market.expirationTime == null
              ? null
              : new Date(market.expirationTime * 1000).toISOString(),
        }
      : {}),
    inputMint,
    outputMint,
    marketLedger: account.marketLedger,
  };
}

export const orderResponse = z.object({
  routePlan: z
    .array(
      z.object({
        inputMint: address,
        outputMint: address,
        inAmount: positive,
        outAmount: positive,
      }),
    )
    .max(8)
    .optional(),
  transactionVersion: z.literal("v0"),
  executionMode: z.literal("sync"),
  inputMint: address,
  outputMint: address,
  inAmount: positive,
  outAmount: positive,
  minOutAmount: positive,
  otherAmountThreshold: positive,
  slippageBps: z.int(),
  contextSlot: z.int().nonnegative(),
  priceImpactPct: z
    .string()
    .max(32)
    .regex(/^-?\d+(\.\d+)?$/),
  transaction: z.string().min(1).max(1644).optional(),
  lastValidBlockHeight: z.int().positive().optional(),
  platformFee: z.null().optional(),
  initPredictionMarketCost: z.literal(0).optional(),
  predictionMarketInitPayerMustSign: z.literal(false).optional(),
  destinationWalletMustSign: z.literal(false).optional(),
});
export type WorldOrder = z.infer<typeof orderResponse>;

export function validateOrder(terms: Terms, order: WorldOrder) {
  const out = BigInt(order.outAmount);
  const min = BigInt(order.minOutAmount);
  ensure(
    order.inputMint === terms.inputMint &&
      order.outputMint === terms.outputMint &&
      order.inAmount === terms.amountRaw &&
      terms.slippageBps === order.slippageBps &&
      order.otherAmountThreshold === order.minOutAmount &&
      min <= out &&
      min >= (out * BigInt(10000 - terms.slippageBps)) / 10000n,
    "quote_mismatch",
  );
}

export function worldCashLeg(
  terms: Terms,
  quote: Pick<WorldOrder, "routePlan" | "outAmount">,
) {
  if (terms.currency !== "USDC" || !quote.routePlan) return undefined;
  const [first, second] = quote.routePlan;
  ensure(
    quote.routePlan.length === 2 &&
      first &&
      second &&
      first.inputMint === terms.inputMint &&
      first.inAmount === terms.amountRaw &&
      first.outputMint === CASH &&
      second.inputMint === CASH &&
      (first.outAmount === second.inAmount ||
        (terms.side === "SELL" &&
          BigInt(first.outAmount) + 1n === BigInt(second.inAmount))) &&
      second.outputMint === terms.outputMint &&
      second.outAmount === quote.outAmount,
    "quote_mismatch",
  );
  // SELL route quotes can round one micro-CASH apart. Bind the exact encoded leg; simulation still forbids a CASH loss.
  return second.inAmount;
}
