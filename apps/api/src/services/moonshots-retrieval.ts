import { createHash } from "node:crypto";
import {
  embeddingCachePrefix,
  embeddingKey,
  parseEmbeddingVector,
  readActiveGeneration,
  type EmbeddingGeneration,
} from "@hunch/embeddings";
import { canonicalMarketTokenPairSql } from "../repos/canonical-market-token-sql.js";
import { mapEvidenceUrlKey } from "../lib/map-search-evidence-url.js";
import type { DiscoveryRepository } from "../repos/discovery.js";
import {
  baseCard,
  cleanFacts,
  eligibleCard,
  factSchema,
  ideaDigest,
  type Fact,
  type Idea,
} from "./moonshots-domain.js";
import { mapSearchGaps, moonCandidate, moonQuote } from "./moonshots-source.js";

const RECENT_NEWS = "ai:map_search:v1:recent_evidence";
export const MOON_QUOTE_PAGE = 360;
export const MOON_NEWS_LIMIT = 300;
const MAX_HYDRATE = 64;
const MAX_FACTS_PER_SIDE = 3;
const EVIDENCE_PREFIX = "ai:map_search:v1:evidence:";
// Shortlist generation only. No fixed similarity or word threshold certifies a
// relationship; weak semantic neighbors can be rejected independently by Jev.
export const MOON_PAGE_SQL = `WITH volume_page AS MATERIALIZED (
 SELECT metric.market_id,metric.volume_last_24h
 FROM unified_market_activity_metrics_24h metric
 WHERE metric.volume_valid AND metric.volume_last_24h>0
 AND (metric.volume_last_24h,metric.market_id)<(coalesce($1::numeric,'Infinity'::numeric),coalesce($2::text,''))
 ORDER BY metric.volume_last_24h DESC,metric.market_id DESC LIMIT ${MOON_QUOTE_PAGE}
), candidates AS MATERIALIZED (
 SELECT p.market_id,p.volume_last_24h, m.event_id,
 (q_yes.best_ask BETWEEN 0.005 AND 0.05 AND q_yes.best_bid>0 AND q_yes.best_bid<q_yes.best_ask
 AND (q_yes.best_ask-q_yes.best_bid)*8<=q_yes.best_bid+q_yes.best_ask) AS cheap_yes,
 (q_no.best_ask BETWEEN 0.005 AND 0.05 AND q_no.best_bid>0 AND q_no.best_bid<q_no.best_ask
 AND (q_no.best_ask-q_no.best_bid)*8<=q_no.best_bid+q_no.best_ask) AS cheap_no
 FROM volume_page p JOIN unified_markets m ON m.id=p.market_id
 JOIN polymarket_markets pm ON m.venue='polymarket' AND pm.id=m.venue_market_id
 LEFT JOIN unified_events e ON e.id=m.event_id
 JOIN LATERAL (${canonicalMarketTokenPairSql("m")}) tokens ON true
 LEFT JOIN unified_token_top_latest q_yes ON q_yes.token_id=tokens.token_yes
 LEFT JOIN unified_token_top_latest q_no ON q_no.token_id=tokens.token_no
 WHERE m.status='ACTIVE' AND m.resolved_outcome IS NULL AND m.resolved_outcome_pct IS NULL
 AND pm.accepting_orders IS TRUE AND pm.closed IS NOT TRUE AND pm.archived IS NOT TRUE AND pm.active IS NOT FALSE
 AND m.expiration_time IS NOT NULL AND least(m.expiration_time,m.close_time,e.end_date)>=$3::timestamptz
)
 SELECT p.market_id,p.volume_last_24h::text AS volume_cursor,
 c.event_id,c.cheap_yes,c.cheap_no
 FROM volume_page p LEFT JOIN candidates c ON c.market_id=p.market_id
 ORDER BY p.volume_last_24h DESC,p.market_id DESC`;

export type MoonCursor = { volume: string; id: string };
export type MoonNews = Fact & { key: string; vector: number[] };
type Cache = {
  get(key: string): Promise<string | null>;
  mGet(keys: string[]): Promise<(string | null)[]>;
  recent(key: string, limit: number): Promise<string[]>;
  marketVectors(keys: string[]): Promise<(Buffer | null)[]>;
  relatedPolymarket(g: EmbeddingGeneration, v: number[]): Promise<string[]>;
};
export const norm = (v: readonly number[]) => Math.hypot(...v);
export const cosineMoon = (
  a: readonly number[],
  b: readonly number[],
  an: number,
  bn: number,
) =>
  an && bn && a.length === b.length
    ? a.reduce((x, v, j) => x + v * b[j], 0) / (an * bn)
    : 0;
const json = (s?: string | null): Record<string, unknown> => {
  try {
    return JSON.parse(s ?? "null") ?? {};
  } catch {
    return {};
  }
};
function sourceFact(raw: string | null, now: number) {
  const d = json(raw);
  if (
    d.confirmation !== "confirmed" ||
    typeof d.summary !== "string" ||
    !d.summary.trim()
  )
    return null;
  const at = Date.parse(String(d.publishedAt ?? ""));
  if (!Number.isFinite(at)) return null;
  const fact = factSchema.safeParse({
    headline: d.headline,
    summary: d.summary.slice(0, 750),
    url: d.sourceUrl,
    publishedAt: new Date(at).toISOString(),
  });
  return fact.success ? (cleanFacts([fact.data], now)[0] ?? null) : null;
}
function currentRevision(raw: string | null | undefined, id: string) {
  return raw == null || json(raw).id === id;
}
export async function confirmedPreviousMoonIdeas(
  reader: Pick<Cache, "mGet">,
  candidates: Idea[],
  now: number,
) {
  const ids = [...new Set(candidates.flatMap((i) => i.evidenceKey ?? []))];
  if (!ids.length) return [];
  const urls = [...new Set(candidates.flatMap((i) => i.facts[0]?.url ?? []))];
  const rows = await reader.mGet([
    ...ids.map((id) => EVIDENCE_PREFIX + id),
    ...urls.map(mapEvidenceUrlKey),
  ]);
  const revisions = new Map(urls.map((url, j) => [url, rows[ids.length + j]]));
  const facts = new Map(
    ids.map((id, j) => [id, sourceFact(rows[j] ?? null, now)]),
  );
  return candidates.filter((i) => {
    const f = i.evidenceKey ? facts.get(i.evidenceKey) : null;
    return (
      !!f &&
      !!i.evidenceKey &&
      currentRevision(revisions.get(f.url), i.evidenceKey) &&
      i.facts.length === 1 &&
      ideaDigest(i.card, [f]) === i.digest &&
      eligibleCard(i.card, now)
    );
  });
}
function quoteRange(bid: unknown, ask: unknown) {
  if (
    !["number", "string"].includes(typeof bid) ||
    !["number", "string"].includes(typeof ask)
  )
    return false;
  const b = Number(bid),
    a = Number(ask);
  return (
    b > 0 && b < a && a >= 0.005 && a <= 0.05 && (a - b) * 8 <= a + b + 1e-12
  );
}
export function moonTopEligible(i: Idea, now: number) {
  const at = Date.parse(i.quote?.asOf ?? "");
  return (
    at <= now && now - at < 60_000 && quoteRange(i.quote?.bid, i.quote?.ask)
  );
}
export function moonTopNeedsRefresh(i: Pick<Idea, "quote">, now: number) {
  const at = Date.parse(i.quote?.asOf ?? "");
  return (
    !Number.isFinite(at) ||
    at > now ||
    now - at >= 60_000 ||
    i.quote?.ask == null ||
    i.quote?.bid == null
  );
}
function diversePage(rows: readonly Record<string, unknown>[]) {
  const seen = new Set<unknown>();
  const good = rows.filter((r) => r.cheap_yes || r.cheap_no);
  const first: typeof good = [],
    rest: typeof good = [];
  for (const r of good) {
    if (seen.has(r.event_id)) rest.push(r);
    else {
      seen.add(r.event_id);
      first.push(r);
    }
  }
  return [...first, ...rest].slice(0, MAX_HYDRATE);
}
export function retrievalIdeas(
  cards: Pick<Idea, "card" | "quote">[],
  vectors: ReadonlyMap<string, number[]>,
  news: MoonNews[],
) {
  const docs = news.map((n) => ({ n, len: norm(n.vector) }));
  const rankings = new Map<string, { f: Fact; key: string; score: number }[]>();
  return cards.flatMap((card) => {
    const id = card.card.market.marketId;
    const v = vectors.get(id);
    if (!v) return [];
    let ranked = rankings.get(id);
    if (!ranked) {
      const length = norm(v);
      ranked = docs
        .map(({ n, len }) => {
          const { vector: _vector, key, ...f } = n;
          return { f, key, score: cosineMoon(v, n.vector, length, len) };
        })
        .sort(
          (a, b) =>
            b.score - a.score ||
            b.f.publishedAt.localeCompare(a.f.publishedAt) ||
            a.f.url.localeCompare(b.f.url),
        )
        .slice(0, MAX_FACTS_PER_SIDE);
      rankings.set(id, ranked);
    }
    return ranked.map(({ f, key, score }) => ({
      ...card,
      evidenceKey: key,
      facts: [f],
      score,
      digest: ideaDigest(card.card, [f]),
    }));
  });
}
export async function collectMoonRetrieval(
  reader: Cache,
  repo: Pick<DiscoveryRepository, "query" | "marketCards">,
  cursor: MoonCursor | null,
  now: number,
) {
  const nextAfter = new Date(now + 90 * 86_400_000).toISOString();
  const getPage = (start: MoonCursor | null) =>
    repo.query(
      MOON_PAGE_SQL,
      [start?.volume ?? null, start?.id ?? null, nextAfter],
      1800,
    );
  const [generation, ids, page, run] = await Promise.all([
    readActiveGeneration(reader),
    reader.recent(RECENT_NEWS, MOON_NEWS_LIMIT),
    getPage(cursor),
    reader.get("ai:map_search:v1:latest"),
  ]);
  const overflow = page.filter((r) => r.cheap_yes || r.cheap_no)[MAX_HYDRATE];
  const consumed = overflow ? page.slice(0, page.indexOf(overflow)) : page;
  const picked = diversePage(consumed);
  const tail = consumed.at(-1);
  const next: MoonCursor | null =
    tail && (overflow || page.length >= MOON_QUOTE_PAGE)
      ? { volume: String(tail.volume_cursor), id: String(tail.market_id) }
      : null;
  const [rawDocs, rawVectors, mapRaw] = await Promise.all([
    reader.mGet(ids.map((id) => EVIDENCE_PREFIX + id)),
    reader.mGet(
      ids.map((id) => embeddingCachePrefix(generation) + ":news:" + id),
    ),
    run ? reader.get("ai:map_search:v1:run:" + run + ":artifact") : null,
  ]);
  const keys = new Map<Fact, { key: string; vector: number[] }>();
  const confirmed = rawDocs.map((raw) => sourceFact(raw, now));
  const revisions = await reader.mGet(
    confirmed.flatMap((fact) => (fact ? [mapEvidenceUrlKey(fact.url)] : [])),
  );
  let revisionAt = 0;
  confirmed.forEach((fact, i) => {
    if (!fact || !currentRevision(revisions[revisionAt++], ids[i])) return;
    let v: number[] | null = null;
    try {
      v = parseEmbeddingVector(JSON.parse(rawVectors[i] ?? "null"), generation);
    } catch {
      /* malformed derived cache */
    }
    if (v && norm(v)) keys.set(fact, { key: ids[i], vector: v });
  });
  const news = cleanFacts([...keys.keys()], now).flatMap((f) => {
    const stored = keys.get(f);
    return stored ? [{ ...f, ...stored }] : [];
  });
  // Reverse route current facts to already listed markets, even without
  // a positive-volume projection or a cached qualifying top.
  const tailNews = news.slice(2);
  const rotate = tailNews.length
    ? Math.floor(now / 900_000) % tailNews.length
    : 0;
  const searchNews = [
    ...news.slice(0, 2),
    ...[...tailNews.slice(rotate), ...tailNews.slice(0, rotate)].slice(0, 2),
  ];
  const matches = await Promise.allSettled(
    searchNews.map((f) => reader.relatedPolymarket(generation, f.vector)),
  );
  const routed = new Map<string, Set<string>>();
  matches.forEach((result, j) => {
    if (result.status !== "fulfilled") return;
    for (const id of result.value) {
      const facts = routed.get(id) ?? new Set<string>();
      facts.add(searchNews[j].key);
      routed.set(id, facts);
    }
  });
  const pickedIds = [
    ...new Set([...routed.keys(), ...picked.map((r) => String(r.market_id))]),
  ];
  const [rawCards, rawMarkets] = await Promise.all([
    repo.marketCards(pickedIds),
    reader.marketVectors(
      pickedIds.map((id) => embeddingKey(generation, "market", id)),
    ),
  ]);
  if ((await readActiveGeneration(reader)).id !== generation.id)
    throw Error("moon_generation_changed");
  const markets = new Map<string, number[]>();
  rawMarkets.forEach((b, i) => {
    const v = parseEmbeddingVector(b, generation);
    if (v && norm(v)) markets.set(pickedIds[i], v);
  });
  const cards = rawCards.flatMap((r) => {
    const c = moonCandidate(r, now);
    if (!c || c.acceptanceUnknown || !eligibleCard(c.card, now)) return [];
    const quote = moonQuote(r, c.card.quote.asOf);
    return quoteRange(quote.bid, quote.ask) ||
      (routed.has(c.card.market.marketId) &&
        moonTopNeedsRefresh({ quote }, now))
      ? [{ card: baseCard.parse(c.card), quote }]
      : [];
  });
  const forward = retrievalIdeas(cards, markets, news);
  const reverse = cards.flatMap((c) =>
    retrievalIdeas(
      [c],
      markets,
      news.filter((f) => routed.get(c.card.market.marketId)?.has(f.key)),
    ),
  );
  return {
    cursor: next,
    news,
    ideas: [
      ...new Map([...forward, ...reverse].map((i) => [i.digest, i])).values(),
    ],
    scanned: page.length,
    cards: cards.length,
    marketsWithVectors: markets.size,
    generation: generation.id,
    sourceAt: now,
    mapSourceAt: Date.parse(String(json(mapRaw).generatedAt ?? "")) || null,
    searchGaps: Array.isArray(json(mapRaw).calls)
      ? mapSearchGaps(
          false,
          json(mapRaw).calls as Parameters<typeof mapSearchGaps>[1],
        )
      : 0,
    reverseLookups: searchNews.length,
    reverseFailures: matches.filter((r) => r.status === "rejected").length,
  };
}
export function moonLinkKey(idea: Idea) {
  return createHash("sha256")
    .update("moon-link-v1:" + idea.digest)
    .digest("hex");
}
