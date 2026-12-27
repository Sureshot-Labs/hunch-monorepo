import { z } from "zod";

import { SOLANA_CAIP2_PATTERN } from "../lib/chain-identifiers.js";

export const embeddedEvmTransactionSchema = z.object({
  id: z.string().trim().min(1).max(80),
  label: z.string().trim().min(1).max(120),
  to: z
    .string()
    .trim()
    .regex(/^0x[a-fA-F0-9]{40}$/),
  data: z
    .string()
    .trim()
    .regex(/^0x(?:[0-9a-fA-F]{2})*$/)
    .default("0x"),
  value: z.string().trim().min(1).max(120).optional(),
  gas: z.string().trim().min(1).max(120).optional(),
  sponsor: z.boolean().optional(),
  limitlessMarketId: z
    .string()
    .regex(/^limitless:[0-9]{1,32}$/)
    .optional(),
  limitlessFeeMarketSlug: z
    .string()
    .regex(/^[a-z0-9](?:[a-z0-9-]{0,126}[a-z0-9])?$/i)
    .optional(),
});

export const embeddedPrivyAuthorizationSignatureSchema = z.object({
  id: z.string().trim().min(1).max(80),
  signature: z.string().trim().min(1),
});

export const embeddedPrivyAuthorizationRequestSchema = z.object({
  id: z.string().trim().min(1).max(80),
  label: z.string().trim().min(1).max(120),
  input: z.object({
    version: z.literal(1),
    method: z.enum(["POST", "PUT", "PATCH", "DELETE"]),
    url: z.string().trim().min(1),
    body: z.unknown(),
    headers: z.object({
      "privy-app-id": z.string().trim().min(1),
      "privy-idempotency-key": z.string().trim().min(1).optional(),
    }),
  }),
});

const embeddedExecutionKeySchema = z.string().trim().min(1).max(160);
const embeddedFundingContextSchema = z
  .object({
    operationId: z.string().uuid(),
    stepId: z.string().uuid(),
    attemptId: z.string().uuid(),
  })
  .strict();
const zSolanaBigintString = z.string().trim().regex(/^\d+$/).min(1).max(80);
const zSolanaReadinessBlockingReason = z
  .enum([
    "market_not_initialized",
    "prefund_disabled",
    "insufficient_usdc_for_prefund",
    "prefund_rate_limited",
  ])
  .nullable();

export const embeddedWalletErrorResponseSchema = z.object({
  error: z.string(),
  debug: z.unknown().optional(),
});

export const solanaPrefundErrorResponseSchema = z.object({
  error: z.string(),
  code: z
    .enum(["network_route_unavailable", "network_quote_failed"])
    .optional(),
});

export const solanaPrefundOperationSchema = z.enum([
  "world_buy",
  "world_sell",
  "dflow_buy",
  "dflow_sell",
  "dflow_redeem",
  "across",
  "debridge",
]);

export const embeddedEvmPrepareBodySchema = z.object({
  fundingContext: embeddedFundingContextSchema.optional(),
  chainId: z.number().int().positive(),
  executionKey: embeddedExecutionKeySchema.optional(),
  returnOnAccepted: z.boolean().default(false),
  executionMode: z.enum(["sequential", "atomic"]).default("sequential"),
  transactions: z.array(embeddedEvmTransactionSchema).min(1).max(8),
});

export const embeddedEvmExecuteBodySchema = embeddedEvmPrepareBodySchema.extend(
  {
    executionKey: embeddedExecutionKeySchema,
    signedRequests: z.array(embeddedPrivyAuthorizationSignatureSchema).min(1),
  },
);

export const embeddedSolanaTransactionSchema = z.object({
  id: z.string().trim().min(1).max(80),
  label: z.string().trim().min(1).max(120),
  transaction: z.string().trim().min(1),
  encoding: z.enum(["base64"]).default("base64"),
  sponsor: z.boolean().optional(),
  caip2: z.string().trim().regex(SOLANA_CAIP2_PATTERN).optional(),
});

export const embeddedSolanaPrepareBodySchema = z.object({
  fundingContext: embeddedFundingContextSchema.optional(),
  executionKey: embeddedExecutionKeySchema.optional(),
  transactions: z.array(embeddedSolanaTransactionSchema).min(1).max(8),
});

export const embeddedSolanaExecuteBodySchema =
  embeddedSolanaPrepareBodySchema.extend({
    executionKey: embeddedExecutionKeySchema,
    signedRequests: z.array(embeddedPrivyAuthorizationSignatureSchema).min(1),
  });

export const solanaReadinessBodySchema = z.object({
  plannedUsdcRaw: zSolanaBigintString.optional(),
  retireUnsentKey: embeddedExecutionKeySchema.optional(),
  walletAddress: z.string().trim().min(1).optional(),
  operation: solanaPrefundOperationSchema,
  marketId: z.string().trim().min(1).max(160).optional(),
});

export const solanaPrefundPrepareBodySchema = z.object({
  externalWallet: z.literal(true).optional(),
  worldCurrency: z.enum(["CASH", "USDC"]).optional(),
  walletAddress: z.string().trim().min(1).optional(),
  operation: solanaPrefundOperationSchema,
  marketId: z.string().trim().min(1).max(160).optional(),
  amountInRaw: zSolanaBigintString,
});

export const solanaPrefundExecuteBodySchema = z
  .object({
    walletAddress: z.string().trim().min(1).optional(),
    executionKey: embeddedExecutionKeySchema,
    signedRequests: z.array(embeddedPrivyAuthorizationSignatureSchema),
    externalSignature: z
      .string()
      .regex(/^[1-9A-HJ-NP-Za-km-z]{64,88}$/)
      .optional(),
  })
  .refine(
    (value) =>
      Boolean(value.externalSignature) === (value.signedRequests.length === 0),
    "Expected one signature mode",
  );

export const solanaReadinessResponseSchema = z.object({
  estimatedNetworkUsdcRaw: zSolanaBigintString.optional(),
  cashBalanceRaw: zSolanaBigintString.optional(),
  previousPrefund: z.string().optional(),
  ok: z.boolean(),
  walletAddress: z.string(),
  operation: solanaPrefundOperationSchema,
  solBalanceLamports: zSolanaBigintString,
  solBalance: z.string(),
  usdcBalanceRaw: zSolanaBigintString,
  usdcBalance: z.string(),
  minSolLamports: zSolanaBigintString,
  targetSolLamports: zSolanaBigintString,
  maxTopUpLamports: zSolanaBigintString,
  needsPrefund: z.boolean(),
  prefundAvailable: z.boolean(),
  blockingReason: zSolanaReadinessBlockingReason,
});

export const solanaPrefundPrepareResponseSchema = z.object({
  externalTransaction: z.string().max(1644).optional(),
  ok: z.boolean(),
  signer: z.string(),
  executionKey: embeddedExecutionKeySchema,
  operation: solanaPrefundOperationSchema,
  amountInRaw: zSolanaBigintString,
  estimatedOutLamports: zSolanaBigintString,
  transactionDigest: z.string(),
  quote: z.unknown(),
  requests: z.array(embeddedPrivyAuthorizationRequestSchema),
});

export const solanaPrefundExecuteResponseSchema = z.object({
  ok: z.boolean(),
  signer: z.string(),
  operation: solanaPrefundOperationSchema,
  amountInRaw: zSolanaBigintString,
  estimatedOutLamports: zSolanaBigintString,
  signatures: z.array(z.string()),
});
