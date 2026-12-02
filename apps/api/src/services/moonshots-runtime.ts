import { randomUUID } from "node:crypto";
import { venueHasLifecycleCapability, type MoonEvidence } from "@hunch/shared";
import { pool } from "../db.js";
import { env } from "../env.js";
import { DiscoveryRepository, discoveryReadOnly } from "../repos/discovery.js";
import {
  resolveIntelPolicy,
  resolveVenueLifecyclePolicy,
} from "./runtime-policies.js";
import { moonBudget } from "./moonshots-policy.js";
import { setTimeout as delay } from "node:timers/promises";
import {
  screenLocal,
  readDepth,
  compatible,
  nextRepair,
  sumCounts,
  modelOrder,
  type Coverage,
} from "./moonshots-screen.js";
import {
  baseCard,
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
  moonQuote,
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
  scanVersion: 3;
  failed: string[];
  perEvent: Record<string, Coverage>;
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
async function warm(s: Store, ids: string[]) {
  if (env.priceRefreshQueueEnabled)
    await s.requestDepth(
      ids,
      env.priceRefreshEnqueueMaxPerRequest,
      env.priceRefreshQueueMax,
    );
}
async function warmPending(s: Store, p: PoolState, owner: string) {
  if (!env.priceRefreshQueueEnabled) return;
  const rows = Object.values(p.perEvent),
    key = "repair-cursor";
  const prior = JSON.parse((await s.get(PREFIX + key)) ?? "{}") as {
    price?: string;
    depth?: string;
  };
  const live = p.ideas.flatMap(
    (i) => i.card.selection.instrument?.tokenId ?? [],
  );
  const cap = Math.min(160, env.priceRefreshEnqueueMaxPerRequest);
  const plan = nextRepair(
    {
      price: rows.flatMap((r) => r.price),
      depth: rows.flatMap((r) => r.depth),
    },
    prior,
    cap,
    live,
  );
  await warm(s, plan.tokens);
  await s.put(owner, key, JSON.stringify(plan.cursor), 2 * DAY);
}
async function slow(s: Store, owner: string, signal: AbortSignal) {
  if (!(await enabled())) return;
  const prevRaw = await s.get(PREFIX + "pool"),
    parsed = prevRaw ? (JSON.parse(prevRaw) as PoolState) : null,
    prev = parsed?.scanVersion === 3 ? parsed : null;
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
  const failures = new Set(prev?.failed ?? []),
    resume = !!prev?.remaining.some((id) => !failures.has(id)),
    rotation = (prev?.rotation ?? -1) + (resume ? 0 : 1);
  const { remaining, covered, stamps } = resumeEvents(
    src.events,
    resume ? prev : prev ? { remaining: prev.failed, covered: {} } : null,
    now,
  );
  const snapRaw = await s.get(PREFIX + "snap"),
    prior = snapRaw ? snapshotSchema.safeParse(JSON.parse(snapRaw)) : null;
  const pinned = new Set(
    prior?.success ? prior.data.items.map((i) => i.id) : [],
  );
  let ideas = carryMoonIdeas(
    prev?.ideas ?? [],
    prev?.covered ?? {},
    stamps,
    resume,
    pinned,
  );
  const perEvent: Record<string, Coverage> = {},
    later = new Set<string>();
  if (resume && prev)
    for (const id of Object.keys(covered))
      if (prev.perEvent[id]) perEvent[id] = prev.perEvent[id];
  let errors = 0;
  do {
    if (signal.aborted) return;
    const isolated = remaining.findIndex((id) => failures.has(id));
    const batch = remaining.splice(
        0,
        isolated === 0 ? 1 : isolated > 0 ? Math.min(16, isolated) : 16,
      ),
      began = Date.now();
    let stage = "catalog";
    try {
      const rows = await ideasForEvents(repo, src, batch, now, signal);
      stage = "depth_cache";
      const x = await screenLocal(s, rows, Date.now(), PREFIX + "d:"),
        seen = new Set(batch);
      ideas = selectIdeas(
        [
          ...ideas.filter((i) => !seen.has(i.card.market.eventId)),
          ...x.qualified,
        ],
        rotation,
        pinned,
      );
      for (const id of batch) {
        covered[id] = stamps[id];
        if (x.byEvent[id]) perEvent[id] = x.byEvent[id];
      }
      errors = 0;
    } catch (error) {
      if (signal.aborted) return;
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? String(error.code)
          : "";
      console.warn("[moonshots] deferred batch", {
        stage,
        eventIds: batch,
        elapsedMs: Date.now() - began,
        sqlstate: /^[A-Z0-9]{5}$/.test(code) ? code : undefined,
      });
      for (const id of batch) later.add(id);
      errors++;
    }
    const failed = [
      ...new Set([...remaining.filter((id) => failures.has(id)), ...later]),
    ];
    const state: PoolState = {
      scanVersion: 3,
      perEvent,
      failed,
      id: randomUUID(),
      sourceAt: src.at,
      written: Date.now(),
      rotation,
      ideas,
      total:
        sumCounts(Object.values(perEvent).map((r) => r.counts)).screen_sides ??
        0,
      remaining: [...remaining, ...later],
      covered,
      missingNodes: src.missingNodes,
      searchGaps: src.searchGaps,
      listingBacklog: listing.hasMore,
      deferred: failed.length,
    };
    if (
      signal.aborted ||
      !(await s.pool(owner, state.id, JSON.stringify(state), 2 * DAY))
    )
      return;
  } while (remaining.length && errors < 2 && Date.now() - now < 55_000);
  if (!ideas.length) return;
  const existing = await s.mGet(ideas.map((i) => PREFIX + "d:" + i.digest));
  const unknown = ideas.filter(
    (idea, i) => !idea.acceptanceUnknown && !existing[i],
  );
  if (!unknown.length) return;
  if (!env.openRouterKey) throw Error("model_key_unavailable");
  // A screening proof can outlive a news sweep; a paid decision cannot use it
  // as a live book. Ask the normal consumer and briefly await actual new proof.
  let live = await readDepth(s, unknown, Date.now());
  const wanted = unknown
    .filter((i) => !live.has(i.card.selection.instrument?.tokenId ?? ""))
    .flatMap((i) => i.card.selection.instrument?.tokenId ?? []);
  if (wanted.length && env.priceRefreshQueueEnabled) {
    await warm(s, wanted);
    const deadline = Date.now() + 12_000;
    while (
      !signal.aborted &&
      Date.now() < deadline &&
      !unknown.some((i) => {
        const e = live.get(i.card.selection.instrument?.tokenId ?? "");
        return e && compatible(e, i.quote) && "liquidity" in e.result;
      })
    ) {
      await delay(1000, undefined, { signal });
      live = await readDepth(s, unknown, Date.now());
    }
  }
  let attempts = 0;
  for (const i of modelOrder(unknown)) {
    if (signal.aborted) break;
    const token = i.card.selection.instrument?.tokenId;
    if (!token) continue;
    const proof = live.get(token);
    if (
      !proof ||
      Date.now() - proof.at >= BOOK_MS ||
      !compatible(proof, i.quote) ||
      !("liquidity" in proof.result)
    )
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
  if (p.scanVersion !== 3) throw Error("awaiting_pool");
  if (Date.now() - p.written > 2 * IDEAS_MS || Date.now() - p.sourceAt > DAY)
    throw Error("stale_pool");
  await warmPending(s, p, owner);
  const [rows, decisions] = await Promise.all([
    repo.marketCards([...new Set(p.ideas.map((i) => i.card.market.marketId))]),
    s.mGet(p.ideas.map((i) => PREFIX + "d:" + i.digest)),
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
  let cached = await readDepth(s, p.ideas, Date.now());
  // The previous minute's book may pass now but expire on GET before the next
  // tick. For already publishable decisions, briefly await the queued update.
  const publishing = p.ideas.filter(
    (_, j) =>
      decisions[j] && JSON.parse(decisions[j] as string).action === "publish",
  );
  const deadline = Date.now() + 12_000;
  while (
    env.priceRefreshQueueEnabled &&
    !signal.aborted &&
    Date.now() < deadline &&
    publishing.some((i) => {
      const e = cached.get(i.card.selection.instrument?.tokenId ?? "");
      return (
        !e ||
        Date.now() - e.at >= SNAP_TTL - BOOK_MS ||
        !compatible(e, quotes.get(identity(i.card)))
      );
    })
  ) {
    await delay(1000, undefined, { signal });
    cached = await readDepth(s, p.ideas, Date.now());
  }
  const found = new Map<string, MoonEvidence>();
  for (const i of p.ideas) {
    const token = i.card.selection.instrument?.tokenId,
      e = token ? cached.get(token) : null;
    if (token && e && compatible(e, quotes.get(identity(i.card))))
      found.set(token, e);
  }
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
      sumCounts(Object.values(p.perEvent).map((r) => r.counts)),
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
