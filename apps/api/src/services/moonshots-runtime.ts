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
  screenLocal,
  readDepth,
  compatible,
  minuteEvidence,
  nextRepair,
  urgentMoonTokens,
  sumCounts,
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
  readableSnapshot,
  warmingMoonSnapshot,
  SNAP_TTL,
} from "./moonshots-snapshot.js";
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
const SCAN_VERSION = 4;
type PoolState = {
  scanVersion: typeof SCAN_VERSION;
  failed: string[];
  perEvent: Record<string, Coverage>;
  id: string;
  pass?: { started: number; owner: string };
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
  // Use only a few high-priority slots for grounded finalists. The rest of
  // the existing price/depth rotation still advances within the same cap.
  const now = Date.now();
  const urgent = urgentMoonTokens(
    p.ideas,
    new Set(plan.tokens),
    await readDepth(s, p.ideas, now),
    now,
  );
  const urgentTokens = new Set(urgent);
  await warm(s, urgent, "high");
  await warm(
    s,
    plan.tokens.filter((token) => !urgentTokens.has(token)),
  );
  await s.put(owner, key, JSON.stringify(plan.cursor), 2 * DAY);
}
async function slow(s: Store, owner: string, signal: AbortSignal) {
  if (!(await enabled())) return;
  const prevRaw = await s.get(PREFIX + "pool"),
    parsed = prevRaw ? (JSON.parse(prevRaw) as PoolState) : null,
    prev = parsed?.scanVersion === SCAN_VERSION ? parsed : null;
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
      scanVersion: SCAN_VERSION,
      perEvent,
      failed,
      id: randomUUID(),
      pass:
        !remaining.length || errors >= 2 || Date.now() - now >= 55_000
          ? { started: now, owner }
          : undefined,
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
    if (state.pass) break;
  } while (remaining.length);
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
  const cached = await minuteEvidence(
    () => readDepth(s, p.ideas, Date.now()),
    (cached) => {
      if (p.pass && Date.now() - p.pass.started < IDEAS_MS && !signal.aborted) {
        const ready = scoreReadyBooks(
          p.ideas,
          decisions,
          current,
          unknownAcceptance,
          quotes,
          cached,
          Date.now(),
        );
        const pending = env.priceRefreshQueueEnabled
          ? scoreReadyBooks(
              p.ideas,
              decisions,
              current,
              unknownAcceptance,
              quotes,
              cached,
              Date.now(),
              "pending",
            )
          : [];
        if (ready.length || pending.length)
          void dispatchMoonEditorial({
            poolId: p.id,
            pass: p.pass,
            ideas: p.ideas,
            ready,
            pending,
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
      const publishing = p.ideas.filter(
        (_, j) =>
          decisions[j] &&
          JSON.parse(decisions[j] as string).action === "publish",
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
      return cached;
    },
  );
  const found = new Map<string, MoonEvidence>();
  for (const i of p.ideas) {
    const token = i.card.selection.instrument?.tokenId,
      e = token ? cached.get(token) : null;
    if (token && e && compatible(e, quotes.get(identity(i.card))))
      found.set(token, e);
  }
  const snapshot = makeMoonSnapshot(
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
      setInterval(() => void tick(), Math.min(period, 10_000)).unref(),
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
