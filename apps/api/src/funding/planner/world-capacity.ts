import { formatUnits } from "ethers";

const SOURCE_CONCURRENCY = 3;
const MAX_QUOTE_CORRECTIONS = 3;
const worldUi = (raw: bigint) => formatUnits(raw, 6).replace(/\.0$/, "");
export type WorldTopUp = {
  componentId: string;
  amountUi: string;
  minimum: bigint;
};

// Indicative values below the policy floor may size a new quote, never a route.
export type WorldProbe = WorldTopUp & { belowFloor?: true };
export async function quoteWorldSources<
  T extends { componentId: string; availableRaw: string },
>(
  shortfall: bigint,
  candidates: T[],
  quote: (candidate: T, amount: bigint) => Promise<WorldProbe | null>,
  minimumDestination = 0n,
) {
  let remaining = shortfall;
  const parts: WorldTopUp[] = [];
  const selected = new Set<string>();
  let unavailable = false;
  for (const candidate of candidates) {
    if (selected.has(candidate.componentId)) continue;
    selected.add(candidate.componentId);
    const available = BigInt(candidate.availableRaw);
    let atCap: Promise<WorldProbe | null> | undefined;
    const fetchQuote = (amount: bigint) =>
      amount === available
        ? (atCap ??= quote(candidate, amount))
        : quote(candidate, amount);
    try {
      // Greedy allocation can leave an unusable last leg. Requote the
      // previous source and this one together, never infer a transfer amount.
      const last = parts.at(-1);
      if (last && remaining < minimumDestination) {
        const previous = candidates.find(
          (c) => c.componentId === last.componentId,
        );
        if (!previous || available < minimumDestination) continue;
        const pairTotal = last.minimum + remaining;
        const half = pairTotal / 2n;
        if (half < minimumDestination) {
          const rebalanced = await rebalanceTransferTail(
            parts,
            candidate,
            remaining,
            minimumDestination,
            candidates,
            quote,
          );
          if (rebalanced) return rebalanced;
          continue;
        }
        // Near a destination floor the nominal input may be rejected before
        // we learn its output. Use the verified cap only to seed a NEW quote.
        const right = await quoteWorldShortfall(
          half,
          available,
          fetchQuote,
          minimumDestination,
        );
        const rightPart = right ?? (await fetchQuote(available));
        if (
          !rightPart ||
          rightPart.belowFloor ||
          rightPart.minimum < minimumDestination ||
          rightPart.minimum > half
        )
          continue;
        const left = await quoteWorldShortfall(
          pairTotal - rightPart.minimum,
          BigInt(previous.availableRaw),
          (amount) => quote(previous, amount),
          minimumDestination,
        );
        if (left) return [...parts.slice(0, -1), left, rightPart];
        continue;
      }
      const match = await quoteWorldShortfall(
        remaining,
        available,
        fetchQuote,
        minimumDestination,
      );
      if (match) return [...parts, match];
      // Only spend a full source if the verified quote at its cap was
      // actually short (including fees). Never escalate after an error.
      const part =
        available < remaining ? await fetchQuote(available) : await atCap;
      if (
        part &&
        !part.belowFloor &&
        part.minimum > BigInt(0) &&
        part.minimum < remaining &&
        part.amountUi === worldUi(available)
      ) {
        parts.push(part);
        remaining -= part.minimum;
      }
    } catch {
      unavailable = true;
    }
  }
  if (unavailable) throw Error("world_quote_unavailable");
  return [];
}

// A sub-minimum tail can require reducing more than one earlier bridge.
async function rebalanceTransferTail<
  T extends { componentId: string; availableRaw: string },
>(
  parts: WorldTopUp[],
  tail: T,
  remaining: bigint,
  floor: bigint,
  candidates: T[],
  quote: (candidate: T, amount: bigint) => Promise<WorldProbe | null>,
) {
  let deficit = floor - remaining;
  if (parts.reduce((sum, p) => sum + p.minimum - floor, 0n) < deficit)
    return null;
  const result = [...parts];
  const final = await quoteWorldShortfall(
    floor,
    BigInt(tail.availableRaw),
    (amount) => quote(tail, amount),
    floor,
  );
  if (!final) return null;
  for (let i = parts.length - 1; i >= 0 && deficit > 0n; i--) {
    const part = parts[i];
    if (!part) continue;
    const candidate = candidates.find(
      (c) => c.componentId === part.componentId,
    );
    if (!candidate || part.minimum <= floor) continue;
    const reduceBy =
      part.minimum - floor < deficit ? part.minimum - floor : deficit;
    const updated = await quoteWorldShortfall(
      part.minimum - reduceBy,
      BigInt(candidate.availableRaw),
      (amount) => quote(candidate, amount),
      floor,
    );
    if (!updated) return null;
    result[i] = updated;
    deficit -= reduceBy;
  }
  return deficit === 0n ? [...result, final] : null;
}

// A typed Buy is not Max. Start with the missing USDC, then correct only
// for the observed fee/slippage deficit. Never default to the whole wallet.
export async function quoteWorldShortfall(
  needed: bigint,
  available: bigint,
  quote: (amount: bigint) => Promise<WorldProbe | null>,
  destinationFloor = 0n,
) {
  if (needed <= BigInt(0) || available < needed) return null;
  let amount = needed;
  for (let attempt = 0; attempt < MAX_QUOTE_CORRECTIONS; attempt++) {
    const offer = await quote(amount);
    if (
      !offer &&
      attempt === 0 &&
      destinationFloor > 0n &&
      needed >= destinationFloor &&
      available > amount
    ) {
      const cap = await quote(available);
      if (
        !cap ||
        cap.belowFloor ||
        cap.minimum < needed ||
        cap.amountUi !== worldUi(available)
      )
        return null;
      amount = (needed * available + cap.minimum - 1n) / cap.minimum;
      if (amount <= needed || amount > available) return null;
      continue;
    }
    if (
      !offer ||
      offer.minimum <= BigInt(0) ||
      offer.amountUi !== worldUi(amount)
    )
      return null;
    if (offer.minimum >= needed)
      return offer.belowFloor ? null : { ...offer, minimum: needed };
    if (amount === available) break;
    const estimate =
      attempt === 0
        ? amount + (needed - offer.minimum)
        : (amount * needed + offer.minimum - BigInt(1)) / offer.minimum;
    amount = estimate < available ? estimate : available;
  }
  return null;
}

export async function verifiedQuotes<T>(
  candidates: T[],
  quote: (item: T) => Promise<WorldProbe | null>,
) {
  const results = new Map<string, WorldTopUp>();
  for (let i = 0; i < candidates.length; i += SOURCE_CONCURRENCY) {
    const quotes = await Promise.allSettled(
      candidates.slice(i, i + SOURCE_CONCURRENCY).map(quote),
    );
    for (const q of quotes)
      if (
        q.status === "fulfilled" &&
        q.value &&
        !q.value.belowFloor &&
        !results.has(q.value.componentId)
      )
        results.set(q.value.componentId, q.value);
  }
  return [...results.values()];
}

export type SwapInput = "CASH" | "USDC";
type Convert = (amount: bigint, currency: SwapInput) => Promise<bigint>;
export type Capacity = {
  routes: WorldTopUp[];
  total: bigint;
  swapRaw: bigint;
  swapInput?: SwapInput;
  initialUsdc: bigint;
};
const cent = 10_000n;

// A single order spends one mint. Convert only a verified deficit; never
// extrapolate a successful smaller quote to an unquoted amount.
export async function planWorldBuy(
  target: bigint,
  cash: bigint,
  usdc: bigint,
  convert: Convert,
  topUp?: (missing: bigint, maximum?: bigint) => Promise<WorldTopUp[]>,
): Promise<Capacity | null> {
  if (target <= cash || target <= usdc) return null;
  // A transfer to an empty Solana wallet may need to settle as spendable
  // USDC before the first network fee. Never earmark this as order funding.
  const fundUsdcOnly = async (): Promise<Capacity | null> => {
    if (!topUp) return null;
    const routes = await topUp(target - usdc);
    if (
      !routes.length ||
      routes.reduce((sum, r) => sum + r.minimum, usdc) < target
    )
      return null;
    return {
      initialUsdc: usdc,
      total: target,
      routes,
      swapRaw: 0n,
      swapInput: undefined,
    };
  };
  // Unswappable dust must not disqualify an independently funded USDC order.
  if (cash < cent) return fundUsdcOnly();
  const quote = async (
    currency: SwapInput,
    available: bigint,
    missing: bigint,
  ) => {
    let amount = missing < cent ? cent : missing;
    for (let i = 0; i < MAX_QUOTE_CORRECTIONS && amount <= available; i++) {
      const min = await convert(amount, currency);
      if (min <= BigInt(0)) break;
      if (min >= missing) return amount;
      if (amount === available) break;
      const corrected =
        i === 0
          ? amount + (missing - min)
          : (amount * missing + min - BigInt(1)) / min;
      amount = corrected > available ? available : corrected;
    }
    return null;
  };
  const directions: SwapInput[] =
    cash >= usdc ? ["USDC", "CASH"] : ["CASH", "USDC"];
  let unavailable = false;
  for (const swapInput of directions) {
    const forward = swapInput === "USDC";
    const swapRaw = await quote(
      swapInput,
      forward ? usdc : cash,
      target - (forward ? cash : usdc),
    ).catch(() => {
      unavailable = true;
      return null;
    });
    if (swapRaw)
      return {
        initialUsdc: usdc,
        routes: [],
        total: target,
        swapRaw,
        swapInput,
      };
  }
  if (topUp) {
    const fund = (missing: bigint, maximum?: bigint) =>
      topUp(missing, maximum).catch(() => {
        unavailable = true;
        return [];
      });
    const swapRaw = await quote("USDC", target, target - cash).catch(() => {
      unavailable = true;
      return null;
    });
    if (swapRaw && swapRaw > usdc && swapRaw < target) {
      const routes = await fund(swapRaw - usdc);
      if (
        routes.length &&
        routes.reduce((value, route) => value + route.minimum, usdc) >= swapRaw
      )
        return {
          initialUsdc: usdc,
          total: target,
          swapRaw,
          swapInput: "USDC",
          routes,
        };
    }
    if (cash >= cent) {
      const minUsdc = await convert(cash, "CASH").catch(() => {
        unavailable = true;
        return BigInt(0);
      });
      // Only a flexible CASH leg may request a higher bridge minimum.
      // Requote a smaller debit if the policy floor covers more of the order.
      const deficit = target - usdc;
      const missing = deficit - minUsdc;
      if (minUsdc > 0n && missing > 0n) {
        const routes = await fund(missing, deficit);
        const credit = routes.reduce((sum, route) => sum + route.minimum, 0n);
        if (routes.length && credit >= missing) {
          const swapRaw =
            credit >= deficit
              ? 0n
              : credit === missing
                ? cash
                : await quote("CASH", cash, deficit - credit).catch(() => null);
          if (swapRaw != null)
            return {
              initialUsdc: usdc,
              total: target,
              swapRaw,
              swapInput: swapRaw ? "CASH" : undefined,
              routes,
            };
        }
      }
    }
  }
  const fallback = await fundUsdcOnly();
  if (!fallback && unavailable) throw Error("world_quote_unavailable");
  return fallback;
}

export async function combineWorldFunds(
  cash: bigint,
  usdc: bigint,
  routes: WorldTopUp[],
  convert: Convert,
  reverse = false,
): Promise<Capacity> {
  const combined = routes.reduce((sum, r) => sum + r.minimum, usdc);
  const direct = cash > combined ? cash : combined;
  const result: Capacity = {
    total: direct,
    initialUsdc: usdc,
    swapRaw: BigInt(0),
    routes: direct === cash ? [] : routes,
  };
  if (cash <= BigInt(0) || combined <= BigInt(0)) return result;
  const [toCash, toUsdc] = await Promise.all([
    combined >= cent
      ? convert(combined, "USDC").catch(() => BigInt(0))
      : BigInt(0),
    reverse && cash >= cent
      ? convert(cash, "CASH").catch(() => BigInt(0))
      : BigInt(0),
  ]);
  const preferCash = cash + toCash >= combined + toUsdc;
  const total = preferCash ? cash + toCash : combined + toUsdc;
  if (total / cent <= direct / cent) return result;
  return {
    total,
    initialUsdc: usdc,
    routes,
    swapRaw: preferCash ? combined : cash,
    swapInput: preferCash ? "USDC" : "CASH",
  };
}
