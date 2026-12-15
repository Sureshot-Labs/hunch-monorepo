import type { DbQuery } from "../db.js";
import { readFrozenPublicationEntry } from "./signal-publication-snapshot.js";
import type { HolderPublicationComparison } from "../schemas/holder-publication-comparison.js";
import {
  buildHolderResearchExternalFactReason,
  type HolderResearchUpdateSnapshot,
} from "./signal-publication-contract.js";

type Side = "YES" | "NO";
export type HolderPublicPosition = {
  walletId: string;
  side: Side;
  positionShares: number | null;
  observedAt: string | null;
  currentPrice: number | null;
  strong: boolean;
};
export type HolderPublicNote = {
  noteId: string;
  marketId: string;
  side: Side;
  publishedAt: string;
  title: string;
  summary: string;
  sideLabel: string | null;
  priceSnapshot: unknown;
  quoteSentAt?: string;
  decisionSnapshot: unknown;
  externalResearch: unknown;
};
export type HolderContractHistory = {
  status: "ok" | "unavailable";
  items: HolderPublicNote[];
};

export function latestHolderComparisonPositions(
  positions: HolderPublicPosition[],
): HolderPublicPosition[] {
  const latest = new Map<string, HolderPublicPosition>();
  for (const position of positions) {
    if (
      position.positionShares == null ||
      !position.observedAt ||
      !Number.isFinite(Date.parse(position.observedAt))
    )
      continue;
    const key = `${position.walletId}:${position.side}`;
    const previous = latest.get(key);
    if (
      !previous ||
      Date.parse(position.observedAt) >= Date.parse(previous.observedAt ?? "")
    )
      latest.set(key, position);
  }
  return [...latest.values()];
}

// Delivery chronology belongs to the note. An executable price belongs to
// one contract, side and receipt. Keep both clocks; never borrow a CTA price.
export const HOLDER_DELIVERY_SQL = `
  select min(sent.sent_at) as sent_at,
    jsonb_agg(jsonb_build_object('sentAt',sent.sent_at,'snapshot',sent.metrics->'publicationSnapshotV1')
      order by sent.sent_at, sent.id) filter (
        where sent.metrics#>>'{publicationSnapshotV1,marketId}'=n.source_id
          and sent.metrics#>>'{publicationSnapshotV1,side}'=case n.direction when 'up' then 'YES' else 'NO' end
      ) as price_receipts
  from signal_bot_messages sent
  where sent.note_id = n.id
    and sent.message_kind in ('initial', 'research_update')
    and sent.telegram_message_id is not null
    and coalesce(sent.metrics->>'status', 'sent') = 'sent'
    and coalesce(sent.metrics->>'contentProfile', '') <> 'x_editorial_draft_v1'
    and sent.sent_at <= $2::timestamptz
  having count(*) > 0
`;

export type HolderPriceReceipt = { sentAt: string; snapshot: unknown };
export function firstHolderQuote(
  marketId: string,
  side: string,
  receipts?: HolderPriceReceipt[] | null,
) {
  return receipts?.find(
    (r) =>
      readFrozenPublicationEntry({
        snapshot: r.snapshot,
        legacyPrice: null,
        marketId,
        venue: marketId.split(":")[0],
        side: side === "YES" || side === "NO" ? side : null,
        sentAt: r.sentAt,
      }).quality === "quoted_ask",
  );
}

/** Exact candidate markets only. One row per note, earliest ordinary delivery. */
export const HOLDER_PUBLIC_HISTORY_SQL = `
  select history_row.*
  from unnest($1::text[]) as requested_market(market_id)
  cross join lateral (
    select n.id::text as "noteId", n.source_id as "marketId",
      case n.direction when 'up' then 'YES' else 'NO' end as side,
      delivery_row.sent_at::text as "publishedAt", n.title, n.description as summary,
      n.metrics #>> '{sideCopy,label}' as "sideLabel",
      delivery_row.price_receipts as "priceReceipts",
      n.lineage->'decision_snapshot' as "decisionSnapshot",
      n.model_meta->'external_research' as "externalResearch"
    from ai_note_targets market_target
    join ai_notes n on n.id = market_target.note_id
    cross join lateral (${HOLDER_DELIVERY_SQL}) delivery_row
    where market_target.target_kind = 'market'
      and market_target.target_id = requested_market.market_id
      and market_target.is_primary = true
      and n.source_id = requested_market.market_id
      and ($3::uuid is null or n.id <> $3::uuid)
      and n.note_type = 'signal' and n.producer_type = 'holder_research'
      and n.status in ('active', 'superseded') and n.direction in ('up', 'down')
    order by delivery_row.sent_at desc, n.id desc limit 4
  ) history_row
  order by "marketId", "publishedAt"::timestamptz desc, "noteId" desc
`;

export async function loadHolderPublicHistory(
  db: DbQuery,
  marketIds: string[],
  asOf = new Date(),
  excludeNoteId: string | null = null,
): Promise<Map<string, HolderContractHistory>> {
  const ids = [...new Set(marketIds)];
  const result = new Map<string, HolderContractHistory>(
    ids.map((id) => [id, { status: "ok", items: [] }]),
  );
  if (!ids.length) return result;
  const { rows } = await db.query<
    Omit<HolderPublicNote, "priceSnapshot"> & {
      priceReceipts: HolderPriceReceipt[] | null;
    }
  >(HOLDER_PUBLIC_HISTORY_SQL, [ids, asOf.toISOString(), excludeNoteId]);
  for (const { priceReceipts, ...row } of rows) {
    const quote = firstHolderQuote(row.marketId, row.side, priceReceipts);
    result.get(row.marketId)?.items.push({
      ...row,
      priceSnapshot: quote?.snapshot ?? null,
      quoteSentAt: quote?.sentAt,
    });
  }
  return result;
}

/** Public text remains a source-contract thesis even if a legacy CTA routed
 * elsewhere. Keep that thesis, but never attach the other contract's price. */
export function normalizeHolderPublicNote<T extends HolderPublicNote>(
  note: T,
): T {
  const snapshot = record(note.priceSnapshot);
  return {
    ...note,
    priceSnapshot:
      snapshot.marketId === note.marketId && snapshot.side === note.side
        ? note.priceSnapshot
        : null,
  };
}

// Exact keys from the bounded candidate/public-history set, never a wallet scan.
// An absent row is unknown; only an observed zero proves an exit.
export const HOLDER_COMPARISON_POSITIONS_SQL = `
  select requested_position.*, snapshot_row.shares::text, snapshot_row.price::text,
    snapshot_row.snapshot_at::text
  from jsonb_to_recordset($1::jsonb) as requested_position(
    wallet_id uuid, venue text, market_id text, outcome_side text
  )
  cross join lateral (
    select position_row.shares, position_row.price, position_row.snapshot_at
    from wallet_position_snapshots position_row
    where position_row.wallet_id = requested_position.wallet_id
      and position_row.venue = requested_position.venue
      and position_row.market_id = requested_position.market_id
      and position_row.outcome_side = requested_position.outcome_side
      and position_row.snapshot_at <= $2::timestamptz
    order by position_row.snapshot_at desc limit 1
  ) snapshot_row
`;

export async function loadHolderComparisonPositions(
  db: DbQuery,
  keys: Array<{
    walletId: string;
    venue: string;
    marketId: string;
    side: Side;
  }>,
  asOf = new Date(),
): Promise<Map<string, HolderPublicPosition>> {
  const unique = [
    ...new Map(
      keys.map((key) => [
        `${key.walletId}:${key.venue}:${key.marketId}:${key.side}`,
        key,
      ]),
    ).values(),
  ];
  if (!unique.length) return new Map();
  const { rows } = await db.query<{
    wallet_id: string;
    venue: string;
    market_id: string;
    outcome_side: Side;
    shares: string | null;
    price: string | null;
    snapshot_at: string;
  }>(HOLDER_COMPARISON_POSITIONS_SQL, [
    JSON.stringify(
      unique.map((key) => ({
        wallet_id: key.walletId,
        venue: key.venue,
        market_id: key.marketId,
        outcome_side: key.side,
      })),
    ),
    asOf.toISOString(),
  ]);
  return new Map(
    rows.map((row) => [
      `${row.wallet_id}:${row.venue}:${row.market_id}:${row.outcome_side}`,
      {
        walletId: row.wallet_id,
        side: row.outcome_side,
        positionShares: number(row.shares),
        currentPrice: number(row.price),
        observedAt: row.snapshot_at,
        strong: false,
      },
    ]),
  );
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function number(value: unknown): number | null {
  if (value == null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function publicSnapshotPositions(
  value: unknown,
): HolderPublicPosition[] {
  const positions = record(value).publicComparisonPositions;
  if (!Array.isArray(positions)) return [];
  return positions.flatMap((entry) => {
    const row = record(entry);
    if (
      typeof row.walletId !== "string" ||
      !["YES", "NO"].includes(String(row.side))
    )
      return [];
    return [
      {
        walletId: row.walletId,
        side: row.side as Side,
        positionShares: number(row.positionShares),
        observedAt: typeof row.observedAt === "string" ? row.observedAt : null,
        currentPrice: number(row.currentPrice),
        strong: row.strong === true,
      },
    ];
  });
}

export type HolderPublicationChange = {
  id: string;
  kind: "position_change" | "external_fact";
  side: Side;
  observedAt: string;
  description: string;
  walletId?: string;
  beforeShares?: number;
  afterShares?: number;
  sourceUrl?: string;
};

/** USD repricing, missing rows and a rating change are not position changes. */
export function holderPublicPositionChanges(input: {
  singleGame?: boolean;
  baseline: HolderPublicNote;
  current: HolderPublicPosition[];
  minUsd: number;
  minPct: number;
  now?: Date;
}): HolderPublicationChange[] {
  return compareHolderPositionQuantities({
    previous: publicSnapshotPositions(input.baseline.decisionSnapshot),
    current: input.current,
    after: input.baseline.publishedAt,
    pairedFlipFrom: input.singleGame ? input.baseline.side : undefined,
    minUsd: input.minUsd,
    minPct: input.minPct,
    now: input.now,
  });
}

export function compareHolderPositionQuantities(input: {
  pairedFlipFrom?: Side;
  previous: HolderPublicPosition[];
  current: HolderPublicPosition[];
  after?: string;
  minUsd: number;
  minPct: number;
  now?: Date;
}): HolderPublicationChange[] {
  const before = input.previous;
  const now = (input.now ?? new Date()).getTime();
  const baselineMs = input.after ? Date.parse(input.after) : null;
  if (baselineMs != null && !Number.isFinite(baselineMs)) return [];
  return input.current.flatMap((position) => {
    const previous = before.find(
      (row) => row.walletId === position.walletId && row.side === position.side,
    );
    if (
      !previous ||
      previous.positionShares == null ||
      position.positionShares == null ||
      previous.positionShares < 0 ||
      position.positionShares < 0 ||
      !previous.observedAt ||
      !position.observedAt ||
      previous.currentPrice == null ||
      previous.currentPrice <= 0 ||
      previous.currentPrice >= 1
    )
      return [];
    const observedMs = Date.parse(position.observedAt);
    const previousMs = Date.parse(previous.observedAt);
    if (
      !Number.isFinite(observedMs) ||
      !Number.isFinite(previousMs) ||
      (baselineMs != null &&
        (previousMs > baselineMs || observedMs <= baselineMs)) ||
      observedMs <= previousMs ||
      observedMs > now
    )
      return [];
    const counter = (rows: HolderPublicPosition[], atMs: number) =>
      rows.find(
        (p) =>
          p.walletId === position.walletId &&
          p.side !== position.side &&
          p.observedAt &&
          Date.parse(p.observedAt) === atMs,
      );
    const priorLeg = counter(before, previousMs);
    const priorOpposite = priorLeg?.positionShares;
    const nextOpposite = counter(input.current, observedMs)?.positionShares;
    // Independently refreshed legs are not a synchronized net position.
    // A known hedge from another timestamp must not silently become zero.
    const unsyncedHedge = (rows: HolderPublicPosition[], atMs: number) =>
      rows.some(
        (p) =>
          p.walletId === position.walletId &&
          p.side !== position.side &&
          (p.positionShares ?? 0) > 0 &&
          Date.parse(p.observedAt ?? "") !== atMs,
      );
    if (
      input.pairedFlipFrom &&
      (unsyncedHedge(before, previousMs) ||
        unsyncedHedge(input.current, observedMs))
    )
      return [];
    if (
      !previous.strong &&
      !(
        input.pairedFlipFrom &&
        priorLeg?.side === input.pairedFlipFrom &&
        priorLeg.strong &&
        (priorOpposite ?? 0) > 0 &&
        previous.positionShares === 0 &&
        nextOpposite != null &&
        nextOpposite >= 0 &&
        position.strong &&
        position.positionShares > nextOpposite
      )
    )
      return [];
    // One observed hedge and one unknown leg cannot establish a reversal.
    if (
      ((priorOpposite ?? 0) > 0 || (nextOpposite ?? 0) > 0) &&
      (priorOpposite == null || nextOpposite == null)
    )
      return [];
    const beforeShares = Math.max(
      0,
      previous.positionShares - (priorOpposite ?? 0),
    );
    const afterShares = Math.max(
      0,
      position.positionShares - (nextOpposite ?? 0),
    );
    const delta = afterShares - beforeShares;
    // A verified reduction/exit of a formerly strong holder stays informative
    // even after its size drops below the qualification threshold.
    if (delta > 0 && !position.strong) return [];
    if (
      Math.abs(delta) <= 1e-9 ||
      Math.abs(delta) < Math.abs(beforeShares) * input.minPct ||
      Math.abs(delta) * previous.currentPrice < input.minUsd
    )
      return [];
    return [
      {
        id: `position:${position.walletId}:${position.side}:${position.observedAt}`,
        kind: "position_change" as const,
        side: position.side,
        observedAt: position.observedAt,
        walletId: position.walletId,
        beforeShares,
        afterShares,
        description: `Observed ${position.side} quantity changed from ${beforeShares} to ${afterShares}; this is not proof of a specific trade or intent.`,
      },
    ];
  });
}

export function holderPublicationPromptContext(input: {
  singleGame?: boolean;
  history: HolderContractHistory;
  positions: HolderPublicPosition[];
  minUsd: number;
  minPct: number;
}) {
  const latest = input.history.items[0];
  return {
    role: "editorial_comparison_only",
    status: input.history.status,
    latestNoteId: latest?.noteId ?? null,
    // Explicitly ordered; do not collapse YES -> NO -> YES into two rows.
    chronology: [...input.history.items]
      .reverse()
      .map(
        ({
          decisionSnapshot: _snapshot,
          externalResearch: _research,
          ...note
        }) => note,
      ),
    verifiedPositionChanges: latest
      ? holderPublicPositionChanges({
          singleGame: input.singleGame,
          baseline: latest,
          current: input.positions,
          minUsd: input.minUsd,
          minPct: input.minPct,
        })
      : [],
  };
}

export function assessHolderSideChange(input: {
  enabled: boolean;
  singleGame?: boolean;
  side: Side;
  history: HolderContractHistory;
  comparison: HolderPublicationComparison;
  positions: HolderPublicPosition[];
  externalResearch?: unknown;
  externalFactEvidence?: unknown;
  minUsd: number;
  minPct: number;
  now?: Date;
}): {
  allowed: boolean;
  reason: string;
  baselineNoteId: string | null;
  evidence: HolderPublicationChange[];
} {
  const baseline = input.history.items[0];
  const result = {
    baselineNoteId: baseline?.noteId ?? null,
    evidence: [] as HolderPublicationChange[],
  };
  if (!input.enabled)
    return { ...result, allowed: true, reason: "policy_disabled" };
  if (input.history.status !== "ok")
    return {
      ...result,
      allowed: false,
      reason: "publication_history_unavailable",
    };
  if (!baseline || baseline.side === input.side)
    return {
      ...result,
      allowed: true,
      reason: baseline ? "same_side" : "first_publication",
    };
  const comparison = input.comparison;
  if (
    !comparison ||
    comparison.baselineNoteId !== baseline.noteId ||
    comparison.kind !== "opposing" ||
    !comparison.materialChange
  )
    return {
      ...result,
      allowed: false,
      reason: "side_change_comparison_missing",
    };
  const positions = holderPublicPositionChanges({
    singleGame: input.singleGame,
    baseline,
    current: input.positions,
    minUsd: input.minUsd,
    minPct: input.minPct,
    now: input.now,
  });
  const now = input.now ?? new Date();
  const fact = buildHolderResearchExternalFactReason({
    baselineAsOf: baseline.publishedAt,
    changedAt: now.toISOString(),
    externalFactEvidence: input.externalFactEvidence,
    externalResearch: input.externalResearch,
    previousExternalResearch: baseline.externalResearch,
    selectedSide: input.side,
  });
  const changes: HolderPublicationChange[] = [
    ...positions,
    ...(fact
      ? [
          {
            id: `external:${fact.sourceUrl}`,
            kind: "external_fact" as const,
            side: input.side,
            observedAt: fact.eventAt,
            description: fact.fact,
            sourceUrl: fact.sourceUrl,
          },
        ]
      : []),
  ];
  const selected = changes.filter((change) => {
    if (!comparison.evidenceIds.includes(change.id)) return false;
    if (!input.singleGame) return true;
    // Exiting the old team is not a bet on the other team. Nor is a
    // smaller hedge an addition of shares on the new side.
    if (change.kind === "external_fact") {
      const research = record(input.externalResearch);
      return (
        record(research.freshFact).supportsSelectedSide === true &&
        research.verdict !== "supports_opposite_side"
      );
    }
    if (
      change.side !== input.side ||
      change.afterShares == null ||
      change.beforeShares == null ||
      change.afterShares <= change.beforeShares
    )
      return false;
    const sameLeg = (p: HolderPublicPosition) =>
      p.walletId === change.walletId && p.side === change.side;
    const prev = publicSnapshotPositions(baseline.decisionSnapshot).find(
      sameLeg,
    );
    const next = input.positions.find(sameLeg);
    if (
      prev?.positionShares == null ||
      !prev.currentPrice ||
      next?.positionShares == null
    )
      return false;
    const added = next.positionShares - prev.positionShares;
    return (
      added > 0 &&
      added >= prev.positionShares * input.minPct &&
      added * prev.currentPrice >= input.minUsd
    );
  });
  return {
    ...result,
    evidence: selected,
    allowed: selected.length > 0,
    reason: selected.length
      ? "verified_material_change"
      : "side_change_no_verified_change",
  };
}

export function publicHistoryBaselineMatches(
  evaluated: HolderContractHistory,
  current: HolderContractHistory,
): boolean {
  return (
    evaluated.status === "ok" &&
    current.status === "ok" &&
    (evaluated.items[0]?.noteId ?? null) === (current.items[0]?.noteId ?? null)
  );
}

// Structural assertion: the existing update contract can consume extended snapshots.
export type HolderPublicComparisonSnapshot = HolderResearchUpdateSnapshot & {
  publicComparisonPositions?: HolderPublicPosition[];
};
