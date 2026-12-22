import { createHash } from "node:crypto";
import type { DbQuery } from "../db.js";
import { bookCheck, moonDepthKey, parseMoonEvidence } from "@hunch/shared";
import {
  holderResearchPublicPositions,
  isSharpHolder,
  buildHolderResearchObservationPool,
  type HolderResearchCandidate,
  type HolderResearchLivePriceCheck,
} from "./holder-research.js";
import {
  holderPublicPositionChanges,
  HOLDER_DELIVERY_SQL,
  loadHolderComparisonPositions,
  loadHolderPublicHistory,
  publicSnapshotPositions,
  type HolderPublicNote,
  type HolderPublicationChange,
  type HolderPublicPosition,
} from "./holder-research-publication-history.js";
import type { HolderResearchPolicy } from "./runtime-policies.js";

// Quote capacity counts books; a replay counts every distinct side actually
// assessed, even if it was not the higher ranked representative of that book.
export function holderReplayPool(
  candidates: HolderResearchCandidate[],
  required: HolderResearchCandidate[],
  policy: HolderResearchPolicy,
) {
  const keys = new Set(required.map((c) => c.thesisKey));
  return buildHolderResearchObservationPool({
    candidates,
    requiredCandidates: required,
    policy,
    limit: keys.size,
  }).filter((entry) => keys.has(entry.candidate.thesisKey));
}

// This is a private retrospective observation. Neither a trading instruction
// nor permission to publish, and never an input to the publication gates.
export function reassessHolderThesis(input: {
  baseline: HolderPublicNote;
  current: HolderPublicPosition[];
  policy: HolderResearchPolicy;
  now: Date;
  verifiedAdverseFact?: boolean;
  ratedWallets?: ReadonlySet<string>;
  singleGame?: boolean;
  persistedOppositeEvidence?: HolderPublicationChange[];
}) {
  const { baseline, current, now, policy } = input;
  const before = publicSnapshotPositions(baseline.decisionSnapshot);
  const oldSupport = before.filter(
    (p) => p.strong && p.side === baseline.side && (p.positionShares ?? 0) > 0,
  );
  const recent = current.filter((p) => {
    const at = Date.parse(p.observedAt ?? "");
    return (
      at > Date.parse(baseline.publishedAt) &&
      at <= +now &&
      +now - at <= policy.candidateLookbackHours * 3600_000 &&
      p.positionShares != null &&
      Number.isFinite(p.positionShares) &&
      p.positionShares >= 0
    );
  });
  const comparable = (p: HolderPublicPosition, rows: HolderPublicPosition[]) =>
    !rows.some(
      (other) =>
        other.walletId === p.walletId &&
        other.side !== p.side &&
        (other.positionShares ?? 0) > 0 &&
        Date.parse(other.observedAt ?? "") !== Date.parse(p.observedAt ?? ""),
    );
  const changes = holderPublicPositionChanges({
    baseline,
    singleGame: input.singleGame,
    current: recent,
    now,
    minPct: policy.minMeaningfulHolderPctDelta,
    minUsd: policy.minMeaningfulHolderUsdDelta,
  }).filter((change) =>
    [before, current].every((rows) =>
      rows.some(
        (p) =>
          p.walletId === change.walletId &&
          p.side === change.side &&
          comparable(p, rows),
      ),
    ),
  );
  const reduced = changes.filter(
    (c) => c.side === baseline.side && c.afterShares! < c.beforeShares!,
  ).length;
  const increasedAgainst = changes.filter(
    (c) => c.side !== baseline.side && c.afterShares! > c.beforeShares!,
  ).length;
  // A probe that only looked up quantities doesn't know the trader's rating.
  // Never infer that a wallet exited or lost its edge from a missing ranking.
  const support = oldSupport.map((old) => {
    const paired = [...before, ...current].some(
      (p) =>
        p.walletId === old.walletId &&
        p.side !== old.side &&
        (p.positionShares ?? 0) > 0,
    );
    const next = recent.find(
      (p) => p.walletId === old.walletId && p.side === old.side,
    );
    const rating = next?.strong
      ? "qualified"
      : next && input.ratedWallets?.has(old.walletId)
        ? "not_qualified"
        : "not_checked";
    const net = (p: HolderPublicPosition, rows: HolderPublicPosition[]) => {
      const hedge = rows.find(
        (o) => o.walletId === p.walletId && o.side !== p.side,
      );
      if (
        paired &&
        (!hedge ||
          Date.parse(hedge.observedAt ?? "") !== Date.parse(p.observedAt ?? ""))
      )
        return null;
      if (hedge && (hedge.positionShares == null || hedge.positionShares < 0))
        return null;
      return Math.max(
        0,
        (p.positionShares ?? 0) - (hedge?.positionShares ?? 0),
      );
    };
    const prior = net(old, before);
    const latest = next && net(next, current);
    const measured =
      !!next &&
      old.observedAt &&
      Date.parse(old.observedAt) <= Date.parse(baseline.publishedAt) &&
      comparable(old, before) &&
      comparable(next, current) &&
      prior != null &&
      prior > 0 &&
      latest != null;
    const state = !measured
      ? "unknown"
      : latest === 0
        ? "flat"
        : latest < prior
          ? "trimmed"
          : latest === prior
            ? "held"
            : "added";
    return {
      actor: replayHash(old.walletId),
      rating,
      state,
      at: next?.observedAt ?? null,
    };
  });
  const intact =
    support.length > 0 &&
    support.every(
      (s) =>
        s.rating === "qualified" && (s.state === "held" || s.state === "added"),
    );
  const positiveEvidence = input.persistedOppositeEvidence?.some((e) => {
    if (e.side === baseline.side) return false;
    if (e.kind === "external_fact") return input.verifiedAdverseFact;
    // Exiting an old side or unwinding a hedge is not a purchase on the new side.
    const same = (p: HolderPublicPosition) =>
      p.walletId === e.walletId && p.side === e.side;
    const prev = before.find(same);
    const next = recent.find(same);
    if (
      !prev ||
      !next?.strong ||
      !prev.currentPrice ||
      prev.positionShares == null ||
      next.positionShares == null
    )
      return false;
    const added = next.positionShares - prev.positionShares;
    return (
      added > 0 &&
      added >= prev.positionShares * policy.minMeaningfulHolderPctDelta &&
      added * prev.currentPrice >= policy.minMeaningfulHolderUsdDelta &&
      changes.some((c) => c.id === e.id && c.afterShares! > c.beforeShares!)
    );
  });
  const status = positiveEvidence
    ? "REVERSE"
    : reduced || increasedAgainst || input.verifiedAdverseFact
      ? "WEAKENED"
      : intact
        ? "MAINTAIN"
        : "INSUFFICIENT_DATA";
  return {
    status,
    baselineNoteId: baseline.noteId,
    baselineSide: baseline.side,
    publishedAt: baseline.publishedAt,
    support,
    supportStatus: !support.length
      ? "no_baseline"
      : support.some((s) => s.state === "unknown")
        ? "incomplete"
        : support.some((s) => s.state === "flat" || s.state === "trimmed")
          ? "decreased"
          : "retained",
    reduced,
    increasedAgainst,
    changes: changes.slice(0, 16).map((change) => ({
      actor: change.walletId && replayHash(change.walletId),
      side: change.side,
      from: change.beforeShares,
      to: change.afterShares,
      at: change.observedAt,
    })),
    adverseFact: !!input.verifiedAdverseFact,
  };
}

export const replayHash = (value: string) =>
  createHash("sha256").update(value).digest("hex").slice(0, 20);

// A closed position can remove its entire market from discovery. Never put
// these extra watches into the ballot or observations (which drive last_seen).
export const recentDeliveredMarketsSql = `
  with recent_ids as materialized (
    select distinct sent.note_id from signal_bot_messages sent
    where sent.message_kind in ('initial','research_update')
      and sent.sent_at between $2::timestamptz - ($1::integer * interval '1 hour') and $2::timestamptz
  ), delivered as materialized (
    select n.source_id as market_id, max(receipt.sent_at) as last_sent
    from recent_ids ri join ai_notes n on n.id=ri.note_id
    cross join lateral (${HOLDER_DELIVERY_SQL}) receipt
    where n.note_type='signal' and n.producer_type='holder_research'
      and n.direction in ('up','down') and n.status in ('active','superseded')
      and receipt.sent_at >= $2::timestamptz - ($1::integer * interval '1 hour')
      and not (n.source_id=any($3::text[]))
    group by n.source_id
  ), watch_pool as (
    select d.market_id,um.venue,count(*) over () as pool_size,
      row_number() over (order by d.last_sent desc,d.market_id)-1 as watch_index
    from delivered d join unified_markets um on um.id=d.market_id
    where um.status='ACTIVE' and um.resolved_outcome is null
      and (um.close_time is null or um.close_time>$2::timestamptz)
      and (um.expiration_time is null or um.expiration_time>$2::timestamptz)
  )
  -- Move one batch per UTC hour so older contracts also get a turn.
  select market_id,venue from watch_pool
  order by (watch_index + floor(extract(epoch from $2::timestamptz)/3600)::bigint * $4::integer) % pool_size
  limit $4::integer
`;

export async function reviewUnscreenedSignals(
  db: DbQuery,
  policy: HolderResearchPolicy,
  reviewed: string[],
  now: Date,
) {
  const { rows } = await db.query<{ market_id: string; venue: string }>(
    recentDeliveredMarketsSql,
    [
      policy.performanceAuditLookbackHours,
      now.toISOString(),
      reviewed,
      policy.livePriceCheckMaxCandidatesPerRun,
    ],
  );
  const histories = await loadHolderPublicHistory(
    db,
    rows.map((r) => r.market_id),
    now,
  );
  const watches = rows.flatMap((row) => {
    const baseline = histories.get(row.market_id)?.items[0];
    if (!baseline) return [];
    const actors = publicSnapshotPositions(baseline.decisionSnapshot)
      .filter((p) => p.strong)
      .slice(0, 16);
    const keys = actors.flatMap((p) =>
      (["YES", "NO"] as const).map((side) => ({
        walletId: p.walletId,
        venue: row.venue,
        marketId: row.market_id,
        side,
      })),
    );
    return [{ baseline, keys }];
  });
  const legs = await loadHolderComparisonPositions(
    db,
    watches.flatMap((w) => w.keys),
    now,
  );
  return watches.map(({ baseline, keys }) => {
    const current = keys.flatMap(
      (k) => legs.get(`${k.walletId}:${k.venue}:${k.marketId}:${k.side}`) ?? [],
    );
    // Exact probes don't refresh trader credentials; reductions are still
    // meaningful but an old rating cannot prove continuing qualification.
    return {
      marketId: baseline.marketId,
      ...reassessHolderThesis({ baseline, current, now, policy }),
    };
  });
}

type Top = NonNullable<
  NonNullable<HolderResearchLivePriceCheck["tops"]>["YES"]
>;
type Depth = {
  source: "raw" | "indexer";
  entryDepthUsd: string;
  exitDepthUsd: string;
  readAt: string;
  band: "midpoint_20pct";
};

// Only the indexer's five-second book. Same contract, matching actual tops;
// this is nearby liquidity, never a guaranteed fill or an order-size test.
export function readReplayDepth(
  top: Top,
  raw: string | null,
  now: number,
): Depth | null {
  const at = Date.parse(top.asOf);
  if (!raw || !(at <= now && now - at <= 5000) || !top.bid || !top.ask)
    return null;
  try {
    const book = JSON.parse(raw);
    const result = bookCheck(book, top.tokenId, now);
    const amounts = "liquidity" in result ? result.liquidity : result.depth;
    if (
      !amounts ||
      Math.max(...book.bids.map((r: { price: string }) => Number(r.price))) !==
        top.bid ||
      Math.min(...book.asks.map((r: { price: string }) => Number(r.price))) !==
        top.ask
    )
      return null;
    return {
      source: "raw",
      entryDepthUsd: amounts.entryDepthUsd,
      exitDepthUsd: amounts.exitDepthUsd,
      readAt: new Date(now).toISOString(),
      band: "midpoint_20pct",
    };
  } catch {
    return null;
  }
}

export async function replayDepths(
  candidates: HolderResearchCandidate[],
  redis?: { mGet(keys: string[]): Promise<(string | null)[]> } | null,
  request?: (missing: string[]) => Promise<void>,
  depths = new Map<Top, Depth>(),
) {
  if (!redis) return depths;
  const tops = [
    ...new Set(
      candidates.flatMap((c) =>
        c.market.venue === "polymarket" && c.market.livePriceCheck?.fresh
          ? Object.values(c.market.livePriceCheck.tops ?? {}).filter(
              (t): t is Top => !!t && !depths.has(t) && !!t.bid && !!t.ask,
            )
          : [],
      ),
    ),
  ];
  for (let i = 0; i < tops.length; i += 16) {
    const batch = tops.slice(i, i + 16);
    try {
      const rows = await redis.mGet(batch.map((t) => moonDepthKey(t.tokenId)));
      const now = Date.now();
      batch.forEach((t, k) => {
        const e = parseMoonEvidence(rows[k], t.tokenId, now, 60_000);
        const amounts =
          e && ("liquidity" in e.result ? e.result.liquidity : e.result.depth);
        // A depth observation has its own clock. Never join it across a
        // changed bid/ask or let a historical replay infer an executable fill.
        if (
          e &&
          amounts &&
          e.bid === t.bid &&
          e.ask === t.ask &&
          Date.parse(t.asOf) <= now
        ) {
          depths.set(t, {
            source: "indexer",
            entryDepthUsd: amounts.entryDepthUsd,
            exitDepthUsd: amounts.exitDepthUsd,
            readAt: new Date(e.at).toISOString(),
            band: "midpoint_20pct",
          });
          return;
        }
      });
      const fallback = batch.filter(
        (t) => !depths.has(t) && now - Date.parse(t.asOf) <= 5000,
      );
      if (fallback.length) {
        const raw = await redis.mGet(fallback.map((t) => "book:" + t.tokenId));
        fallback.forEach((t, k) => {
          const depth = readReplayDepth(t, raw[k], Date.now());
          if (depth) depths.set(t, depth);
        });
      }
    } catch {
      return depths;
    }
  }
  const missing = [
    ...new Set(tops.filter((t) => !depths.has(t)).map((t) => t.tokenId)),
  ];
  if (missing.length && request) await request(missing).catch(() => undefined);
  return depths;
}

export function replaySnapshot(
  c: HolderResearchCandidate,
  policy: HolderResearchPolicy,
  depths: ReadonlyMap<Top, Depth>,
) {
  const live = c.market.livePriceCheck;
  const quote = (t: Top | null | undefined) =>
    t ? { ...t, depth: depths.get(t) ?? null } : null;
  const positions = holderResearchPublicPositions(c, policy);
  const actors = new Set(
    positions.filter((p) => p.strong).map((p) => p.walletId),
  );
  const latest = c.publicationHistory?.items[0];
  for (const p of publicSnapshotPositions(latest?.decisionSnapshot))
    if (p.strong) actors.add(p.walletId);
  // A refresh can remove a screened holder from the live top eight. Keep
  // the measured zero or hedge as evidence, after the qualified actors.
  const legs = [...positions].sort(
    (a, b) => Number(actors.has(b.walletId)) - Number(actors.has(a.walletId)),
  );
  return {
    fresh: live?.fresh ?? false,
    checkedAt: live?.checkedAt ?? null,
    YES: quote(live?.tops?.YES),
    NO: quote(live?.tops?.NO),
    legs: legs.slice(0, 32),
    truncated: legs.length > 32,
    unobserved: c.market.holders.filter(
      (h) =>
        !positions.some((p) => p.walletId === h.walletId && p.side === h.side),
    ).length,
    comparisonUnavailable: !!c.comparisonPositionsUnavailable,
    previousCheck: c.priorCheck
      ? {
          at: c.priorCheck.checkedAt,
          status: c.priorCheck.status,
          duplicate: c.priorCheck.editorialDuplicate,
        }
      : null,
    baseline: latest
      ? {
          noteId: latest.noteId,
          side: latest.side,
          publishedAt: latest.publishedAt,
          legs: publicSnapshotPositions(latest.decisionSnapshot).slice(0, 32),
        }
      : null,
    discovery: c.discovery ?? null,
    firstObservedActivityAt: c.market.firstObservedActivityAt ?? null,
    latestSharpSideActivityAt: c.market.latestSharpSideActivityAt ?? null,
    holders: c.market.holders.slice(0, 8).map((h) => ({
      walletId: h.walletId,
      side: h.side,
      qualified: isSharpHolder(h, policy),
      usd: h.positionUsd,
      shares: h.positionShares,
      at: h.positionSnapshotAt,
      delta: h.discoveryActivity ?? null,
      firstObservedActivityAt: h.firstObservedActivityAt ?? null,
      confirmedAt: h.livePositionConfirmedAt,
      edge: h.resolvedWinRateEdge30d,
      z: h.resolvedEdgeZScore30d,
      samples: h.resolvedEdgeSampleCount30d,
      stake: h.resolvedStakeUsd30d,
      trades: h.trades30d,
    })),
    evidenceIds: c.evidence.slice(0, 24).map((e) => e.id.slice(0, 150)),
    belowFloor: c.market.secondaryPositions ?? null,
  };
}

// Only private observation telemetry. Store each candidate once, never HTTP
// envelopes, credentials or model metadata. A missing snapshot must not
// prevent processing or make a partial ballot look complete.
export function replayInput(
  value: unknown,
  prompt: string,
  batch?: string[],
  index?: number,
) {
  const base = { version: 1, promptHash: replayHash(prompt), batch, index };
  try {
    let redacted = false;
    const mask = (s: string) => {
      redacted = true;
      return "ref:" + replayHash(s);
    };
    const json = JSON.stringify(value, (key, v) => {
      if (typeof v !== "string") return v;
      if (
        /addr|name$|^label$|walletId|tokenId|secret|password|apiKey|authorization|url$/i.test(
          key,
        )
      )
        return mask(v);
      return v.replace(
        /https?:\/\/[^\s]+|0x[a-f0-9]{40,}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|\b[a-z0-9]{32,44}\b/gi,
        mask,
      );
    });
    if (Buffer.byteLength(json) > 32768) return { ...base, omitted: "size" };
    return { ...base, redacted, data: JSON.parse(json) as unknown };
  } catch {
    return { ...base, omitted: "serialization" };
  }
}

export function replayModelAnswer(
  mode: unknown,
  raw: string | undefined,
  cited: string[],
) {
  if (mode === "openrouter_error")
    return { raw: null, cited: [], error: "openrouter_error" };
  return { raw, cited: cited.slice(0, 24).map((id) => id.slice(0, 150)) };
}

export function replaySource(url: string | null | undefined) {
  try {
    const u = new URL(url ?? "");
    if (u.protocol === "https:" || u.protocol === "http:")
      return {
        host: u.hostname.slice(0, 120),
        urlHash: replayHash(url!),
      };
  } catch {
    /* absent or malformed */
  }
  return null;
}
