import { randomUUID } from "node:crypto";
import { venueHasLifecycleCapability } from "@hunch/shared";
import { pool } from "../db.js";
import { env } from "../env.js";
import { DiscoveryRepository, discoveryReadOnly } from "../repos/discovery.js";
import {
  resolveIntelPolicy,
  resolveVenueLifecyclePolicy,
} from "./runtime-policies.js";
import { moonBudget } from "./moonshots-policy.js";
import { polymarketClient } from "./polymarket-client.js";
import {
  baseCard,
  bookCheck,
  BOOK_MS,
  DAY,
  identity,
  IDEAS_MS,
  snapshotSchema,
  type Idea,
} from "./moonshots-domain.js";
import {
  makeMoonSnapshot,
  PartialMoonSnapshot,
  readableSnapshot,
  SNAP_TTL,
} from "./moonshots-snapshot.js";
import { evaluateMoonshot, modelInput } from "./moonshots-model.js";
import { durableAdmit } from "./moonshots-admission.js";
import {
  trendSources,
  moonCandidate,
  listingEdges,
  ideasForEvents,
  selectIdeas,
  resumeEvents,
  carryMoonIdeas,
  type ListingState,
} from "./moonshots-source.js";
import { moonStore, PREFIX } from "./moonshots-store.js";
type Store = Awaited<ReturnType<typeof moonStore>>;
type PoolState = {
  id: string;
  written: number;
  sourceAt: number;
  rotation: number;
  ideas: Idea[];
  total: number;
  remaining: string[];
  covered: Record<string, string>;
  missingNodes: number;
  searchGaps: number;
  listingBacklog: boolean;
  deferred: number;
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
async function books(ideas: Idea[]) {
  const ids = [
    ...new Set(
      ideas.flatMap((i) =>
        i.card.selection.instrument
          ? [i.card.selection.instrument.tokenId]
          : [],
      ),
    ),
  ];
  const rows: unknown = ids.length
    ? await polymarketClient.getOrderBooksBatch(ids)
    : [];
  if (!Array.isArray(rows)) throw Error("book_unavailable");
  const found = new Map<string, unknown>();
  for (const b of rows) {
    if (typeof b?.asset_id === "string") {
      if (found.has(b.asset_id)) throw Error("duplicate_book");
      found.set(b.asset_id, b);
    }
  }
  return found;
}
async function slow(s: Store, owner: string, signal: AbortSignal) {
  if (!(await enabled())) return;
  const prevRaw = await s.get(PREFIX + "pool"),
    prev = prevRaw ? (JSON.parse(prevRaw) as PoolState) : null;
  const now = Date.now(),
    src = await trendSources(s, repo, now);
  const listingRaw = await s.get(PREFIX + "listing");
  const listing = await listingEdges(
    repo,
    src,
    listingRaw ? (JSON.parse(listingRaw) as ListingState) : null,
    now,
  );
  if (
    signal.aborted ||
    !(await s.put(owner, "listing", JSON.stringify(listing), 14 * DAY))
  )
    return;
  const resume = Boolean(prev?.remaining.length),
    rotation = (prev?.rotation ?? -1) + (resume ? 0 : 1);
  const { remaining, covered, stamps } = resumeEvents(
    src.events,
    resume ? prev : null,
    now,
  );
  const snapRaw = await s.get(PREFIX + "snap"),
    prior = snapRaw ? snapshotSchema.safeParse(JSON.parse(snapRaw)) : null;
  const pinned = new Set(
    prior?.success ? prior.data.items.map((i) => i.id) : [],
  );
  // Preserve already displayed cards across slices only while the same news is still present.
  const carry = carryMoonIdeas(
    prev?.ideas ?? [],
    prev?.covered ?? {},
    stamps,
    resume,
    pinned,
  );
  let ideas = carry,
    total = resume && prev ? prev.total : 0,
    deferred = resume && prev ? prev.deferred : 0,
    consecutiveErrors = 0;
  do {
    const batch = remaining.slice(0, 16),
      seen = new Set(batch);
    let fresh: Idea[];
    try {
      fresh = await ideasForEvents(repo, src, batch, now);
      consecutiveErrors = 0;
    } catch {
      deferred += batch.length;
      consecutiveErrors++;
      fresh = [];
    }
    ideas = selectIdeas(
      [...ideas.filter((i) => !seen.has(i.card.market.eventId)), ...fresh],
      rotation,
      pinned,
    );
    total += fresh.length;
    remaining.splice(0, batch.length);
    for (const id of batch) covered[id] = stamps[id];
    const state: PoolState = {
      id: randomUUID(),
      sourceAt: src.at,
      written: Date.now(),
      rotation,
      ideas,
      total,
      remaining,
      covered,
      missingNodes: src.missingNodes,
      searchGaps: src.searchGaps,
      listingBacklog: listing.hasMore,
      deferred,
    };
    if (
      signal.aborted ||
      !(await s.pool(owner, state.id, JSON.stringify(state), 2 * DAY))
    )
      return;
  } while (
    remaining.length &&
    consecutiveErrors < 2 &&
    Date.now() - now < 55_000
  );
  if (!ideas.length) return;
  const existing = await s.mGet(ideas.map((i) => PREFIX + "d:" + i.digest));
  const unknown = ideas.filter(
    (idea, i) => !idea.acceptanceUnknown && !existing[i],
  );
  if (!unknown.length) return;
  if (!env.openRouterKey) throw Error("model_key_unavailable");
  const live = await books(unknown);
  let attempts = 0;
  for (const i of unknown) {
    if (signal.aborted) break;
    const token = i.card.selection.instrument?.tokenId;
    if (!token) continue;
    if (!("liquidity" in bookCheck(live.get(token), token, Date.now())))
      continue;
    const date = Date.now(),
      day = new Date(date).toISOString().slice(0, 10),
      marker = JSON.stringify({ pending: randomUUID() });
    if (!modelInput(i, date)) {
      await s.put(
        owner,
        "d:" + i.digest,
        JSON.stringify({ error: "input_unavailable" }),
        14 * DAY,
      );
      continue;
    }
    // Read the active operator policy before each paid admission. An invalid override never spends.
    const policy = await resolveIntelPolicy(pool, "moonshots");
    const budget = moonBudget(policy.effective);
    if (
      policy.invalidOverride ||
      !budget.maxReservations ||
      attempts >= policy.effective.maxCallsPerPass
    )
      break;
    if (!(await s.admit(owner, day, i.digest, marker, budget.micros))) continue;
    if (
      !(await durableAdmit(
        pool,
        date,
        i.digest,
        budget.maxReservations,
        now,
        policy.effective.maxCallsPerPass,
      ))
    ) {
      await s.settle(
        owner,
        day,
        i.digest,
        marker,
        0,
        JSON.stringify({ error: "admission_deferred" }),
        900,
      );
      break;
    }
    if (signal.aborted) return;
    attempts++;
    const result = await evaluateMoonshot(
      i,
      date,
      env.openRouterKey,
      signal,
      policy.effective.model,
    );
    await s.settle(
      owner,
      day,
      i.digest,
      marker,
      result.costMicros,
      JSON.stringify(result.decision ?? { error: result.error }),
      result.decision ? 14 * 86400 : 900,
    );
    if (result.error) break;
  }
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
  if (Date.now() - p.written > 2 * IDEAS_MS || Date.now() - p.sourceAt > DAY)
    throw Error("stale_pool");
  const [rows, decisions] = await Promise.all([
    repo.marketCards([...new Set(p.ideas.map((i) => i.card.market.marketId))]),
    s.mGet(p.ideas.map((i) => PREFIX + "d:" + i.digest)),
  ]);
  const current = new Map<string, Idea["card"]>(),
    unknownAcceptance = new Set<string>();
  for (const r of rows) {
    const candidate = moonCandidate(r, Date.now());
    if (!candidate) continue;
    const key = identity(candidate.card);
    current.set(key, baseCard.parse(candidate.card));
    if (candidate.acceptanceUnknown) unknownAcceptance.add(key);
  }
  const found = await books(p.ideas);
  let snapshot;
  try {
    snapshot = makeMoonSnapshot(
      p.ideas,
      found,
      current,
      decisions,
      Date.now(),
      p.sourceAt,
      p.total,
      p.remaining.length,
      p.missingNodes,
      p.deferred,
      p.searchGaps,
      p.listingBacklog,
      unknownAcceptance,
    );
  } catch (e) {
    if (!signal.aborted)
      await s.snapshot(
        owner,
        p.id,
        JSON.stringify({
          unavailable: true,
          checkedAt: new Date().toISOString(),
          diagnostics:
            e instanceof PartialMoonSnapshot ? e.diagnostics : undefined,
        }),
        SNAP_TTL,
      );
    throw e;
  }
  if (
    !signal.aborted &&
    (await s.snapshot(owner, p.id, JSON.stringify(snapshot), SNAP_TTL)) &&
    snapshot.items.length
  ) {
    const digestById = new Map(
      p.ideas.map((i) => [identity(i.card), i.digest]),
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
  );
}
let controller: AbortController | null = null;
const timers: ReturnType<typeof setInterval>[] = [];
export function startMoonshots() {
  if (controller) return;
  controller = new AbortController();
  const signal = controller.signal;
  for (const [lane, period, ttl, work] of [
    ["ideas", IDEAS_MS, 240_000, slow],
    ["books", BOOK_MS, 55_000, fast],
  ] as const) {
    let running = false;
    const tick = async () => {
      if (running || signal.aborted) return;
      running = true;
      try {
        const s = await moonStore(lane),
          owner = randomUUID();
        if (!signal.aborted && (await s.claim(owner, ttl, period)))
          await work(s, owner, signal);
      } catch (e) {
        const safe =
          e instanceof Error &&
          /^(book_unavailable|duplicate_book|model_key_unavailable|awaiting_pool|stale_pool|partial_unavailable|map_unavailable|map_outdated)$/.test(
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
      setInterval(() => void tick(), Math.min(period, 10_000)).unref(),
    );
    void tick();
  }
}
export function stopMoonshots() {
  controller?.abort();
  controller = null;
  for (const timer of timers.splice(0)) clearInterval(timer);
}
