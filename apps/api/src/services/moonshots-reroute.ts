import type { EmbeddingGeneration } from "@hunch/embeddings";
import { moonTopRejection } from "@hunch/shared";
import type { DiscoveryRepository } from "../repos/discovery.js";
import { priority, storiesFor } from "./moonshots-catalyst.js";
import {
  baseCard,
  DAY,
  eligibleCard,
  factSchema,
  identity,
  ideaDigest,
  moonIdeaMatches,
  IDEAS_MS,
  moonFactContentKey,
  MOON_MIN_HORIZON_DAYS,
  type Idea,
} from "./moonshots-domain.js";
import { moonLinkAccepted, readMoonLink } from "./moonshots-link.js";
import { moonFactRanker, moonRerouteRuleRanker } from "./moonshots-ranking.js";
import {
  MOON_REROUTE_EVENT_SQL,
  moonLinkKey,
  moonTopEligible,
  moonTopNeedsRefresh,
  readMoonRerouteNews,
} from "./moonshots-retrieval.js";
import { moonCandidate, moonQuote } from "./moonshots-source.js";

const MAX_FACT_ROUTES = 2;
const MAX_PAIRS_PER_FACT = 3;
export const MAX_PENDING_FACTS = 32;
export const MAX_DEFERRED_ALTERNATES = 36;
const MAX_QUOTE_PROBE = 6;
const MINUTE_MS = 60_000;
// At most two routes per 15 minutes; the small, expiring receipt history
// prevents cycling from a proposed side back to the original or its siblings.
const MAX_RECEIPTS = Math.ceil((14 * DAY) / IDEAS_MS) * MAX_FACT_ROUTES;
export type MoonRerouteReceipt = { fact: string; at: number };
export type MoonReroutePending = {
  seed: Idea;
  retried: boolean;
  issued?: string[];
};
export type MoonRerouteParked = {
  idea: Idea;
  at: number;
  reason: "price" | "spread" | "quote_unavailable";
};

export function moonRerouteParkingReason(idea: Idea, now: number) {
  if (!idea.rerouted || moonTopEligible(idea, now)) return null;
  const observed = Date.parse(idea.quote?.asOf ?? "");
  const warmAt = idea.rerouteWarmAt;
  const rejected = moonTopRejection(idea.quote?.bid, idea.quote?.ask);
  if (
    rejected &&
    observed <= now &&
    (!moonTopNeedsRefresh(idea, now) ||
      (warmAt !== undefined && observed >= warmAt))
  )
    return rejected;
  // After a complete active sweep without a usable top, give another pair a
  // turn. Parked work can wake on a price change or get a bounded fresh probe.
  return warmAt !== undefined && now - warmAt >= IDEAS_MS
    ? "quote_unavailable"
    : null;
}

export function selectMoonRerouteWake(
  entries: MoonRerouteParked[],
  now: number,
  room: number,
) {
  const capacity = Math.min(MAX_QUOTE_PROBE, Math.max(0, room));
  const ranked = [...entries].sort((a, b) => a.at - b.at);
  const ready = ranked
    .filter((x) => moonTopEligible(x.idea, now))
    .slice(0, capacity);
  const retry =
    ready.length < capacity
      ? ranked.find(
          (x) => now - x.at >= 3 * IDEAS_MS && moonTopNeedsRefresh(x.idea, now),
        )
      : undefined;
  return retry ? [...ready, retry] : ready;
}

export function moonRerouteQuoteProbe(
  ideas: Idea[],
  passAt: number,
  now: number,
) {
  const n = Math.min(MAX_QUOTE_PROBE, ideas.length);
  if (!n) return [];
  const start =
    (Math.max(0, Math.floor((now - passAt) / MINUTE_MS)) * n) % ideas.length;
  return [...ideas.slice(start), ...ideas.slice(0, start)].slice(0, n);
}
export function moonRerouteShortlist(
  ranked: Idea[],
  deferredOrder: ReadonlyMap<string, number>,
  now: number,
) {
  const first = ranked.slice(0, MAX_QUOTE_PROBE);
  const waiting = ranked
    .filter(
      (i) =>
        i.rerouteWarmAt === undefined &&
        !moonTopEligible(i, now) &&
        deferredOrder.has(i.digest),
    )
    .sort(
      (a, b) =>
        (deferredOrder.get(a.digest) ?? 0) - (deferredOrder.get(b.digest) ?? 0),
    )[0];
  // Fresh pairs get the fast path, but an older deferred token still gets an
  // active price check even in a full pool of continuously fresh neighbors.
  return waiting && !first.includes(waiting)
    ? [...first.slice(0, MAX_QUOTE_PROBE - 1), waiting]
    : first;
}

export function retainMoonRerouteParked(
  entries: MoonRerouteParked[],
  now: number,
) {
  return [...entries]
    .sort(
      (a, b) =>
        Number(moonTopEligible(b.idea, now)) -
          Number(moonTopEligible(a.idea, now)) || b.at - a.at,
    )
    .slice(0, MAX_DEFERRED_ALTERNATES);
}
export function readMoonRerouteHint(raw: string): Idea[] {
  try {
    const seed = JSON.parse(raw) as Idea;
    const card = baseCard.safeParse(seed.card);
    const fact = factSchema.safeParse(seed.facts?.[0]);
    if (
      !card.success ||
      !fact.success ||
      seed.facts.length !== 1 ||
      typeof seed.evidenceKey !== "string" ||
      !Number.isFinite(seed.score) ||
      seed.rerouted ||
      !moonIdeaMatches(card.data, { digest: seed.digest, facts: [fact.data] })
    )
      return [];
    return [{ ...seed, card: card.data, facts: [fact.data] }];
  } catch {
    return [];
  }
}
type Reader = {
  mGet(keys: string[]): Promise<(string | null)[]>;
  relatedPolymarket(g: EmbeddingGeneration, v: number[]): Promise<string[]>;
  relatedPolymarketEvents(
    g: EmbeddingGeneration,
    v: number[],
  ): Promise<string[]>;
};

export async function collectMoonReroutes({
  reader,
  repo,
  generation,
  seeds,
  pending = [],
  receipts,
  linkPrefix,
  alternateCapacity = MAX_DEFERRED_ALTERNATES,
  excludedAlternates = new Set<string>(),
  now,
}: {
  reader: Reader;
  repo: Pick<DiscoveryRepository, "query" | "marketCards">;
  generation: EmbeddingGeneration;
  seeds: Idea[];
  pending?: MoonReroutePending[];
  receipts: MoonRerouteReceipt[];
  linkPrefix: string;
  alternateCapacity?: number;
  excludedAlternates?: ReadonlySet<string>;
  now: number;
}) {
  const recent = receipts
    .filter((r) => now - r.at < 14 * DAY)
    .slice(-MAX_RECEIPTS);
  const done = new Set(recent.map((r) => r.fact));
  const queue = [
    ...pending,
    ...[...seeds].sort(priority).map((seed) => ({ seed, retried: false })),
  ];
  const stories = storiesFor(queue.map(({ seed }) => seed));
  const usedStories = new Set<string>();
  const selected: (MoonReroutePending & { fact: string })[] = [];
  const next: MoonReroutePending[] = [];
  const slots = Math.min(
    MAX_FACT_ROUTES * MAX_PAIRS_PER_FACT,
    Math.max(0, alternateCapacity),
  );
  const routeLimit = Math.min(MAX_FACT_ROUTES, slots);
  for (const item of queue) {
    const { seed } = item;
    if (seed.rerouted || !seed.evidenceKey || seed.facts.length !== 1) continue;
    const k = moonFactContentKey(seed.facts[0]);
    if (done.has(k)) continue;
    done.add(k);
    const story = stories.get(seed.digest) ?? k;
    if (selected.length >= routeLimit || usedStories.has(story)) {
      next.push(item);
      continue;
    }
    usedStories.add(story);
    selected.push({ ...item, fact: k });
  }

  const results = await Promise.allSettled(
    selected.map(async ({ seed, fact, retried, issued = [] }, index) => {
      const capacity =
        Math.floor(slots / selected.length) +
        Number(index < slots % selected.length);
      // Re-read by exact revision rather than depending on the rotating news
      // page; no re-embedding or new provider call for archived facts.
      const entry = await readMoonRerouteNews(reader, generation, seed, now);
      if (entry === "missing_vector") throw Error("moon_reroute_vector");
      if (!entry) return null;
      const old = seed.card.market.marketId;
      const [markets, families] = await Promise.allSettled([
        reader.relatedPolymarket(generation, entry.vector),
        reader.relatedPolymarketEvents(generation, entry.vector),
      ]);
      const familyIds = [
        ...new Set([
          seed.card.market.eventId,
          ...(families.status === "fulfilled"
            ? families.value.slice(0, 32)
            : []),
        ]),
      ];
      const nearby = await repo.query(
        MOON_REROUTE_EVENT_SQL,
        [familyIds, new Date(now + MOON_MIN_HORIZON_DAYS * DAY).toISOString()],
        15_000,
      );
      const partial =
        markets.status === "rejected" || families.status === "rejected";
      if (partial && !retried) throw Error("moon_reroute_partial");
      const ids = [
        ...new Set([
          old,
          ...nearby.flatMap((r) => (typeof r.id === "string" ? [r.id] : [])),
          ...(markets.status === "fulfilled" ? markets.value.slice(0, 8) : []),
        ]),
      ];
      const order = new Map(ids.map((id, i) => [id, i]));
      const alreadyIssued = new Set(issued);
      const directRanks = new Map(
        (markets.status === "fulfilled" ? markets.value.slice(0, 8) : []).map(
          (id, i) => [id, i],
        ),
      );
      const scopeRank = moonFactRanker([entry]);
      const ruleRank = moonRerouteRuleRanker(entry);
      const rows = await repo.marketCards(ids);
      const alternatives = new Map<string, Idea>();
      for (const r of rows) {
        const live = moonCandidate(r, now);
        if (!live || live.acceptanceUnknown || !eligibleCard(live.card, now))
          continue;
        if (
          live.card.market.marketId === old &&
          live.card.selection.side === seed.card.selection.side
        )
          continue;
        const card = baseCard.parse(live.card);
        const quote = moonQuote(r, live.card.quote.asOf);
        const digest = ideaDigest(card, seed.facts);
        if (excludedAlternates.has(digest) || alreadyIssued.has(digest))
          continue;
        if (
          !moonTopEligible({ ...seed, quote }, now) &&
          !moonTopNeedsRefresh({ quote }, now)
        )
          continue;
        const semanticRank = directRanks.get(card.market.marketId);
        const rank = scopeRank(
          card,
          entry,
          semanticRank === undefined ? 0 : (8 - semanticRank) / 40,
        );
        alternatives.set(identity(card), {
          card,
          quote,
          facts: seed.facts,
          evidenceKey: entry.key,
          digest,
          score: rank.score + ruleRank(card.market.resolutionCondition) * 0.8,
          rerouted: true,
        });
      }
      const ranked = [...alternatives.values()].sort(
        (a, b) =>
          Number(moonTopEligible(b, now)) - Number(moonTopEligible(a, now)) ||
          Number(!!moonTopRejection(a.quote?.bid, a.quote?.ask)) -
            Number(!!moonTopRejection(b.quote?.bid, b.quote?.ask)) ||
          b.score - a.score ||
          (order.get(a.card.market.marketId) ?? ids.length) -
            (order.get(b.card.market.marketId) ?? ids.length) ||
          a.card.selection.side.localeCompare(b.card.selection.side),
      );
      const votes = ranked.length
        ? await reader.mGet(ranked.map((i) => linkPrefix + moonLinkKey(i)))
        : [];
      const usable = ranked.filter((_, n) => {
        const link = readMoonLink(votes[n]);
        return !link || moonLinkAccepted(link);
      });
      const byMarket = new Set<string>();
      const first = usable.filter((i) => {
        const id = i.card.market.marketId;
        if (byMarket.has(id)) return false;
        byMarket.add(id);
        return true;
      });
      // Keep distinct contracts first; with spare room a second side of an
      // unquoted binary market can get the existing price-only refresh too.
      const choices = [
        ...first,
        ...usable.filter((i) => !first.includes(i)),
      ].slice(0, Math.max(0, MAX_PAIRS_PER_FACT - issued.length));
      const ideas = choices.slice(0, capacity);
      return {
        ideas,
        receipt: choices.length <= ideas.length ? { fact, at: now } : null,
        issued: [...issued, ...ideas.map((i) => i.digest)],
      };
    }),
  );
  const ideas: Idea[] = [];
  const retries: MoonReroutePending[] = [];
  const partials: MoonReroutePending[] = [];
  let failures = 0;
  for (const [n, r] of results.entries()) {
    if (r.status === "rejected") {
      failures++;
      const { seed, retried, issued } = selected[n];
      if (!retried)
        retries.push({ seed, retried: true, ...(issued ? { issued } : {}) });
      continue;
    }
    if (!r.value) continue;
    ideas.push(...r.value.ideas);
    if (r.value.receipt) recent.push(r.value.receipt);
    else
      partials.push({
        seed: selected[n].seed,
        retried: false,
        issued: r.value.issued,
      });
  }
  const waiting = [...retries, ...partials, ...next];
  return {
    ideas: [...new Map(ideas.map((i) => [i.digest, i])).values()],
    receipts: recent.slice(-MAX_RECEIPTS),
    attempted: selected.length,
    pending: waiting.slice(0, MAX_PENDING_FACTS),
    dropped: Math.max(0, waiting.length - MAX_PENDING_FACTS),
    failures,
  };
}
