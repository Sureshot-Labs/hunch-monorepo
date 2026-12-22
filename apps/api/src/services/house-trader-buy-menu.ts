import { exactBuyNotionalStep } from "./recommended-spend-math.js";
import {
  adverseEntry,
  houseBuyExamples,
  type HouseTraderPolicy,
} from "./house-trader-policy.js";
import {
  calculatePolymarketQuote,
  quotePolymarketMarketBuyWithinBudget,
  findMaxPolymarketMarketBuyUsdDetailed,
  PolymarketQuoteError,
} from "./polymarket-quote.js";
type Book = Parameters<
  typeof quotePolymarketMarketBuyWithinBudget
>[0]["context"];

// Fixed payout is 1 pUSD per share. Compare raw integers, including all
// fees, not the rounded headline ask or the rounded display break-even.
export function profitableHouseEntry(
  floorBps: number | undefined,
  quote: { totalRequiredUsdcRaw: string | null; takerAmount: string },
) {
  if (
    !floorBps ||
    !Number.isInteger(floorBps) ||
    floorBps > 10000 ||
    !quote.totalRequiredUsdcRaw
  )
    return false;
  const cost = BigInt(quote.totalRequiredUsdcRaw);
  return (
    cost > 0n && BigInt(floorBps) * BigInt(quote.takerAmount) > 10000n * cost
  );
}
export function thinHouseBuyBudget(
  book: Book,
  token: string,
  ceiling: bigint,
  min: bigint,
  policy: HouseTraderPolicy,
) {
  const found = findMaxPolymarketMarketBuyUsdDetailed({
    context: book,
    tokenId: token,
    executableFundsRaw: ceiling,
    slippageBps: policy.slippageBps,
    strictSlippage: true,
    requireOrderbookDepth: true,
    requireSignedSpendDepth: true,
  });
  if (
    !found.ok ||
    !found.quote.totalRequiredUsdcRaw ||
    BigInt(found.quote.makerAmount) < 1_000_000n
  )
    return null;
  const amount = BigInt(found.quote.totalRequiredUsdcRaw);
  return amount >= min && amount <= ceiling ? amount : null;
}

export function houseExecutableBuyMenu(
  oldBook: Book,
  token: string,
  entry: number,
  min: bigint,
  size: bigint,
  ceiling: bigint,
  decisionPolicy: HouseTraderPolicy,
) {
  const atBudget = (budget: bigint) =>
    quotePolymarketMarketBuyWithinBudget({
      context: oldBook,
      tokenId: token,
      budgetRaw: budget,
      executableFundsRaw: budget,
      slippageBps: decisionPolicy.slippageBps,
      minimumNominalRaw: 1_000_000n,
    });

  const samples = new Map<bigint, ReturnType<typeof atBudget>>();
  const evaluate = (budget: bigint) => {
    const budgetRaw = budget.toString();
    try {
      const sample = atBudget(budget);
      if (
        adverseEntry(
          Number(sample.makerAmount) / Number(sample.takerAmount),
          entry,
          decisionPolicy.maxAdverseBps,
        )
      )
        return { budgetRaw, reason: "price_moved" };
      samples.set(budget, sample);
      return {
        budgetRaw,
        limitPrice: sample.price,
        sharesRaw: sample.takerAmount,
        estimatedFeesRaw: sample.totalFeeEstimateRaw,
        totalCostRaw: sample.totalRequiredUsdcRaw,
        breakEvenBps: sample.totalRequiredUsdcRaw
          ? Math.ceil(
              (Number(sample.totalRequiredUsdcRaw) * 10000) /
                Number(sample.takerAmount),
            )
          : null,
      };
    } catch (e) {
      if (!(e instanceof PolymarketQuoteError)) throw e;
      return { budgetRaw, reason: e.reason };
    }
  };

  const rows = new Map<bigint, ReturnType<typeof evaluate>>();
  const sample = (n: bigint) => {
    if (n >= min && n <= ceiling && !rows.has(n)) rows.set(n, evaluate(n));
  };
  sample(min);
  sample(ceiling);
  if (min < ceiling) {
    let low = min,
      high = ceiling;
    if (rows.get(min)?.reason === "amount_too_small") {
      try {
        const best = oldBook.orderbook.asks.reduce(
          (p, x) => (x.price > 0 && x.size > 0 ? Math.min(p, x.price) : p),
          Infinity,
        );
        const step =
          decisionPolicy.slippageBps === 0 && Number.isFinite(best)
            ? exactBuyNotionalStep(String(best))
            : 10_000n;
        const nominal = calculatePolymarketQuote({
          context: oldBook,
          tokenId: token,
          side: "BUY",
          orderType: "FOK",
          amountType: "usd",
          amountUsdRawInput: ((1_000_000n + step - 1n) / step) * step,
          slippageBps: decisionPolicy.slippageBps,
          strictSlippage: true,
        });
        const feeFloor =
          ((BigInt(nominal.totalRequiredUsdcRaw ?? "0") + 9999n) / 10000n) *
          10000n;
        for (const n of [feeFloor, feeFloor + 10000n]) {
          sample(n);
          if (samples.has(n)) {
            low = n;
            break;
          }
        }
      } catch (e) {
        if (!(e instanceof PolymarketQuoteError)) throw e;
      }
    }
    if (rows.get(ceiling)?.reason === "no_liquidity") {
      high =
        thinHouseBuyBudget(oldBook, token, ceiling, min, decisionPolicy) ??
        ceiling;
    }
    for (const n of houseBuyExamples(low, size, high)) sample(n);
  }
  const buyExamples = [...rows.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, row]) => row);
  return { buyExamples, samples };
}

// A strict FOK can miss the cent/share grid even with plenty of liquidity.
// Re-check only before the model or any order, never loosen the price cap.
export function houseSizeFailure(
  reason: string | undefined,
  asks: readonly { price: number; size: number }[],
  entry: number,
  ceiling: bigint,
  policy: HouseTraderPolicy,
  retried: boolean,
): {
  reason: string;
  retry: boolean;
  minimumNominalRaw?: string;
  bestAsk?: number;
  entry?: number;
  adverseBps?: number;
} {
  const best = asks.reduce(
    (p, x) => (x.size > 0 && x.price > 0 ? Math.min(p, x.price) : p),
    Infinity,
  );
  if (!Number.isFinite(best) || best >= 1)
    return { reason: reason ?? "no_executable_size", retry: false };
  const diagnostics = {
    bestAsk: best,
    entry,
    adverseBps: Math.round((best - entry) * 10000),
  };
  if (
    reason === "price_moved" ||
    (reason === "amount_too_small" &&
      adverseEntry(best, entry, policy.maxAdverseBps))
  ) {
    // One new book, before inference or submission only. Never change the
    // order limit or revive an old signal. The normal worker rechecks age,
    // revision, source and capacity on the next claim.
    return {
      ...diagnostics,
      reason: "price_moved",
      retry:
        !retried &&
        ceiling >= 1_000_000n &&
        Number.isFinite(entry) &&
        entry > 0 &&
        entry < 1,
    };
  }
  if (reason !== "amount_too_small")
    return {
      ...diagnostics,
      reason: reason ?? "no_executable_size",
      retry: false,
    };
  if (ceiling < 1_000_000n) return { reason, retry: false };
  if (policy.slippageBps !== 0)
    return { reason: "budget_including_fees", retry: false };
  const step = exactBuyNotionalStep(String(best));
  const minimum = ((1_000_000n + step - 1n) / step) * step;
  return {
    reason: minimum > ceiling ? "exact_price_grid" : "budget_including_fees",
    retry: !retried,
    minimumNominalRaw: String(minimum),
    ...diagnostics,
  };
}
