import { randomUUID } from "node:crypto";
import type { MoonEvidence } from "@hunch/shared";
import {
  BOOK_MS,
  DAY,
  decisionSchema,
  eligibleCard,
  identity,
  moonIdeaMatches,
  publishable,
  snapshotSchema,
  watchReasonSchema,
  type Idea,
  type Snapshot,
} from "./moonshots-domain.js";
export const SNAP_TTL = 90_000;
const WATCH_LIMIT = 3;
type WatchItem = NonNullable<Snapshot["watchItems"]>[number];
function uniqueWatchItems(items: WatchItem[], live: Snapshot["items"]) {
  const seen = new Set(live.map((i) => i.market.eventId));
  return items
    .filter((i) => {
      if (seen.has(i.market.eventId)) return false;
      seen.add(i.market.eventId);
      return true;
    })
    .slice(0, WATCH_LIMIT);
}
export function warmingMoonSnapshot(now: number, sourceAt = now): Snapshot {
  return makeMoonSnapshot(
    [],
    new Map(),
    new Map(),
    [],
    now,
    sourceAt,
    0,
    0,
    0,
    0,
    0,
    false,
    new Set(),
    { catalog_warming: 1 },
  );
}
function status(
  items: Snapshot["items"],
  diagnostics: Snapshot["diagnostics"],
): Snapshot["status"] {
  if (items.length) return "ready";
  return [
    "catalog_warming",
    "link_pending",
    "reroute_pending",
    "news_unavailable",
    "market_scan_pending",
    "book_unavailable",
    "invalid_book",
    "model_unavailable",
    "remaining_events",
    "missing_news_nodes",
    "deferred_events",
    "awaiting_evaluation",
    "search_gaps",
    "listing_backlog",
    "acceptance_unknown",
    "outside_shortlist",
    "screen_quote_pending",
    "screen_depth_pending",
  ].some((k) => (diagnostics[k] ?? 0) > 0)
    ? "checking"
    : "no_qualifying_picks";
}
export function makeMoonSnapshot(
  ideas: Idea[],
  found: Map<string, MoonEvidence>,
  liveCards: Map<string, Idea["card"]>,
  decisions: (string | null)[],
  now: number,
  sourceAt: number,
  total: number,
  remainingEvents = 0,
  missingNodes = 0,
  deferred = 0,
  searchGaps = 0,
  listingBacklog = false,
  unknownAcceptance: ReadonlySet<string> = new Set(),
  screen: Record<string, number> = {},
): Snapshot {
  const diagnostics: Record<string, number> = {
    ...screen,
    matched: total,
    sampled: ideas.length,
  };
  const unretained = (screen.screen_qualified ?? 0) - ideas.length;
  if (unretained > 0) diagnostics.outside_shortlist = unretained;
  const count = (k: string) => {
    diagnostics[k] = (diagnostics[k] ?? 0) + 1;
  };
  const items: Snapshot["items"] = [],
    watchItems: WatchItem[] = [],
    events = new Set<string>();
  const liveSides = new Set(
    [...liveCards.values()]
      .filter((c) => eligibleCard(c, now))
      .map((c) => JSON.stringify([c.market.marketId, c.selection.side])),
  );
  ideas.forEach((i, j) => {
    const c = liveCards.get(identity(i.card));
    if (!c?.selection.instrument || !eligibleCard(c, now)) {
      count(
        !c &&
          liveSides.has(
            JSON.stringify([i.card.market.marketId, i.card.selection.side]),
          )
          ? "awaiting_evaluation"
          : "market_changed",
      );
      return;
    }
    const token = c.selection.instrument.tokenId,
      proof = found.get(token),
      b =
        proof &&
        proof.token === token &&
        proof.at <= now &&
        now - proof.at < BOOK_MS
          ? proof.result
          : { rejected: "book_unavailable" };
    const watch = "rejected" in b;
    if (watch) count(b.rejected);
    const countEditorial = (k: string) => {
      if (!watch) count(k);
    };
    if (unknownAcceptance.has(identity(c))) {
      countEditorial("acceptance_unknown");
      return;
    }
    if (!moonIdeaMatches(c, i)) {
      countEditorial("awaiting_evaluation");
      return;
    }
    const raw = decisions[j];
    if (!raw) {
      countEditorial("awaiting_evaluation");
      return;
    }
    let value;
    try {
      value = JSON.parse(raw);
    } catch {
      countEditorial("model_unavailable");
      return;
    }
    if (value?.pending) {
      countEditorial("awaiting_evaluation");
      return;
    }
    if (value?.error) {
      countEditorial("model_unavailable");
      return;
    }
    const parsed = decisionSchema.safeParse(value);
    if (!parsed.success) {
      countEditorial("model_unavailable");
      return;
    }
    const d = parsed.data;
    if (d.action === "skip") {
      countEditorial("editorial_skip");
      return;
    }
    if (d.driver === "none" || !publishable(d, i.facts, now)) {
      countEditorial("thesis_expired");
      return;
    }
    const story = {
      ...c,
      id: identity(c),
      reason: {
        kind: "moonshot" as const,
        driver: d.driver,
        trend: d.trend,
        next: d.next,
        invalidatedBy: d.invalidatedBy,
        reviewBy: d.reviewBy,
        sources: [...new Set(d.sourceIndexes)].map((k) => {
          const { summary: _summary, ...rest } = i.facts[k];
          return rest;
        }),
      },
    };
    if ("rejected" in b) {
      watchItems.push({
        ...story,
        availability: "watch_only",
        watchReason: watchReasonSchema.parse(b.rejected),
      });
      return;
    }
    if (events.has(c.market.eventId)) {
      count("same_event");
      return;
    }
    events.add(c.market.eventId);
    items.push({ ...story, liquidity: b.liquidity });
  });
  if (remainingEvents) diagnostics.remaining_events = remainingEvents;
  if (missingNodes) diagnostics.missing_news_nodes = missingNodes;
  if (deferred) diagnostics.deferred_events = deferred;
  if (searchGaps) diagnostics.search_gaps = searchGaps;
  if (listingBacklog) diagnostics.listing_backlog = 1;
  return snapshotSchema.parse({
    section: "moonshots",
    status: status(items, diagnostics),
    snapshotId: randomUUID(),
    generatedAt: new Date(now).toISOString(),
    sourceAsOf: new Date(sourceAt).toISOString(),
    items,
    watchItems: uniqueWatchItems(watchItems, items),
    nextCursor: null,
    diagnostics,
  });
}
export function readableSnapshot(
  raw: string | null,
  now: number,
  warmingUntil = 0,
) {
  if (!raw && now < warmingUntil) return warmingMoonSnapshot(now);
  if (!raw) throw Error("snapshot_unavailable");
  const s = snapshotSchema.parse(JSON.parse(raw)),
    age = now - Date.parse(s.generatedAt);
  if (age < -5000 || age >= SNAP_TTL || now - Date.parse(s.sourceAsOf) > DAY)
    throw Error("snapshot_stale");
  const fresh = s.items.filter((i) => {
    const at = Date.parse(i.liquidity.observedAt);
    return at <= now && now - at < BOOK_MS;
  });
  if (fresh.length < s.items.length)
    s.diagnostics.book_unavailable =
      (s.diagnostics.book_unavailable ?? 0) + s.items.length - fresh.length;
  const valid = (i: Snapshot["items"][number] | WatchItem) =>
    Date.parse(i.reason.reviewBy) > now && eligibleCard(i, now);
  const live = fresh.filter(valid);
  const freshIds = new Set(fresh.map((i) => i.id));
  const downgraded = s.items
    .filter((i) => !freshIds.has(i.id) && valid(i))
    .map(
      ({ liquidity: _liquidity, ...i }): WatchItem => ({
        ...i,
        availability: "watch_only",
        watchReason: "book_unavailable",
      }),
    );
  s.items = live;
  s.watchItems = uniqueWatchItems(
    [...downgraded, ...(s.watchItems ?? []).filter(valid)],
    live,
  );
  s.status = status(s.items, s.diagnostics);
  return s;
}
