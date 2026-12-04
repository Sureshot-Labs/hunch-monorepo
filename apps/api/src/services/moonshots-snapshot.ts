import { randomUUID } from "node:crypto";
import type { MoonEvidence } from "@hunch/shared";
import {
  BOOK_MS,
  DAY,
  decisionSchema,
  eligibleCard,
  identity,
  ideaDigest,
  publishable,
  snapshotSchema,
  type Idea,
  type Snapshot,
} from "./moonshots-domain.js";
export const SNAP_TTL = 90_000;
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
    if ("rejected" in b) {
      count(b.rejected);
      return;
    }
    if (unknownAcceptance.has(identity(c))) {
      count("acceptance_unknown");
      return;
    }
    if (ideaDigest(c, i.facts) !== i.digest) {
      count("awaiting_evaluation");
      return;
    }
    const raw = decisions[j];
    if (!raw) {
      count("awaiting_evaluation");
      return;
    }
    const value = JSON.parse(raw);
    if (value.pending) {
      count("awaiting_evaluation");
      return;
    }
    if (value.error) {
      count("model_unavailable");
      return;
    }
    const d = decisionSchema.parse(value);
    if (d.action === "skip") {
      count("editorial_skip");
      return;
    }
    if (d.driver === "none" || !publishable(d, i.facts, now)) {
      count("thesis_expired");
      return;
    }
    if (events.has(c.market.eventId)) {
      count("same_event");
      return;
    }
    events.add(c.market.eventId);
    items.push({
      ...c,
      id: identity(c),
      reason: {
        kind: "moonshot",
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
      liquidity: b.liquidity,
    });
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
  s.items = fresh.filter(
    (i) => Date.parse(i.reason.reviewBy) > now && eligibleCard(i, now),
  );
  s.status = status(s.items, s.diagnostics);
  return s;
}
