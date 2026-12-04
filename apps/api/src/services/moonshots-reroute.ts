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
  IDEAS_MS,
  moonFactContentKey,
  MOON_MIN_HORIZON_DAYS,
  type Idea,
} from "./moonshots-domain.js";
import { moonLinkAccepted, readMoonLink } from "./moonshots-link.js";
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
// At most two routes per 15 minutes; the small, expiring receipt history
// prevents cycling from a proposed side back to the original or its siblings.
const MAX_RECEIPTS = Math.ceil((14 * DAY) / IDEAS_MS) * MAX_FACT_ROUTES;
export type MoonRerouteReceipt = { fact: string; at: number };
export type MoonReroutePending = { seed: Idea; retried: boolean };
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
      seed.digest !== ideaDigest(card.data, [fact.data])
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
  const routeLimit = Math.min(
    MAX_FACT_ROUTES,
    Math.floor(Math.max(0, alternateCapacity) / MAX_PAIRS_PER_FACT),
  );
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
    selected.map(async ({ seed, fact, retried }) => {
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
        if (
          !moonTopEligible({ ...seed, quote }, now) &&
          !moonTopNeedsRefresh({ quote }, now)
        )
          continue;
        alternatives.set(identity(card), {
          card,
          quote,
          facts: seed.facts,
          evidenceKey: seed.evidenceKey,
          digest: ideaDigest(card, seed.facts),
          score: seed.score,
          rerouted: true,
        });
      }
      const ranked = [...alternatives.values()].sort(
        (a, b) =>
          Number(moonTopEligible(b, now)) - Number(moonTopEligible(a, now)) ||
          Number(!!moonTopRejection(a.quote?.bid, a.quote?.ask)) -
            Number(!!moonTopRejection(b.quote?.bid, b.quote?.ask)) ||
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
      const ideas = [
        ...first,
        ...usable.filter((i) => !first.includes(i)),
      ].slice(0, MAX_PAIRS_PER_FACT);
      return { ideas, receipt: { fact, at: now } };
    }),
  );
  const ideas: Idea[] = [];
  const retries: MoonReroutePending[] = [];
  let failures = 0;
  for (const [n, r] of results.entries()) {
    if (r.status === "rejected") {
      failures++;
      const { seed, retried } = selected[n];
      if (!retried) retries.push({ seed, retried: true });
      continue;
    }
    if (!r.value) continue;
    ideas.push(...r.value.ideas);
    recent.push(r.value.receipt);
  }
  return {
    ideas: [...new Map(ideas.map((i) => [i.digest, i])).values()],
    receipts: recent.slice(-MAX_RECEIPTS),
    attempted: selected.length,
    pending: [...retries, ...next].slice(0, MAX_PENDING_FACTS),
    dropped: Math.max(0, retries.length + next.length - MAX_PENDING_FACTS),
    failures,
  };
}
