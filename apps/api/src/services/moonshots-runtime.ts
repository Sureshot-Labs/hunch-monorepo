import { randomUUID } from "node:crypto";
import { venueHasLifecycleCapability, type MoonEvidence } from "@hunch/shared";
import { pool } from "../db.js";
import { env } from "../env.js";
import { DiscoveryRepository, discoveryReadOnly } from "../repos/discovery.js";
import {
  resolveIntelPolicy,
  resolveVenueLifecyclePolicy,
} from "./runtime-policies.js";
import {
  scoreReadyBooks,
  dispatchMoonEditorial,
} from "./moonshots-editorial.js";
import { setTimeout as delay } from "node:timers/promises";
import {
  readDepth,
  compatible,
  minuteEvidence,
  moonApprovalSlots,
  moonPublishNeedsBook,
  planMoonDepthRefresh,
  urgentMoonTokens,
} from "./moonshots-screen.js";
import {
  baseCard,
  BOOK_TICK_MS,
  DAY,
  eligibleCard,
  decisionSchema,
  publishable,
  identity,
  moonIdeaMatches,
  legacyMoonIdeaDigest,
  IDEAS_MS,
  type Idea,
} from "./moonshots-domain.js";
import {
  makeMoonSnapshot,
  readableSnapshot,
  warmingMoonSnapshot,
  SNAP_TTL,
} from "./moonshots-snapshot.js";
import { moonCandidate, moonQuote } from "./moonshots-source.js";
import {
  collectMoonRetrieval,
  confirmedPreviousMoonIdeas,
  mergeMoonSourceCandidates,
  reconcilePreviousMoonIdeas,
  moonLinkKey,
  moonTopEligible,
  moonTopNeedsRefresh,
  type MoonCursor,
} from "./moonshots-retrieval.js";
import { readMoonLink, moonLinkAccepted } from "./moonshots-link.js";
import { diverseEditorialOrder, leadKeys } from "./moonshots-catalyst.js";
import {
  dedupeMoonPairs,
  moonResearchPriority,
  moonResearchBonus,
  rankMoonResearch,
  planMoonTopRefresh,
  type MoonNewsCursor,
} from "./moonshots-ranking.js";
import { moonStore, PREFIX } from "./moonshots-store.js";
import { reviewSample } from "./moonshots-review.js";
import { buildMoonshotSearchSeeds } from "./moonshots-search-target.js";
import {
  collectMoonReroutes,
  MAX_DEFERRED_ALTERNATES,
  MAX_PENDING_FACTS,
  moonRerouteParkingReason,
  moonRerouteQuoteProbe,
  moonRerouteShortlist,
  readMoonRerouteHint,
  retainMoonRerouteParked,
  selectMoonRerouteWake,
  type MoonRerouteParked,
  type MoonReroutePending,
  type MoonRerouteReceipt,
} from "./moonshots-reroute.js";
type Store = Awaited<ReturnType<typeof moonStore>>;
const SCAN_VERSION = 6;
type PoolState = {
  scanVersion: typeof SCAN_VERSION;
  cursor: MoonCursor | null;
  newsCursor?: MoonNewsCursor;
  id: string;
  pass?: { started: number; owner: string };
  written: number;
  sourceAt: number;
  ideas: Idea[];
  searchSeeds?: ReturnType<typeof buildMoonshotSearchSeeds>;
  researchBonuses?: Record<string, number>;
  rerouteReceipts?: MoonRerouteReceipt[];
  reroutePending?: MoonReroutePending[];
  rerouteDeferred?: Idea[];
  rerouteParked?: MoonRerouteParked[];
  total: number;
  diagnostic: Record<string, number>;
  searchGaps: number;
};
const repo = new DiscoveryRepository(pool);
async function enabled() {
  return discoveryReadOnly(
    pool,
    async (c) => {
      const p = await resolveVenueLifecyclePolicy(c);
      return (
        venueHasLifecycleCapability(p.effective, "polymarket", "discovery") &&
        venueHasLifecycleCapability(
          p.effective,
          "polymarket",
          "increaseExposure",
        )
      );
    },
    1500,
  );
}
async function warm(
  s: Store,
  ids: string[],
  priority: "normal" | "high" = "normal",
) {
  if (env.priceRefreshQueueEnabled)
    await s.requestDepth(
      ids,
      env.priceRefreshEnqueueMaxPerRequest,
      env.priceRefreshQueueMax,
      priority,
    );
}
async function warmPending(
  s: Store,
  owner: string,
  approved: Idea[],
  published: Set<string>,
  pending: Idea[],
) {
  if (!env.priceRefreshQueueEnabled) return [];
  const c = JSON.parse((await s.get(PREFIX + "refresh-v5")) ?? "{}") as {
    depth?: string;
    top?: string;
    urgentTop?: string;
  };
  const cap = Math.min(12, env.priceRefreshEnqueueMaxPerRequest);
  const now = Date.now();
  const books = await readDepth(s, approved, now);
  const plan = planMoonDepthRefresh(
    approved,
    published,
    books,
    now,
    Math.min(20, env.priceRefreshEnqueueMaxPerRequest),
    c.depth,
  );
  const due = [...plan.live, ...plan.rotating];
  const ids = new Set(
    due.flatMap((i) => i.card.selection.instrument?.tokenId ?? []),
  );
  const urgent = urgentMoonTokens(
    due,
    ids,
    books,
    now,
    published,
    Math.max(8, plan.live.length),
  );
  const urgentTokens = new Set(urgent);
  await warm(s, urgent, "high");
  await warm(
    s,
    [...ids].filter((token) => !urgentTokens.has(token)),
  );
  // Price-only discovery must not reserve full-book work before Jev links it.
  const top = planMoonTopRefresh(
    pending.filter((i) => moonTopNeedsRefresh(i, now)),
    ids,
    cap,
    c,
  );
  // The existing urgent consumer reads /books without fetching metadata.
  // No depth-demand marker: unlinked tokens receive top prices only.
  await s.requestPrice(
    top.urgent,
    top.urgent.length,
    env.priceRefreshQueueMax,
    "high",
  );
  await s.requestPrice(top.normal, top.normal.length, env.priceRefreshQueueMax);
  await s.put(
    owner,
    "refresh-v5",
    JSON.stringify({
      depth: plan.rotating.at(-1)?.digest ?? c.depth,
      top: top.top,
      urgentTop: top.urgentTop,
    }),
    2 * DAY,
  );
  return top.urgent;
}
function editorialKind(
  i: Idea,
  raw: string | null,
  now: number,
): "new" | "waiting" | "publish" | "closed" {
  if (!raw) return "new";
  try {
    const parsed = decisionSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return "waiting";
    if (
      parsed.data.action === "publish" &&
      publishable(parsed.data, i.facts, now)
    )
      return "publish";
    return "closed";
  } catch {
    return "waiting";
  }
}
async function slow(s: Store, owner: string, signal: AbortSignal) {
  if (!(await enabled())) return;
  const prevRaw = await s.get(PREFIX + "pool"),
    parsed = prevRaw
      ? (JSON.parse(prevRaw) as Omit<PoolState, "scanVersion"> & {
          scanVersion: number;
        })
      : null,
    prev =
      parsed && [5, SCAN_VERSION].includes(parsed.scanVersion) ? parsed : null;
  const now = Date.now();
  const previous = [
    ...(prev?.ideas ?? []).map((i) =>
      i.rerouted && i.rerouteWarmAt === undefined
        ? { ...i, rerouteWarmAt: prev?.pass?.started ?? prev?.written }
        : i,
    ),
    ...(prev?.rerouteDeferred ?? []),
  ];
  const oldParked = prev?.rerouteParked ?? [];
  // Preserve already linked ideas while we rotate the indexed market page. A
  // late crawl must never replace a currently publishable exact-side decision.
  const [next, previousLive, factualHints, parkedLive] = await Promise.all([
    collectMoonRetrieval(
      s,
      repo,
      prev?.cursor ?? null,
      now,
      prev?.newsCursor ?? null,
    ),
    confirmLiveMoonIdeas(s, previous, false, true),
    s.factualHints(),
    confirmLiveMoonIdeas(
      s,
      oldParked.map((x) => x.idea),
      false,
    ).catch(() => null),
  ]);
  const parked = new Map(
    oldParked.flatMap((x) => {
      const live = parkedLive?.get(x.idea.digest);
      return live
        ? [
            [
              x.idea.digest,
              { ...x, idea: { ...x.idea, quote: live.quote } },
            ] as const,
          ]
        : parkedLive === null
          ? [[x.idea.digest, x] as const]
          : [];
    }),
  );
  const prior = previous.flatMap((i) => {
    const live = previousLive.get(i.digest);
    return live
      ? [
          {
            ...live.idea,
            score: prev?.scanVersion === 5 ? i.score * 0.42 : i.score,
            quote: live.quote,
          },
        ]
      : [];
  });
  const candidates = mergeMoonSourceCandidates(
    prior,
    next.ideas.filter((i) => !parked.has(i.digest)),
  );
  const links: (string | null)[] = [];
  const decisions: (string | null)[] = [];
  for (let i = 0; i < candidates.length; i += 72) {
    const batch = candidates.slice(i, i + 72);
    const [j, d] = await Promise.all([
      s.mGet(batch.map((x) => PREFIX + "j:" + moonLinkKey(x))),
      s.mGet(batch.map((x) => PREFIX + "d:" + x.digest)),
    ]);
    // Keep an exact legacy verdict if the same raw input is encountered
    // after rollout. New inputs use the canonical key and don't need an
    // extra lookup when it already holds a decision or a link.
    const old = batch.flatMap((idea, n) => {
      if (j[n] || d[n]) return [];
      const digest = legacyMoonIdeaDigest(idea.card, idea.facts);
      return digest === idea.digest ? [] : [{ n, idea: { ...idea, digest } }];
    });
    if (old.length) {
      const legacy = await s.mGet([
        ...old.map(({ idea }) => PREFIX + "j:" + moonLinkKey(idea)),
        ...old.map(({ idea }) => PREFIX + "d:" + idea.digest),
      ]);
      old.forEach(({ n, idea }, k) => {
        const vote = legacy[k];
        const decision = legacy[old.length + k];
        if (vote || decision) {
          candidates[i + n] = idea;
          j[n] = vote;
          d[n] = decision;
        }
      });
    }
    links.push(...j);
    decisions.push(...d);
  }
  const takenHints = factualHints.slice(
    0,
    Math.max(0, MAX_PENDING_FACTS - (prev?.reroutePending?.length ?? 0)),
  );
  let newPairs: Idea[] = [],
    overflow: Idea[] = [];
  const yes: Idea[] = [],
    rerouteSeeds = takenHints.flatMap(readMoonRerouteHint);
  const fresh = new Set(next.ideas.map((i) => i.digest));
  const pinned: Idea[] = [];
  let parkedRejected = 0,
    parkedMissing = 0;
  let linkRejected = 0,
    editorRejected = 0;
  const observations: [Idea, string][] = [];
  candidates.forEach((i, j) => {
    const link = readMoonLink(links[j]);
    const result = editorialKind(i, decisions[j], now);
    if (result === "closed") {
      observations.push([i, "editorial_skip_or_expired"]);
      editorRejected++;
      return;
    }
    if (moonLinkAccepted(link)) {
      observations.push([
        i,
        result === "publish" ? "editorial_pass" : "linked",
      ]);
      if (result === "publish") pinned.push(i);
      yes.push(i);
      return;
    }
    if (link) {
      observations.push([i, "jev_" + link]);
      linkRejected++;
      return;
    }
    const park = moonRerouteParkingReason(i, now);
    if (park) {
      if (park === "quote_unavailable") parkedMissing++;
      else parkedRejected++;
      parked.set(i.digest, { idea: i, at: now, reason: park });
      return;
    }
    (fresh.has(i.digest) ? newPairs : overflow).push(i);
  });
  const routeRoom = () =>
    MAX_DEFERRED_ALTERNATES -
    [...yes, ...overflow, ...newPairs].filter((i) => i.rerouted).length;
  const reroute = await collectMoonReroutes({
    reader: s,
    repo,
    generation: next.activeGeneration,
    seeds: rerouteSeeds,
    pending: prev?.reroutePending,
    receipts: prev?.rerouteReceipts ?? [],
    linkPrefix: PREFIX + "j:",
    // Choose only as many alternatives as this checkpoint can retain.
    alternateCapacity: routeRoom(),
    excludedAlternates: new Set([
      ...parked.keys(),
      ...yes
        .concat(overflow, newPairs)
        .filter((i) => i.rerouted)
        .map((i) => i.digest),
    ]),
    now,
  });
  const reroutedDigests = new Set(reroute.ideas.map((i) => i.digest));
  newPairs = [
    ...newPairs.filter((i) => !reroutedDigests.has(i.digest)),
    ...reroute.ideas,
  ];
  overflow = overflow.filter((i) => !reroutedDigests.has(i.digest));
  // A speculative retry must never take the last place from an unread fact.
  // A parked pair only leaves the parked queue if admitted to the active pool.
  const wake = parkedLive
    ? selectMoonRerouteWake(
        [...parked.values()].filter((x) => parkedLive.has(x.idea.digest)),
        now,
        routeRoom(),
      )
    : [];
  const wakeDigests = new Set(wake.map(({ idea }) => idea.digest));
  newPairs.push(
    ...wake.map(({ idea }) => ({ ...idea, rerouteWarmAt: undefined })),
  );
  const rank = (ideas: Idea[]) => {
    return diverseEditorialOrder(ideas, (i) => leadKeys(i)[0] ?? i.digest);
  };
  const preferred = new Set(yes.map((i) => i.digest));
  const pinnedDigests = new Set(pinned.map((i) => i.digest));
  // In each lifecycle class rank objective facts first. Retain active publish
  // proofs when the same development is syndicated by another URL.
  const deduped = new Set(
    dedupeMoonPairs(
      [...yes, ...overflow, ...newPairs],
      preferred,
      pinnedDigests,
    ).map((i) => i.digest),
  );
  const keep = (i: Idea) => deduped.has(i.digest);
  const books = await readDepth(s, yes.filter(keep), now, 2 * IDEAS_MS);
  const rankedYes = rank(yes.filter(keep));
  const deferredOrder = new Map(
    (prev?.rerouteDeferred ?? []).map((i, n) => [i.digest, n]),
  );
  const oldestDeferredFirst = (a: Idea, b: Idea) =>
    (deferredOrder.get(a.digest) ?? Number.MAX_SAFE_INTEGER) -
    (deferredOrder.get(b.digest) ?? Number.MAX_SAFE_INTEGER);
  const isUnchecked = (i: Idea) =>
    !books.has(i.card.selection.instrument?.tokenId ?? "");
  const linkedInOrder = [
    ...rankedYes.filter(isUnchecked),
    ...rankedYes.filter((i) => !isUnchecked(i)),
  ];
  const linkedAlternates = linkedInOrder
    .filter((i) => i.rerouted)
    .sort(oldestDeferredFirst);
  // Give accepted alternatives that missed the previous shortlist room for
  // depth/Sol within the same linked cap, without displacing publish pins.
  const linked = [
    ...new Map(
      [
        ...linkedAlternates
          .filter(
            (i) => deferredOrder.has(i.digest) && !pinnedDigests.has(i.digest),
          )
          .slice(0, 4),
        ...linkedInOrder,
      ].map((i) => [i.digest, i]),
    ).values(),
  ].slice(0, 20);
  // Carry price/Jev-pending alternates across the scan boundary too. Their
  // source may be outside the current archive page and a receipt deliberately
  // prevents rediscovery. Prefer the already waiting pairs before adding more.
  const alternatives = rank(
    [...overflow, ...newPairs].filter((i) => i.rerouted && keep(i)),
  ).sort(
    (a, b) =>
      Number(moonTopEligible(b, now)) - Number(moonTopEligible(a, now)) ||
      oldestDeferredFirst(a, b),
  );
  const proposals = newPairs.filter(keep);
  // Reroutes/wakes already have dedicated lanes. They may have been added
  // after verdict lookup, so they cannot corroborate a fresh story.
  const screened = proposals.filter(
    (i) => !reroutedDigests.has(i.digest) && !wakeDigests.has(i.digest),
  );
  // Two specialist reference pages alone (e.g. live rankings or rental
  // tables) are not a recurring news story. Keep them on the normal path.
  const newsLeads = new Set(
    next.news
      .filter(
        (f) =>
          f.tier === "official" ||
          f.tier === "wire" ||
          f.tier === "major_media",
      )
      .map((f) => f.key),
  );
  const corroborated = new Set(rankedYes.map((i) => i.digest));
  for (const i of screened)
    if (i.evidenceKey && newsLeads.has(i.evidenceKey))
      corroborated.add(i.digest);
  const research = moonResearchPriority(
    [...screened, ...rankedYes],
    next.flowSides,
    now,
    corroborated,
    next.searchSides,
  );
  const bonuses = Object.fromEntries(
    screened.map((i) => [i.digest, moonResearchBonus(i, research)]),
  );
  const freshOrder = rankMoonResearch(proposals, bonuses);
  const backlog = [
    ...new Map(
      [
        ...rank(
          [...overflow, ...newPairs].filter((i) => i.sourceRevised && keep(i)),
        ).slice(0, 4),
        ...moonRerouteShortlist(alternatives, deferredOrder, now),
        ...rank(overflow.filter(keep)).slice(0, 8),
        ...freshOrder,
      ].map((i) => [i.digest, i]),
    ).values(),
  ];
  const ideas = [
    ...new Map(
      [...pinned.filter(keep).slice(0, 12), ...linked, ...backlog].map((i) => [
        i.digest,
        i,
      ]),
    ).values(),
  ]
    .slice(0, 48)
    .map((i) =>
      i.rerouted && i.rerouteWarmAt === undefined
        ? { ...i, rerouteWarmAt: now }
        : i,
    );
  const included = new Set(ideas.map((i) => i.digest));
  let woken = 0;
  for (const digest of wakeDigests) {
    if (included.has(digest) && parked.delete(digest)) woken++;
  }
  const rerouteDeferred = [...linkedAlternates, ...alternatives]
    .filter((i) => !included.has(i.digest) && !wakeDigests.has(i.digest))
    .sort(oldestDeferredFirst);
  const rerouteParked = retainMoonRerouteParked([...parked.values()], now);
  const state: PoolState = {
    scanVersion: SCAN_VERSION,
    cursor: next.cursor,
    newsCursor: next.newsCursor,
    id: randomUUID(),
    pass: { started: now, owner },
    sourceAt: next.sourceAt,
    written: Date.now(),
    ideas,
    researchBonuses: Object.fromEntries(
      ideas
        .filter((i) => bonuses[i.digest])
        .map((i) => [i.digest, bonuses[i.digest]]),
    ),
    searchSeeds: buildMoonshotSearchSeeds(
      next.searchSides,
      candidates,
      yes,
      now,
      research,
    ),
    rerouteReceipts: reroute.receipts,
    reroutePending: reroute.pending,
    rerouteDeferred,
    rerouteParked,
    total: next.cards,
    diagnostic: {
      market_page: next.scanned,
      priority_market_page: next.priorityScanned,
      priority_market_candidates: next.priorityMarkets,
      wallet_flow_sampled: next.flowSampled,
      wallet_flow_sides: research.activity.size,
      recurring_news_sides: research.trends.size,
      ...(next.flowFailed ? { wallet_flow_failed: 1 } : {}),
      ...(next.priorityFailed ? { source_priority_page_failed: 1 } : {}),
      news_with_vectors: next.news.length,
      news_archive_page: next.archivedNews,
      market_vectors: next.marketsWithVectors,
      retrieved_pairs: next.ideas.length,
      same_story_deduped:
        yes.length + newPairs.length + overflow.length - deduped.size,
      source_reverse_processed: next.reverseLookups,
      ...(next.freshBatch ? { source_reverse_fresh_batch: 1 } : {}),
      source_reverse_event_matches: next.reverseEventMatches,
      source_reverse_partial: next.reversePartial,
      link_rejected: linkRejected,
      reroute_facts_checked: reroute.attempted,
      reroute_pairs: reroute.ideas.length,
      reroute_failed: reroute.failures,
      reroute_pending:
        reroute.pending.length +
        rerouteDeferred.length +
        factualHints.length -
        takenHints.length,
      reroute_dropped: reroute.dropped,
      reroute_parked: rerouteParked.length,
      reroute_parked_dropped: Math.max(0, parked.size - rerouteParked.length),
      reroute_parked_price: parkedRejected,
      reroute_parked_unavailable: parkedMissing,
      reroute_woken: woken,
      reroute_parked_read_failed: Number(parkedLive === null),
      screen_editorial_skip: editorRejected,
      source_revisions_queued: ideas.filter((i) => i.sourceRevised).length,
      ...(next.news.length ? {} : { news_unavailable: 1 }),
      source_search_gaps: next.searchGaps,
      source_reverse_failed: next.reverseFailures,
      ...(next.marketPageTimedOut ? { source_market_page_timeout: 1 } : {}),
      ...(!next.mapSourceAt || now - next.mapSourceAt > DAY
        ? { source_map_stale: 1 }
        : {}),
      ...((next.cursor || next.marketPageTimedOut) && !ideas.length
        ? { market_scan_pending: 1 }
        : {}),
    },
    searchGaps: 0,
  };
  if (
    !signal.aborted &&
    (await s.pool(owner, state.id, JSON.stringify(state), 2 * DAY, takenHints))
  ) {
    const at = Date.now();
    for (const i of backlog)
      observations.push([
        i,
        !included.has(i.digest)
          ? "deferred"
          : moonTopEligible(i, at)
            ? "awaiting_link"
            : "top_not_ready",
      ]);
    console.info(
      "[moonshots:review]",
      JSON.stringify(reviewSample(at, observations, books)),
    );
  }
}
async function confirmLiveMoonIdeas(
  s: Store,
  ideas: Idea[],
  mustBeLinked: boolean,
  allowSourceRevision = false,
) {
  const result = new Map<string, { quote: Idea["quote"]; idea: Idea }>();
  if (!ideas.length) return result;
  const [rows, confirmed, votes] = await Promise.all([
    repo.marketCards([...new Set(ideas.map((i) => i.card.market.marketId))]),
    reconcilePreviousMoonIdeas(s, ideas, Date.now()),
    mustBeLinked
      ? s.mGet(ideas.map((i) => PREFIX + "j:" + moonLinkKey(i)))
      : [],
  ]);
  const current = new Map(
    rows.flatMap((r) => {
      const candidate = moonCandidate(r, Date.now());
      return candidate && !candidate.acceptanceUnknown
        ? [
            [
              identity(candidate.card),
              { ...candidate, quote: moonQuote(r, candidate.card.quote.asOf) },
            ] as const,
          ]
        : [];
    }),
  );
  ideas.forEach((i, j) => {
    const live = current.get(identity(i.card));
    const source = confirmed.get(i.digest);
    if (
      live &&
      source &&
      (!source.revised || (allowSourceRevision && !mustBeLinked)) &&
      eligibleCard(live.card, Date.now()) &&
      moonIdeaMatches(live.card, i) &&
      (!mustBeLinked || readMoonLink(votes[j]) === i.link)
    )
      result.set(i.digest, { quote: live.quote, idea: source.idea });
  });
  return result;
}
async function fast(s: Store, owner: string, signal: AbortSignal) {
  if (!(await enabled())) {
    await s.put(
      owner,
      "snap",
      JSON.stringify({
        ...makeMoonSnapshot(
          [],
          new Map(),
          new Map(),
          [],
          Date.now(),
          Date.now(),
          0,
        ),
        diagnostics: { venue_disabled: 1 },
      }),
      SNAP_TTL,
    );
    return;
  }
  const raw = await s.get(PREFIX + "pool");
  if (!raw) throw Error("awaiting_pool");
  const p: PoolState = JSON.parse(raw);
  const now = Date.now();
  if (now - p.written > 2 * IDEAS_MS || now - p.sourceAt > DAY)
    throw Error("stale_pool");
  if (p.scanVersion !== SCAN_VERSION) {
    // At rollout a recent checkpoint can still establish that the collection
    // is warming, but must not authorize new decisions under old screening.
    const warming = warmingMoonSnapshot(now, p.sourceAt);
    if (!signal.aborted)
      await s.snapshot(owner, p.id, JSON.stringify(warming), SNAP_TTL);
    return;
  }
  // An independently refreshed quote can become actionable between sweeps.
  // Sample only six deferred/parked pairs in the existing read. Admit a
  // genuinely ready one; probing itself never queues a top refresh. Do not
  // expand an old in-flight checkpoint's story set during rollout.
  const recheck =
    p.rerouteParked === undefined
      ? []
      : [...(p.rerouteDeferred ?? []), ...p.rerouteParked.map((x) => x.idea)];
  const probe = moonRerouteQuoteProbe(
    recheck,
    p.pass?.started ?? p.written,
    now,
  );
  const probeDigests = new Set(probe.map((i) => i.digest));
  const inspected = [...p.ideas, ...probe];
  const [rows, allDecisions, links, validSources] = await Promise.all([
    repo.marketCards([
      ...new Set(inspected.map((i) => i.card.market.marketId)),
    ]),
    s.mGet(inspected.map((i) => PREFIX + "d:" + i.digest)),
    s.mGet(inspected.map((i) => PREFIX + "j:" + moonLinkKey(i))),
    confirmedPreviousMoonIdeas(s, inspected, now),
  ]);
  const current = new Map<string, Idea["card"]>(),
    unknownAcceptance = new Set<string>();
  const quotes = new Map<string, Idea["quote"]>();
  for (const r of rows) {
    const candidate = moonCandidate(r, Date.now());
    if (!candidate) continue;
    const key = identity(candidate.card);
    current.set(key, baseCard.parse(candidate.card));
    quotes.set(key, moonQuote(r, candidate.card.quote.asOf));
    if (candidate.acceptanceUnknown) unknownAcceptance.add(key);
  }
  const approved: Idea[] = [],
    awaiting: Idea[] = [],
    decisions: (string | null)[] = [];
  const valid = new Set(validSources.map((i) => i.digest));
  const published = new Set<string>();
  const approvedIdentity = moonApprovalSlots();
  let linkRejected = 0,
    unverified = 0,
    promoted = 0;
  const order = { publish: 0, new: 1, waiting: 2, closed: 3 };
  inspected
    .map((i, j) => ({ i, j, kind: editorialKind(i, allDecisions[j], now) }))
    .sort(
      (a, b) =>
        order[a.kind] - order[b.kind] ||
        Number(!!b.i.sourceRevised) - Number(!!a.i.sourceRevised),
    )
    .forEach(({ i, j, kind }) => {
      const id = identity(i.card),
        card = current.get(id),
        quote = quotes.get(id);
      const probing = probeDigests.has(i.digest);
      if (probing && !moonTopEligible({ ...i, quote }, now)) return;
      if (
        !valid.has(i.digest) ||
        !card ||
        !eligibleCard(card, now) ||
        unknownAcceptance.has(id)
      ) {
        unverified++;
        return;
      }
      if (!moonIdeaMatches(card, i)) {
        unverified++;
        return;
      }
      const link = readMoonLink(links[j]);
      const live = { ...i, card, quote };
      if (link === "direct" || link === "attention") {
        // Preferred publishable cached pair comes first in the pool. Other
        // accepted sources stay in the pool as alternates for the next sweep.
        if (kind === "closed") return;
        const needsRevision = !!i.sourceRevised && kind === "new";
        if (!approvedIdentity.claim(id, needsRevision)) return;
        if (kind === "publish") published.add(i.digest);
        approved.push({ ...live, link });
        decisions.push(allDecisions[j]);
        if (probing) promoted++;
      } else if (!link) {
        awaiting.push(live);
        if (probing) promoted++;
      } else linkRejected++;
    });
  const intake = awaiting.filter(
    (i) => i.sourceRevised || !approvedIdentity.has(identity(i.card)),
  );
  const urgentTops = new Set(
    await warmPending(
      s,
      owner,
      approved,
      published,
      intake.filter((i) => !probeDigests.has(i.digest)),
    ),
  );
  const reread = intake.filter((i) =>
    urgentTops.has(i.card.selection.instrument?.tokenId ?? ""),
  );
  // The urgent indexer claims at one-second cadence. Consume its result
  // in this minute, before the next 60-second tick would age it out.
  const refreshIntake = reread.length
    ? async () => {
        const fresh = new Map<string, Idea>();
        for (const wait of [1200, 1700]) {
          await delay(wait, undefined, { signal });
          const needs = reread.filter((i) => !fresh.has(i.digest));
          const live = await confirmLiveMoonIdeas(s, needs, false);
          for (const i of needs) {
            const updated = live.get(i.digest);
            if (
              updated &&
              !moonTopNeedsRefresh({ quote: updated.quote }, Date.now())
            )
              fresh.set(i.digest, { ...i, quote: updated.quote });
          }
          if (fresh.size === reread.length) break;
        }
        return [...fresh.values()];
      }
    : undefined;
  const cached = await minuteEvidence(
    () => readDepth(s, approved, Date.now()),
    (cached) => {
      if (p.pass && Date.now() - p.pass.started < IDEAS_MS && !signal.aborted) {
        const ready = scoreReadyBooks(
          approved,
          decisions,
          current,
          unknownAcceptance,
          quotes,
          cached,
          Date.now(),
        );
        const pending = env.priceRefreshQueueEnabled
          ? scoreReadyBooks(
              approved,
              decisions,
              current,
              unknownAcceptance,
              quotes,
              cached,
              Date.now(),
              "pending",
            )
          : [];
        if (
          ready.length ||
          pending.length ||
          refreshIntake ||
          intake.some((i) => moonTopEligible(i, Date.now()))
        )
          void dispatchMoonEditorial({
            poolId: p.id,
            researchBonuses: p.researchBonuses,
            pass: p.pass,
            // A stable group key survives individual results dropping out
            // of intake during the same sweep's spend window.
            ideas: [...p.ideas, ...recheck],
            ready,
            pending,
            intake,
            refreshIntake,
            confirm: async (ideas, mustBeLinked) => {
              const results = await confirmLiveMoonIdeas(
                s,
                ideas,
                mustBeLinked,
              );
              for (const i of ideas) {
                const live = results.get(i.digest);
                if (
                  !live ||
                  (!mustBeLinked &&
                    !moonTopEligible({ ...i, quote: live.quote }, Date.now()))
                )
                  return false;
                i.quote = live.quote;
              }
              return true;
            },
            signal,
            db: pool,
            policy: () => resolveIntelPolicy(pool, "moonshots"),
            enabled,
            key: env.openRouterKey,
          }).catch(() =>
            console.warn("[moonshots]", {
              lane: "editorial",
              reason: "unavailable",
            }),
          );
      }
    },
    async (initial) => {
      let cached = initial;
      // The previous minute's book may pass now but expire on GET before the next
      // tick. For already publishable decisions, briefly await the queued update.
      const publishing = approved.filter((i) => published.has(i.digest));
      const deadline = Date.now() + 12_000;
      while (
        env.priceRefreshQueueEnabled &&
        !signal.aborted &&
        Date.now() < deadline &&
        publishing.some((i) => {
          const e = cached.get(i.card.selection.instrument?.tokenId ?? "");
          return moonPublishNeedsBook(
            e,
            quotes.get(identity(i.card)),
            Date.now(),
          );
        })
      ) {
        await delay(1000, undefined, { signal });
        cached = await readDepth(s, approved, Date.now());
      }
      return cached;
    },
  );
  const publishing = approved.filter((i) => published.has(i.digest));
  const publishingTokens = new Set(
    publishing.flatMap((i) => i.card.selection.instrument?.tokenId ?? []),
  );
  const publishChecks = await confirmLiveMoonIdeas(s, publishing, true);
  // A change in sizes can supersede an earlier proof at the same prices.
  const publicationBooks = await readDepth(s, publishing, Date.now());
  for (const i of approved) {
    if (!published.has(i.digest)) continue;
    if (!publishChecks.has(i.digest)) {
      current.delete(identity(i.card));
      unverified++;
    } else {
      quotes.set(identity(i.card), publishChecks.get(i.digest)?.quote);
    }
  }
  const found = new Map<string, MoonEvidence>();
  for (const i of approved) {
    const token = i.card.selection.instrument?.tokenId,
      e = token
        ? (publishingTokens.has(token) ? publicationBooks : cached).get(token)
        : null;
    if (token && e && compatible(e, quotes.get(identity(i.card))))
      found.set(token, e);
  }
  const snapshot = makeMoonSnapshot(
    approved,
    found,
    current,
    decisions,
    Date.now(),
    p.sourceAt,
    p.total,
    0,
    0,
    0,
    p.searchGaps,
    false,
    unknownAcceptance,
    {
      ...p.diagnostic,
      link_approved: approved.length,
      link_pending: intake.filter((i) => moonTopEligible(i, now)).length,
      screen_quote_pending: intake.filter((i) => moonTopNeedsRefresh(i, now))
        .length,
      reroute_promoted: promoted,
      link_rejected: (p.diagnostic.link_rejected ?? 0) + linkRejected,
      contract_changed: unverified,
    },
  );
  if (
    !signal.aborted &&
    (await s.snapshot(owner, p.id, JSON.stringify(snapshot), SNAP_TTL)) &&
    snapshot.items.length
  ) {
    const digestById = new Map(
      approved.map((i) => [identity(i.card), i.digest]),
    );
    await s.picks(
      owner,
      snapshot.items.flatMap((i) => {
        const digest = digestById.get(i.id);
        return digest
          ? [
              {
                digest,
                value: JSON.stringify({
                  id: i.id,
                  at: snapshot.generatedAt,
                  bid: i.liquidity.bid,
                  entry: i.liquidity.buy100Average,
                  immediateExitUsd: i.liquidity.immediateExitUsd,
                  entry25: i.liquidity.buy25Average,
                  immediateExit25Usd: i.liquidity.immediateExit25Usd,
                  digest,
                }),
              },
            ]
          : [];
      }),
    );
  }
}
export async function readMoonshots() {
  return readableSnapshot(
    await (await moonStore("http")).get(PREFIX + "snap"),
    Date.now(),
    warmingUntil,
  );
}
let controller: AbortController | null = null;
let warmingUntil = 0;
const timers: ReturnType<typeof setInterval>[] = [];
export function startMoonshots() {
  if (controller) return;
  controller = new AbortController();
  warmingUntil = Date.now() + SNAP_TTL;
  const signal = controller.signal;
  for (const [lane, period, ttl, work] of [
    ["ideas", IDEAS_MS, 240_000, slow],
    ["books", BOOK_TICK_MS, 55_000, fast],
  ] as const) {
    let running = false;
    const tick = async () => {
      if (running || signal.aborted) return;
      running = true;
      try {
        const s = await moonStore(lane),
          owner = randomUUID();
        if (!signal.aborted && (await s.claim(owner, ttl, period))) {
          try {
            await work(s, owner, signal);
          } finally {
            // The interval key still throttles the lane; release the
            // comparison-guarded lease so a healthy short pass can run early.
            if (lane === "books") await s.release(owner);
          }
        }
      } catch (e) {
        if (lane === "ideas" && !signal.aborted) warmingUntil = 0;
        const safe =
          e instanceof Error &&
          /^(book_unavailable|duplicate_book|model_key_unavailable|awaiting_pool|stale_pool|map_unavailable|map_outdated)$/.test(
            e.message,
          )
            ? e.message
            : "source_unavailable";
        console.warn("[moonshots]", { lane, reason: safe });
      } finally {
        running = false;
      }
    };
    // Poll ownership frequently for failover; the distributed clock, not the HTTP request, sets the cadence.
    timers.push(
      setInterval(() => void tick(), lane === "books" ? 5_000 : 10_000).unref(),
    );
    void tick();
  }
}
export function stopMoonshots() {
  controller?.abort();
  controller = null;
  warmingUntil = 0;
  for (const timer of timers.splice(0)) clearInterval(timer);
}
