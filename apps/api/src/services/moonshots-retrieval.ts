import { evidenceDateIssue } from "../lib/map-evidence-date.js";
import { createHash } from "node:crypto";
import {
  embeddingCachePrefix,
  embeddingKey,
  parseEmbeddingVector,
  readActiveGeneration,
  type EmbeddingGeneration,
} from "@hunch/embeddings";
import { MOON_MAX_ASK, MOON_MIN_ASK } from "@hunch/shared";
import { canonicalMarketTokenPairSql } from "../repos/canonical-market-token-sql.js";
import { normalizeMapEvidenceUrl } from "../lib/map-search-evidence-url.js";
import { marketMapRunNodeEventsKey } from "./market-map.js";
import { leadKeys } from "./moonshots-catalyst.js";
import { moonFlowPage, readMoonFlow } from "./moonshots-intel.js";
import {
  moonFactRanker,
  moonNewsStories,
  selectMoonReverseNews,
  type MoonNewsCursor,
} from "./moonshots-ranking.js";
import type { DiscoveryRepository } from "../repos/discovery.js";
import {
  baseCard,
  cleanFacts,
  DAY,
  eligibleCard,
  factSchema,
  identity,
  ideaDigest,
  moonIdeaMatches,
  sameMoonEvidence,
  MOON_MIN_HORIZON_DAYS,
  type Fact,
  type Idea,
} from "./moonshots-domain.js";
import { mapSearchGaps, moonCandidate, moonQuote } from "./moonshots-source.js";
import {
  moonQuoteRange,
  readMoonshotSearchNode,
} from "./moonshots-search-target.js";
import {
  MOON_FOCUS_NEWS_INDEX,
  moonEvidenceDocKey,
  moonEvidenceEmbeddingKey,
  moonEvidenceRevisionKeys,
  selectMoonEvidenceRevision,
} from "../lib/moonshot-evidence-keys.js";

const RECENT_NEWS = "ai:map_search:v1:recent_evidence";
export const MOON_QUOTE_PAGE = 360;
const MOON_QUOTE_SQL_PAGE = 120;
const MOON_QUOTE_REPAIR_PAGE = 30;
const MOON_QUOTE_TIMEOUT_MS = 15_000;
const HOT_NEWS_LIMIT = 400;
const ARCHIVE_NEWS_LIMIT = 120;
const FOCUS_NEWS_LIMIT = 48;
export const MOON_NEWS_LIMIT =
  HOT_NEWS_LIMIT + ARCHIVE_NEWS_LIMIT + FOCUS_NEWS_LIMIT;
const MAX_HYDRATE = 64;
const MAX_FACTS_PER_SIDE = 3;
const REVERSE_MARKETS_PER_FACT = 8;
const REVERSE_EVENTS_PER_FACT = 32;
const REVERSE_MARKETS_PER_FAMILY = 16;
const cheapSideSql = (quote: string) =>
  `(${quote}.best_ask BETWEEN ${MOON_MIN_ASK} AND ${MOON_MAX_ASK} AND ${quote}.best_bid>0 AND ${quote}.best_bid<${quote}.best_ask
 AND (${quote}.best_ask-${quote}.best_bid)*8<=${quote}.best_bid+${quote}.best_ask)`;
// Shortlist generation only. No fixed similarity or word threshold certifies a
// relationship; weak semantic neighbors can be rejected independently by Jev.
const moonPageSql = (pageSize: number) => `WITH volume_page AS MATERIALIZED (
 SELECT metric.market_id,metric.volume_last_24h
 FROM unified_market_activity_metrics_24h metric
 WHERE metric.volume_valid AND metric.volume_last_24h>0
 AND (metric.volume_last_24h,metric.market_id)<(coalesce($1::numeric,'Infinity'::numeric),coalesce($2::text,''))
 ORDER BY metric.volume_last_24h DESC,metric.market_id DESC LIMIT ${pageSize}
), candidates AS MATERIALIZED (
 SELECT p.market_id,p.volume_last_24h, m.event_id,
 ${cheapSideSql("q_yes")} AS cheap_yes,
 ${cheapSideSql("q_no")} AS cheap_no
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
export const MOON_PAGE_SQL = moonPageSql(MOON_QUOTE_SQL_PAGE);
export const MOON_REPAIR_PAGE_SQL = moonPageSql(MOON_QUOTE_REPAIR_PAGE);
export const MOON_PRIORITY_PAGE_SQL = moonPageSql(2 * MOON_QUOTE_SQL_PAGE);

// Nearest events are cheaper to diversify than dozens of sibling contracts.
// The indexed expansion considers exact binary sides only after the family
// search. Quotes here rank research work; they never replace live book proof.
function moonEventRouteSql(allowMissingTop: boolean) {
  return `WITH candidate_family AS MATERIALIZED (
 SELECT candidate.id, candidate.end_date, input_rank.topic_rank
 FROM unnest($1::text[]) WITH ORDINALITY AS input_rank(event_id, topic_rank)
 JOIN unified_events candidate ON candidate.id = input_rank.event_id
 WHERE candidate.status = 'ACTIVE' AND candidate.venue = 'polymarket'
   AND (candidate.end_date IS NULL OR candidate.end_date >= $2::timestamptz)
)
SELECT market_pick.id FROM candidate_family family
JOIN LATERAL (
 WITH family_page AS MATERIALIZED (
   SELECT m.id, m.venue_market_id
   FROM unified_markets m
   WHERE m.event_id = family.id AND m.venue = 'polymarket' AND m.status = 'ACTIVE'
     AND m.resolved_outcome IS NULL AND m.resolved_outcome_pct IS NULL
     AND m.expiration_time >= $2::timestamptz
     AND least(m.expiration_time,m.close_time,family.end_date) >= $2::timestamptz
   ORDER BY m.expiration_time, m.id LIMIT ${REVERSE_MARKETS_PER_FAMILY}
 )
 SELECT m.id, row_number() OVER (ORDER BY m.id) AS family_pick
 FROM family_page m
 JOIN polymarket_markets venue_market ON venue_market.id = m.venue_market_id
 JOIN LATERAL (${canonicalMarketTokenPairSql("m")}) tokens ON true
 LEFT JOIN unified_token_top_latest quote_yes ON quote_yes.token_id = tokens.token_yes
 LEFT JOIN unified_token_top_latest quote_no ON quote_no.token_id = tokens.token_no
 WHERE venue_market.accepting_orders IS TRUE AND venue_market.closed IS NOT TRUE
   AND venue_market.archived IS NOT TRUE AND venue_market.active IS NOT FALSE
   AND (${cheapSideSql("quote_yes")} OR ${cheapSideSql("quote_no")}${allowMissingTop ? " OR quote_yes.best_ask IS NULL OR quote_yes.best_bid IS NULL OR quote_no.best_ask IS NULL OR quote_no.best_bid IS NULL" : ""})
 ORDER BY m.id LIMIT ${REVERSE_MARKETS_PER_FACT}
) market_pick ON true
ORDER BY market_pick.family_pick, family.topic_rank, market_pick.id
LIMIT ${REVERSE_MARKETS_PER_FACT}`;
}
export const MOON_EVENT_ROUTE_SQL = moonEventRouteSql(false);
export const MOON_REROUTE_EVENT_SQL = moonEventRouteSql(true);

export type MoonCursor = { volume: string; id: string };
const cursorFor = (r: Record<string, unknown>): MoonCursor => ({
  volume: String(r.volume_cursor),
  id: String(r.market_id),
});
export async function readMoonMarketPage(
  repo: Pick<DiscoveryRepository, "query">,
  start: MoonCursor | null,
  cutoff: string,
) {
  const rows: Awaited<ReturnType<DiscoveryRepository["query"]>> = [];
  let cursor = start,
    timedOut = false;
  for (
    let n = 0;
    n < MOON_QUOTE_PAGE / MOON_QUOTE_SQL_PAGE + 1 &&
    rows.length < MOON_QUOTE_PAGE;
    n++
  ) {
    const pageSize = timedOut ? MOON_QUOTE_REPAIR_PAGE : MOON_QUOTE_SQL_PAGE;
    let page: typeof rows;
    try {
      page = await repo.query(
        timedOut ? MOON_REPAIR_PAGE_SQL : MOON_PAGE_SQL,
        [cursor?.volume ?? null, cursor?.id ?? null, cutoff],
        MOON_QUOTE_TIMEOUT_MS,
      );
    } catch (error) {
      if (
        typeof error !== "object" ||
        !error ||
        !("code" in error) ||
        error.code !== "57014"
      )
        throw error;
      // Try the same position in smaller pieces within the fixed read budget.
      // A second timeout leaves the unread position for the next sweep.
      if (timedOut) return { rows, cursor, timedOut };
      timedOut = true;
      continue;
    }
    rows.push(...page);
    if (page.length < pageSize) return { rows, cursor: null, timedOut };
    cursor = cursorFor(page[page.length - 1]);
  }
  return { rows, cursor, timedOut };
}
export async function readMoonPriorityPage(
  repo: Pick<DiscoveryRepository, "query">,
  cursor: MoonCursor | null,
  cutoff: string,
) {
  if (!cursor) return { rows: [], failed: false };
  try {
    const rows = await repo.query(
      MOON_PRIORITY_PAGE_SQL,
      [null, null, cutoff],
      MOON_QUOTE_TIMEOUT_MS,
    );
    return { rows, failed: false };
  } catch {
    // This lane supplements the walk. Its failure is visible but never
    // prevents the ordinary cursor or the retrieved news from advancing.
    return { rows: [], failed: true };
  }
}
export type MoonNews = Fact & {
  key: string;
  vector: number[];
  tier?: string;
  eventScope?: ReadonlySet<string>;
  searchFocus?: NonNullable<ReturnType<typeof readMoonshotSearchNode>>;
};
type Cache = {
  get(key: string): Promise<string | null>;
  mGet(keys: string[]): Promise<(string | null)[]>;
  newsPage(
    key: string,
    asOf: number,
    hot: number,
    archive: number,
    after?: string,
  ): Promise<[string[], string[]]>;
  marketVectors(keys: string[]): Promise<(Buffer | null)[]>;
  relatedPolymarket(g: EmbeddingGeneration, v: number[]): Promise<string[]>;
  relatedPolymarketEvents?(
    g: EmbeddingGeneration,
    v: number[],
  ): Promise<string[]>;
};
export async function moonReverseLookup(
  reader: Pick<Cache, "relatedPolymarket" | "relatedPolymarketEvents">,
  repo: Pick<DiscoveryRepository, "query">,
  generation: EmbeddingGeneration,
  vector: number[],
  cutoff: string,
) {
  const [direct, events] = await Promise.allSettled([
    reader.relatedPolymarket(generation, vector),
    (async () => {
      const eventIds = [
        ...new Set(await reader.relatedPolymarketEvents?.(generation, vector)),
      ].slice(0, REVERSE_EVENTS_PER_FACT);
      const rows = eventIds.length
        ? await repo.query(
            MOON_EVENT_ROUTE_SQL,
            [eventIds, cutoff],
            MOON_QUOTE_TIMEOUT_MS,
          )
        : [];
      return rows.flatMap((row) =>
        typeof row.id === "string" ? [row.id] : [],
      );
    })(),
  ]);
  if (direct.status === "rejected" && events.status === "rejected")
    throw direct.reason;
  const marketIds = direct.status === "fulfilled" ? direct.value : [];
  const eventIds = events.status === "fulfilled" ? events.value : [];
  // Keep the combined hydrate bound unchanged. Preserve both perspectives
  // when they have candidates and let the other use empty space.
  const directIds = new Set(marketIds);
  const eventOnly = eventIds.filter((id) => !directIds.has(id));
  const routed = new Set(eventOnly.slice(0, REVERSE_MARKETS_PER_FACT / 2));
  for (const id of [...marketIds, ...eventIds]) {
    if (routed.size >= REVERSE_MARKETS_PER_FACT) break;
    routed.add(id);
  }
  return {
    ids: [...routed],
    eventMatches: eventOnly.filter((id) => routed.has(id)).length,
    partial: direct.status === "rejected" || events.status === "rejected",
  };
}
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
  if (
    !fact.success ||
    evidenceDateIssue(
      {
        ...fact.data,
        sourceUrl: fact.data.url,
        providerPublishedAt:
          typeof d.providerPublishedAt === "string"
            ? d.providerPublishedAt
            : null,
      },
      now,
    )
  )
    return null;
  return cleanFacts([fact.data], now)[0] ?? null;
}
function currentRevision(raw: string | null | undefined, id: string) {
  return raw == null || json(raw).id === id;
}
function revisionSourceId(raw: string | null | undefined) {
  const id = json(raw).id;
  return typeof id === "string" && id.length > 0 && id.length <= 160
    ? id
    : undefined;
}
export async function readMoonRerouteNews(
  reader: Pick<Cache, "mGet">,
  generation: EmbeddingGeneration,
  idea: Idea,
  now: number,
): Promise<MoonNews | "missing_vector" | null> {
  let key = idea.evidenceKey;
  if (!key || idea.facts.length !== 1) return null;
  const [revisionKey, ...otherRevisionKeys] = moonEvidenceRevisionKeys(
    key,
    idea.facts[0].url,
  );
  const read = async (id: string) => {
    const [doc, own, vector, ...other] = await reader.mGet([
      moonEvidenceDocKey(id),
      revisionKey,
      moonEvidenceEmbeddingKey(embeddingCachePrefix(generation), id),
      ...otherRevisionKeys,
    ]);
    return [doc, selectMoonEvidenceRevision([own, ...other]), vector] as const;
  };
  let [doc, revision, rawVector] = await read(key);
  if (!currentRevision(revision, key)) {
    const successor = revisionSourceId(revision);
    if (!successor) return null;
    [doc, revision, rawVector] = await read(successor);
    if (revisionSourceId(revision) !== successor) return null;
    key = successor;
  }
  const f = sourceFact(doc ?? null, now);
  if (
    !f ||
    !currentRevision(revision, key) ||
    !sameMoonEvidence(f, idea.facts[0]) ||
    !moonIdeaMatches(idea.card, idea)
  )
    return null;
  const v = parseEmbeddingVector(json(rawVector), generation);
  return v && norm(v) ? { ...idea.facts[0], key, vector: v } : "missing_vector";
}
export async function reconcilePreviousMoonIdeas(
  reader: Pick<Cache, "mGet">,
  candidates: Idea[],
  now: number,
) {
  const eligible = candidates.filter(
    (i): i is Idea & { evidenceKey: string } =>
      !!i.evidenceKey &&
      i.facts.length === 1 &&
      moonIdeaMatches(i.card, i) &&
      eligibleCard(i.card, now),
  );
  const checked = new Map<string, { idea: Idea; revised: boolean }>();
  const ids = [...new Set(eligible.flatMap((i) => i.evidenceKey ?? []))];
  if (!ids.length) return checked;
  const keysFor = (i: (typeof eligible)[number]) =>
    moonEvidenceRevisionKeys(i.evidenceKey, i.facts[0].url);
  const revisionKeys = [...new Set(eligible.flatMap(keysFor))];
  const rows = await reader.mGet([
    ...ids.map(moonEvidenceDocKey),
    ...revisionKeys,
  ]);
  const revisions = new Map(
    revisionKeys.map((key, j) => [key, rows[ids.length + j]]),
  );
  const facts = new Map(
    ids.map((id, j) => [id, sourceFact(rows[j] ?? null, now)]),
  );
  const latestId = (i: (typeof eligible)[number]) => {
    const raw = selectMoonEvidenceRevision(
      keysFor(i).map((key) => revisions.get(key)),
    );
    if (raw == null) return i.evidenceKey;
    return revisionSourceId(raw);
  };
  const following = eligible.filter((i) => {
    const id = latestId(i);
    return id && !facts.has(id);
  });
  const newer = [
    ...new Set(
      following.flatMap((i) => {
        const id = latestId(i);
        return id ? [id] : [];
      }),
    ),
  ];
  const followed = new Map<string, string | null>();
  if (newer.length) {
    const followKeys = [...new Set(following.flatMap(keysFor))];
    // Read the successor and the pointer together. An atomic update between
    // the two MGETs may have published a retraction or a third revision.
    const docs = await reader.mGet([
      ...newer.map(moonEvidenceDocKey),
      ...followKeys,
    ]);
    newer.forEach((id, j) => facts.set(id, sourceFact(docs[j] ?? null, now)));
    followKeys.forEach((key, j) =>
      followed.set(key, docs[newer.length + j] ?? null),
    );
  }
  for (const i of eligible) {
    const id = latestId(i);
    const fact = id ? facts.get(id) : null;
    const keys = keysFor(i);
    if (
      !fact ||
      (keys.every((key) => followed.has(key)) &&
        json(selectMoonEvidenceRevision(keys.map((key) => followed.get(key))))
          .id !== id) ||
      normalizeMapEvidenceUrl(i.facts[0].url) !==
        normalizeMapEvidenceUrl(fact.url)
    )
      continue;
    if (sameMoonEvidence(fact, i.facts[0])) {
      checked.set(i.digest, {
        idea: { ...i, evidenceKey: id },
        revised: false,
      });
    } else {
      checked.set(i.digest, {
        idea: {
          ...i,
          evidenceKey: id,
          facts: [fact],
          digest: ideaDigest(i.card, [fact]),
          link: undefined,
          sourceRevised: true,
        },
        revised: true,
      });
    }
  }
  return checked;
}
export async function confirmedPreviousMoonIdeas(
  reader: Pick<Cache, "mGet">,
  candidates: Idea[],
  now: number,
) {
  return [
    ...(await reconcilePreviousMoonIdeas(reader, candidates, now)).values(),
  ]
    .filter((entry) => !entry.revised)
    .map((entry) => entry.idea);
}
export function mergeMoonSourceCandidates(prior: Idea[], incoming: Idea[]) {
  const key = (i: Idea) => JSON.stringify([identity(i.card), i.evidenceKey]);
  const bySource = new Map(
    prior.filter((i) => i.evidenceKey).map((i) => [key(i), i]),
  );
  const merged = new Map(prior.map((i) => [i.digest, i]));
  for (const i of incoming) {
    const alias = bySource.get(key(i));
    // Merge repacks before consulting cached votes, including reject/skip.
    const previous =
      alias &&
      i.facts.length === 1 &&
      sameMoonEvidence(alias.facts[0], i.facts[0]) &&
      moonIdeaMatches(i.card, alias)
        ? alias
        : merged.get(i.digest);
    const stable = previous
      ? { ...previous, score: i.score, quote: i.quote ?? previous.quote }
      : i;
    merged.set(stable.digest, stable);
  }
  return [...merged.values()];
}
export function moonTopEligible(i: Idea, now: number) {
  const at = Date.parse(i.quote?.asOf ?? "");
  return (
    at <= now && now - at < 60_000 && moonQuoteRange(i.quote?.bid, i.quote?.ask)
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
function diversePage(rows: readonly Record<string, unknown>[], limit: number) {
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
  return [...first, ...rest].slice(0, limit);
}
export function selectMoonCatalogPage(
  marketPage: Awaited<ReturnType<typeof readMoonMarketPage>>,
  priorityRows: readonly Record<string, unknown>[],
  flowRows: readonly Record<string, unknown>[] = [],
) {
  // Give liquid events one bounded lane while keeping at least half the
  // batch for the walking cursor. This page never moves the walking cursor.
  const hinted = new Set(flowRows.map((r) => r.market_id));
  const priority = diversePage(
    [...flowRows, ...priorityRows.filter((r) => !hinted.has(r.market_id))],
    MAX_HYDRATE / 2,
  );
  const covered = new Set(priority.map((r) => r.market_id));
  const remaining = MAX_HYDRATE - priority.length;
  const overflow = marketPage.rows.filter(
    (r) => !covered.has(r.market_id) && (r.cheap_yes || r.cheap_no),
  )[remaining];
  const consumed = overflow
    ? marketPage.rows.slice(0, marketPage.rows.indexOf(overflow))
    : marketPage.rows;
  const tail = consumed.at(-1);
  const ordinary = diversePage(
    consumed.filter((r) => !covered.has(r.market_id)),
    remaining,
  );
  return {
    picked: [...priority, ...ordinary],
    walkedIds: new Set(
      consumed
        .filter((r) => r.cheap_yes || r.cheap_no)
        .map((r) => String(r.market_id)),
    ),
    priorityCount: priority.length,
    cursor: tail && overflow ? cursorFor(tail) : marketPage.cursor,
  };
}
export function retrievalIdeas(
  cards: Pick<Idea, "card" | "quote">[],
  vectors: ReadonlyMap<string, number[]>,
  news: MoonNews[],
  rank = moonFactRanker(news),
  stories = moonNewsStories(news),
) {
  const docs = news.map((n) => ({ n, len: norm(n.vector) }));
  type Match = { f: Fact; key: string; score: number; cosine: number };
  const rankings = new Map<string, Match[]>();
  return cards.flatMap((card) => {
    const id = card.card.market.marketId;
    const v = vectors.get(id);
    if (!v) return [];
    const side = identity(card.card);
    let ranked = rankings.get(side);
    if (!ranked) {
      const length = norm(v);
      const seen = new Set<string>();
      ranked = docs
        .map(({ n, len }) => {
          const { headline, summary, url, publishedAt, key } = n;
          const cosine = cosineMoon(v, n.vector, length, len);
          const score =
            rank(card.card, n, cosine).score +
            (n.searchFocus?.marketId === id &&
            n.searchFocus.side === card.card.selection.side
              ? 0.15
              : 0);
          return {
            f: { headline, summary, url, publishedAt },
            key,
            score,
            cosine,
          };
        })
        .sort(
          (a, b) =>
            b.score - a.score ||
            b.f.publishedAt.localeCompare(a.f.publishedAt) ||
            a.f.url.localeCompare(b.f.url),
        )
        .filter(({ f }) => {
          const keys = leadKeys({ facts: [f] });
          if (keys.some((key) => seen.has(key))) return false;
          for (const key of keys) seen.add(key);
          return true;
        });
      // Similar reports can share a scheduling bucket, but a denial or a
      // later approval must survive as a distinct alternative.
      const groups = new Set<string>();
      const representatives = ranked.filter(({ key }) => {
        const group = stories.get(key) ?? key;
        if (groups.has(group)) return false;
        groups.add(group);
        return true;
      });
      const leading = (
        representatives.length > 1 ? representatives : ranked
      ).slice(0, MAX_FACTS_PER_SIDE - 1);
      const remaining = ranked.filter((m) => !leading.includes(m));
      // When both leading pairs were elevated by lexical wording, reserve
      // the alternate for a stronger semantic neighbour. Otherwise keep a
      // recent independent development instead of a near duplicate.
      const leadingCosine = Math.max(...leading.map((m) => m.cosine));
      const semantic = remaining.reduce<Match | undefined>(
        (best, row) =>
          row.cosine > (best?.cosine ?? leadingCosine) ? row : best,
        undefined,
      );
      const contemporaneous = remaining
        .slice(0, MAX_FACTS_PER_SIDE)
        .sort(
          (a, b) =>
            b.f.publishedAt.localeCompare(a.f.publishedAt) || b.score - a.score,
        )[0];
      const alternate = semantic ?? contemporaneous;
      ranked = alternate ? [...leading, alternate] : leading;
      rankings.set(side, ranked);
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
  newsCursor: MoonNewsCursor | null = null,
) {
  const nextAfter = new Date(now + MOON_MIN_HORIZON_DAYS * DAY).toISOString();
  const [
    generation,
    [newestIds, archive],
    marketPage,
    run,
    priorityPage,
    walletPage,
    [focused],
  ] = await Promise.all([
    readActiveGeneration(reader),
    reader.newsPage(
      RECENT_NEWS,
      now,
      HOT_NEWS_LIMIT,
      ARCHIVE_NEWS_LIMIT,
      newsCursor?.archiveAfter,
    ),
    readMoonMarketPage(repo, cursor, nextAfter),
    reader.get("ai:map_search:v1:latest"),
    readMoonPriorityPage(repo, cursor, nextAfter),
    readMoonFlow(repo),
    reader
      .newsPage(MOON_FOCUS_NEWS_INDEX, now, FOCUS_NEWS_LIMIT, 1)
      .catch(() => [[], []] as [string[], string[]]),
  ]);
  const retry =
    newsCursor?.generation === generation.id ? newsCursor.retry?.[0] : null;
  const ids = [
    ...new Set([
      ...focused,
      ...newestIds,
      ...archive,
      ...(retry ? [retry.key] : []),
    ]),
  ];
  const page = marketPage.rows;
  const flow = moonFlowPage(walletPage.rows, now);
  const selected = selectMoonCatalogPage(marketPage, priorityPage.rows, flow);
  const picked = selected.picked;
  const [rawDocs, rawVectors, mapRaw] = await Promise.all([
    reader.mGet(ids.map(moonEvidenceDocKey)),
    reader.mGet(
      ids.map((id) =>
        moonEvidenceEmbeddingKey(embeddingCachePrefix(generation), id),
      ),
    ),
    run ? reader.get("ai:map_search:v1:run:" + run + ":artifact") : null,
  ]);
  const keys = new Map<
    Fact,
    {
      key: string;
      vector: number[];
      tier?: string;
      eventScope?: ReadonlySet<string>;
      mapKey?: string;
      capturedAt?: number;
      searchFocus?: MoonNews["searchFocus"];
    }
  >();
  const confirmed = rawDocs.map((raw) => sourceFact(raw, now));
  const revisionKeys = confirmed.map((fact, i) =>
    fact ? moonEvidenceRevisionKeys(ids[i], fact.url) : [],
  );
  const revisions = await reader.mGet(revisionKeys.flat());
  let revisionAt = 0;
  confirmed.forEach((fact, i) => {
    const width = revisionKeys[i].length;
    const revision = selectMoonEvidenceRevision(
      revisions.slice(revisionAt, revisionAt + width),
    );
    revisionAt += width;
    if (!fact || !currentRevision(revision, ids[i])) return;
    let v: number[] | null = null;
    try {
      v = parseEmbeddingVector(JSON.parse(rawVectors[i] ?? "null"), generation);
    } catch {
      /* malformed derived cache */
    }
    if (v && norm(v)) {
      const doc = json(rawDocs[i]);
      const node = doc.assignedNodeId ?? doc.nodeId;
      const searchFocus = readMoonshotSearchNode(doc.nodeId) ?? undefined;
      const mapKey =
        !searchFocus &&
        typeof doc.runId === "string" &&
        typeof node === "string"
          ? marketMapRunNodeEventsKey(doc.runId, node)
          : undefined;
      keys.set(fact, {
        key: ids[i],
        vector: v,
        tier: typeof doc.sourceTier === "string" ? doc.sourceTier : undefined,
        mapKey,
        capturedAt: Date.parse(String(doc.capturedAt ?? "")),
        searchFocus,
      });
    }
  });
  // Map Search arrives in bursts six hours apart. Unvisited fresh revisions
  // retain priority across scans, including articles whose vectors arrive late.
  const recentCapture = now - DAY / 4;
  const newlyCaptured = new Set(
    [...keys]
      .filter(
        ([fact, { capturedAt = NaN }]) =>
          capturedAt > recentCapture &&
          capturedAt <= now &&
          Date.parse(fact.publishedAt) >= now - DAY,
      )
      .map(([, { key }]) => key),
  );
  // Soft prior only. A missing map or evidence routed to a different topic
  // cannot block the vector route, and the number of large scopes is bounded.
  const scopes = new Map<string, ReadonlySet<string>>();
  const mapKeys = [
    ...new Set([...keys.values()].flatMap((x) => x.mapKey ?? [])),
  ].slice(0, 48);
  for (let offset = 0; offset < mapKeys.length; offset += 12) {
    const batch = mapKeys.slice(offset, offset + 12);
    const values = await reader.mGet(batch).catch(() => []);
    values.forEach((v, i) => {
      try {
        const parsed: unknown = JSON.parse(v ?? "null");
        if (Array.isArray(parsed))
          scopes.set(
            batch[i],
            new Set(
              parsed
                .slice(0, 400)
                .flatMap((x) =>
                  typeof x?.eventId === "string" ? [x.eventId] : [],
                ),
            ),
          );
      } catch {
        /* Treat unavailable data as no ranking bonus. */
      }
    });
  }
  const news = cleanFacts([...keys.keys()], now).flatMap((f) => {
    const stored = keys.get(f);
    return stored
      ? [
          {
            ...f,
            key: stored.key,
            vector: stored.vector,
            tier: stored.tier,
            searchFocus: stored.searchFocus,
            eventScope: scopes.get(stored.mapKey ?? ""),
          },
        ]
      : [];
  });
  // Reverse route current facts to already listed markets, even without
  // a positive-volume projection or a cached qualifying top.
  const stories = moonNewsStories(news);
  const newsBatch = selectMoonReverseNews(
    news,
    generation.id,
    newsCursor,
    stories,
    newlyCaptured,
    new Set(archive),
  );
  const searchNews = newsBatch.selected;
  const matches = await Promise.allSettled(
    searchNews.map((f) =>
      moonReverseLookup(reader, repo, generation, f.vector, nextAfter),
    ),
  );
  const routed = new Map<string, Set<string>>();
  const ordinaryMarkets = new Set(picked.map((r) => String(r.market_id)));
  const focusedSides = new Set<string>();
  matches.forEach((result, j) => {
    // At most one extra market for each of the four facts. The 64 catalog
    // slots + four (8 + 1) reverse slots fit the existing 100-ID hydration.
    const focus = searchNews[j].searchFocus;
    if (focus) focusedSides.add(focus.marketId + "/" + focus.side);
    if (result.status === "fulfilled")
      for (const id of result.value.ids) ordinaryMarkets.add(id);
    for (const id of [
      ...(focus ? [focus.marketId] : []),
      ...(result.status === "fulfilled" ? result.value.ids : []),
    ]) {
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
  const ordinaryIds = selected.walkedIds;
  const watching = new Set<string>();
  const cards = rawCards.flatMap((r) => {
    const c = moonCandidate(r, now);
    if (!c || !eligibleCard(c.card, now)) return [];
    const id = c.card.market.marketId;
    if (
      !ordinaryMarkets.has(id) &&
      !focusedSides.has(id + "/" + c.card.selection.side)
    )
      return [];
    const quote = moonQuote(r, c.card.quote.asOf);
    const quoted = moonQuoteRange(quote.bid, quote.ask);
    if (
      !ordinaryIds.has(id) &&
      (c.acceptanceUnknown || !quoted || !markets.has(id))
    )
      for (const fact of routed.get(id) ?? []) watching.add(fact);
    if (c.acceptanceUnknown) return [];
    return quoted || (routed.has(id) && moonTopNeedsRefresh({ quote }, now))
      ? [{ card: baseCard.parse(c.card), quote }]
      : [];
  });
  const rank = moonFactRanker(news);
  const forward = retrievalIdeas(cards, markets, news, rank, stories);
  const reverse = cards.flatMap((c) =>
    retrievalIdeas(
      [c],
      markets,
      news.filter(
        (f) =>
          routed.get(c.card.market.marketId)?.has(f.key) &&
          (f.searchFocus?.marketId !== c.card.market.marketId ||
            f.searchFocus.side === c.card.selection.side),
      ),
      rank,
      stories,
    ),
  );
  const recover = new Set(
    reverse.flatMap((i) =>
      i.evidenceKey && !ordinaryIds.has(i.card.market.marketId)
        ? [i.evidenceKey]
        : [],
    ),
  );
  const foundReverse = new Set(reverse.map((i) => i.evidenceKey));
  // An indexed article can precede its market vector or surface only
  // unsuitable neighbors. Give an empty route one bounded second look.
  matches.forEach((result, j) => {
    const key = searchNews[j].key;
    if (
      result.status === "fulfilled" &&
      (result.value.partial || !foundReverse.has(key))
    )
      recover.add(key);
  });
  // The vector can become visible ahead of the catalog row. Retry once,
  // without keeping a permanently deleted market in the quote watch.
  const hydrated = new Set(rawCards.map((row) => row.id));
  for (const [id, facts] of routed)
    if (!hydrated.has(id)) for (const fact of facts) recover.add(fact);
  return {
    cursor: selected.cursor,
    newsCursor: {
      ...newsBatch.advance(
        matches.flatMap((m, j) =>
          m.status === "fulfilled" ? [searchNews[j].key] : [],
        ),
        recover,
        watching,
      ),
      archiveAfter: !newsBatch.archiveOpportunity
        ? newsCursor?.archiveAfter
        : archive.length >= ARCHIVE_NEWS_LIMIT
          ? archive.at(-1)
          : undefined,
    },
    searchSides: cards,
    archivedNews: archive.length,
    news,
    ideas: [
      ...new Map([...forward, ...reverse].map((i) => [i.digest, i])).values(),
    ],
    scanned: page.length,
    marketPageTimedOut: marketPage.timedOut,
    priorityScanned: priorityPage.rows.length,
    priorityMarkets: selected.priorityCount,
    priorityFailed: priorityPage.failed,
    flowFailed: walletPage.failed,
    flowSides: new Set(
      walletPage.rows.map((r) => r.market_id + "/" + r.outcome_side),
    ),
    flowSampled: flow.length,
    cards: cards.length,
    marketsWithVectors: markets.size,
    generation: generation.id,
    activeGeneration: generation,
    sourceAt: now,
    mapSourceAt: Date.parse(String(json(mapRaw).generatedAt ?? "")) || null,
    searchGaps: Array.isArray(json(mapRaw).calls)
      ? mapSearchGaps(
          false,
          (json(mapRaw).calls as Parameters<typeof mapSearchGaps>[1]).filter(
            (call) => !readMoonshotSearchNode(call?.nodeId),
          ),
        )
      : 0,
    reverseLookups: searchNews.length,
    freshBatch: newsBatch.freshBatch,
    reverseFailures: matches.filter((r) => r.status === "rejected").length,
    reverseEventMatches: matches.reduce(
      (n, r) => n + (r.status === "fulfilled" ? r.value.eventMatches : 0),
      0,
    ),
    reversePartial: matches.filter(
      (r) => r.status === "fulfilled" && r.value.partial,
    ).length,
  };
}
export function moonLinkKey(idea: Idea) {
  return createHash("sha256")
    .update("moon-link-v1:" + idea.digest)
    .digest("hex");
}
