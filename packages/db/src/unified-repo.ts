import {
  catalogTokenVenue,
  chunkArray,
  normalizePriceValue,
} from "@hunch/shared";
import { Pool, type PoolClient } from "pg";
import {
  buildPolymarketAssetBindings,
  preservePolymarketAssetBindings,
} from "./polymarket-asset-bindings.js";

type Queryable = Pick<Pool, "query">;

type BookTopCacheEntry = {
  bestBid: number | null;
  bestAsk: number | null;
  lastWrittenAtMs: number;
};

type UnifiedBookTopWriteInput = {
  bestAsk: number | null;
  bestBid: number | null;
  tokenId: string;
  touchLatestWhenUnchanged?: boolean;
  ts: Date;
};

export type UnifiedBookTopWriteStats = {
  authoritativeClears: number;
  changedWrites: number;
  latestOnlyTouches: number;
  rejectedCrossedBooks: number;
  skippedOutOfOrderTicks: number;
};

type LatestTopTouchRow = {
  best_ask: number | null;
  best_bid: number | null;
  mid: number | null;
  spread: number | null;
  token_id: string;
  ts: string;
  ts_ms: number;
  venue: string;
};

type LatestTopTouchState = {
  pending: Map<string, LatestTopTouchRow>;
  timer: NodeJS.Timeout | null;
};

export type TerminalTokenPrices = {
  no: number;
  yes: number;
};

export type ResolvedTerminalTokenTop = {
  price: number;
  side: "YES" | "NO";
  tokenId: string;
};

const BOOK_TOP_DEDUPE_EPSILON = 1e-9;
const BOOK_TOP_CACHE_MAX = 200_000;
const BOOK_TOP_CACHE_PRUNE_BATCH = 20_000;
const BOOK_TOP_LATEST_TOUCH_INTERVAL_MS = 60_000;
const BOOK_TOP_HEARTBEAT_MS = (() => {
  const raw = process.env.UNIFIED_BOOK_TOP_HEARTBEAT_MS;
  if (!raw) return 0;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return parsed;
})();
const bookTopWriteCache = new Map<string, BookTopCacheEntry>();
const bookTopWriteInFlight = new Map<string, Promise<void>>();
const latestTopTouchStates = new WeakMap<Pool, LatestTopTouchState>();
const bookTopWriteStats: UnifiedBookTopWriteStats = {
  authoritativeClears: 0,
  changedWrites: 0,
  latestOnlyTouches: 0,
  rejectedCrossedBooks: 0,
  skippedOutOfOrderTicks: 0,
};

function isBookTopValueEqual(a: number | null, b: number | null): boolean {
  if (a == null && b == null) return true;
  if (a == null || b == null) return false;
  return Math.abs(a - b) <= BOOK_TOP_DEDUPE_EPSILON;
}

function setBookTopCache(tokenId: string, entry: BookTopCacheEntry): void {
  const existing = bookTopWriteCache.get(tokenId);
  if (existing && entry.lastWrittenAtMs < existing.lastWrittenAtMs) {
    return;
  }
  if (bookTopWriteCache.has(tokenId)) {
    bookTopWriteCache.delete(tokenId);
  }
  bookTopWriteCache.set(tokenId, entry);

  if (bookTopWriteCache.size <= BOOK_TOP_CACHE_MAX) return;
  for (let i = 0; i < BOOK_TOP_CACHE_PRUNE_BATCH; i += 1) {
    const oldest = bookTopWriteCache.keys().next().value;
    if (!oldest) break;
    bookTopWriteCache.delete(oldest);
  }
}

function shouldSkipBookTopWrite(
  tokenId: string,
  bestBid: number | null,
  bestAsk: number | null,
  tsMs: number,
): boolean {
  const prev = bookTopWriteCache.get(tokenId);
  if (!prev) {
    return false;
  }

  // Drop out-of-order updates so we do not regress the book timestamp per token.
  if (tsMs < prev.lastWrittenAtMs) {
    return true;
  }

  const unchanged =
    isBookTopValueEqual(prev.bestBid, bestBid) &&
    isBookTopValueEqual(prev.bestAsk, bestAsk);
  if (!unchanged) {
    return false;
  }

  if (BOOK_TOP_HEARTBEAT_MS > 0) {
    return tsMs - prev.lastWrittenAtMs < BOOK_TOP_HEARTBEAT_MS;
  }

  return true;
}

function isCrossedBook(
  bestBid: number | null,
  bestAsk: number | null,
): boolean {
  return bestBid != null && bestAsk != null && bestBid > bestAsk;
}

function latestTopTouchState(pool: Pool): LatestTopTouchState {
  const existing = latestTopTouchStates.get(pool);
  if (existing) return existing;
  const state: LatestTopTouchState = { pending: new Map(), timer: null };
  latestTopTouchStates.set(pool, state);
  return state;
}

function scheduleLatestTopTouchFlush(pool: Pool): void {
  const state = latestTopTouchState(pool);
  if (state.timer || state.pending.size === 0) return;
  state.timer = setTimeout(() => {
    state.timer = null;
    void flushUnifiedBookTopLatestTouches(pool).catch((error) => {
      console.warn("[db] latest top touch flush failed", error);
    });
  }, BOOK_TOP_LATEST_TOUCH_INTERVAL_MS);
  state.timer.unref?.();
}

function enqueueLatestTopTouch(pool: Pool, row: LatestTopTouchRow): void {
  const state = latestTopTouchState(pool);
  const existing = state.pending.get(row.token_id);
  if (!existing || row.ts_ms >= existing.ts_ms) {
    state.pending.set(row.token_id, row);
  }
  scheduleLatestTopTouchFlush(pool);
}

function clearPendingLatestTopTouch(pool: Pool, tokenId: string): void {
  latestTopTouchState(pool).pending.delete(tokenId);
}

export async function flushUnifiedBookTopLatestTouches(
  pool: Pool,
  tokenIds?: readonly string[],
): Promise<number> {
  const state = latestTopTouchState(pool);
  const selected = tokenIds ? new Set(tokenIds) : null;
  const rows = Array.from(state.pending.values()).filter(
    (row) => !selected || selected.has(row.token_id),
  );
  if (rows.length === 0) return 0;
  for (const row of rows) state.pending.delete(row.token_id);

  try {
    await pool.query(
      `
        insert into unified_token_top_latest (
          token_id,
          venue,
          ts,
          best_bid,
          best_ask,
          mid,
          spread,
          updated_at
        )
        select token_id, venue, ts, best_bid, best_ask, mid, spread, now()
        from jsonb_to_recordset($1::jsonb) as x(
          token_id text,
          venue text,
          ts timestamptz,
          best_bid numeric,
          best_ask numeric,
          mid numeric,
          spread numeric
        )
        order by token_id collate "C"
        on conflict (token_id) do update
          set venue = excluded.venue,
              ts = excluded.ts,
              best_bid = excluded.best_bid,
              best_ask = excluded.best_ask,
              mid = excluded.mid,
              spread = excluded.spread,
              updated_at = now()
        where excluded.ts >= unified_token_top_latest.ts
      `,
      [JSON.stringify(rows)],
    );
    for (const row of rows) {
      const current = bookTopWriteCache.get(row.token_id);
      if (!current || row.ts_ms >= current.lastWrittenAtMs) {
        setBookTopCache(row.token_id, {
          bestBid: row.best_bid,
          bestAsk: row.best_ask,
          lastWrittenAtMs: row.ts_ms,
        });
      }
    }
    bookTopWriteStats.latestOnlyTouches += rows.length;
    return rows.length;
  } catch (error) {
    for (const row of rows) {
      const pending = state.pending.get(row.token_id);
      if (!pending || row.ts_ms > pending.ts_ms) {
        state.pending.set(row.token_id, row);
      }
    }
    throw error;
  } finally {
    scheduleLatestTopTouchFlush(pool);
  }
}

export function getUnifiedBookTopWriteStats(): UnifiedBookTopWriteStats {
  return { ...bookTopWriteStats };
}

export function resetUnifiedBookTopWriteStateForTests(pool?: Pool): void {
  bookTopWriteCache.clear();
  bookTopWriteInFlight.clear();
  for (const key of Object.keys(bookTopWriteStats) as Array<
    keyof UnifiedBookTopWriteStats
  >) {
    bookTopWriteStats[key] = 0;
  }
  if (!pool) return;
  const state = latestTopTouchStates.get(pool);
  if (!state) return;
  if (state.timer) clearTimeout(state.timer);
  state.timer = null;
  state.pending.clear();
}

function normalizeResolvedOutcome(
  value: string | null | undefined,
): "YES" | "NO" | null {
  const normalized = value?.trim().toUpperCase();
  if (normalized === "YES") return "YES";
  if (normalized === "NO") return "NO";
  return null;
}

function normalizeResolvedOutcomePct(value: unknown): number | null {
  if (value == null) return null;
  const numeric =
    typeof value === "string" && value.trim() !== ""
      ? Number(value)
      : typeof value === "number"
        ? value
        : NaN;
  if (!Number.isFinite(numeric)) return null;
  const probability = Math.abs(numeric) <= 1 ? numeric : numeric / 10_000;
  return Math.max(0, Math.min(1, probability));
}

export function resolveTerminalTokenPrices(input: {
  resolvedOutcome?: string | null;
  resolvedOutcomePct?: number | string | null;
}): TerminalTokenPrices | null {
  const resolvedOutcome = normalizeResolvedOutcome(input.resolvedOutcome);
  if (resolvedOutcome === "YES") return { yes: 1, no: 0 };
  if (resolvedOutcome === "NO") return { yes: 0, no: 1 };

  const yes = normalizeResolvedOutcomePct(input.resolvedOutcomePct);
  if (yes == null) return null;
  return { yes, no: Math.max(0, Math.min(1, 1 - yes)) };
}

function terminalTopRows(input: {
  noTokenId?: string | null;
  prices: TerminalTokenPrices;
  yesTokenId?: string | null;
}): ResolvedTerminalTokenTop[] {
  const rows: ResolvedTerminalTokenTop[] = [];
  const yesTokenId = input.yesTokenId?.trim();
  if (yesTokenId) {
    rows.push({ tokenId: yesTokenId, side: "YES", price: input.prices.yes });
  }
  const noTokenId = input.noTokenId?.trim();
  if (noTokenId) {
    rows.push({ tokenId: noTokenId, side: "NO", price: input.prices.no });
  }
  return rows;
}

// Types for unified tables
export interface UnifiedEventRow {
  id: string; // venue:venue_event_id
  venue: string;
  venue_event_id: string;
  title: string;
  description?: string;
  category?: string;
  status: "ACTIVE" | "CLOSED" | "SETTLED" | "ARCHIVED";
  series_key?: string;
  series_title?: string;
  duration_minutes?: number;
  start_date?: Date;
  end_date?: Date;
  volume_total?: number;
  volume_24h?: number;
  open_interest?: number;
  liquidity?: number;
  metadata?: unknown;
  slug?: string;
  image?: string;
  icon?: string;
  created_at?: Date;
  updated_at?: Date;
}

export type ChangeReasonTelemetry = {
  // Mutually exclusive reasons. Counts sum to the deduped input row count.
  primary: Record<string, number>;
};

function emptyChangeReasonTelemetry(): ChangeReasonTelemetry {
  return { primary: {} };
}

function incrementChangeReason(
  target: Record<string, number>,
  reason: string,
  amount = 1,
): void {
  target[reason] = (target[reason] ?? 0) + amount;
}

function mergeChangeReasonCounts(
  target: Record<string, number>,
  source: unknown,
): void {
  if (!source || typeof source !== "object" || Array.isArray(source)) return;
  for (const [reason, rawCount] of Object.entries(source)) {
    const count = Number(rawCount);
    if (!Number.isFinite(count) || count <= 0) continue;
    incrementChangeReason(target, reason, count);
  }
}

export type UpsertUnifiedMarketsResult = {
  inputRows: number;
  dedupedRows: number;
  changedRows: number;
  skippedRows: number;
  batches: number;
  upsertedRows: number;
  tokenSyncMarketCount: number;
  changeReasons?: ChangeReasonTelemetry;
  timings?: {
    filterChangedMs: number;
    loadTokenSourcesMs: number;
    updateMs: number;
    insertMs: number;
    upsertMs: number;
    tokenSyncMs: number;
    totalMs: number;
  };
};

export type UpsertUnifiedEventsResult = {
  inputRows: number;
  dedupedRows: number;
  changedRows: number;
  skippedRows: number;
  batches: number;
  upsertedRows: number;
  changeReasons: ChangeReasonTelemetry;
};

export type UpsertUnifiedTokensResult = {
  inputRows: number;
  dedupedRows: number;
  changedRows: number;
  skippedRows: number;
  batches: number;
  upsertedRows: number;
};

function dedupeById<T extends { id: string }>(items: readonly T[]): T[] {
  const map = new Map<string, T>();
  for (const item of items) map.set(item.id, item);
  return Array.from(map.values());
}

function compareText(
  a: string | null | undefined,
  b: string | null | undefined,
): number {
  return (a ?? "").localeCompare(b ?? "");
}

function sortUnifiedMarketRows(rows: UnifiedMarketRow[]): UnifiedMarketRow[] {
  return [...rows].sort((a, b) => {
    const venue = compareText(a.venue, b.venue);
    if (venue !== 0) return venue;
    const venueMarketId = compareText(a.venue_market_id, b.venue_market_id);
    if (venueMarketId !== 0) return venueMarketId;
    return compareText(a.id, b.id);
  });
}

function getPgErrorCode(error: unknown): string | null {
  if (!error || typeof error !== "object") return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

function isTransientPgWriteConflict(error: unknown): boolean {
  const code = getPgErrorCode(error);
  return code === "40P01" || code === "40001";
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function runWithPgWriteConflictRetry(
  label: string,
  batchSize: number,
  fn: () => Promise<void>,
): Promise<void> {
  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await fn();
      return;
    } catch (error) {
      if (!isTransientPgWriteConflict(error) || attempt >= maxAttempts) {
        throw error;
      }
      const delayMs = 50 * attempt + Math.floor(Math.random() * 75);
      console.warn(`[db] ${label} retry after transient write conflict`, {
        attempt,
        maxAttempts,
        batchSize,
        delayMs,
        code: getPgErrorCode(error),
      });
      await sleep(delayMs);
    }
  }
}

function mergedMarketStatusSql(incomingAlias: string): string {
  const incomingTerminalTime = `coalesce(${incomingAlias}.close_time, ${incomingAlias}.expiration_time)`;
  return `
    CASE
      WHEN unified_markets.venue = 'kalshi'
        AND unified_markets.status in ('CLOSED','SETTLED','ARCHIVED')
        AND ${incomingAlias}.status = 'ACTIVE'
        AND NOT (
          unified_markets.status = 'CLOSED'
          AND unified_markets.resolved_outcome is null
          AND unified_markets.resolved_outcome_pct is null
          AND ${incomingTerminalTime} > now()
        )
      THEN unified_markets.status
      ELSE ${incomingAlias}.status
    END
  `;
}

function indexerMarketMetadataSql(incomingMetadataSql: string): string {
  return `
    CASE
      WHEN ${incomingMetadataSql} IS NULL THEN NULL
      ELSE ${incomingMetadataSql} - 'hunch'
    END
  `;
}

function mergedMarketMetadataSql(incomingAlias: string): string {
  return `
    CASE
      WHEN ${incomingAlias}.metadata IS NULL
        AND NOT (coalesce(unified_markets.metadata, '{}'::jsonb) ? 'hunch')
      THEN NULL
      ELSE
        coalesce(${indexerMarketMetadataSql(`${incomingAlias}.metadata`)}, '{}'::jsonb)
        || CASE
          WHEN coalesce(unified_markets.metadata, '{}'::jsonb) ? 'hunch'
          THEN jsonb_build_object('hunch', unified_markets.metadata->'hunch')
          ELSE '{}'::jsonb
        END
    END
  `;
}

export interface UnifiedMarketRow {
  id: string; // venue:venue_market_id
  venue: string;
  venue_market_id: string;
  event_id: string; // References unified_events.id
  title: string;
  description?: string;
  category?: string;
  status: "ACTIVE" | "CLOSED" | "SETTLED" | "ARCHIVED";
  market_type: string;
  duration_minutes?: number;
  open_time?: Date;
  close_time?: Date;
  expiration_time?: Date;
  best_bid?: number;
  best_ask?: number;
  last_price?: number;
  volume_total?: number;
  volume_24h?: number;
  open_interest?: number;
  liquidity?: number;
  metadata?: unknown;
  outcomes?: string; // JSON string
  token_yes?: string; // Token ID for YES outcome (used by Limitless, Kalshi)
  token_no?: string; // Token ID for NO outcome (used by Limitless, Kalshi)
  clob_token_ids?: string; // JSON array of token IDs (used by Polymarket)
  condition_id?: string; // Condition ID for CLOB and resolution ties
  market_ledger?: string; // DFlow market ledger (Solana)
  settlement_mint?: string; // DFlow settlement mint (Solana USDC)
  is_initialized?: boolean; // DFlow account initialization state
  redemption_status?: string; // DFlow redemption status (optional enum)
  resolved_outcome?: string; // Resolved outcome (YES/NO) when available
  resolved_outcome_pct?: number; // Resolved YES payout in bps for scalar outcomes
  slug?: string;
  image?: string;
  icon?: string;
  created_at?: Date;
  updated_at?: Date;
}

function shouldPreserveLimitlessAmmPrices(row: UnifiedMarketRow): boolean {
  if (row.venue !== "limitless") return false;
  const metadata = row.metadata;
  return (
    metadata !== null &&
    typeof metadata === "object" &&
    !Array.isArray(metadata) &&
    (metadata as { tradeType?: unknown }).tradeType === "amm"
  );
}

// Repository functions for unified tables
export async function upsertUnifiedEvent(
  pool: Pool,
  eventRow: UnifiedEventRow,
): Promise<string> {
  const query = `
    INSERT INTO unified_events (
      id, venue, venue_event_id, title, description, category, status,
      series_key, series_title, duration_minutes, start_date, end_date, volume_total, volume_24h, open_interest,
      liquidity, metadata, slug, image, icon, created_at, updated_at
    ) VALUES (
      $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22
    )
    ON CONFLICT (venue, venue_event_id) 
    DO UPDATE SET
      title = EXCLUDED.title,
      description = EXCLUDED.description,
      category = EXCLUDED.category,
      status = EXCLUDED.status,
      series_key = EXCLUDED.series_key,
      series_title = EXCLUDED.series_title,
      duration_minutes = EXCLUDED.duration_minutes,
      start_date = EXCLUDED.start_date,
      end_date = EXCLUDED.end_date,
      volume_total = EXCLUDED.volume_total,
      volume_24h = EXCLUDED.volume_24h,
      open_interest = EXCLUDED.open_interest,
      liquidity = EXCLUDED.liquidity,
      metadata = EXCLUDED.metadata,
      slug = EXCLUDED.slug,
      image = EXCLUDED.image,
      icon = EXCLUDED.icon,
      created_at = EXCLUDED.created_at,
      updated_at = EXCLUDED.updated_at,
      updated_at_db = now()
    RETURNING id
  `;

  const values = [
    eventRow.id,
    eventRow.venue,
    eventRow.venue_event_id,
    eventRow.title,
    eventRow.description,
    eventRow.category,
    eventRow.status,
    eventRow.series_key,
    eventRow.series_title,
    eventRow.duration_minutes,
    eventRow.start_date,
    eventRow.end_date,
    eventRow.volume_total,
    eventRow.volume_24h,
    eventRow.open_interest,
    eventRow.liquidity,
    eventRow.metadata,
    eventRow.slug,
    eventRow.image,
    eventRow.icon,
    eventRow.created_at,
    eventRow.updated_at,
  ];

  const result = await pool.query(query, values);
  return result.rows[0].id;
}

export async function upsertUnifiedEvents(
  pool: Queryable,
  eventRows: UnifiedEventRow[],
): Promise<UpsertUnifiedEventsResult> {
  if (eventRows.length === 0) {
    return {
      inputRows: 0,
      dedupedRows: 0,
      changedRows: 0,
      skippedRows: 0,
      batches: 0,
      upsertedRows: 0,
      changeReasons: emptyChangeReasonTelemetry(),
    };
  }

  const rows = dedupeById(eventRows);

  const query = `
    with input as (
      select *
      from jsonb_to_recordset($1::jsonb) as x(
        id text,
        venue text,
        venue_event_id text,
        title text,
        description text,
        category text,
        status unified_status,
        series_key text,
        series_title text,
        duration_minutes integer,
        start_date timestamptz,
        end_date timestamptz,
        volume_total numeric,
        volume_24h numeric,
        open_interest numeric,
        liquidity numeric,
        metadata jsonb,
        slug text,
        image text,
        icon text,
        created_at timestamptz,
        updated_at timestamptz
      )
    ),
    classified as (
      select
        input.*,
        existing.id is null as inserted,
        (existing.status, existing.start_date, existing.end_date)
          is distinct from
        (input.status, input.start_date, input.end_date)
          as lifecycle_changed,
        (existing.title, existing.description, existing.category,
         existing.slug, existing.image, existing.icon)
          is distinct from
        (input.title, input.description, input.category,
         input.slug, input.image, input.icon)
          as presentation_changed,
        (existing.series_key, existing.series_title, existing.duration_minutes)
          is distinct from
        (input.series_key, input.series_title, input.duration_minutes)
          as series_changed,
        (existing.volume_total, existing.volume_24h, existing.open_interest,
         existing.liquidity)
          is distinct from
        (input.volume_total, input.volume_24h, input.open_interest,
         input.liquidity)
          as metrics_changed,
        existing.metadata is distinct from input.metadata as metadata_changed,
        existing.created_at is distinct from input.created_at as provenance_changed,
        existing.updated_at is distinct from input.updated_at
          as source_timestamp_changed
      from input
      left join unified_events existing
        on existing.venue = input.venue
       and existing.venue_event_id = input.venue_event_id
    ),
    reasoned as (
      select
        classified.*,
        inserted
          or lifecycle_changed
          or presentation_changed
          or series_changed
          or metrics_changed
          or metadata_changed
          or provenance_changed
          as is_changed,
        case
          when inserted then 'inserted'
          when lifecycle_changed then 'lifecycle'
          when presentation_changed then 'presentation'
          when series_changed then 'series'
          when metrics_changed then 'metrics'
          when metadata_changed then 'metadata'
          when provenance_changed then 'provenance'
          when source_timestamp_changed then 'source_timestamp_only'
          else 'unchanged'
        end as primary_reason
      from classified
    ),
    changed as (
      select *
      from reasoned
      where is_changed
    ),
    upserted as (
      insert into unified_events (
        id, venue, venue_event_id, title, description, category, status,
        series_key, series_title, duration_minutes, start_date, end_date, volume_total, volume_24h, open_interest,
        liquidity, metadata, slug, image, icon, created_at, updated_at
      )
      select
        id, venue, venue_event_id, title, description, category, status,
        series_key, series_title, duration_minutes, start_date, end_date, volume_total, volume_24h, open_interest,
        liquidity, metadata, slug, image, icon, created_at, updated_at
      from changed
      on conflict (venue, venue_event_id)
      do update set
        title = excluded.title,
        description = excluded.description,
        category = excluded.category,
        status = excluded.status,
        series_key = excluded.series_key,
        series_title = excluded.series_title,
        duration_minutes = excluded.duration_minutes,
        start_date = excluded.start_date,
        end_date = excluded.end_date,
        volume_total = excluded.volume_total,
        volume_24h = excluded.volume_24h,
        open_interest = excluded.open_interest,
        liquidity = excluded.liquidity,
        metadata = excluded.metadata,
        slug = excluded.slug,
        image = excluded.image,
        icon = excluded.icon,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at,
        updated_at_db = now()
      returning 1
    )
    select
      (select count(*) from input)::int as input_count,
      (select count(*) from changed)::int as changed_count,
      (select count(*) from upserted)::int as upserted_count,
      (
        select jsonb_object_agg(primary_reason, reason_count)
        from (
          select primary_reason, count(*)::int as reason_count
          from reasoned
          group by primary_reason
        ) primary_counts
      ) as primary_reasons
  `;

  const batches = chunkArray(rows, 1000);
  let changedRows = 0;
  let upsertedRows = 0;
  const changeReasons = emptyChangeReasonTelemetry();
  for (const batch of batches) {
    const result = await pool.query<{
      input_count: number;
      changed_count: number;
      upserted_count: number;
      primary_reasons: unknown;
    }>(query, [JSON.stringify(batch)]);
    const row = result.rows[0];
    changedRows += row?.changed_count ?? batch.length;
    upsertedRows += row?.upserted_count ?? 0;
    mergeChangeReasonCounts(
      changeReasons.primary,
      row?.primary_reasons ?? null,
    );
  }

  return {
    inputRows: eventRows.length,
    dedupedRows: rows.length,
    changedRows,
    skippedRows: rows.length - changedRows,
    batches: batches.length,
    upsertedRows,
    changeReasons,
  };
}

export async function upsertUnifiedMarket(
  pool: Pool,
  marketRow: UnifiedMarketRow,
): Promise<string> {
  const existingTokenSources = await loadUnifiedMarketTokenSources(pool, [
    marketRow.id,
  ]);
  const existingTokenSource = existingTokenSources.get(marketRow.id);
  await preservePolymarketAssetBindings(pool, [
    ...(existingTokenSource ? [existingTokenSource] : []),
    marketRow,
  ]);
  const query = `
    INSERT INTO unified_markets (
      id, venue, venue_market_id, event_id, title, description, category, status,
      market_type, duration_minutes, open_time, close_time, expiration_time, best_bid, best_ask,
      last_price, volume_total, volume_24h, open_interest, liquidity, metadata, outcomes,
      token_yes, token_no, clob_token_ids, condition_id, market_ledger,
      settlement_mint, is_initialized, redemption_status, resolved_outcome,
      resolved_outcome_pct, slug, image, icon, created_at, updated_at
    ) VALUES (
      $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, ${indexerMarketMetadataSql("$21::jsonb")}, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32, $33, $34, $35, $36, $37
    )
    ON CONFLICT (venue, venue_market_id) 
    DO UPDATE SET
      event_id = EXCLUDED.event_id,
      title = EXCLUDED.title,
      description = EXCLUDED.description,
      category = EXCLUDED.category,
      status = ${mergedMarketStatusSql("EXCLUDED")},
      market_type = EXCLUDED.market_type,
      duration_minutes = EXCLUDED.duration_minutes,
      open_time = EXCLUDED.open_time,
      close_time = EXCLUDED.close_time,
      expiration_time = EXCLUDED.expiration_time,
      best_bid = CASE
        WHEN unified_markets.venue = 'limitless'
          AND coalesce(EXCLUDED.metadata->>'tradeType', '') = 'amm'
          AND EXCLUDED.best_bid IS NULL
        THEN unified_markets.best_bid
        ELSE EXCLUDED.best_bid
      END,
      best_ask = CASE
        WHEN unified_markets.venue = 'limitless'
          AND coalesce(EXCLUDED.metadata->>'tradeType', '') = 'amm'
          AND EXCLUDED.best_ask IS NULL
        THEN unified_markets.best_ask
        ELSE EXCLUDED.best_ask
      END,
      last_price = CASE
        WHEN unified_markets.venue = 'limitless'
          AND coalesce(EXCLUDED.metadata->>'tradeType', '') = 'amm'
          AND EXCLUDED.last_price IS NULL
        THEN unified_markets.last_price
        ELSE EXCLUDED.last_price
      END,
      volume_total = EXCLUDED.volume_total,
      volume_24h = EXCLUDED.volume_24h,
      open_interest = EXCLUDED.open_interest,
      liquidity = EXCLUDED.liquidity,
      metadata = ${mergedMarketMetadataSql("EXCLUDED")},
      outcomes = EXCLUDED.outcomes,
      token_yes = CASE
        WHEN unified_markets.venue = 'kalshi'
          AND unified_markets.token_yes like 'sol:%'
          AND EXCLUDED.token_yes like 'kalshi:%'
        THEN unified_markets.token_yes
        ELSE EXCLUDED.token_yes
      END,
      token_no = CASE
        WHEN unified_markets.venue = 'kalshi'
          AND unified_markets.token_no like 'sol:%'
          AND EXCLUDED.token_no like 'kalshi:%'
        THEN unified_markets.token_no
        ELSE EXCLUDED.token_no
      END,
      clob_token_ids = EXCLUDED.clob_token_ids,
      condition_id = EXCLUDED.condition_id,
      market_ledger = COALESCE(EXCLUDED.market_ledger, unified_markets.market_ledger),
      settlement_mint = COALESCE(EXCLUDED.settlement_mint, unified_markets.settlement_mint),
      is_initialized = COALESCE(EXCLUDED.is_initialized, unified_markets.is_initialized),
      redemption_status = COALESCE(EXCLUDED.redemption_status, unified_markets.redemption_status),
      resolved_outcome = COALESCE(EXCLUDED.resolved_outcome, unified_markets.resolved_outcome),
      resolved_outcome_pct = COALESCE(EXCLUDED.resolved_outcome_pct, unified_markets.resolved_outcome_pct),
      slug = EXCLUDED.slug,
      image = EXCLUDED.image,
      icon = EXCLUDED.icon,
      created_at = EXCLUDED.created_at,
      updated_at = EXCLUDED.updated_at,
      updated_at_db = now()
    RETURNING id
  `;

  const values = [
    marketRow.id,
    marketRow.venue,
    marketRow.venue_market_id,
    marketRow.event_id,
    marketRow.title,
    marketRow.description,
    marketRow.category,
    marketRow.status,
    marketRow.market_type,
    marketRow.duration_minutes,
    marketRow.open_time,
    marketRow.close_time,
    marketRow.expiration_time,
    marketRow.best_bid,
    marketRow.best_ask,
    marketRow.last_price,
    marketRow.volume_total,
    marketRow.volume_24h,
    marketRow.open_interest,
    marketRow.liquidity,
    marketRow.metadata,
    marketRow.outcomes,
    marketRow.token_yes,
    marketRow.token_no,
    marketRow.clob_token_ids,
    marketRow.condition_id,
    marketRow.market_ledger,
    marketRow.settlement_mint,
    marketRow.is_initialized,
    marketRow.redemption_status,
    marketRow.resolved_outcome,
    marketRow.resolved_outcome_pct,
    marketRow.slug,
    marketRow.image,
    marketRow.icon,
    marketRow.created_at,
    marketRow.updated_at,
  ];

  const result = await pool.query(query, values);
  const id = result.rows[0].id as string;
  await syncChangedOrStaleMarketTokens(
    pool,
    [marketRow],
    shouldSyncUnifiedMarketTokens(marketRow, existingTokenSource) ? [id] : [],
  );
  return id;
}

export async function upsertUnifiedMarkets(
  pool: Pool | PoolClient,
  marketRows: UnifiedMarketRow[],
  options: { batchSize?: number; filterUnchanged?: boolean } = {},
): Promise<UpsertUnifiedMarketsResult> {
  const startedAt = Date.now();
  const timings = {
    filterChangedMs: 0,
    loadTokenSourcesMs: 0,
    updateMs: 0,
    insertMs: 0,
    upsertMs: 0,
    tokenSyncMs: 0,
    totalMs: 0,
  };

  if (marketRows.length === 0) {
    return {
      inputRows: 0,
      dedupedRows: 0,
      changedRows: 0,
      skippedRows: 0,
      batches: 0,
      upsertedRows: 0,
      tokenSyncMarketCount: 0,
      changeReasons: options.filterUnchanged
        ? emptyChangeReasonTelemetry()
        : undefined,
      timings,
    };
  }

  const rows = sortUnifiedMarketRows(dedupeById(marketRows));

  const insertQuery = `
    with input as (
      select *
      from jsonb_to_recordset($1::jsonb) as x(
        id text,
        venue text,
        venue_market_id text,
        event_id text,
        title text,
        description text,
        category text,
        status unified_status,
        market_type text,
        duration_minutes integer,
        open_time timestamptz,
        close_time timestamptz,
        expiration_time timestamptz,
        best_bid numeric,
        best_ask numeric,
        last_price numeric,
        volume_total numeric,
        volume_24h numeric,
        open_interest numeric,
        liquidity numeric,
        metadata jsonb,
        outcomes text,
        token_yes text,
        token_no text,
        clob_token_ids text,
        condition_id text,
        market_ledger text,
        settlement_mint text,
        is_initialized boolean,
        redemption_status text,
        resolved_outcome text,
        resolved_outcome_pct numeric,
        slug text,
        image text,
        icon text,
        created_at timestamptz,
        updated_at timestamptz
      )
    )
    insert into unified_markets (
      id, venue, venue_market_id, event_id, title, description, category, status,
      market_type, duration_minutes, open_time, close_time, expiration_time, best_bid, best_ask,
      last_price, volume_total, volume_24h, open_interest, liquidity, metadata, outcomes,
      token_yes, token_no, clob_token_ids, condition_id, market_ledger,
      settlement_mint, is_initialized, redemption_status, resolved_outcome,
      resolved_outcome_pct, slug, image, icon, created_at, updated_at
    )
    select
      id, venue, venue_market_id, event_id, title, description, category, status,
      market_type, duration_minutes, open_time, close_time, expiration_time, best_bid, best_ask,
      last_price, volume_total, volume_24h, open_interest, liquidity, ${indexerMarketMetadataSql("metadata")}, outcomes,
      token_yes, token_no, clob_token_ids, condition_id, market_ledger,
      settlement_mint, is_initialized, redemption_status, resolved_outcome,
      resolved_outcome_pct, slug, image, icon, created_at, updated_at
    from input
    order by venue, venue_market_id, id
    on conflict (venue, venue_market_id)
    do update set
      event_id = excluded.event_id,
      title = excluded.title,
      description = excluded.description,
      category = excluded.category,
      status = ${mergedMarketStatusSql("excluded")},
      market_type = excluded.market_type,
      duration_minutes = excluded.duration_minutes,
      open_time = excluded.open_time,
      close_time = excluded.close_time,
      expiration_time = excluded.expiration_time,
      best_bid = CASE
        WHEN unified_markets.venue = 'limitless'
          AND coalesce(excluded.metadata->>'tradeType', '') = 'amm'
          AND excluded.best_bid IS NULL
        THEN unified_markets.best_bid
        ELSE excluded.best_bid
      END,
      best_ask = CASE
        WHEN unified_markets.venue = 'limitless'
          AND coalesce(excluded.metadata->>'tradeType', '') = 'amm'
          AND excluded.best_ask IS NULL
        THEN unified_markets.best_ask
        ELSE excluded.best_ask
      END,
      last_price = CASE
        WHEN unified_markets.venue = 'limitless'
          AND coalesce(excluded.metadata->>'tradeType', '') = 'amm'
          AND excluded.last_price IS NULL
        THEN unified_markets.last_price
        ELSE excluded.last_price
      END,
      volume_total = excluded.volume_total,
      volume_24h = excluded.volume_24h,
      open_interest = excluded.open_interest,
      liquidity = excluded.liquidity,
      metadata = ${mergedMarketMetadataSql("excluded")},
      outcomes = excluded.outcomes,
      token_yes = CASE
        WHEN unified_markets.venue = 'kalshi'
          AND unified_markets.token_yes like 'sol:%'
          AND excluded.token_yes like 'kalshi:%'
        THEN unified_markets.token_yes
        ELSE excluded.token_yes
      END,
      token_no = CASE
        WHEN unified_markets.venue = 'kalshi'
          AND unified_markets.token_no like 'sol:%'
          AND excluded.token_no like 'kalshi:%'
        THEN unified_markets.token_no
        ELSE excluded.token_no
      END,
      clob_token_ids = excluded.clob_token_ids,
      condition_id = excluded.condition_id,
      market_ledger = COALESCE(excluded.market_ledger, unified_markets.market_ledger),
      settlement_mint = COALESCE(excluded.settlement_mint, unified_markets.settlement_mint),
      is_initialized = COALESCE(excluded.is_initialized, unified_markets.is_initialized),
      redemption_status = COALESCE(excluded.redemption_status, unified_markets.redemption_status),
      resolved_outcome = COALESCE(excluded.resolved_outcome, unified_markets.resolved_outcome),
      resolved_outcome_pct = COALESCE(excluded.resolved_outcome_pct, unified_markets.resolved_outcome_pct),
      slug = excluded.slug,
      image = excluded.image,
      icon = excluded.icon,
      created_at = excluded.created_at,
      updated_at = excluded.updated_at,
      updated_at_db = now()
    where
      (unified_markets.event_id, unified_markets.title, unified_markets.description,
       unified_markets.category, unified_markets.status, unified_markets.market_type,
       unified_markets.duration_minutes,
       unified_markets.open_time, unified_markets.close_time, unified_markets.expiration_time,
       unified_markets.best_bid, unified_markets.best_ask, unified_markets.last_price,
       unified_markets.volume_total, unified_markets.volume_24h, unified_markets.open_interest,
       unified_markets.liquidity, unified_markets.metadata, unified_markets.outcomes, unified_markets.token_yes,
       unified_markets.token_no, unified_markets.clob_token_ids, unified_markets.condition_id,
       unified_markets.market_ledger, unified_markets.settlement_mint,
       unified_markets.is_initialized, unified_markets.redemption_status,
       unified_markets.resolved_outcome, unified_markets.resolved_outcome_pct,
       unified_markets.slug, unified_markets.image, unified_markets.icon,
       unified_markets.created_at, unified_markets.updated_at)
      is distinct from
      (excluded.event_id, excluded.title, excluded.description,
       excluded.category, ${mergedMarketStatusSql("excluded")}, excluded.market_type,
       excluded.duration_minutes,
       excluded.open_time, excluded.close_time, excluded.expiration_time,
       excluded.best_bid, excluded.best_ask, excluded.last_price,
       excluded.volume_total, excluded.volume_24h, excluded.open_interest,
       excluded.liquidity, ${mergedMarketMetadataSql("excluded")}, excluded.outcomes, excluded.token_yes,
       excluded.token_no, excluded.clob_token_ids, excluded.condition_id,
       excluded.market_ledger, excluded.settlement_mint,
       excluded.is_initialized, excluded.redemption_status,
       excluded.resolved_outcome, excluded.resolved_outcome_pct,
       excluded.slug, excluded.image, excluded.icon,
       excluded.created_at, excluded.updated_at)
  `;

  const updateQuery = `
    with input as (
      select *
      from jsonb_to_recordset($1::jsonb) as x(
        id text,
        venue text,
        venue_market_id text,
        event_id text,
        title text,
        description text,
        category text,
        status unified_status,
        market_type text,
        duration_minutes integer,
        open_time timestamptz,
        close_time timestamptz,
        expiration_time timestamptz,
        best_bid numeric,
        best_ask numeric,
        last_price numeric,
        volume_total numeric,
        volume_24h numeric,
        open_interest numeric,
        liquidity numeric,
        metadata jsonb,
        outcomes text,
        token_yes text,
        token_no text,
        clob_token_ids text,
        condition_id text,
        market_ledger text,
        settlement_mint text,
        is_initialized boolean,
        redemption_status text,
        resolved_outcome text,
        resolved_outcome_pct numeric,
        slug text,
        image text,
        icon text,
        created_at timestamptz,
        updated_at timestamptz
      )
    )
    update unified_markets
    set
      event_id = input.event_id,
      title = input.title,
      description = input.description,
      category = input.category,
      status = ${mergedMarketStatusSql("input")},
      market_type = input.market_type,
      duration_minutes = input.duration_minutes,
      open_time = input.open_time,
      close_time = input.close_time,
      expiration_time = input.expiration_time,
      best_bid = CASE
        WHEN unified_markets.venue = 'limitless'
          AND coalesce(input.metadata->>'tradeType', '') = 'amm'
          AND input.best_bid IS NULL
        THEN unified_markets.best_bid
        ELSE input.best_bid
      END,
      best_ask = CASE
        WHEN unified_markets.venue = 'limitless'
          AND coalesce(input.metadata->>'tradeType', '') = 'amm'
          AND input.best_ask IS NULL
        THEN unified_markets.best_ask
        ELSE input.best_ask
      END,
      last_price = CASE
        WHEN unified_markets.venue = 'limitless'
          AND coalesce(input.metadata->>'tradeType', '') = 'amm'
          AND input.last_price IS NULL
        THEN unified_markets.last_price
        ELSE input.last_price
      END,
      volume_total = input.volume_total,
      volume_24h = input.volume_24h,
      open_interest = input.open_interest,
      liquidity = input.liquidity,
      metadata = ${mergedMarketMetadataSql("input")},
      outcomes = input.outcomes,
      token_yes = CASE
        WHEN unified_markets.venue = 'kalshi'
          AND unified_markets.token_yes like 'sol:%'
          AND input.token_yes like 'kalshi:%'
        THEN unified_markets.token_yes
        ELSE input.token_yes
      END,
      token_no = CASE
        WHEN unified_markets.venue = 'kalshi'
          AND unified_markets.token_no like 'sol:%'
          AND input.token_no like 'kalshi:%'
        THEN unified_markets.token_no
        ELSE input.token_no
      END,
      clob_token_ids = input.clob_token_ids,
      condition_id = input.condition_id,
      market_ledger = COALESCE(input.market_ledger, unified_markets.market_ledger),
      settlement_mint = COALESCE(input.settlement_mint, unified_markets.settlement_mint),
      is_initialized = COALESCE(input.is_initialized, unified_markets.is_initialized),
      redemption_status = COALESCE(input.redemption_status, unified_markets.redemption_status),
      resolved_outcome = COALESCE(input.resolved_outcome, unified_markets.resolved_outcome),
      resolved_outcome_pct = COALESCE(input.resolved_outcome_pct, unified_markets.resolved_outcome_pct),
      slug = input.slug,
      image = input.image,
      icon = input.icon,
      created_at = input.created_at,
      updated_at = input.updated_at,
      updated_at_db = now()
    from input
    where unified_markets.venue = input.venue
      and unified_markets.venue_market_id = input.venue_market_id
  `;

  const metricsUpdateQuery = `
    with input as (
      select *
      from jsonb_to_recordset($1::jsonb) as x(
        venue text,
        venue_market_id text,
        best_bid numeric,
        best_ask numeric,
        last_price numeric,
        volume_total numeric,
        volume_24h numeric,
        open_interest numeric,
        liquidity numeric,
        updated_at timestamptz,
        preserve_null_amm_prices boolean
      )
    )
    update unified_markets
    set
      best_bid = case
        when input.preserve_null_amm_prices and input.best_bid is null
        then unified_markets.best_bid
        else input.best_bid
      end,
      best_ask = case
        when input.preserve_null_amm_prices and input.best_ask is null
        then unified_markets.best_ask
        else input.best_ask
      end,
      last_price = case
        when input.preserve_null_amm_prices and input.last_price is null
        then unified_markets.last_price
        else input.last_price
      end,
      volume_total = input.volume_total,
      volume_24h = input.volume_24h,
      open_interest = input.open_interest,
      liquidity = input.liquidity,
      updated_at = input.updated_at,
      updated_at_db = now()
    from input
    where unified_markets.venue = input.venue
      and unified_markets.venue_market_id = input.venue_market_id
  `;

  const batchSize = Math.max(1, Math.trunc(options.batchSize ?? 500));
  const batches = chunkArray(rows, batchSize);
  let changedRows = 0;
  let skippedRows = 0;
  let upsertedRows = 0;
  let tokenSyncMarketCount = 0;
  const changeReasons = options.filterUnchanged
    ? emptyChangeReasonTelemetry()
    : undefined;

  for (const batch of batches) {
    const filterStartedAt = Date.now();
    const changedBatchResult = options.filterUnchanged
      ? await filterChangedUnifiedMarketRows(pool, batch)
      : {
          changedRows: batch,
          existingMetricsOnlyRows: [],
          existingWideRows: [],
          newRows: batch,
          changeReasons: undefined,
        };
    timings.filterChangedMs += Date.now() - filterStartedAt;
    const changedBatch = changedBatchResult.changedRows;
    changedRows += changedBatch.length;
    skippedRows += batch.length - changedBatch.length;
    if (changeReasons && changedBatchResult.changeReasons) {
      mergeChangeReasonCounts(
        changeReasons.primary,
        changedBatchResult.changeReasons.primary,
      );
    }
    let changedMarketIds: string[] = [];
    if (changedBatch.length > 0) {
      const loadTokenSourcesStartedAt = Date.now();
      const existingTokenSources = await loadUnifiedMarketTokenSources(
        pool,
        changedBatch.map((row: UnifiedMarketRow) => row.id),
      );
      timings.loadTokenSourcesMs += Date.now() - loadTokenSourcesStartedAt;
      await preservePolymarketAssetBindings(pool, [
        ...existingTokenSources.values(),
        ...changedBatch,
      ]);
      const upsertStartedAt = Date.now();
      if (changedBatchResult.existingMetricsOnlyRows.length > 0) {
        const updateStartedAt = Date.now();
        const metricsRows = changedBatchResult.existingMetricsOnlyRows.map(
          (row) => ({
            venue: row.venue,
            venue_market_id: row.venue_market_id,
            best_bid: row.best_bid,
            best_ask: row.best_ask,
            last_price: row.last_price,
            volume_total: row.volume_total,
            volume_24h: row.volume_24h,
            open_interest: row.open_interest,
            liquidity: row.liquidity,
            updated_at: row.updated_at,
            preserve_null_amm_prices: shouldPreserveLimitlessAmmPrices(row),
          }),
        );
        await runWithPgWriteConflictRetry(
          "updateUnifiedMarketMetrics",
          metricsRows.length,
          async () => {
            const result = await pool.query(metricsUpdateQuery, [
              JSON.stringify(metricsRows),
            ]);
            upsertedRows += result.rowCount ?? 0;
          },
        );
        timings.updateMs += Date.now() - updateStartedAt;
      }
      if (changedBatchResult.existingWideRows.length > 0) {
        const updateStartedAt = Date.now();
        await runWithPgWriteConflictRetry(
          "updateUnifiedMarkets",
          changedBatchResult.existingWideRows.length,
          async () => {
            const result = await pool.query(updateQuery, [
              JSON.stringify(changedBatchResult.existingWideRows),
            ]);
            upsertedRows += result.rowCount ?? 0;
          },
        );
        timings.updateMs += Date.now() - updateStartedAt;
      }
      if (changedBatchResult.newRows.length > 0) {
        const insertStartedAt = Date.now();
        await runWithPgWriteConflictRetry(
          "insertUnifiedMarkets",
          changedBatchResult.newRows.length,
          async () => {
            const result = await pool.query(insertQuery, [
              JSON.stringify(changedBatchResult.newRows),
            ]);
            upsertedRows += result.rowCount ?? 0;
          },
        );
        timings.insertMs += Date.now() - insertStartedAt;
      }
      timings.upsertMs += Date.now() - upsertStartedAt;
      changedMarketIds = changedBatch
        .filter((row: UnifiedMarketRow) =>
          shouldSyncUnifiedMarketTokens(row, existingTokenSources.get(row.id)),
        )
        .map((row: UnifiedMarketRow) => row.id);
    }
    const tokenSyncStartedAt = Date.now();
    tokenSyncMarketCount += await syncChangedOrStaleMarketTokens(
      pool,
      batch,
      changedMarketIds,
    );
    timings.tokenSyncMs += Date.now() - tokenSyncStartedAt;
  }

  timings.totalMs = Date.now() - startedAt;
  return {
    inputRows: marketRows.length,
    dedupedRows: rows.length,
    changedRows,
    skippedRows,
    batches: batches.length,
    upsertedRows,
    tokenSyncMarketCount,
    changeReasons,
    timings,
  };
}

type ChangedUnifiedMarketRows = {
  changedRows: UnifiedMarketRow[];
  existingMetricsOnlyRows: UnifiedMarketRow[];
  existingWideRows: UnifiedMarketRow[];
  newRows: UnifiedMarketRow[];
  changeReasons?: ChangeReasonTelemetry;
};

async function filterChangedUnifiedMarketRows(
  pool: Queryable,
  rows: UnifiedMarketRow[],
): Promise<ChangedUnifiedMarketRows> {
  if (rows.length === 0) {
    return {
      changedRows: [],
      existingMetricsOnlyRows: [],
      existingWideRows: [],
      newRows: [],
      changeReasons: emptyChangeReasonTelemetry(),
    };
  }

  // Keep these reason partitions exhaustive and aligned with updateQuery's
  // effective target values. This is the single wide comparison pass; the
  // subsequent UPDATE only joins the already-classified changed rows.
  const { rows: evaluatedRows } = await pool.query<{
    id: string;
    exists_in_db: boolean;
    is_changed: boolean;
    is_metrics_only: boolean;
    primary_reason: string;
  }>(
    `
      with input as (
        select *
        from jsonb_to_recordset($1::jsonb) as x(
          id text,
          venue text,
          venue_market_id text,
          event_id text,
          title text,
          description text,
          category text,
          status unified_status,
          market_type text,
          duration_minutes integer,
          open_time timestamptz,
          close_time timestamptz,
          expiration_time timestamptz,
          best_bid numeric,
          best_ask numeric,
          last_price numeric,
          volume_total numeric,
          volume_24h numeric,
          open_interest numeric,
          liquidity numeric,
          metadata jsonb,
          outcomes text,
          token_yes text,
          token_no text,
          clob_token_ids text,
          condition_id text,
          market_ledger text,
          settlement_mint text,
          is_initialized boolean,
          redemption_status text,
          resolved_outcome text,
          resolved_outcome_pct numeric,
          slug text,
          image text,
          icon text,
          created_at timestamptz,
          updated_at timestamptz
        )
      )
      , classified as (
        select
          input.*,
          unified_markets.id as existing_id,
          (unified_markets.event_id, unified_markets.category,
           unified_markets.duration_minutes)
            is distinct from
          (input.event_id, input.category, input.duration_minutes)
            as event_context_changed,
          (unified_markets.status, unified_markets.open_time,
           unified_markets.close_time, unified_markets.expiration_time,
           unified_markets.condition_id)
            is distinct from
          (${mergedMarketStatusSql("input")}, input.open_time,
           input.close_time, input.expiration_time, input.condition_id)
            as lifecycle_changed,
          (unified_markets.title, unified_markets.description,
           unified_markets.market_type, unified_markets.slug,
           unified_markets.image, unified_markets.icon,
           unified_markets.created_at)
            is distinct from
          (input.title, input.description, input.market_type, input.slug,
           input.image, input.icon, input.created_at)
            as presentation_changed,
          (unified_markets.best_bid, unified_markets.best_ask,
           unified_markets.last_price, unified_markets.volume_total,
           unified_markets.volume_24h, unified_markets.open_interest,
           unified_markets.liquidity)
            is distinct from
          (
            case
              when unified_markets.venue = 'limitless'
                and coalesce(input.metadata->>'tradeType', '') = 'amm'
                and input.best_bid is null
              then unified_markets.best_bid
              else input.best_bid
            end,
            case
              when unified_markets.venue = 'limitless'
                and coalesce(input.metadata->>'tradeType', '') = 'amm'
                and input.best_ask is null
              then unified_markets.best_ask
              else input.best_ask
            end,
            case
              when unified_markets.venue = 'limitless'
                and coalesce(input.metadata->>'tradeType', '') = 'amm'
                and input.last_price is null
              then unified_markets.last_price
              else input.last_price
            end,
            input.volume_total, input.volume_24h, input.open_interest,
            input.liquidity
          ) as metrics_changed,
          (unified_markets.metadata, unified_markets.outcomes)
            is distinct from
          (${mergedMarketMetadataSql("input")}, input.outcomes)
            as metadata_changed,
          (unified_markets.token_yes, unified_markets.token_no,
           unified_markets.clob_token_ids)
            is distinct from
          (
            case
              when unified_markets.venue = 'kalshi'
                and unified_markets.token_yes like 'sol:%'
                and input.token_yes like 'kalshi:%'
              then unified_markets.token_yes
              else input.token_yes
            end,
            case
              when unified_markets.venue = 'kalshi'
                and unified_markets.token_no like 'sol:%'
                and input.token_no like 'kalshi:%'
              then unified_markets.token_no
              else input.token_no
            end,
            input.clob_token_ids
          ) as tokens_changed,
          (unified_markets.market_ledger, unified_markets.settlement_mint,
           unified_markets.is_initialized, unified_markets.redemption_status,
           unified_markets.resolved_outcome,
           unified_markets.resolved_outcome_pct)
            is distinct from
          (coalesce(input.market_ledger, unified_markets.market_ledger),
           coalesce(input.settlement_mint, unified_markets.settlement_mint),
           coalesce(input.is_initialized, unified_markets.is_initialized),
           coalesce(input.redemption_status, unified_markets.redemption_status),
           coalesce(input.resolved_outcome, unified_markets.resolved_outcome),
           coalesce(input.resolved_outcome_pct,
                    unified_markets.resolved_outcome_pct))
            as operational_changed,
          unified_markets.updated_at is distinct from input.updated_at
            as source_timestamp_changed
        from input
        left join unified_markets
          on unified_markets.venue = input.venue
         and unified_markets.venue_market_id = input.venue_market_id
      ), reasoned as (
        select
          classified.*,
          existing_id is null
            or event_context_changed
            or lifecycle_changed
            or presentation_changed
            or metrics_changed
            or metadata_changed
            or tokens_changed
            or operational_changed
            as is_changed,
          existing_id is not null
            and metrics_changed
            and not event_context_changed
            and not lifecycle_changed
            and not presentation_changed
            and not metadata_changed
            and not tokens_changed
            and not operational_changed
            as is_metrics_only,
          case
            when existing_id is null then 'inserted'
            when event_context_changed then 'event_context'
            when lifecycle_changed then 'lifecycle'
            when presentation_changed then 'presentation'
            when metrics_changed then 'metrics'
            when metadata_changed then 'metadata'
            when tokens_changed then 'tokens'
            when operational_changed then 'operational'
            when source_timestamp_changed then 'source_timestamp_only'
            else 'unchanged'
          end as primary_reason
        from classified
      )
      select
        id,
        existing_id is not null as exists_in_db,
        is_changed,
        is_metrics_only,
        primary_reason
      from reasoned
      order by venue, venue_market_id, id
    `,
    [JSON.stringify(rows)],
  );

  const changedRows = evaluatedRows.filter((row) => row.is_changed);
  const changedIds = new Set(changedRows.map((row) => row.id));
  const existingMetricsOnlyIds = new Set(
    changedRows.filter((row) => row.is_metrics_only).map((row) => row.id),
  );
  const existingWideIds = new Set(
    changedRows
      .filter((row) => row.exists_in_db && !row.is_metrics_only)
      .map((row) => row.id),
  );
  const newChangedIds = new Set(
    changedRows.filter((row) => !row.exists_in_db).map((row) => row.id),
  );
  const changeReasons = emptyChangeReasonTelemetry();
  for (const row of evaluatedRows) {
    incrementChangeReason(changeReasons.primary, row.primary_reason);
  }

  return {
    changedRows: rows.filter((row) => changedIds.has(row.id)),
    existingMetricsOnlyRows: rows.filter((row) =>
      existingMetricsOnlyIds.has(row.id),
    ),
    existingWideRows: rows.filter((row) => existingWideIds.has(row.id)),
    newRows: rows.filter((row) => newChangedIds.has(row.id)),
    changeReasons,
  };
}

type UnifiedMarketTokenRow = {
  market_id: string;
  token_id: string;
  venue: string;
  outcome_side: "YES" | "NO" | null;
};

type MarketTokenSource = Pick<
  UnifiedMarketRow,
  | "id"
  | "venue"
  | "token_yes"
  | "token_no"
  | "clob_token_ids"
  | "condition_id"
  | "outcomes"
  | "metadata"
>;

type MarketTokenProjectionSource = Pick<MarketTokenSource, "id" | "venue"> & {
  token_yes?: string | null;
  token_no?: string | null;
  clob_token_ids?: string | null;
};

function parseClobTokenIds(raw?: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((token) => typeof token === "string") as string[];
  } catch {
    return [];
  }
}

function buildMarketTokenRows(
  market: MarketTokenProjectionSource,
): UnifiedMarketTokenRow[] {
  const tokens: UnifiedMarketTokenRow[] = [];
  const seen = new Set<string>();

  const pushToken = (
    token_id: string | null | undefined,
    outcome_side: "YES" | "NO" | null,
  ) => {
    if (!token_id) return;
    if (seen.has(token_id)) return;
    seen.add(token_id);
    tokens.push({
      market_id: market.id,
      token_id,
      venue: market.venue,
      outcome_side,
    });
  };

  pushToken(market.token_yes ?? null, "YES");
  pushToken(market.token_no ?? null, "NO");
  const clobTokens = parseClobTokenIds(market.clob_token_ids);
  if (clobTokens.length > 0) {
    pushToken(clobTokens[0], "YES");
    pushToken(clobTokens[1], "NO");
    for (const token of clobTokens.slice(2)) {
      pushToken(token, null);
    }
  }

  return tokens;
}

async function loadUnifiedMarketTokenSources(
  pool: Queryable,
  marketIds: string[],
): Promise<Map<string, MarketTokenSource>> {
  const ids = Array.from(new Set(marketIds)).filter(Boolean);
  if (ids.length === 0) return new Map();

  const { rows } = await pool.query<MarketTokenSource>(
    `
      select id, venue, token_yes, token_no, clob_token_ids, condition_id, outcomes, metadata
      from unified_markets
      where id = any($1::text[])
    `,
    [ids],
  );

  return new Map(rows.map((row) => [row.id, row]));
}

function resolvePersistedMarketTokenSource(
  next: MarketTokenSource,
  current?: MarketTokenSource,
): MarketTokenSource {
  const token_yes =
    current?.venue === "kalshi" &&
    current.token_yes?.startsWith("sol:") &&
    next.token_yes?.startsWith("kalshi:")
      ? current.token_yes
      : next.token_yes;

  const token_no =
    current?.venue === "kalshi" &&
    current.token_no?.startsWith("sol:") &&
    next.token_no?.startsWith("kalshi:")
      ? current.token_no
      : next.token_no;

  return {
    id: next.id,
    venue: next.venue,
    token_yes,
    token_no,
    clob_token_ids: next.clob_token_ids,
    condition_id: next.condition_id,
    outcomes: next.outcomes,
    metadata: next.metadata,
  };
}

function buildMarketTokenSignature(source: MarketTokenSource): string[] {
  return buildMarketTokenRowSignature(buildMarketTokenRows(source));
}

function buildMarketTokenRowSignature(rows: UnifiedMarketTokenRow[]): string[] {
  return rows
    .map(
      (row) => `${row.venue}:${row.token_id}:${row.outcome_side ?? "__NULL__"}`,
    )
    .sort();
}

function shouldSyncUnifiedMarketTokens(
  next: MarketTokenSource,
  current?: MarketTokenSource,
): boolean {
  if (!current) return true;
  if (
    JSON.stringify(buildPolymarketAssetBindings(current)) !==
    JSON.stringify(buildPolymarketAssetBindings(next))
  )
    return true;

  const currentSignature = buildMarketTokenSignature(current);
  const nextSignature = buildMarketTokenSignature(
    resolvePersistedMarketTokenSource(next, current),
  );

  if (currentSignature.length !== nextSignature.length) return true;
  for (let index = 0; index < currentSignature.length; index += 1) {
    if (currentSignature[index] !== nextSignature[index]) return true;
  }
  return false;
}

async function syncChangedOrStaleMarketTokens(
  pool: Pool | PoolClient,
  batch: MarketTokenSource[],
  changedMarketIds: string[],
): Promise<number> {
  const syncIds = new Set(changedMarketIds);
  const probeIds = batch
    .filter(
      (row) =>
        (row.venue === "polymarket" || row.venue === "world") &&
        !syncIds.has(row.id),
    )
    .map((row) => row.id);
  if (probeIds.length > 0) {
    // Source writes and projection replacement are separate commits. A failed
    // sync must be repairable even when the next source payload is identical
    // or only changes prices. Read both projections by the incoming market IDs;
    // healthy/no-op refreshes must not rewrite them or scan unrelated tokens.
    const { rows } = await pool.query<
      MarketTokenProjectionSource & {
        market_tokens: UnifiedMarketTokenRow[];
        tokens: UnifiedMarketTokenRow[];
      }
    >(
      `
        select market_row.id, market_row.venue, market_row.token_yes,
          market_row.token_no, market_row.clob_token_ids,
          market_projection.market_tokens, side_projection.tokens
        from unified_markets market_row
        cross join lateral (
          select coalesce(jsonb_agg(jsonb_build_object(
            'market_id', token_row.market_id, 'token_id', token_row.token_id,
            'venue', token_row.venue, 'outcome_side', token_row.outcome_side
          )), '[]'::jsonb) as market_tokens
          from unified_market_tokens token_row
          where token_row.market_id = market_row.id
        ) market_projection
        cross join lateral (
          select coalesce(jsonb_agg(jsonb_build_object(
            'market_id', token_row.market_id, 'token_id', token_row.token_id,
            'venue', token_row.venue, 'outcome_side', token_row.side
          )), '[]'::jsonb) as tokens
          from unified_tokens token_row
          where token_row.market_id = market_row.id
        ) side_projection
        where market_row.id = any($1::text[]) and market_row.venue in ('polymarket', 'world')
      `,
      [probeIds],
    );
    for (const row of rows) {
      const expected = buildMarketTokenRows(row);
      const expectedSides = expected.filter(
        (token) => token.outcome_side != null,
      );
      if (
        JSON.stringify(buildMarketTokenRowSignature(expected)) !==
          JSON.stringify(buildMarketTokenRowSignature(row.market_tokens)) ||
        JSON.stringify(buildMarketTokenRowSignature(expectedSides)) !==
          JSON.stringify(buildMarketTokenRowSignature(row.tokens))
      ) {
        syncIds.add(row.id);
      }
    }
  }
  // The existing locked sync re-reads current sources; a concurrent update
  // cannot turn a stale diagnostic snapshot into a generation-reverting write.
  await syncUnifiedMarketTokens(pool, [...syncIds]);
  return syncIds.size;
}

export async function syncUnifiedMarketTokens(
  pool: Pool | PoolClient,
  marketIds: string[],
): Promise<void> {
  const ids = Array.from(new Set(marketIds)).filter(Boolean);
  if (ids.length === 0) return;

  const batches = chunkArray(ids, 1000);
  for (const batch of batches) {
    // Pool.query does not pin a connection: splitting BEGIN/COMMIT across
    // backends can commit the deletion and leave the insertion uncommitted.
    // A caller holding a session-level lock supplies its own idle client.
    // Keep every write on that session; only release connections we acquired.
    const borrowed = "release" in pool;
    const client = borrowed ? pool : await pool.connect();
    let discardClient = false;
    try {
      await client.query("begin");
      const markets = await client.query<MarketTokenSource>(
        `
          select id, venue, token_yes, token_no, clob_token_ids, condition_id, outcomes, metadata
          from unified_markets
          where id = any($1::text[])
          order by id
          for update
        `,
        [batch],
      );
      // Keep sources stable until their canonical mapping is replaced. The
      // same PK order also serializes overlapping batches without lock inversion.
      const tokenRows = markets.rows.flatMap(buildMarketTokenRows);
      await preservePolymarketAssetBindings(client, markets.rows);
      await client.query(
        `
          delete from unified_market_tokens
          where market_id = any($1::text[])
        `,
        [batch],
      );

      if (tokenRows.length > 0) {
        await client.query(
          `
            insert into unified_market_tokens (market_id, token_id, venue, outcome_side)
            select x.market_id, x.token_id, x.venue, x.outcome_side
            from jsonb_to_recordset($1::jsonb) as x(
              market_id text,
              token_id text,
              venue text,
              outcome_side text
            )
            join unified_markets um on um.id = x.market_id
            on conflict (market_id, token_id) do update
              set venue = excluded.venue,
                  outcome_side = excluded.outcome_side
          `,
          [JSON.stringify(tokenRows)],
        );
      }
      // Both current projections change under the same market locks. A later
      // independent token upsert could otherwise restore an obsolete generation.
      await client.query(
        `
        delete from unified_tokens token_row
        using unified_markets market_row
        where market_row.id = any($1::text[]) and market_row.venue in ('polymarket', 'world')
          and token_row.market_id = market_row.id
          and not exists (
            select 1 from unified_market_tokens current_token
            where current_token.market_id = token_row.market_id
              and current_token.token_id = token_row.token_id
              and current_token.outcome_side = token_row.side
          )
      `,
        [batch],
      );
      await client.query(
        `
        insert into unified_tokens (token_id, venue, market_id, side)
        select current_token.token_id, current_token.venue,
          current_token.market_id, current_token.outcome_side
        from unified_market_tokens current_token
        where current_token.market_id = any($1::text[])
          and current_token.venue in ('polymarket', 'world')
          and current_token.outcome_side in ('YES', 'NO')
        order by current_token.market_id, current_token.outcome_side
        on conflict (market_id, side) do update
          set token_id = excluded.token_id, venue = excluded.venue
      `,
        [batch],
      );
      await client.query("commit");
    } catch (err) {
      try {
        await client.query("rollback");
      } catch {
        // Never return a connection with an unknown transaction to the pool,
        // and preserve the original write failure for the caller's recovery.
        discardClient = true;
      }
      throw err;
    } finally {
      if (!borrowed) client.release(discardClient);
    }
  }
}

function venueFromUnifiedTokenId(tokenId: string): string {
  return catalogTokenVenue(tokenId) ?? "polymarket";
}

export async function upsertUnifiedToken(
  pool: Pool,
  token: {
    token_id: string;
    market_id: string;
    side: "YES" | "NO";
  },
): Promise<void> {
  await pool.query(
    `
    insert into unified_tokens(token_id, venue, market_id, side)
    values ($1,$2,$3,$4)
    on conflict (market_id, side) do update
      set token_id = CASE
            WHEN unified_tokens.venue = 'kalshi'
              AND unified_tokens.token_id like 'sol:%'
              AND excluded.token_id like 'kalshi:%'
            THEN unified_tokens.token_id
            ELSE excluded.token_id
          END,
          venue = CASE
            WHEN unified_tokens.venue = 'kalshi'
              AND unified_tokens.token_id like 'sol:%'
              AND excluded.token_id like 'kalshi:%'
            THEN unified_tokens.venue
            ELSE excluded.venue
          END,
          updated_at = now()
  `,
    [
      token.token_id,
      venueFromUnifiedTokenId(token.token_id),
      token.market_id,
      token.side,
    ],
  );
}

export async function upsertUnifiedTokens(
  pool: Pool,
  tokens: Array<{
    token_id: string;
    market_id: string;
    side: "YES" | "NO";
  }>,
): Promise<UpsertUnifiedTokensResult> {
  if (tokens.length === 0) {
    return {
      inputRows: 0,
      dedupedRows: 0,
      changedRows: 0,
      skippedRows: 0,
      batches: 0,
      upsertedRows: 0,
    };
  }

  const byMarketSide = new Map<string, (typeof tokens)[number]>();
  for (const token of tokens) {
    byMarketSide.set(`${token.market_id}:${token.side}`, token);
  }
  const rows = Array.from(byMarketSide.values());

  // We want to call venueFromUnifiedTokenId() from SQL, but it's a TS function.
  // Instead, inject venue values in JS and batch insert.
  const payload = rows.map((r) => ({
    token_id: r.token_id,
    venue: venueFromUnifiedTokenId(r.token_id),
    market_id: r.market_id,
    side: r.side,
  }));

  const batchedQuery = `
    with input as (
      select *
      from json_to_recordset($1::json)
        as x(token_id text, venue text, market_id text, side text)
    ),
    changed as (
      select input.*
      from input
      left join unified_tokens existing
        on existing.market_id = input.market_id
       and existing.side = input.side
      where existing.market_id is null
         or (existing.token_id, existing.venue) is distinct from
            (input.token_id, input.venue)
    ),
    upserted as (
      insert into unified_tokens(token_id, venue, market_id, side)
      select token_id, venue, market_id, side
      from changed
      on conflict (market_id, side) do update
        set token_id = excluded.token_id,
            venue = excluded.venue,
            updated_at = now()
        where (unified_tokens.token_id, unified_tokens.venue) is distinct from
              (excluded.token_id, excluded.venue)
      returning 1
    )
    select
      (select count(*) from input)::int as input_count,
      (select count(*) from changed)::int as changed_count,
      (select count(*) from upserted)::int as upserted_count
  `;

  const batches = chunkArray(payload, 500);
  let changedRows = 0;
  let upsertedRows = 0;
  for (const batch of batches) {
    const result = await pool.query<{
      input_count: number;
      changed_count: number;
      upserted_count: number;
    }>(batchedQuery, [JSON.stringify(batch)]);
    const row = result.rows[0];
    changedRows += row?.changed_count ?? batch.length;
    upsertedRows += row?.upserted_count ?? 0;
  }

  return {
    inputRows: tokens.length,
    dedupedRows: rows.length,
    changedRows,
    skippedRows: rows.length - changedRows,
    batches: batches.length,
    upsertedRows,
  };
}

export async function writeUnifiedBookTop(
  pool: Pool,
  tokenId: string,
  bestBid: number | null,
  bestAsk: number | null,
  ts: Date,
  options: { touchLatestWhenUnchanged?: boolean } = {},
): Promise<void> {
  const normalizedBestBid = normalizePriceValue(bestBid);
  const normalizedBestAsk = normalizePriceValue(bestAsk);
  const runWrite = async (): Promise<void> => {
    const tsMs = ts.getTime();
    if (isCrossedBook(normalizedBestBid, normalizedBestAsk)) {
      bookTopWriteStats.rejectedCrossedBooks += 1;
      return;
    }
    const previous = bookTopWriteCache.get(tokenId);
    if (previous && tsMs < previous.lastWrittenAtMs) {
      bookTopWriteStats.skippedOutOfOrderTicks += 1;
      return;
    }
    const unchanged =
      previous != null &&
      isBookTopValueEqual(previous.bestBid, normalizedBestBid) &&
      isBookTopValueEqual(previous.bestAsk, normalizedBestAsk);
    if (unchanged && options.touchLatestWhenUnchanged) {
      const mid =
        normalizedBestBid != null && normalizedBestAsk != null
          ? (normalizedBestBid + normalizedBestAsk) / 2
          : null;
      const spread =
        normalizedBestBid != null && normalizedBestAsk != null
          ? Math.max(0, normalizedBestAsk - normalizedBestBid)
          : null;
      enqueueLatestTopTouch(pool, {
        token_id: tokenId,
        venue: venueFromUnifiedTokenId(tokenId),
        ts: ts.toISOString(),
        best_bid: normalizedBestBid,
        best_ask: normalizedBestAsk,
        mid,
        spread,
        ts_ms: tsMs,
      });
      return;
    }
    if (
      shouldSkipBookTopWrite(
        tokenId,
        normalizedBestBid,
        normalizedBestAsk,
        tsMs,
      )
    ) {
      return;
    }

    clearPendingLatestTopTouch(pool, tokenId);

    const mid =
      normalizedBestBid != null && normalizedBestAsk != null
        ? (normalizedBestBid + normalizedBestAsk) / 2
        : null;
    const spread =
      normalizedBestBid != null && normalizedBestAsk != null
        ? Math.max(0, normalizedBestAsk - normalizedBestBid)
        : null;

    await pool.query(
      `
      insert into unified_book_top(token_id, venue, ts, best_bid, best_ask, mid, spread)
      values ($1,$2,$3,$4,$5,$6,$7)
      on conflict do nothing
    `,
      [
        tokenId,
        venueFromUnifiedTokenId(tokenId),
        ts.toISOString(),
        normalizedBestBid,
        normalizedBestAsk,
        mid,
        spread,
      ],
    );

    await pool.query(
      `
      insert into unified_token_top_latest (
        token_id,
        venue,
        ts,
        best_bid,
        best_ask,
        mid,
        spread,
        updated_at
      )
      values ($1,$2,$3,$4,$5,$6,$7, now())
      on conflict (token_id) do update
        set venue = excluded.venue,
            ts = excluded.ts,
            best_bid = excluded.best_bid,
            best_ask = excluded.best_ask,
            mid = excluded.mid,
            spread = excluded.spread,
            updated_at = now()
      where excluded.ts >= unified_token_top_latest.ts
    `,
      [
        tokenId,
        venueFromUnifiedTokenId(tokenId),
        ts.toISOString(),
        normalizedBestBid,
        normalizedBestAsk,
        mid,
        spread,
      ],
    );

    setBookTopCache(tokenId, {
      bestBid: normalizedBestBid,
      bestAsk: normalizedBestAsk,
      lastWrittenAtMs: tsMs,
    });
    bookTopWriteStats.changedWrites += 1;
    if (normalizedBestBid == null && normalizedBestAsk == null) {
      bookTopWriteStats.authoritativeClears += 1;
    }
  };

  const prev = bookTopWriteInFlight.get(tokenId);
  let current: Promise<void>;
  if (prev) {
    current = prev.then(runWrite, runWrite);
  } else {
    current = runWrite();
  }

  bookTopWriteInFlight.set(tokenId, current);
  try {
    await current;
  } finally {
    if (bookTopWriteInFlight.get(tokenId) === current) {
      bookTopWriteInFlight.delete(tokenId);
    }
  }
}

export async function writeResolvedTerminalTokenTops(
  pool: Queryable,
  input: {
    marketId?: string | null;
    noTokenId?: string | null;
    observedAt: Date;
    resolvedOutcome?: string | null;
    resolvedOutcomePct?: number | string | null;
    yesTokenId?: string | null;
  },
): Promise<{
  tokenPrices: ResolvedTerminalTokenTop[];
  yesPrice: number | null;
}> {
  const prices = resolveTerminalTokenPrices({
    resolvedOutcome: input.resolvedOutcome,
    resolvedOutcomePct: input.resolvedOutcomePct,
  });
  if (!prices) return { tokenPrices: [], yesPrice: null };

  const tokenPrices = terminalTopRows({
    noTokenId: input.noTokenId,
    prices,
    yesTokenId: input.yesTokenId,
  });
  if (tokenPrices.length > 0) {
    const ts = input.observedAt.toISOString();
    const payload = tokenPrices.map((row) => ({
      token_id: row.tokenId,
      venue: venueFromUnifiedTokenId(row.tokenId),
      price: row.price,
    }));

    await pool.query(
      `
        insert into unified_token_top_latest (
          token_id,
          venue,
          ts,
          best_bid,
          best_ask,
          mid,
          spread,
          updated_at
        )
        select
          token_id,
          venue,
          $2::timestamptz,
          price,
          price,
          price,
          0::numeric,
          now()
        from jsonb_to_recordset($1::jsonb) as input(
          token_id text,
          venue text,
          price numeric
        )
        order by token_id collate "C"
        on conflict (token_id) do update
          set venue = excluded.venue,
              ts = excluded.ts,
              best_bid = excluded.best_bid,
              best_ask = excluded.best_ask,
              mid = excluded.mid,
              spread = excluded.spread,
              updated_at = now()
        where excluded.ts >= unified_token_top_latest.ts
      `,
      [JSON.stringify(payload), ts],
    );
  }

  const marketId = input.marketId?.trim();
  if (marketId) {
    await pool.query(
      `
        update unified_markets
        set last_price = $2,
            updated_at_db = now()
        where id = $1
          and last_price is distinct from $2::numeric
      `,
      [marketId, prices.yes],
    );
  }

  return { tokenPrices, yesPrice: prices.yes };
}

export async function writeUnifiedBookTops(
  pool: Pool,
  inputs: UnifiedBookTopWriteInput[],
): Promise<number> {
  if (inputs.length === 0) return 0;

  const payload = inputs.flatMap((input) => {
    const tsMs = input.ts.getTime();
    const bestBid = normalizePriceValue(input.bestBid);
    const bestAsk = normalizePriceValue(input.bestAsk);
    if (isCrossedBook(bestBid, bestAsk)) {
      bookTopWriteStats.rejectedCrossedBooks += 1;
      return [];
    }
    const previous = bookTopWriteCache.get(input.tokenId);
    if (previous && tsMs < previous.lastWrittenAtMs) {
      bookTopWriteStats.skippedOutOfOrderTicks += 1;
      return [];
    }
    const unchanged =
      previous != null &&
      isBookTopValueEqual(previous.bestBid, bestBid) &&
      isBookTopValueEqual(previous.bestAsk, bestAsk);
    if (input.touchLatestWhenUnchanged && unchanged) {
      const mid =
        bestBid != null && bestAsk != null ? (bestBid + bestAsk) / 2 : null;
      const spread =
        bestBid != null && bestAsk != null
          ? Math.max(0, bestAsk - bestBid)
          : null;
      enqueueLatestTopTouch(pool, {
        token_id: input.tokenId,
        venue: venueFromUnifiedTokenId(input.tokenId),
        ts: input.ts.toISOString(),
        best_bid: bestBid,
        best_ask: bestAsk,
        mid,
        spread,
        ts_ms: tsMs,
      });
      return [];
    }
    if (shouldSkipBookTopWrite(input.tokenId, bestBid, bestAsk, tsMs)) {
      return [];
    }

    clearPendingLatestTopTouch(pool, input.tokenId);

    const mid =
      bestBid != null && bestAsk != null ? (bestBid + bestAsk) / 2 : null;
    const spread =
      bestBid != null && bestAsk != null
        ? Math.max(0, bestAsk - bestBid)
        : null;

    return [
      {
        token_id: input.tokenId,
        venue: venueFromUnifiedTokenId(input.tokenId),
        ts: input.ts.toISOString(),
        best_bid: bestBid,
        best_ask: bestAsk,
        mid,
        spread,
        ts_ms: tsMs,
      },
    ];
  });

  if (payload.length === 0) return 0;

  const latestByToken = new Map<string, (typeof payload)[number]>();
  for (const row of payload) {
    const existing = latestByToken.get(row.token_id);
    if (!existing || row.ts_ms >= existing.ts_ms) {
      latestByToken.set(row.token_id, row);
    }
  }

  if (payload.length > 0) {
    // World timestamps have second precision. Its single writer has already
    // ordered slots and coalesced a batch to at most one row per token.
    const replaceWorldSecond =
      payload.length === latestByToken.size &&
      payload.every((row) => row.venue === "world");
    await pool.query(
      `
      insert into unified_book_top(token_id, venue, ts, best_bid, best_ask, mid, spread)
      select token_id, venue, ts, best_bid, best_ask, mid, spread
      from jsonb_to_recordset($1::jsonb) as x(
        token_id text,
        venue text,
        ts timestamptz,
        best_bid numeric,
        best_ask numeric,
        mid numeric,
        spread numeric
      )
      ${
        replaceWorldSecond
          ? `on conflict (token_id, ts) do update
        set best_bid=excluded.best_bid, best_ask=excluded.best_ask,
            mid=excluded.mid, spread=excluded.spread
        where unified_book_top.venue='world'`
          : "on conflict do nothing"
      }
    `,
      [JSON.stringify(payload)],
    );
  }

  await pool.query(
    `
      insert into unified_token_top_latest (
        token_id,
        venue,
        ts,
        best_bid,
        best_ask,
        mid,
        spread,
        updated_at
      )
      select token_id, venue, ts, best_bid, best_ask, mid, spread, now()
      from jsonb_to_recordset($1::jsonb) as x(
        token_id text,
        venue text,
        ts timestamptz,
        best_bid numeric,
        best_ask numeric,
        mid numeric,
        spread numeric
      )
      order by token_id collate "C"
      on conflict (token_id) do update
        set venue = excluded.venue,
            ts = excluded.ts,
            best_bid = excluded.best_bid,
            best_ask = excluded.best_ask,
            mid = excluded.mid,
            spread = excluded.spread,
            updated_at = now()
      where excluded.ts >= unified_token_top_latest.ts
    `,
    [JSON.stringify(Array.from(latestByToken.values()))],
  );

  for (const row of latestByToken.values()) {
    setBookTopCache(row.token_id, {
      bestBid: row.best_bid,
      bestAsk: row.best_ask,
      lastWrittenAtMs: row.ts_ms,
    });
  }

  bookTopWriteStats.changedWrites += latestByToken.size;
  bookTopWriteStats.authoritativeClears += Array.from(
    latestByToken.values(),
  ).filter((row) => row.best_bid == null && row.best_ask == null).length;

  return payload.length;
}

export async function writeUnifiedLastTrade(
  pool: Pool,
  inputs: {
    tokenId: string;
    venue: string;
    price: number;
    size: number;
    side: "BUY" | "SELL";
    ts: Date;
    txHash?: string | null;
  },
): Promise<void> {
  const { tokenId, venue, price, size, side, ts, txHash } = inputs;
  await pool.query(
    `
      insert into unified_last_trade(token_id, venue, ts, price, size, side, tx_hash)
      values ($1,$2,$3,$4,$5,$6,$7)
      on conflict do nothing
    `,
    [tokenId, venue, ts.toISOString(), price, size, side, txHash ?? null],
  );
}
