import { z } from "zod";
import { evidenceDateIssue } from "../lib/map-evidence-date.js";
import { scoreSignalTargetAnchorAlignment } from "./map-signal-market-match.js";
import { parsePolymarketDataApiV2Trade } from "./polymarket-data-api-v2.js";

// Discovery is a sample of taker prints; a wallet story must be reconstructed
// separately on the exact contract with BOTH maker and taker executions.
export const FLOW_WINDOW_SECONDS = 15 * 60;
export const FLOW_TRIGGER_USD = 500;
const condition = z
  .string()
  .regex(/^0x[0-9a-f]{64}$/i)
  .transform((v) => v.toLowerCase());
const slug = z.string().regex(/^[a-z0-9-]{1,300}$/);
const identity = z.object({
  condition_id: condition,
  proxy_wallet: z
    .string()
    .regex(/^0x[0-9a-f]{40}$/i)
    .transform((v) => v.toLowerCase()),
  transaction_hash: condition,
  title: z.string().min(1).max(600),
  outcome: z.string().min(1).max(256),
  event_slug: slug,
  slug,
});
export function parseFlowPrint(
  row: unknown,
  rejected?: (reason: string) => void,
) {
  // Unknown outcome prints cannot establish a binary leg even if all the
  // display fields happen to be populated.
  if (
    row &&
    typeof row === "object" &&
    "outcome_index" in row &&
    row.outcome_index !== 0 &&
    row.outcome_index !== 1
  ) {
    rejected?.(row.outcome_index === 999 ? "unknown_outcome" : "outcome_index");
    return null;
  }
  const parsed = identity.safeParse(row);
  if (!parsed.success) {
    rejected?.("identity_" + String(parsed.error.issues[0]?.path[0] ?? "row"));
    return null;
  }
  const meta = parsed.data;
  try {
    const trade = parsePolymarketDataApiV2Trade(row);
    if (!(trade.size > 0 && trade.price > 0 && trade.price < 1)) {
      rejected?.("price_or_size");
      return null;
    }
    return {
      ...trade,
      hash: meta.transaction_hash,
      wallet: meta.proxy_wallet,
      condition: meta.condition_id,
      title: meta.title,
      outcome: meta.outcome,
      marketUrl:
        "https://polymarket.com/event/" + meta.event_slug + "/" + meta.slug,
    };
  } catch {
    rejected?.("trade_shape");
    return null;
  }
}
export type FlowPrint = NonNullable<ReturnType<typeof parseFlowPrint>>;
// Rolling five/fifteen minute price binaries routinely jump by 10 cents as
// they expire. Keep their clock effects out of the news investigation slots.
export function isRollingPriceRound(t: FlowPrint) {
  return /-updown-(5m|15m)-\d{10}(?:\/|$)/.test(t.marketUrl);
}
function groups(rows: FlowPrint[], key: (r: FlowPrint) => string) {
  const result = new Map<string, FlowPrint[]>();
  for (const r of rows) {
    const k = key(r);
    const bucket = result.get(k);
    if (bucket) bucket.push(r);
    else result.set(k, [r]);
  }
  return result.values();
}
export function flowTriggers(rows: FlowPrint[], now: number) {
  const recent = rows.filter(
    (t) =>
      t.timestamp <= now &&
      now - t.timestamp <= FLOW_WINDOW_SECONDS &&
      t.price * t.size >= FLOW_TRIGGER_USD - 0.000001,
  );
  const moves = new Map<string, number>();
  for (const group of groups(recent, (r) => r.condition + ":" + r.tokenId)) {
    const prices = group.map((r) => r.price);
    const delta = Math.max(...prices) - Math.min(...prices);
    const id = group[0].condition;
    if (delta >= 0.1 - 1e-9 && new Set(group.map((x) => x.hash)).size > 1)
      moves.set(id, Math.max(moves.get(id) ?? 0, delta));
  }
  return [...moves].sort((a, b) => b[1] - a[1]).map(([id]) => id);
}

const usd = (n: number) => Math.round(n * 100) / 100;
function leg(prints: FlowPrint[]) {
  const shares = prints.reduce((n, t) => n + t.size, 0);
  const amount = prints.reduce((n, t) => n + t.size * t.price, 0);
  return {
    shares,
    grossUsd: usd(amount),
    averagePrice: amount / shares,
    firstAt: new Date(prints[0].timestamp * 1000).toISOString(),
    lastAt: new Date(prints[prints.length - 1].timestamp * 1000).toISOString(),
    transactions: prints.map((t) => t.hash),
  };
}

// Exact same-token buy then sell prints only. No FIFO across balances,
// inferred P&L, counterparties, or assumption that the trader exited fully.
export function detectEditorialFlows(prints: FlowPrint[], now: number) {
  const recent = prints.filter(
    (t) => t.timestamp <= now && now - t.timestamp <= FLOW_WINDOW_SECONDS,
  );
  const out = [];
  for (const rows of groups(recent, (r) =>
    [r.condition, r.tokenId, r.wallet].join(":"),
  )) {
    if (rows.length < 2 || rows.length > 64) continue;
    rows.sort(
      (a, b) => a.timestamp - b.timestamp || a.hash.localeCompare(b.hash),
    );
    const first = rows[0];
    if (
      first.side !== "BUY" ||
      rows.some((t) => t.outcome !== first.outcome) ||
      new Set(rows.map((r) => r.hash)).size !== rows.length
    )
      continue;
    const buys = rows.filter((r) => r.side === "BUY"),
      sells = rows.filter((r) => r.side === "SELL");
    if (!sells.length || buys[buys.length - 1].timestamp >= sells[0].timestamp)
      continue;
    const entry = leg(buys),
      exit = leg(sells);
    if (
      entry.grossUsd < FLOW_TRIGGER_USD ||
      exit.shares > entry.shares + 1e-6 ||
      exit.shares < entry.shares * 0.95 ||
      exit.averagePrice - entry.averagePrice < 0.1 - 1e-9
    )
      continue;
    out.push({
      id: [first.wallet, first.tokenId, first.hash].join(":"),
      conditionId: first.condition,
      tokenId: first.tokenId,
      marketUrl: first.marketUrl,
      question: first.title,
      outcome: first.outcome,
      wallet: first.wallet,
      entry,
      exit,
      grossCashDifferenceUsd: usd(exit.grossUsd - entry.grossUsd),
      elapsedSeconds: rows[rows.length - 1].timestamp - first.timestamp,
    });
  }
  return out.sort(
    (a, b) => b.grossCashDifferenceUsd - a.grossCashDifferenceUsd,
  );
}
export type EditorialFlow = ReturnType<typeof detectEditorialFlows>[number];

const source = z.object({
  confirmation: z.literal("confirmed"),
  headline: z.string().min(1).max(500),
  sourceUrl: z
    .string()
    .url()
    .max(2048)
    .regex(/^https:\/\//),
  publishedAt: z.string().datetime({ offset: true }),
  providerPublishedAt: z.string().nullable().optional(),
  summary: z.string().optional().default(""),
});

export function relatedHeadline(
  flow: EditorialFlow,
  docs: unknown[],
  now: number,
) {
  const at = Date.parse(flow.entry.firstAt);
  const matches = [];
  for (const raw of docs) {
    const item = source.safeParse(raw);
    if (!item.success) continue;
    const doc = item.data,
      ms = Date.parse(doc.publishedAt);
    if (
      ms > at ||
      at - ms > 3600_000 ||
      evidenceDateIssue(doc, now, at - 3600_000) ||
      (doc.providerPublishedAt && !(Date.parse(doc.providerPublishedAt) <= at))
    )
      continue;
    const { overlap } = scoreSignalTargetAnchorAlignment({
      eventTitle: null,
      marketTitle: flow.question,
      evidenceText: doc.headline,
    });
    if (overlap.filter((k) => /[a-z]/i.test(k)).length < 2) continue;
    matches.push({
      headline: doc.headline,
      sourceUrl: doc.sourceUrl,
      publishedAt: doc.publishedAt,
      matchedTerms: overlap,
      relation: "possible_context_only" as const,
    });
  }
  return (
    matches
      .sort(
        (a, b) =>
          b.matchedTerms.length - a.matchedTerms.length ||
          Date.parse(b.publishedAt) - Date.parse(a.publishedAt),
      )
      .at(0) ?? null
  );
}
