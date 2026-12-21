import { ASTRA_63 } from "../lib/openrouter-reasoning.js";
import { z } from "zod";

const money = z.string().regex(/^(0|[1-9]\d{0,5})(\.\d{1,6})?$/);
const positiveMoney = money.pipe(
  z.string().refine((value) => usdRaw(value) > 0n),
);
const bps = z.number().int().min(1).max(10_000);
const instruction = z.string().trim().max(2000);
const sharedInstruction =
  "Preserve pilot capital. Consider existing exposure, recent decisions and available cash. Do not treat repeated signals as independent evidence.";
export const houseTraderModels = [
  "openai/gpt-6.2-sol",
  "openai/gpt-6.1-sol",
  ASTRA_63,
] as const;

export function usdRaw(value: string): bigint {
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, "0"));
}

export function rawUsd(value: bigint): string {
  return `${value / 1_000_000n}.${(value % 1_000_000n).toString().padStart(6, "0")}`;
}

export const houseTraderPolicy = z
  .object({
    capitalUsd: positiveMoney,
    dailyBuyUsd: positiveMoney,
    eventExposureUsd: positiveMoney,
    maxOrderUsd: positiveMoney,
    fixedBuyUsd: positiveMoney,
    minAiBuyUsd: positiveMoney,
    categories: z.array(z.string().trim().min(1).max(80)).max(25),
    signalAgeMinutes: z.number().int().min(1).max(120),
    minCloseMinutes: z.number().int().min(0).max(10080),
    maxCloseMinutes: z.number().int().min(1).max(43200),
    maxAdverseBps: z.number().int().min(0).max(10_000),
    slippageBps: bps.max(500),
    takeProfitBps: bps.nullable(),
    stopLossBps: bps.nullable(),
    trailArmBps: z
      .number()
      .int()
      .min(1)
      .max(1_000_000)
      .nullable()
      .default(null),
    trailDrawdownBps: bps.max(9999).nullable().default(null),
    aiEntry: z.boolean(),
    aiSharedInstruction: instruction.default(sharedInstruction),
    aiHistoryLimit: z.number().int().min(0).max(20).default(8),
    signalScanMinutes: z.number().int().min(1).max(15).default(1),
    aiExit: z.boolean(),
    aiModel: z.enum(houseTraderModels),
    aiEntryInstruction: instruction,
    aiExitInstruction: instruction,
    aiDailyUsd: money,
    aiMaxSellBps: bps,
    aiPriceChangeBps: z.number().int().min(0).max(10_000),
  })
  .strict()
  .superRefine((policy, ctx) => {
    if (
      [
        policy.capitalUsd,
        policy.dailyBuyUsd,
        policy.eventExposureUsd,
        policy.maxOrderUsd,
        policy.fixedBuyUsd,
        policy.minAiBuyUsd,
        policy.aiDailyUsd,
      ].some((value) => !money.safeParse(value).success)
    )
      return;
    const invalid =
      (policy.trailArmBps === null) !== (policy.trailDrawdownBps === null) ||
      policy.minCloseMinutes >= policy.maxCloseMinutes ||
      policy.signalScanMinutes > policy.signalAgeMinutes ||
      usdRaw(policy.maxOrderUsd) > usdRaw(policy.eventExposureUsd) ||
      usdRaw(policy.eventExposureUsd) > usdRaw(policy.capitalUsd) ||
      usdRaw(policy.maxOrderUsd) > usdRaw(policy.dailyBuyUsd) ||
      usdRaw(policy.dailyBuyUsd) > usdRaw(policy.capitalUsd) ||
      usdRaw(policy.fixedBuyUsd) > usdRaw(policy.maxOrderUsd) ||
      usdRaw(policy.minAiBuyUsd) > usdRaw(policy.maxOrderUsd) ||
      ((policy.aiEntry || policy.aiExit) && !usdRaw(policy.aiDailyUsd));
    if (invalid)
      ctx.addIssue({ code: "custom", message: "Invalid strategy limits" });
  });

export type HouseTraderPolicy = z.infer<typeof houseTraderPolicy>;

export function houseModelContextMessage(input: {
  operatorInstruction: string;
  buyMin: string;
  buyMax: string;
  maxSellBps: number;
  facts: Record<string, unknown>;
}) {
  const { evidence, ...quoteFacts } = input.facts;
  const included: unknown[] = [];
  const message = {
    ...input,
    facts: { ...quoteFacts, evidence: included } as Record<string, unknown>,
  };
  let encoded = JSON.stringify(message);
  // Source detail is optional; never trim price, order terms or risk facts.
  const movement = quoteFacts.sourceMovement;
  if (
    encoded.length > 8000 &&
    movement &&
    typeof movement === "object" &&
    "sources" in movement &&
    Array.isArray(movement.sources)
  ) {
    message.facts.sourceMovement = { ...movement, sources: undefined };
    encoded = JSON.stringify(message);
  }
  if (encoded.length > 8000) throw new Error("house_model_context_too_large");
  if (Array.isArray(evidence)) {
    for (const note of evidence) {
      included.push(note);
      const candidate = JSON.stringify(message);
      if (candidate.length <= 8000) encoded = candidate;
      else included.pop();
    }
  }
  return encoded;
}
export const houseTraderAmount = positiveMoney;

export function houseDepositBatchDeadline(now = Date.now()): string {
  // The relayer rejected a three-minute deadline. Allow for relay validation
  // and clock skew without extending the operator's separate consent window.
  return String(Math.floor(now / 1000) + 10 * 60);
}
export function houseConfirmationIsFresh(value: unknown, now = Date.now()) {
  const at = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(at) && at <= now && now - at < 180_000;
}
// A partially populated saved strategy must not inherit a later pilot's risk
// limits or start paying for inference when the account is read.
export const houseTraderSavedFallback: HouseTraderPolicy = {
  capitalUsd: "3",
  dailyBuyUsd: "1.50",
  eventExposureUsd: "1.50",
  maxOrderUsd: "1.50",
  fixedBuyUsd: "1.50",
  minAiBuyUsd: "1",
  categories: [],
  signalAgeMinutes: 30,
  minCloseMinutes: 5,
  maxCloseMinutes: 10080,
  maxAdverseBps: 0,
  slippageBps: 100,
  takeProfitBps: null,
  stopLossBps: null,
  trailArmBps: null,
  trailDrawdownBps: null,
  aiEntry: false,
  aiSharedInstruction: sharedInstruction,
  aiHistoryLimit: 8,
  signalScanMinutes: 1,
  aiExit: false,
  aiModel: "openai/gpt-6.2-sol",
  aiEntryInstruction:
    "Review this screened Hunch signal for the exact side at the fee-inclusive executable price. First decide whether to buy; independently decide how much capital to risk. A measured price-adjusted track record with actual positioning can support a starter even without fresh news. P&L or win rate alone cannot. For a single line of evidence, uncertain entry or mixed signals, use the smallest executable example. Consider a middle size for independent, dated corroboration; reserve the ceiling for unusually strong independent evidence and low overlapping exposure. More cash, repeated wallet observations and upstream publication are not corroboration. A price in an example is not a forecast. Skip for a concrete counterargument, adverse economics, conflicting facts or insufficient evidence.",
  aiExitInstruction:
    "Compare holding the remaining exact side with selling a quoted fraction now, after fees. Reassess the original thesis, material changes since review, time left, remaining exposure and whether the quoted exit is executable. A price move is a reason to look, not proof the thesis failed. Consider reducing exposure when fresh opposing evidence, a now-stale time-sensitive thesis or deteriorating reward for the remaining risk makes a partial sale preferable. Do not treat another wallet's P&L as new evidence, sell merely to book a win or avoid a loss, or invent an event or live score. HOLD when no quoted reduction is justified. Respect the operator's cap.",
  aiDailyUsd: "0",
  aiMaxSellBps: 5000,
  aiPriceChangeBps: 1000,
};

// Offered in the admin editor only; an operator must still save and start it.
export const houseTraderDefault: HouseTraderPolicy = {
  ...houseTraderSavedFallback,
  capitalUsd: "100",
  dailyBuyUsd: "15",
  minAiBuyUsd: "1.50",
  maxCloseMinutes: 30 * 24 * 60,
  aiEntry: true,
  aiDailyUsd: "1",
};

// Keep the operator's endpoints, but show executable alternatives even when
// the minimum ticket fails after fees and the fixed size equals the ceiling.
export function houseBuyExamples(min: bigint, fixed: bigint, ceiling: bigint) {
  if (ceiling < min) return [];
  const span = ceiling - min;
  return [...new Set([min, min + span / 4n, min + span / 2n, fixed, ceiling])]
    .filter((b) => b >= min && b <= ceiling)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function houseExitEconomics(
  net: bigint,
  quotedShares: bigint,
  basis: bigint | null,
  previous: unknown,
) {
  const netPriceBps =
    quotedShares > 0n ? Number((net * 10000n) / quotedShares) : null;
  const prior =
    typeof previous === "number" &&
    Number.isSafeInteger(previous) &&
    previous >= 0 &&
    previous <= 10000
      ? previous
      : null;
  return {
    quotedSharesRaw: String(quotedShares),
    netReturnBps:
      basis !== null && basis > 0n
        ? Number(((net - basis) * 10000n) / basis)
        : null,
    previousNetPriceBps: prior,
    netPriceMoveBps:
      netPriceBps !== null && prior !== null ? netPriceBps - prior : null,
  };
}

export function adverseEntry(ask: number, entry: number, bps: number): boolean {
  // Price points (200 bps = 2¢), not percent of the entry odds.
  return (
    !Number.isFinite(ask) ||
    !Number.isFinite(entry) ||
    entry <= 0 ||
    entry >= 1 ||
    ask <= 0 ||
    ask >= 1 ||
    (ask - entry) * 10000 > bps + 1e-8
  );
}
/** New no-chase pilot: don't widen a valid ask beyond the published price.
 * The final maker/taker ratio is checked separately after sizing/rounding.
 * Previously saved nonzero tolerances retain their existing quoting behavior. */
export function houseBuySlippage(
  asks: ReadonlyArray<{ price: number }>,
  entry: number,
  policy: Pick<HouseTraderPolicy, "slippageBps" | "maxAdverseBps">,
) {
  if (policy.maxAdverseBps !== 0) return policy.slippageBps;
  const best = asks.reduce(
    (n, x) => (x.price > 0 && x.price < n ? x.price : n),
    Infinity,
  );
  if (!Number.isFinite(best) || !Number.isFinite(entry) || entry <= best)
    return 0;
  return Math.min(
    policy.slippageBps,
    Math.max(0, Math.floor((entry / best - 1) * 10000 + 1e-8)),
  );
}

export function priceExit(
  netRaw: bigint,
  costRaw: bigint,
  policy: Pick<HouseTraderPolicy, "takeProfitBps" | "stopLossBps">,
): "take_profit" | "stop_loss" | null {
  if (costRaw <= 0n) return null;
  const move = (netRaw - costRaw) * 10000n;
  if (
    policy.takeProfitBps !== null &&
    move >= costRaw * BigInt(policy.takeProfitBps)
  )
    return "take_profit";
  if (
    policy.stopLossBps !== null &&
    move <= -costRaw * BigInt(policy.stopLossBps)
  )
    return "stop_loss";
  return null;
}

export function costBasisForShares(
  cost: bigint,
  originalShares: bigint,
  shares: bigint,
) {
  if (
    cost <= 0n ||
    originalShares <= 0n ||
    shares <= 0n ||
    shares > originalShares
  )
    return null;
  return (cost * shares + originalShares - 1n) / originalShares;
}

export function houseDepositSetupRetry(input: {
  failed: boolean;
  hasRelayerObservation: boolean;
  elapsedMs: number;
  attempts: number;
}): "wait" | "retry" | "review" {
  // Only for deterministic factory wallet creation, never a spend/approval batch.
  const canRetry =
    input.failed ||
    (Number.isFinite(input.elapsedMs) &&
      input.elapsedMs >= (input.hasRelayerObservation ? 600_000 : 180_000));
  return !canRetry ? "wait" : input.attempts >= 3 ? "review" : "retry";
}
