import type { HolderResearchCandidate } from "./holder-research.js";
import type { HolderResearchPolicy } from "./runtime-policies.js";

// occurred_at is the hourly snapshot, created_at is when research could
// first see its delta. A late write can be new evidence, not a newer trade.
export function newDiscoveryMove(
  move: {
    at: string | null;
    availableAt?: string | null;
    lastSeen: string | null;
  },
  after = move.lastSeen,
  nowMs = Date.now(),
) {
  const at = Date.parse(move.at ?? "");
  const available = move.availableAt ? Date.parse(move.availableAt) : at;
  return (
    at <= nowMs &&
    available <= nowMs &&
    (!after || Math.max(at, available) > Date.parse(after))
  );
}

// Keep the source on the holder, not the prompt. After live verification the
// brief is rebuilt only for holders still present on the same side.
export function holderDiscovery(
  candidate: Pick<HolderResearchCandidate, "side" | "market">,
  policy: HolderResearchPolicy,
  after?: string,
  nowMs = Date.now(),
) {
  const rows = candidate.market.holders.flatMap((h) =>
    h.side === candidate.side && h.discoveryActivity
      ? [h.discoveryActivity]
      : [],
  );
  if (!rows.length) return undefined;
  const changes = rows.flatMap((r) =>
    r.at && (!after || newDiscoveryMove(r, after, nowMs))
      ? [{ ...r, at: r.at }]
      : [],
  );
  const increases = changes.filter((r) => r.action === "BUY");
  const priced = increases.filter((r) => r.usd != null);
  const fresh = priced.filter(
    (r) =>
      r.usd != null &&
      r.usd >= policy.minMeaningfulHolderUsdDelta &&
      newDiscoveryMove(r, r.lastSeen, nowMs),
  );
  const added = priced.reduce((total, row) => total + (row.usd ?? 0), 0);
  return {
    unseen24h: rows.every((row) => !row.lastSeen),
    ...(priced.some((r) => r.flowLead && newDiscoveryMove(r, r.lastSeen, nowMs))
      ? { freshFlow: true }
      : {}),
    freshSupport: fresh.length > 0,
    ...(fresh.some(
      (r) => r.lastSeen && Date.parse(r.at) <= Date.parse(r.lastSeen),
    )
      ? { lateSupport: true }
      : {}),
    latestIncreaseAt:
      increases
        .map((r) => r.at)
        .sort()
        .at(-1) ?? null,
    increased: increases.length,
    reduced: changes.filter((r) => r.action === "SELL").length,
    estimatedIncreaseUsd:
      priced.length === increases.length && increases.length
        ? Math.round(added)
        : null,
  };
}

// Keep every eligible alternative for refill; a sibling is not a duplicate.
export function diverseFirst<T extends { market: { eventId: string | null } }>(
  items: T[],
  enabled: boolean,
  occupied: Iterable<string> = [],
) {
  if (!enabled) return items;
  const events = new Set(occupied);
  const first: T[] = [],
    siblings: T[] = [];
  for (const item of items) {
    const id = item.market.eventId;
    (id && events.has(id) ? siblings : first).push(item);
    if (id) events.add(id);
  }
  return first.concat(siblings);
}
