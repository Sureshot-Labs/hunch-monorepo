import { CASH } from "../../world/cash.js";
import { SOLANA_NATIVE } from "./rehearsal.js";
import { worldOrderId } from "./world-order-id.js";
import { formatUnits, parseUnits } from "ethers";
import { z } from "zod";
import {
  relayQuoteResponseSchema,
  rejectDisabledRelayCapabilities,
} from "./schemas.js";
import {
  POLYGON_PUSD,
  RELAY_SOLVER,
  RELAY_DEPOSITORY_V2,
  RELAY_SOLANA_CHAIN_ID,
  SOLANA_USDC,
} from "./rehearsal.js";

const raw = z.string().regex(/^(0|[1-9]\d{0,77})$/);
const hash = z
  .string()
  .regex(/^0x[0-9a-f]{64}$/i)
  .refine((v) => !/^0x0+$/.test(v));
const fee = z.strictObject({
  usd: z
    .string()
    .regex(/^-?\d+(?:\.\d{1,18})?$/)
    .max(64),
  amount: raw,
  amountFormatted: z.string(),
});
const payment = z.object({
  chainId: z.enum(["base", "polygon"]),
  currency: z.string(),
  amount: raw,
});
const v3 = z.object({
  requestId: hash,
  steps: z
    .array(
      z.strictObject({
        id: z.enum(["approve", "deposit"]),
        action: z.string().optional(),
        description: z.string().optional(),
        kind: z.literal("transaction"),
        status: z.literal("incomplete"),
        depositAddress: z.null().optional(),
        check: z
          .strictObject({ method: z.literal("GET"), endpoint: z.string() })
          .optional(),
        data: z.object({ to: z.string(), data: z.string() }).passthrough(),
      }),
    )
    .min(1)
    .max(2),
  details: relayQuoteResponseSchema.shape.details,
  originGas: z.object({
    currency: z.object({
      chainId: z.number(),
      address: z.literal("0x" + "0".repeat(40)),
      decimals: z.literal(18),
    }),
    amount: raw,
    amountUsd: z
      .string()
      .regex(/^\d+(?:\.\d{1,18})?$/)
      .max(64),
  }),
  fees: z.strictObject({
    currency: z
      .object({
        address: z.string(),
        chainId: z.number(),
        decimals: z.literal(6),
      })
      .passthrough(),
    swap: fee,
    execution: fee,
    platform: fee,
    app: fee,
    sponsored: fee,
  }),
  protocol: z.object({
    v2: z.object({
      hubType: z.literal("onchain"),
      orderId: hash,
      paymentDetails: payment.extend({ depository: z.string() }),
      orderData: z.strictObject({
        version: z.literal("v1"),
        solverChainId: z.literal("base"),
        solver: z
          .string()
          .toLowerCase()
          .pipe(z.literal(RELAY_SOLVER.toLowerCase())),
        salt: hash,
        fees: z.tuple([]),
        inputs: z.tuple([
          z.object({
            payment: payment.extend({ weight: z.literal("1") }),
            refunds: z
              .array(
                z.object({
                  chainId: z.string(),
                  recipient: z.string(),
                  currency: z.string(),
                  extraData: z.string().max(512),
                  deadline: z.int().positive(),
                  minimumAmount: raw,
                }),
              )
              .min(1)
              .max(2),
          }),
        ]),
        output: z.object({
          deadline: z.int().positive(),
          chainId: z.literal("solana"),
          payments: z.tuple([
            z.object({
              currency: z.literal(SOLANA_USDC),
              recipient: z.string(),
              minimumAmount: raw,
              expectedAmount: raw,
            }),
          ]),
          calls: z.tuple([]),
          extraData: z.literal("0x"),
        }),
      }),
    }),
  }),
  depositAddress: z.null().optional(),
});

// Preserve the provider's top-level tracking id separately from the V2
// depository order id encoded in calldata. No fallback on malformed responses.
export function worldRelayQuote(rawResponse: unknown) {
  rejectDisabledRelayCapabilities(rawResponse);
  const parsed = v3.safeParse(rawResponse);
  if (!parsed.success) return null;
  const { requestId, steps, protocol, fees, originGas, details } = parsed.data;
  const { orderId, paymentDetails, orderData } = protocol.v2;
  const { currencyIn: src, currencyOut: dst, sender, recipient } = details;
  const chain =
    src.currency.chainId === 8453
      ? "base"
      : src.currency.chainId === 137
        ? "polygon"
        : null;
  const token = src.currency.address.toLowerCase();
  const credit = orderData.output.payments[0];
  const input = orderData.inputs[0];
  const deposit = steps.at(-1);
  if (!deposit) return null;
  try {
    if (worldOrderId(orderData) !== orderId.toLowerCase()) return null;
  } catch {
    return null;
  }
  if (
    !sender ||
    !recipient ||
    !chain ||
    dst.currency.chainId !== RELAY_SOLANA_CHAIN_ID ||
    dst.currency.address !== SOLANA_USDC ||
    credit.recipient !== recipient ||
    credit.expectedAmount !== dst.amount ||
    credit.minimumAmount !== dst.minimumAmount ||
    [paymentDetails, input.payment].some(
      (p) =>
        p.chainId !== chain ||
        p.amount !== src.amount ||
        p.currency.toLowerCase() !== token,
    ) ||
    input.refunds.some((r) =>
      r.chainId === chain
        ? r.recipient.toLowerCase() !== sender.toLowerCase() ||
          r.currency.toLowerCase() !== token
        : r.chainId !== "solana" ||
          r.recipient !== recipient ||
          r.currency !== SOLANA_USDC,
    ) ||
    paymentDetails.depository.toLowerCase() !==
      RELAY_DEPOSITORY_V2.toLowerCase() ||
    steps.some((s) => s.id === "approve" && s.data.data.length !== 138) ||
    !deposit.check ||
    steps.some(
      (step) =>
        step.check &&
        step.check.endpoint !== "/intents/status/v3?requestId=" + requestId,
    ) ||
    deposit.id !== "deposit" ||
    deposit.data.to.toLowerCase() !== paymentDetails.depository.toLowerCase() ||
    deposit.data.data.length !== 266 ||
    !deposit.data.data.toLowerCase().endsWith(orderId.slice(2).toLowerCase()) ||
    fees.sponsored.amount !== "0" ||
    fees.app.amount !== "0" ||
    fees.currency.chainId !== src.currency.chainId ||
    fees.currency.address.toLowerCase() !== token ||
    originGas.currency.chainId !== src.currency.chainId ||
    BigInt(originGas.amount) === 0n ||
    parseUnits(originGas.amountUsd, 18) <= 0n
  )
    return null;

  // Relay V3 reports costs as signed USD deltas but unsigned token units.
  const costs = [fees.swap, fees.execution, fees.platform];
  const amount = costs
    .reduce((sum, c) => sum + BigInt(c.amount), 0n)
    .toString();
  if (costs.some((c) => !/^(-|0(?:\.0+)?$)/.test(c.usd))) return null;
  // Provider USD values are rounded to microdollars. Cross-check each
  // component against the quoted source currency instead of trusting a second price.
  if (
    !src.amountUsd ||
    BigInt(src.amount) === 0n ||
    !/^\d{1,32}(?:\.\d{1,18})?$/.test(src.amountUsd)
  )
    return null;
  const usd = parseUnits(src.amountUsd, 18);
  if (usd <= 0n) return null;
  for (const f of [...costs, fees.app, fees.sponsored]) {
    const charge = BigInt(f.amount);
    const stated = -parseUnits(f.usd, 18);
    if ((charge === 0n) !== (stated === 0n)) return null;
    const delta = (charge * usd) / BigInt(src.amount) - stated;
    if (delta > 2000000000000n || delta < -2000000000000n) return null;
  }
  // A pair of consistently understated fee fields cannot override the
  // actual cost. pUSD is a swap, so its price impact is not a USDC fee.
  if (
    token !== POLYGON_PUSD.toLowerCase() &&
    BigInt(src.amount) - BigInt(dst.amount) !== BigInt(amount)
  )
    return null;
  const impact = z.object({
    usd: z.string().regex(/^-?\d{1,32}(?:\.\d{1,18})?$/),
  });
  const swap = impact.safeParse(details.swapImpact);
  const total = impact.safeParse(details.totalImpact);
  if (
    !swap.success ||
    !total.success ||
    !dst.amountUsd ||
    !/^\d{1,32}(?:\.\d{1,18})?$/.test(dst.amountUsd)
  )
    return null;
  const loss = usd - parseUnits(dst.amountUsd, 18);
  const tolerance = 2000000000000n;
  const gap = loss + parseUnits(total.data.usd, 18);
  if (gap > tolerance || gap < -tolerance) return null;
  const amountUsd = formatUnits(
    costs.reduce((sum, c) => sum - parseUnits(c.usd, 18), 0n),
    18,
  );
  if (
    loss + parseUnits(swap.data.usd, 18) >
    parseUnits(amountUsd, 18) + tolerance
  )
    return null;
  return {
    details,
    protocol,
    fees: {
      gas: originGas,
      relayer: { currency: fees.currency, amount, amountUsd },
    },
    steps: steps.map(({ id, kind, status, data, check }) => ({
      id,
      kind,
      requestId,
      items: [{ status, data, ...(check ? { check } : {}) }],
    })),
  };
}

// Both settlement and refund paths must still be executable at signing.
export function solanaSolverDeadline(raw: unknown) {
  const { orderData } = z
    .object({
      protocol: z.object({
        v2: z.object({
          orderData: z.object({
            output: z.object({ deadline: z.number().int().positive() }),
            inputs: z.array(
              z.object({
                refunds: z.array(
                  z.object({ deadline: z.number().int().positive() }),
                ),
              }),
            ),
          }),
        }),
      }),
    })
    .parse(raw).protocol.v2;
  return Math.min(
    orderData.output.deadline,
    ...orderData.inputs.flatMap((input) =>
      input.refunds.map((r) => r.deadline),
    ),
  );
}

// Convert only fee presentation for the shared planner. The original signed
// protocol data and deposit instruction are checked by the SVM validator.
export function solanaConversionQuote(value: unknown, sourceMint: string) {
  const native = sourceMint === SOLANA_NATIVE;
  if (!native && sourceMint !== CASH)
    throw Error("Unsupported conversion source");
  const decimals = native ? 9 : 6;
  rejectDisabledRelayCapabilities(value);
  const input = v3
    .pick({ requestId: true, details: true })
    .extend({
      fees: v3.shape.fees.extend({
        currency: v3.shape.fees.shape.currency.extend({
          decimals: z.literal(decimals),
        }),
      }),
      originGas: z.object({
        currency: z.object({
          address: z.literal(SOLANA_NATIVE),
          decimals: z.literal(9),
          chainId: z.literal(RELAY_SOLANA_CHAIN_ID),
        }),
        amount: raw,
        amountUsd: z.string(),
      }),
    })
    .parse(value);
  const { fees, details } = input;
  const src = details.currencyIn,
    dst = details.currencyOut;
  if (
    fees.currency.address !== sourceMint ||
    fees.currency.chainId !== RELAY_SOLANA_CHAIN_ID ||
    src.currency.address !== sourceMint ||
    src.currency.decimals !== decimals ||
    src.currency.chainId !== RELAY_SOLANA_CHAIN_ID ||
    dst.currency.chainId !== RELAY_SOLANA_CHAIN_ID ||
    dst.currency.decimals !== 6 ||
    dst.currency.address !== SOLANA_USDC ||
    fees.app.amount !== "0" ||
    fees.sponsored.amount !== "0"
  )
    throw Error("Unexpected conversion assets or fees");
  const costs = [fees.swap, fees.execution, fees.platform];
  const feeRaw = costs.reduce((sum, c) => sum + BigInt(c.amount), 0n);
  // Native SOL is not a dollar asset: never subtract micro-USDC from lamports.
  const priceLoss = native ? 0n : BigInt(src.amount) - BigInt(dst.amount);
  const cost = feeRaw > priceLoss ? feeRaw : priceLoss;
  if (
    !src.amountUsd ||
    !dst.amountUsd ||
    cost >= BigInt(src.amount) ||
    costs.some((c) => parseUnits(c.usd, 18) > 0n)
  )
    throw Error("Invalid conversion economics");
  // Include conversion spread even if the provider fee breakdown omits it.
  const quoted = costs.reduce((sum, c) => sum - parseUnits(c.usd, 18), 0n);
  const loss = parseUnits(src.amountUsd, 18) - parseUnits(dst.amountUsd, 18);
  // CASH and USDC are both six-decimal dollar assets. Round the policy cost
  // up to at least the token loss even when the provider marks both sides at par.
  const inputUsd = parseUnits(src.amountUsd, 18);
  if (inputUsd <= 0n || parseUnits(dst.amountUsd, 18) <= 0n)
    throw Error("Invalid conversion value");
  const nominalLoss = native
    ? (cost * inputUsd + BigInt(src.amount) - 1n) / BigInt(src.amount)
    : parseUnits(formatUnits(cost, 6), 18);
  if (native && cost === 0n && (quoted > 0n || loss > 0n))
    throw Error("Missing SOL conversion cost");
  const amountUsd = formatUnits(
    [quoted, loss, nominalLoss].reduce((a, b) => (a > b ? a : b)),
    18,
  );
  return relayQuoteResponseSchema.pick({ details: true, fees: true }).parse({
    details,
    fees: {
      gas: input.originGas,
      relayer: { currency: fees.currency, amount: cost.toString(), amountUsd },
    },
  });
}
