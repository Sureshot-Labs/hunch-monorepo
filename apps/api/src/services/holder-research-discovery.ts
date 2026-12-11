import type { HolderResearchCandidate } from "./holder-research.js";
import type { HolderResearchPolicy } from "./runtime-policies.js";

// Keep the source on the holder, not the prompt. After live verification the
// brief is rebuilt only for holders still present on the same side.
export function holderDiscovery(
  candidate: Pick<HolderResearchCandidate, "side" | "market">,
  policy: HolderResearchPolicy,
  after?: string,
) {
  const rows = candidate.market.holders.flatMap((h) =>
    h.side === candidate.side && h.discoveryActivity
      ? [h.discoveryActivity]
      : [],
  );
  if (!rows.length) return undefined;
  const changes = rows.flatMap((r) =>
    r.at && (!after || Date.parse(r.at) > Date.parse(after))
      ? [{ ...r, at: r.at }]
      : [],
  );
  const increases = changes.filter((r) => r.action === "BUY");
  const priced = increases.filter((r) => r.usd != null);
  const added = priced.reduce((total, row) => total + (row.usd ?? 0), 0);
  return {
    unseen24h: rows.every((row) => !row.lastSeen),
    freshSupport: increases.some(
      (r) =>
        r.usd != null &&
        r.usd >= policy.minMeaningfulHolderUsdDelta &&
        (!r.lastSeen || Date.parse(r.at) > Date.parse(r.lastSeen)),
    ),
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
) {
  if (!enabled) return items;
  const events = new Set<string>();
  const first: T[] = [],
    siblings: T[] = [];
  for (const item of items) {
    const id = item.market.eventId;
    (id && events.has(id) ? siblings : first).push(item);
    if (id) events.add(id);
  }
  return first.concat(siblings);
}
