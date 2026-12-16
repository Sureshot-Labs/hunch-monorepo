import { z } from "zod";
const amount = z.string().regex(/^\d+(?:\.\d+)?$/);
const depthSchema = z.object({ entryDepthUsd: amount, exitDepthUsd: amount });
type MoonDepthAmounts = z.infer<typeof depthSchema>;
export const liquiditySchema = z.object({
  bid: amount,
  ask: amount,
  midpoint: amount,
  spreadPct: amount,
  entryDepthUsd: amount,
  exitDepthUsd: amount,
  buy25Average: amount.optional(),
  immediateExit25Usd: amount.optional(),
  // Legacy $100 simulation is present only when the old $100 gate passes.
  buy100Average: amount.optional(),
  immediateExitUsd: amount.optional(),
  observedAt: z.string().datetime(),
});
// Integer fixed point. Thresholds use the unrounded midpoint; no displayed rounding in gates.
const U = 100_000_000n;
export const MOON_MIN_ASK = 0.005;
export const MOON_MAX_ASK = 0.05;
export const MOON_TRADE_SIZE_USD = 25;
const MIN_ASK_UNITS = BigInt(MOON_MIN_ASK * Number(U));
const MAX_ASK_UNITS = BigInt(MOON_MAX_ASK * Number(U));
function units(s: unknown) {
  if (typeof s !== "string" || !/^\d{1,15}(?:\.\d{1,8})?$/.test(s))
    throw Error("invalid_level");
  const [a, b = ""] = s.split(".");
  return BigInt(a) * U + BigInt(b.padEnd(8, "0"));
}
function fmt(x: bigint) {
  return (x / U).toString() + "." + String(x % U).padStart(8, "0");
}
function levels(rows: unknown, asc: boolean) {
  if (!Array.isArray(rows) || rows.length > 6000) throw Error("invalid_book");
  const seen = new Set<bigint>();
  return rows
    .map((v) => {
      const p = units(v.price),
        s = units(v.size);
      if (p <= 0n || p >= U || s <= 0n || seen.has(p))
        throw Error("invalid_level");
      seen.add(p);
      return [p, s] as const;
    })
    .sort(([a], [b]) => (a === b ? 0 : a < b === asc ? -1 : 1));
}
function topRejection(bid: bigint, ask: bigint) {
  if (bid <= 0n || ask >= U || bid >= ask) return "invalid_book";
  if (ask < MIN_ASK_UNITS || ask > MAX_ASK_UNITS) return "price";
  if ((ask - bid) * 8n > bid + ask) return "spread";
  return null;
}
function simulate(A: ReturnType<typeof levels>, B: typeof A, cash: bigint) {
  let left = cash,
    shares = 0n;
  for (const [p, s] of A) {
    const take = left < p * s ? left / p : s;
    shares += take;
    if (left <= p * s) break;
    left -= p * s;
  }
  let remaining = shares,
    proceeds = 0n;
  for (const [p, s] of B) {
    const take = s < remaining ? s : remaining;
    proceeds += take * p;
    remaining -= take;
    if (!remaining) break;
  }
  return { average: fmt(cash / shares), exit: fmt(proceeds / U) };
}
/** A catalog quote is not evidence of executable depth.
 * Only a well-formed two-sided top can rule a token out without a book. */
export function moonTopRejection(bid: unknown, ask: unknown) {
  try {
    const result = topRejection(units(bid), units(ask));
    return result === "price" || result === "spread" ? result : null;
  } catch {
    return null;
  }
}
export function bookCheck(
  raw: unknown,
  token: string,
  now: number,
):
  | { rejected: string; depth?: MoonDepthAmounts }
  | { liquidity: z.infer<typeof liquiditySchema> } {
  try {
    const b = raw as Record<string, unknown>;
    if (!b || b.asset_id !== token) return { rejected: "book_unavailable" };
    const bids = levels(b.bids, false),
      asks = levels(b.asks, true);
    if (!bids.length || !asks.length) return { rejected: "one_sided" };
    const bid = bids[0][0],
      ask = asks[0][0],
      sum = bid + ask;
    const rejected = topRejection(bid, ask);
    if (rejected === "invalid_book") return { rejected };
    const A = asks.filter(([p]) => 5n * p <= 3n * sum),
      B = bids.filter(([p]) => 5n * p >= 2n * sum);
    const depth = (ls: typeof A) => ls.reduce((v, [p, s]) => v + p * s, 0n);
    const buy = depth(A),
      sell = depth(B),
      cash = BigInt(MOON_TRADE_SIZE_USD) * U * U;
    const amounts = {
      entryDepthUsd: fmt(buy / U),
      exitDepthUsd: fmt(sell / U),
    };
    const reason =
      rejected ??
      (buy < cash ? "entry_depth" : sell < cash ? "exit_depth" : null);
    if (reason) return { rejected: reason, depth: amounts };
    const position = simulate(A, B, cash);
    const legacyCash = 100n * U * U;
    const legacy =
      buy >= legacyCash && sell >= legacyCash
        ? simulate(A, B, legacyCash)
        : null;
    return {
      liquidity: {
        ask: fmt(ask),
        bid: fmt(bid),
        midpoint: fmt(sum / 2n),
        spreadPct: fmt(((ask - bid) * 200n * U) / sum),
        ...amounts,
        buy25Average: position.average,
        immediateExit25Usd: position.exit,
        ...(legacy && {
          buy100Average: legacy.average,
          immediateExitUsd: legacy.exit,
        }),
        observedAt: new Date(now).toISOString(),
      },
    };
  } catch {
    return { rejected: "invalid_book" };
  }
}
export const moonDepthKey = (token: string) =>
  "discovery:moon-depth:v1:" + token;
export const moonDemandKey = (token: string) =>
  "discovery:moon-depth:want:v1:" + token;
export const moonUrgentDemandKey = (token: string) =>
  "discovery:moon-depth:urgent:v1:" + token;
export const MOON_URGENT_DEPTH_HINTS_KEY = "discovery:moon-depth:hints:v1";
export const MOON_URGENT_DEPTH_SEC = 60;
export const MOON_URGENT_DEPTH_SLOTS = 4;

// One best-effort hint per hourly screening wave, independent of the urgent
// trading queue. The original normal requests remain the retry path.
export const HOLDER_DEPTH_HINT = "discovery:holder-depth:screen:v1";
export const HOLDER_DEPTH_CAP = 32; // two sides of 16 screened books
export const HOLDER_DEPTH_WINDOW_MS = 10_000;
export const moonTopDemandKey = (token: string) =>
  "discovery:moon-top:want:v1:" + token;
export const ACK_MOON_TOP = `local wanted=tonumber(redis.call('GET',KEYS[1]) or '0')
if wanted and wanted<=tonumber(ARGV[1]) then return redis.call('DEL',KEYS[1]) end
return 0`;
export const MOON_DEPTH_TTL_SEC = 32 * 60;
const evidenceSchema = z.object({
  token: z.string(),
  at: z.number().int(),
  bid: z.number().nullable(),
  ask: z.number().nullable(),
  result: z.union([
    z.object({ liquidity: liquiditySchema }),
    z.object({
      rejected: z.enum([
        "invalid_book",
        "one_sided",
        "price",
        "spread",
        "entry_depth",
        "exit_depth",
      ]),
      // Keep reading legacy cache entries during a rolling deploy. An invalid
      // or one-sided book has no defensible midpoint and carries no amounts.
      depth: depthSchema.optional(),
    }),
  ]),
});
export type MoonEvidence = z.infer<typeof evidenceSchema>;
export function parseMoonEvidence(
  raw: string | null,
  token: string,
  now: number,
  maxAge: number,
): MoonEvidence | null {
  try {
    if (!raw) return null;
    const e = evidenceSchema.parse(JSON.parse(raw));
    if (
      e.token !== token ||
      e.at > now ||
      now - e.at >= maxAge ||
      ("liquidity" in e.result &&
        Date.parse(e.result.liquidity.observedAt) !== e.at)
    )
      return null;
    // A cached $100-era rejection may actually pass $25. Re-read the book;
    // two aggregate depth amounts cannot reconstruct the fill simulation.
    if (
      "rejected" in e.result &&
      ["entry_depth", "exit_depth"].includes(e.result.rejected) &&
      e.result.depth &&
      Number(e.result.depth.entryDepthUsd) >= MOON_TRADE_SIZE_USD &&
      Number(e.result.depth.exitDepthUsd) >= MOON_TRADE_SIZE_USD
    )
      return null;
    return e;
  } catch {
    return null;
  }
}
// Concurrent indexer waves must not overwrite a newer completed read or clear
// demand that arrived after this observation. Inputs are small, local envelopes.
export const WRITE_MOON_DEPTH = `local old=redis.call('GET',KEYS[1])
if old then local ok,obj=pcall(cjson.decode,old); if ok and type(obj)=='table' and tonumber(obj.at) and tonumber(obj.at)>tonumber(ARGV[1]) then return 0 end end
redis.call('SET',KEYS[1],ARGV[2],'EX',ARGV[3])
local demand=tonumber(redis.call('GET',KEYS[2]) or '0')
if demand and demand<=tonumber(ARGV[1]) then redis.call('DEL',KEYS[2]) end
return 1`;
