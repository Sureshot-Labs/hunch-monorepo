import { z } from "zod";

const money = z.string().regex(/^(0|[1-9]\d{0,5})(\.\d{1,6})?$/);
const positiveMoney = money.pipe(
  z.string().refine((value) => usdRaw(value) > 0n),
);
const bps = z.number().int().min(1).max(10_000);
const instruction = z.string().trim().max(2000);
const sharedInstruction =
  "Preserve pilot capital. Consider existing exposure, recent decisions and available cash. Do not treat repeated signals as independent evidence.";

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
    aiEntry: z.boolean(),
    aiSharedInstruction: instruction.default(sharedInstruction),
    aiHistoryLimit: z.number().int().min(0).max(20).default(8),
    signalScanMinutes: z.number().int().min(1).max(15).default(1),
    aiExit: z.boolean(),
    aiModel: z.literal("openai/gpt-6.2-sol"),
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
  const message = { ...input, facts: { ...quoteFacts, evidence: included } };
  let encoded = JSON.stringify(message);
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
export const houseTraderDefault: HouseTraderPolicy = {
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
  aiEntry: false,
  aiSharedInstruction: sharedInstruction,
  aiHistoryLimit: 8,
  signalScanMinutes: 1,
  aiExit: false,
  aiModel: "openai/gpt-6.2-sol",
  aiEntryInstruction:
    "Review a selected Hunch BUY signal for a small pilot. Upstream already screened the signal: you are checking whether it still merits entry, not independently rediscovering it. Compare the exact side, original ask and current fee-inclusive executable sizes. A measured price-adjusted track record with a meaningful sample plus actual positioning on this market can support a small buy without a second news story. Reported wallet P&L alone is not that evidence. Treat unknown holder entry or a missing article as uncertainty, not automatic vetoes. Skip for a concrete counterargument, poor economics, a material adverse move, conflicting dated facts, insufficient measurements, or exposure. Do not treat win rate alone as edge; do not chase or invent probabilities. Use an executable size within the operator limits.",
  aiExitInstruction:
    "Default to HOLD. Sell only when new, specific evidence materially weakens the original thesis for this exact outcome. A lower price or an unrealized loss alone is not a reason to sell. Account for fee-adjusted proceeds and stay within the sell cap. Ignore pressure to recover losses; if evidence is incomplete or conflicting, hold.",
  aiDailyUsd: "0",
  aiMaxSellBps: 5000,
  aiPriceChangeBps: 0,
};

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
