import type { Pool, PoolClient } from "pg";
import { pathToFileURL } from "node:url";
import {
  fetchGammaEntityById,
  GammaUnissuedMarketError,
  normalizeGammaLifecycle,
} from "@hunch/shared";
import { createClient } from "redis";
import {
  kalshiRepairPayloadError,
  lookupLimitlessRepairMarket,
  repairValidationState,
  summarizeRepairValidations,
  type RepairValidationState,
} from "./lib/market-repair-validation.js";
import {
  MARKET_REPAIR_CANDIDATES_SQL,
  parseRepairCursor,
  repairCursorKey,
  runRepairSweep,
  type RepairCursor,
} from "./lib/market-repair-sweep.js";
import { pool } from "./db.js";
import { priceRefreshAllowed } from "./lib/kalshi-indexing.js";
import { env } from "./env.js";
import {
  hasCliFlag as hasFlag,
  readCliValues as readValues,
  readPositiveInt,
} from "./lib/cli-args.js";
import { isRecord } from "./lib/type-guards.js";
import { dflowRequest } from "./services/dflow-client.js";
import { limitlessRequest } from "./services/limitless-client.js";
import {
  buildPolymarketSourceRepair,
  hasSafeResolutionOutcome,
  resolveDflowOutcome,
  resolveLimitlessOutcome,
  resolvePolymarketGammaOutcome,
  type PolymarketSourceRepair,
  type SafeResolutionOutcome,
} from "./services/market-resolution-outcomes.js";
import {
  type RepairMarketRef,
  refreshWalletMetricsForMarkets,
} from "./services/market-repair-wallet-metrics.js";
import {
  SHARED_RATE_LIMIT_MAX_ATTEMPTS,
  SharedRateLimitBackoff,
} from "./services/shared-rate-limit-backoff.js";

type UnifiedStatus = "ACTIVE" | "CLOSED" | "SETTLED" | "ARCHIVED";
type Venue = "polymarket" | "limitless" | "kalshi";

type Args = {
  batchSize: number;
  fromStart: boolean;
  apiTimeoutSec: number;
  concurrency: number;
  confirmUpdate: boolean;
  cutoffDays: number;
  execute: boolean;
  json: boolean;
  limit: number;
  sampleLimit: number;
  skipRefreshWalletMetrics: boolean;
  statementTimeoutSec: number;
  venues: Venue[];
};

type CandidateRow = {
  cursor_terminal_at: string;
  market_id: string;
  venue: Venue;
  venue_market_id: string;
  slug: string | null;
  event_id: string;
  title: string;
  terminal_at: Date;
};

type ValidationRow = CandidateRow & {
  validation_state: RepairValidationState;
  current_status: UnifiedStatus;
  target_status: Exclude<UnifiedStatus, "ACTIVE"> | null;
  reason: string;
  resolved_outcome: "YES" | "NO" | null;
  resolved_outcome_pct: number | null;
  polymarket_source: PolymarketSourceRepair | null;
};

type SummaryRow = {
  section: string;
  venue: string | null;
  targetStatus: string | null;
  reason: string;
  markets: string;
  oldest: string | null;
  newest: string | null;
};

type CountRow = {
  label: string;
  rows: string;
};

const DEFAULT_CUTOFF_DAYS = 90;
const DEFAULT_LIMIT = 10_000;
const DEFAULT_SAMPLE_LIMIT = 20;
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_API_TIMEOUT_SEC = 15;
const DFLOW_BATCH_SIZE = 100;
const LIMITLESS_RATE_LIMIT_MAX_ATTEMPTS = SHARED_RATE_LIMIT_MAX_ATTEMPTS;
const ALLOWED_VENUES = new Set<Venue>(["polymarket", "limitless", "kalshi"]);

function normalizeVenues(values: string[]): Venue[] {
  const venues = values.map((entry) => entry.toLowerCase());
  const unknown = venues.filter(
    (entry): entry is string => !ALLOWED_VENUES.has(entry as Venue),
  );
  if (unknown.length > 0) {
    throw new Error(`Unknown venue value(s): ${unknown.join(", ")}`);
  }
  return [...new Set(venues)] as Venue[];
}

function parseArgs(argvInput: string[]): Args {
  const argv = argvInput.filter((arg) => arg !== "--");
  return {
    batchSize: Math.min(1000, readPositiveInt(argv, "batch-size", 500)),
    fromStart: hasFlag(argv, "from-start"),
    apiTimeoutSec: readPositiveInt(
      argv,
      "api-timeout-sec",
      DEFAULT_API_TIMEOUT_SEC,
    ),
    concurrency: readPositiveInt(argv, "concurrency", DEFAULT_CONCURRENCY),
    confirmUpdate: hasFlag(argv, "confirm-update"),
    cutoffDays:
      readValues(argv, "cutoff-days")[0] !== undefined
        ? readPositiveInt(argv, "cutoff-days", DEFAULT_CUTOFF_DAYS)
        : readPositiveInt(argv, "retention-days", DEFAULT_CUTOFF_DAYS),
    execute: hasFlag(argv, "execute"),
    json: hasFlag(argv, "json"),
    limit: readPositiveInt(argv, "limit", DEFAULT_LIMIT),
    sampleLimit: readPositiveInt(argv, "sample", DEFAULT_SAMPLE_LIMIT),
    skipRefreshWalletMetrics: hasFlag(argv, "skip-refresh-wallet-metrics"),
    statementTimeoutSec: readPositiveInt(argv, "statement-timeout-sec", 180),
    venues: normalizeVenues([
      ...readValues(argv, "venue"),
      ...readValues(argv, "venues"),
    ]),
  };
}

function printUsage(): void {
  console.log(`Usage:
  pnpm -C hunch-monorepo -F api run market:active-status-repair -- [options]

Options:
  --cutoff-days <days>          ACTIVE market terminal age threshold. Default: ${DEFAULT_CUTOFF_DAYS}
  --limit <count>               Total candidates per run. Default: ${DEFAULT_LIMIT}
  --batch-size <count>          Validate/commit per page (default 500, maximum 1000).
  --from-start                  Ignore saved progress for this run.
  --sample <count>              Sample row count. Default: ${DEFAULT_SAMPLE_LIMIT}
  --force-kalshi                Explicit maintenance override when the Kalshi indexer is off.
  --venue <venue[,venue]>       Optional venue filter: polymarket, limitless, kalshi. Repeatable.
  --concurrency <count>         Live API request concurrency. Default: ${DEFAULT_CONCURRENCY}
  --api-timeout-sec <sec>       Live API timeout per request. Default: ${DEFAULT_API_TIMEOUT_SEC}
  --statement-timeout-sec <sec> DB query timeout. Default: 180
  --skip-refresh-wallet-metrics
                               Do not refresh wallet metrics for newly
                               outcome-repaired markets.
  --json                        Emit one JSON report.
  --execute                     Update live-validated rows. Requires --confirm-update.
  --confirm-update              Required together with --execute.
  --help                        Show this message.

Selection rule:
  unified market status is ACTIVE
  terminal_at = coalesce(market.close_time, market.expiration_time, event.end_date)
  terminal_at older than cutoff
  live venue API says the market is CLOSED, SETTLED, or ARCHIVED

Live sources:
  polymarket: Gamma markets API
  limitless: Limitless /markets/:slug API
  kalshi: DFlow /api/v1/markets/batch API, then Kalshi public API fallback
          for stale, omitted or unavailable DFlow rows (current + historical)

Update mode also fills safe resolved outcomes from the same validated live
payloads, refreshes Polymarket source rows touched by Gamma validation, and
refreshes wallet metrics for markets whose outcome was newly filled.

Dry-run is the default. Update mode only runs when both --execute and
--confirm-update are present. Progress is stored in Redis per venue filter and
cutoff; dry-run reads but never advances it. A completed sweep resets progress
for the NEXT run. Missing Gamma/Limitless/public-Kalshi records are reported as
deferred (unchanged), not as verified closures. Unrecovered API failures
are PARTIAL errors; an all-error page
stops without advancing its checkpoint. Deferred records are retried next sweep.
Each page commits separately; a later failure does not undo previous pages.
--json emits one object with per-page reports under batches and a sweep summary.`);
}

function assertExecutionFlags(args: Args): void {
  if (args.execute === args.confirmUpdate) return;

  throw new Error(
    "ACTIVE status repair requires both --execute and --confirm-update. Omit both flags for dry-run.",
  );
}

function dateToString(value: Date | null): string | null {
  return value ? value.toISOString() : null;
}

function logSection(title: string): void {
  console.log(`\n[market:active-status-repair] ${title}`);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return String(error);
}

function stringValue(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length ? trimmed : null;
}

function boolValue(
  record: Record<string, unknown>,
  keys: string[],
): boolean | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "boolean") return value;
  }
  return null;
}

function firstRecord(value: unknown): Record<string, unknown> | null {
  if (Array.isArray(value)) {
    const first = value[0];
    return isRecord(first) ? first : null;
  }
  if (!isRecord(value)) return null;
  if (Array.isArray(value.data)) {
    const first = value.data[0];
    return isRecord(first) ? first : null;
  }
  if (Array.isArray(value.markets)) {
    const first = value.markets[0];
    return isRecord(first) ? first : null;
  }
  if (isRecord(value.data)) return value.data;
  return value;
}

async function fetchJsonWithTimeout(
  url: string,
  timeoutMs: number,
): Promise<
  | { ok: true; payload: unknown }
  | { ok: false; status: number; payload: unknown }
> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { accept: "application/json", "user-agent": "Hunch-API/1.0" },
      signal: controller.signal,
    });

    const contentType = res.headers.get("content-type") ?? "";
    const payload = contentType.includes("application/json")
      ? await res.json().catch(() => null)
      : await res.text().catch(() => null);

    if (!res.ok) return { ok: false, status: res.status, payload };
    return { ok: true, payload };
  } finally {
    clearTimeout(timeout);
  }
}

function gammaBaseUrl(): string {
  return (
    process.env.POLYMARKET_GAMMA_BASE?.trim() ||
    "https://gamma-api.polymarket.com"
  ).replace(/\/+$/, "");
}

async function fetchGammaMarket(
  marketId: string,
  timeoutMs: number,
): Promise<Record<string, unknown> | null> {
  return fetchGammaEntityById(
    { baseUrl: gammaBaseUrl(), timeoutMs },
    "markets",
    marketId,
  );
}

function mapGammaMarketStatus(
  market: Record<string, unknown>,
): Pick<ValidationRow, "target_status" | "reason"> {
  const { status, reason } = normalizeGammaLifecycle(market);
  return { target_status: status === "ACTIVE" ? null : status, reason };
}

async function validatePolymarket(
  candidate: CandidateRow,
  timeoutMs: number,
): Promise<ValidationRow> {
  try {
    const market = await fetchGammaMarket(candidate.venue_market_id, timeoutMs);
    if (!market) {
      return buildValidation(candidate, null, "gamma_not_found");
    }
    const status = mapGammaMarketStatus(market);
    return buildValidation(
      candidate,
      status.target_status,
      status.reason,
      resolvePolymarketGammaOutcome(market),
      buildPolymarketSourceRepair(market),
    );
  } catch (error) {
    if (error instanceof GammaUnissuedMarketError)
      return buildValidation(candidate, null, "gamma_unissued_v1");
    return buildValidation(
      candidate,
      null,
      `gamma_error:${errorMessage(error)}`,
    );
  }
}

async function validateLimitless(
  candidate: CandidateRow,
  timeoutMs: number,
  rateLimitBackoff: SharedRateLimitBackoff,
): Promise<ValidationRow> {
  try {
    const lookup = await lookupLimitlessRepairMarket(
      candidate,
      async (marketRef) => {
        for (let attempt = 0; ; attempt += 1) {
          await rateLimitBackoff.wait();
          const res = await limitlessRequest({
            method: "GET",
            requestPath: `/markets/${encodeURIComponent(marketRef)}`,
            auth: "none",
            allowRetry: false,
            timeoutMs,
          });
          if (
            !res.ok &&
            res.status === 429 &&
            attempt < LIMITLESS_RATE_LIMIT_MAX_ATTEMPTS - 1
          ) {
            rateLimitBackoff.noteRateLimit();
            continue;
          }
          if (res.ok) rateLimitBackoff.noteSuccess();
          return res;
        }
      },
      firstRecord,
    );
    if (lookup.kind !== "found") {
      return buildValidation(
        candidate,
        null,
        lookup.kind === "not_found" ? "limitless_not_found" : lookup.reason,
      );
    }
    const market = lookup.market;
    const status = stringValue(market.status)?.toUpperCase() ?? "";
    const expired = boolValue(market, ["expired"]);
    if (status === "RESOLVED") {
      return buildValidation(
        candidate,
        "SETTLED",
        "limitless_resolved",
        resolveLimitlessOutcome(market),
      );
    }
    if (expired === true) {
      return buildValidation(
        candidate,
        "CLOSED",
        "limitless_expired",
        resolveLimitlessOutcome(market),
      );
    }
    return buildValidation(candidate, null, "limitless_active");
  } catch (error) {
    return buildValidation(
      candidate,
      null,
      `limitless_error:${errorMessage(error)}`,
    );
  }
}

function mapDflowStatusToUnified(value: unknown): UnifiedStatus {
  const status = stringValue(value)?.toLowerCase() ?? "";
  if (!status) return "ACTIVE";

  if (status === "archived") return "ARCHIVED";
  if (
    ["finalized", "finalised", "determined", "settled", "resolved"].includes(
      status,
    )
  ) {
    return "SETTLED";
  }
  if (
    [
      "closed",
      "expired",
      "halted",
      "suspended",
      "inactive",
      "paused",
      "cancelled",
      "canceled",
      "void",
    ].includes(status)
  ) {
    return "CLOSED";
  }

  return "ACTIVE";
}

function kalshiPublicBaseUrl(): string {
  return (
    process.env.KALSHI_PUBLIC_API_BASE?.trim() ||
    "https://api.elections.kalshi.com"
  ).replace(/\/+$/, "");
}

type KalshiBatch =
  | { error: string }
  | { byTicker: Map<string, Record<string, unknown>> };

// Never match by array position. An omitted ticker is not a terminal status.
function indexKalshiBatch(
  payload: unknown,
  tickers: string[],
  source: string,
): KalshiBatch {
  const values = isRecord(payload)
    ? (payload.markets ?? payload.data)
    : payload;
  if (!Array.isArray(values)) return { error: source + "_invalid_payload" };
  const expected = new Set(tickers.map((t) => t.trim().toUpperCase()));
  const byTicker = new Map<string, Record<string, unknown>>();
  for (const value of values) {
    if (!isRecord(value)) return { error: source + "_invalid_payload" };
    const ticker = stringValue(
      value.ticker ?? value.marketTicker ?? value.market_ticker,
    )?.toUpperCase();
    if (!ticker || !expected.has(ticker) || byTicker.has(ticker))
      return { error: source + "_identity_mismatch" };
    byTicker.set(ticker, value);
  }
  return { byTicker };
}

async function fetchRepairBatch(
  tickers: string[],
  timeoutMs: number,
  source: "dflow" | "kalshi_public" | "kalshi_history",
): Promise<KalshiBatch> {
  try {
    if (source === "dflow") {
      const res = await dflowRequest({
        baseUrl: env.dflowPredictionMarketsBase,
        timeoutMs,
        method: "POST",
        requestPath: "/api/v1/markets/batch",
        apiKey: env.dflowApiKey,
        body: { mints: null, tickers },
      });
      return res.ok
        ? indexKalshiBatch(res.payload, tickers, source)
        : { error: "dflow_http_" + res.status };
    }
    const path = source === "kalshi_history" ? "historical/markets" : "markets";
    const query = new URLSearchParams({
      tickers: tickers.join(","),
      limit: String(DFLOW_BATCH_SIZE),
    });
    const res = await fetchJsonWithTimeout(
      `${kalshiPublicBaseUrl()}/trade-api/v2/${path}?${query}`,
      timeoutMs,
    );
    if (!res.ok) return { error: source + "_http_" + res.status };
    if (
      !isRecord(res.payload) ||
      !Array.isArray(res.payload.markets) ||
      res.payload.cursor
    )
      return { error: source + "_invalid_or_incomplete_page" };
    return indexKalshiBatch(res.payload, tickers, source);
  } catch {
    return { error: source + "_request_failed" };
  }
}

async function validateKalshiChunk(
  candidates: CandidateRow[],
  timeoutMs: number,
  positionsOnly = false,
): Promise<ValidationRow[]> {
  // DFlow owns ingestion. For stale ACTIVE rows only, verify exceptions using
  // the venue's current catalog, then the archive for missing tickers only.
  const results = new Map<string, ValidationRow>();
  const causes = new Map<string, number>();
  for (const source of ["dflow", "kalshi_public", "kalshi_history"] as const) {
    if (positionsOnly && source === "dflow") continue;
    const pending = candidates.filter((c) => !results.has(c.market_id));
    if (!pending.length) break;
    const batch = await fetchRepairBatch(
      pending.map((c) => c.venue_market_id),
      timeoutMs,
      source,
    );
    for (const candidate of pending) {
      const ticker = candidate.venue_market_id;
      const market =
        "byTicker" in batch
          ? batch.byTicker.get(ticker.trim().toUpperCase())
          : undefined;
      const invalid =
        "error" in batch
          ? batch.error
          : market
            ? kalshiRepairPayloadError(market, ticker)
            : null;
      if (invalid) {
        if (source === "dflow") {
          const reason = invalid.replace(/^kalshi_public_/, "dflow_");
          causes.set(reason, (causes.get(reason) ?? 0) + 1);
        } else
          results.set(
            candidate.market_id,
            buildValidation(candidate, null, invalid),
          );
        continue;
      }
      if (!market) continue;
      const rawStatus = stringValue(market.status);
      const target = mapDflowStatusToUnified(rawStatus);
      if (positionsOnly && target !== "ACTIVE") {
        // Closing, pausing, a contested result or an incomplete settlement
        // must not remove the market from the next active-position check.
        const result = stringValue(market.result)?.toLowerCase();
        if (
          rawStatus?.toLowerCase() !== "finalized" ||
          (result !== "yes" && result !== "no") ||
          resolveDflowOutcome(market).resolvedOutcomePct !== null
        ) {
          results.set(candidate.market_id, {
            ...buildValidation(candidate, null, "kalshi_awaiting_final_result"),
            validation_state: "deferred",
          });
          continue;
        }
      }
      if (target === "ACTIVE") {
        if (source !== "dflow")
          results.set(candidate.market_id, {
            ...buildValidation(candidate, null, source + "_active"),
            validation_state: "verified",
          });
        continue;
      }
      results.set(
        candidate.market_id,
        buildValidation(
          candidate,
          target,
          source + "_" + (rawStatus ?? target).toLowerCase(),
          resolveDflowOutcome(market),
        ),
      );
    }
  }
  if (causes.size)
    console.warn(
      "[market:active-status-repair] Kalshi fallback",
      Object.fromEntries(causes),
    );
  return candidates.map(
    (c) =>
      results.get(c.market_id) ?? {
        ...buildValidation(c, null, "kalshi_not_found"),
        validation_state: "deferred" as const,
      },
  );
}

function buildValidation(
  candidate: CandidateRow,
  targetStatus: Exclude<UnifiedStatus, "ACTIVE"> | null,
  reason: string,
  outcome: SafeResolutionOutcome = {
    resolvedOutcome: null,
    resolvedOutcomePct: null,
  },
  polymarketSource: PolymarketSourceRepair | null = null,
): ValidationRow {
  return {
    ...candidate,
    current_status: "ACTIVE",
    target_status: targetStatus,
    validation_state: repairValidationState(targetStatus, reason),
    reason,
    resolved_outcome: outcome.resolvedOutcome,
    resolved_outcome_pct: outcome.resolvedOutcomePct,
    polymarket_source: polymarketSource,
  };
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const size = Math.max(1, Math.trunc(concurrency));
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  const run = async () => {
    while (true) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      if (currentIndex >= items.length) return;
      results[currentIndex] = await worker(items[currentIndex], currentIndex);
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, () => run()),
  );
  return results;
}

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

async function validateCandidates(
  candidates: CandidateRow[],
  args: Args,
): Promise<ValidationRow[]> {
  const timeoutMs = args.apiTimeoutSec * 1000;
  const polymarket = candidates.filter(
    (candidate) => candidate.venue === "polymarket",
  );
  const limitless = candidates.filter(
    (candidate) => candidate.venue === "limitless",
  );
  const kalshi = candidates.filter((candidate) => candidate.venue === "kalshi");
  const limitlessRateLimitBackoff = new SharedRateLimitBackoff({
    label: "limitless",
    logPrefix: "[market:active-status-repair]",
  });

  const [polymarketRows, limitlessRows, kalshiRows] = await Promise.all([
    mapWithConcurrency(polymarket, args.concurrency, (candidate) =>
      validatePolymarket(candidate, timeoutMs),
    ),
    mapWithConcurrency(limitless, args.concurrency, (candidate) =>
      validateLimitless(candidate, timeoutMs, limitlessRateLimitBackoff),
    ),
    mapWithConcurrency(
      chunkArray(kalshi, DFLOW_BATCH_SIZE),
      Math.max(1, Math.min(args.concurrency, 2)),
      (chunk) => validateKalshiChunk(chunk, timeoutMs),
    ).then((chunks) => chunks.flat()),
  ]);

  const byId = new Map<string, ValidationRow>();
  for (const row of [...polymarketRows, ...limitlessRows, ...kalshiRows]) {
    byId.set(row.market_id, row);
  }

  return candidates.map(
    (candidate) =>
      byId.get(candidate.market_id) ??
      buildValidation(candidate, null, "validation_missing"),
  );
}

async function queryCandidates(
  client: PoolClient,
  args: Args,
  cursor: RepairCursor | null,
  limit: number,
  cutoff: Date,
): Promise<CandidateRow[]> {
  const { rows } = await client.query<CandidateRow>(
    MARKET_REPAIR_CANDIDATES_SQL,
    [
      args.venues.length ? args.venues : null,
      cutoff,
      limit,
      cursor?.terminalAt ?? null,
      cursor?.marketId ?? null,
    ],
  );
  return rows;
}

async function loadCandidates(
  args: Args,
  cursor: RepairCursor | null,
  limit: number,
  cutoff: Date,
): Promise<CandidateRow[]> {
  const client = await pool.connect();
  try {
    await client.query("begin read only");
    await client.query("select set_config('statement_timeout', $1, true)", [
      `${args.statementTimeoutSec}s`,
    ]);
    const rows = await queryCandidates(client, args, cursor, limit, cutoff);
    await client.query("commit");
    return rows;
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

function summarizeRows(rows: ValidationRow[]): SummaryRow[] {
  const groups = new Map<
    string,
    {
      section: string;
      venue: string | null;
      targetStatus: string | null;
      reason: string;
      markets: number;
      oldest: Date | null;
      newest: Date | null;
    }
  >();

  function add(
    section: string,
    venue: string | null,
    targetStatus: string | null,
    reason: string,
    row: ValidationRow,
  ) {
    const key = [section, venue ?? "", targetStatus ?? "", reason].join(
      "\u0001",
    );
    const group = groups.get(key) ?? {
      section,
      venue,
      targetStatus,
      reason,
      markets: 0,
      oldest: null,
      newest: null,
    };
    group.markets += 1;
    if (!group.oldest || row.terminal_at < group.oldest) {
      group.oldest = row.terminal_at;
    }
    if (!group.newest || row.terminal_at > group.newest) {
      group.newest = row.terminal_at;
    }
    groups.set(key, group);
  }

  for (const row of rows) {
    add("candidate_by_venue", row.venue, null, "all", row);
    if (row.target_status) {
      add(
        "repair_by_venue_status_reason",
        row.venue,
        row.target_status,
        row.reason,
        row,
      );
    } else {
      add("skipped_by_venue_reason", row.venue, null, row.reason, row);
    }
    if (
      row.target_status &&
      hasSafeResolutionOutcome({
        resolvedOutcome: row.resolved_outcome,
        resolvedOutcomePct: row.resolved_outcome_pct,
      })
    ) {
      add(
        "repair_by_venue_outcome",
        row.venue,
        row.resolved_outcome ?? "SCALAR",
        row.reason,
        row,
      );
    }
  }

  return [...groups.values()]
    .sort(
      (a, b) =>
        [
          a.section.localeCompare(b.section),
          (a.venue ?? "").localeCompare(b.venue ?? ""),
          (a.targetStatus ?? "").localeCompare(b.targetStatus ?? ""),
          a.reason.localeCompare(b.reason),
        ].find((value) => value !== 0) ?? 0,
    )
    .map((row) => ({
      section: row.section,
      venue: row.venue,
      targetStatus: row.targetStatus,
      reason: row.reason,
      markets: String(row.markets),
      oldest: dateToString(row.oldest),
      newest: dateToString(row.newest),
    }));
}

function formatSampleRow(row: ValidationRow): Record<string, string | null> {
  return {
    marketId: row.market_id,
    venue: row.venue,
    currentStatus: row.current_status,
    targetStatus: row.target_status,
    reason: row.reason,
    resolvedOutcome: row.resolved_outcome,
    resolvedOutcomePct:
      row.resolved_outcome_pct == null
        ? null
        : String(row.resolved_outcome_pct),
    eventId: row.event_id,
    terminalAt: dateToString(row.terminal_at),
    title: row.title,
  };
}

function buildReport(args: Args, validations: ValidationRow[]) {
  const repairable = validations.filter((row) => row.target_status !== null);
  const outcomeRepairable = repairable.filter((row) =>
    hasSafeResolutionOutcome({
      resolvedOutcome: row.resolved_outcome,
      resolvedOutcomePct: row.resolved_outcome_pct,
    }),
  );
  const polymarketSourceRepairable = repairable.filter(
    (row) => row.polymarket_source !== null,
  );
  return {
    args,
    candidateCount: validations.length,
    repairableCount: repairable.length,
    outcomeRepairableCount: outcomeRepairable.length,
    polymarketSourceRepairableCount: polymarketSourceRepairable.length,
    skippedCount: validations.length - repairable.length,
    summary: summarizeRows(validations),
    repairableSamples: repairable.slice(0, args.sampleLimit),
    allSamples: validations.slice(0, args.sampleLimit),
  };
}

async function countTempRows(
  client: PoolClient,
  label: string,
  tableName: string,
): Promise<CountRow> {
  const { rows } = await client.query<{ rows: string }>(
    `select count(*)::text as rows from ${tableName}`,
  );
  return { label, rows: rows[0]?.rows ?? "0" };
}

async function countRows(
  client: PoolClient,
  label: string,
  sql: string,
): Promise<CountRow> {
  const { rows } = await client.query<{ rows: string }>(sql);
  return { label, rows: rows[0]?.rows ?? "0" };
}

async function updateAndCount(
  client: PoolClient,
  label: string,
  updateSql: string,
): Promise<CountRow> {
  const { rows } = await client.query<{ rows: string }>(
    `
      with updated as (
        ${updateSql}
        returning 1
      )
      select count(*)::text as rows from updated
    `,
  );
  return { label, rows: rows[0]?.rows ?? "0" };
}

async function materializeRepairSet(
  client: PoolClient,
  validations: ValidationRow[],
): Promise<CountRow[]> {
  const repairable = validations.filter((row) => row.target_status !== null);
  const payload = JSON.stringify(
    repairable.map((row) => ({
      market_id: row.market_id,
      venue: row.venue,
      venue_market_id: row.venue_market_id,
      event_id: row.event_id,
      current_status: row.current_status,
      target_status: row.target_status,
      reason: row.reason,
      resolved_outcome: row.resolved_outcome,
      resolved_outcome_pct: row.resolved_outcome_pct,
      polymarket_source: row.polymarket_source,
    })),
  );

  await client.query(
    `
      create temp table tmp_market_active_status_repair on commit drop as
      select
        value->>'market_id' as market_id,
        value->>'venue' as venue,
        value->>'venue_market_id' as venue_market_id,
        value->>'event_id' as event_id,
        value->>'current_status' as current_status,
        value->>'target_status' as target_status,
        value->>'reason' as reason,
        nullif(value->>'resolved_outcome', '') as resolved_outcome,
        (value->>'resolved_outcome_pct')::numeric as resolved_outcome_pct,
        (value->'polymarket_source')->>'outcome_prices' as polymarket_source_outcome_prices,
        ((value->'polymarket_source')->>'active')::boolean as polymarket_source_active,
        ((value->'polymarket_source')->>'closed')::boolean as polymarket_source_closed,
        ((value->'polymarket_source')->>'archived')::boolean as polymarket_source_archived,
        ((value->'polymarket_source')->>'accepting_orders')::boolean as polymarket_source_accepting_orders,
        (value->'polymarket_source')->>'resolution_source' as polymarket_source_resolution_source,
        (value->'polymarket_source')->>'resolved_by' as polymarket_source_resolved_by,
        (value->'polymarket_source')->'raw' as polymarket_source_raw
      from jsonb_array_elements($1::jsonb) as value
      where value->>'target_status' is not null
    `,
    [payload],
  );

  await client.query(
    `
      create temp table tmp_market_active_status_repair_events on commit drop as
      select distinct event_id
      from tmp_market_active_status_repair
    `,
  );

  return [
    await countTempRows(
      client,
      "live_validated_repairable_markets",
      "tmp_market_active_status_repair",
    ),
    await countTempRows(
      client,
      "events_touched",
      "tmp_market_active_status_repair_events",
    ),
    await countRows(
      client,
      "live_validated_repairable_outcomes",
      `
        select count(*)::text as rows
        from tmp_market_active_status_repair
        where resolved_outcome is not null
           or resolved_outcome_pct is not null
      `,
    ),
    await countRows(
      client,
      "polymarket_source_repairable",
      `
        select count(*)::text as rows
        from tmp_market_active_status_repair
        where venue = 'polymarket'
          and polymarket_source_raw is not null
      `,
    ),
  ];
}

async function updateOutcomesAndReturnMarketRefs(
  client: PoolClient,
): Promise<RepairMarketRef[]> {
  const { rows } = await client.query<{ id: string; venue: string | null }>(
    `
      update unified_markets m
      set resolved_outcome = r.resolved_outcome,
          resolved_outcome_pct = r.resolved_outcome_pct,
          updated_at_db = now()
      from tmp_market_active_status_repair r
      where m.id = r.market_id
        and (r.resolved_outcome is not null or r.resolved_outcome_pct is not null)
        and m.status = r.target_status::unified_status
        and m.resolved_outcome is null
        and m.resolved_outcome_pct is null
      returning m.id, m.venue::text as venue
    `,
  );
  return rows.map((row) => ({ marketId: row.id, venue: row.venue }));
}

async function runUpdates(client: PoolClient): Promise<{
  outcomeMarketIds: string[];
  outcomeMarketRefs: RepairMarketRef[];
  updateCounts: CountRow[];
}> {
  const marketCount = await updateAndCount(
    client,
    "unified_markets_status",
    `
      update unified_markets m
      set status = r.target_status::unified_status,
          metadata = coalesce(m.metadata, '{}'::jsonb) || jsonb_strip_nulls(jsonb_build_object(
            'version', r.polymarket_source_raw->'version',
            'resolutionStatus', r.polymarket_source_raw->'resolutionStatus',
            'outcomePrices', r.polymarket_source_raw->'outcomePrices'
          )),
          updated_at_db = now()
      from tmp_market_active_status_repair r
      where m.id = r.market_id
        and m.status = r.current_status::unified_status
        and r.target_status in ('CLOSED', 'SETTLED', 'ARCHIVED')
    `,
  );

  const outcomeMarketRefs = await updateOutcomesAndReturnMarketRefs(client);
  const outcomeMarketIds = outcomeMarketRefs.map((ref) => ref.marketId);
  const outcomeCount = {
    label: "unified_markets_outcome",
    rows: String(outcomeMarketIds.length),
  };

  const polymarketSourceCount = await updateAndCount(
    client,
    "polymarket_markets_source",
    `
      update polymarket_markets pm
      set outcome_prices = coalesce(r.polymarket_source_outcome_prices, pm.outcome_prices),
          active = coalesce(r.polymarket_source_active, pm.active),
          closed = coalesce(r.polymarket_source_closed, pm.closed),
          archived = coalesce(r.polymarket_source_archived, pm.archived),
          accepting_orders = coalesce(r.polymarket_source_accepting_orders, pm.accepting_orders),
          resolution_source = coalesce(r.polymarket_source_resolution_source, pm.resolution_source),
          resolved_by = coalesce(r.polymarket_source_resolved_by, pm.resolved_by),
          raw = (coalesce(pm.raw, '{}'::jsonb) - 'umaResolutionStatus') || jsonb_strip_nulls(r.polymarket_source_raw),
          updated_at_db = now()
      from tmp_market_active_status_repair r
      where r.venue = 'polymarket'
        and r.polymarket_source_raw is not null
        and pm.id = r.venue_market_id
        and (
          pm.outcome_prices is distinct from coalesce(r.polymarket_source_outcome_prices, pm.outcome_prices)
          or pm.active is distinct from coalesce(r.polymarket_source_active, pm.active)
          or pm.closed is distinct from coalesce(r.polymarket_source_closed, pm.closed)
          or pm.archived is distinct from coalesce(r.polymarket_source_archived, pm.archived)
          or pm.accepting_orders is distinct from coalesce(r.polymarket_source_accepting_orders, pm.accepting_orders)
          or pm.resolution_source is distinct from coalesce(r.polymarket_source_resolution_source, pm.resolution_source)
          or pm.resolved_by is distinct from coalesce(r.polymarket_source_resolved_by, pm.resolved_by)
          or pm.raw is distinct from ((coalesce(pm.raw, '{}'::jsonb) - 'umaResolutionStatus') || jsonb_strip_nulls(r.polymarket_source_raw))
        )
    `,
  );

  const eventCount = await updateAndCount(
    client,
    "unified_events",
    `
      update unified_events e
      set status = agg.target_status::unified_status,
          updated_at_db = now()
      from (
        select
          touched.event_id,
          case
            when bool_or(m.status = 'ACTIVE'::unified_status) then 'ACTIVE'
            when bool_or(m.status = 'SETTLED'::unified_status) then 'SETTLED'
            when bool_or(m.status = 'CLOSED'::unified_status) then 'CLOSED'
            when bool_or(m.status = 'ARCHIVED'::unified_status) then 'ARCHIVED'
            else 'CLOSED'
          end as target_status
        from tmp_market_active_status_repair_events touched
        left join unified_markets m on m.event_id = touched.event_id
        group by touched.event_id
      ) agg
      where e.id = agg.event_id
        and e.status is distinct from agg.target_status::unified_status
    `,
  );

  return {
    outcomeMarketIds,
    outcomeMarketRefs,
    updateCounts: [
      marketCount,
      outcomeCount,
      polymarketSourceCount,
      eventCount,
    ],
  };
}

async function executeRepair(
  args: Pick<Args, "statementTimeoutSec">,
  validations: ValidationRow[],
  client: PoolClient,
  heldChanges?: HeldChange[],
): Promise<{
  outcomeMarketIds: string[];
  outcomeMarketRefs: RepairMarketRef[];
  selectionCounts: CountRow[];
  updateCounts: CountRow[];
}> {
  try {
    await client.query("begin");
    await client.query("select set_config('statement_timeout', $1, true)", [
      `${args.statementTimeoutSec}s`,
    ]);
    const lockResult = await client.query<{ locked: boolean }>(
      "select pg_try_advisory_xact_lock(hashtext('market_active_status_repair')) as locked",
    );
    if (!lockResult.rows[0]?.locked) {
      throw new Error("ACTIVE status repair aborted: another run is active");
    }

    const selectionCounts = await materializeRepairSet(
      client,
      heldChanges ? await prepareHeldChanges(client, heldChanges) : validations,
    );
    const { outcomeMarketIds, outcomeMarketRefs, updateCounts } =
      await runUpdates(client);

    await client.query("commit");
    return {
      outcomeMarketIds,
      outcomeMarketRefs,
      selectionCounts,
      updateCounts,
    };
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  }
}

function jsonReport(
  args: Args,
  validations: ValidationRow[],
  startedAt: number,
  execution?: {
    metricsCounts?: CountRow[];
    selectionCounts: CountRow[];
    updateCounts: CountRow[];
  },
) {
  const report = buildReport(args, validations);
  return {
    ...report,
    durationMs: Date.now() - startedAt,
    summary: report.summary,
    repairableSamples: report.repairableSamples.map(formatSampleRow),
    allSamples: report.allSamples.map(formatSampleRow),
    ...(execution ?? {}),
  };
}

async function processBatch(
  args: Args,
  validations: ValidationRow[],
  client: PoolClient,
  reports: unknown[],
): Promise<void> {
  const startedAt = Date.now();

  if (args.execute) {
    const { outcomeMarketIds, outcomeMarketRefs, ...execution } =
      await executeRepair(args, validations, client);
    const metricsCounts = await refreshWalletMetricsForMarkets(pool, {
      enabled: !args.skipRefreshWalletMetrics,
      marketRefs: outcomeMarketRefs,
      statementTimeoutSec: args.statementTimeoutSec,
      logPrefix: "[market:active-status-repair]",
    }).catch((error: unknown) => {
      console.error(
        "[market:active-status-repair] statuses already committed; wallet metrics refresh failed",
        { outcomeMarketIds },
      );
      throw error;
    });
    if (args.json) {
      reports.push(
        jsonReport(args, validations, startedAt, {
          ...execution,
          metricsCounts,
        }),
      );
      return;
    }

    console.log("[market:active-status-repair] execute live-validated update", {
      cutoffDays: args.cutoffDays,
      limit: args.limit,
      candidateCount: validations.length,
      repairableCount: validations.filter((row) => row.target_status !== null)
        .length,
      outcomeRepairableCount: validations.filter(
        (row) =>
          row.target_status !== null &&
          hasSafeResolutionOutcome({
            resolvedOutcome: row.resolved_outcome,
            resolvedOutcomePct: row.resolved_outcome_pct,
          }),
      ).length,
      polymarketSourceRepairableCount: validations.filter(
        (row) => row.target_status !== null && row.polymarket_source !== null,
      ).length,
      venues: args.venues.length > 0 ? args.venues : "all",
      concurrency: args.concurrency,
      apiTimeoutSec: args.apiTimeoutSec,
      statementTimeoutSec: args.statementTimeoutSec,
      refreshWalletMetrics: !args.skipRefreshWalletMetrics,
    });
    logSection("summary");
    console.table(buildReport(args, validations).summary);
    logSection("selection counts");
    console.table(execution.selectionCounts);
    logSection("update counts");
    console.table(execution.updateCounts);
    if (metricsCounts.length > 0) {
      logSection("wallet metrics");
      console.table(metricsCounts);
    }
    console.log("[market:active-status-repair] done", {
      durationMs: Date.now() - startedAt,
      readOnly: false,
    });
    return;
  }

  const report = buildReport(args, validations);
  if (args.json) {
    reports.push(jsonReport(args, validations, startedAt));
    return;
  }

  console.log("[market:active-status-repair] live-validator dry run", {
    cutoffDays: args.cutoffDays,
    limit: args.limit,
    sampleLimit: args.sampleLimit,
    candidateCount: report.candidateCount,
    repairableCount: report.repairableCount,
    outcomeRepairableCount: report.outcomeRepairableCount,
    polymarketSourceRepairableCount: report.polymarketSourceRepairableCount,
    skippedCount: report.skippedCount,
    venues: args.venues.length > 0 ? args.venues : "all",
    concurrency: args.concurrency,
    apiTimeoutSec: args.apiTimeoutSec,
    statementTimeoutSec: args.statementTimeoutSec,
  });
  logSection("summary");
  console.table(report.summary);
  logSection("repairable samples");
  console.table(report.repairableSamples.map(formatSampleRow));
  logSection("all candidate samples");
  console.table(report.allSamples.map(formatSampleRow));
  console.log("[market:active-status-repair] done", {
    durationMs: Date.now() - startedAt,
    readOnly: true,
  });
}

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  if (hasFlag(rawArgs, "help")) {
    printUsage();
    return;
  }
  const args = parseArgs(rawArgs);
  assertExecutionFlags(args);
  if (
    (!args.venues.length || args.venues.includes("kalshi")) &&
    !hasFlag(rawArgs, "force-kalshi") &&
    !(await priceRefreshAllowed(pool, "dflow"))
  ) {
    args.venues = (
      args.venues.length ? args.venues : [...ALLOWED_VENUES]
    ).filter((v) => v !== "kalshi");
    if (!args.venues.length) {
      console.log(
        args.json
          ? JSON.stringify({ skipped: "kalshi_indexer_off", batches: [] })
          : "[market:active-status-repair] skipped: Kalshi indexer off",
      );
      return;
    }
  }
  if (args.execute && !env.redisUrl)
    throw new Error("REDIS_URL required to checkpoint repair progress");
  const client = await pool.connect();
  const redis = env.redisUrl
    ? createClient({
        url: env.redisUrl,
        socket: { connectTimeout: 5000, reconnectStrategy: false },
        disableOfflineQueue: true,
      })
    : null;
  redis?.on("error", () =>
    console.error("[market:active-status-repair] Redis connection failed"),
  );
  try {
    // Hold the same lock as the update transaction across selection, API checks
    // and checkpoints. The transaction re-enters it on this SAME connection.
    if (args.execute) {
      const result = await client.query<{ locked: boolean }>(
        "select pg_try_advisory_lock(hashtext('market_active_status_repair')) as locked",
      );
      if (!result.rows[0]?.locked)
        throw new Error("Another market status repair is running");
    }
    if (redis) {
      await redis.connect();
      await redis.ping();
    }
    const key = repairCursorKey(args.venues, args.cutoffDays);
    const cursor = args.fromStart
      ? null
      : parseRepairCursor(redis ? await redis.get(key) : null);
    const cutoff = new Date(Date.now() - args.cutoffDays * 86400_000);
    const reports: unknown[] = [];
    let deferred = 0;
    let errors = 0;
    let batches = 0;
    const sweep = await runRepairSweep({
      cursor,
      limit: args.limit,
      batchSize: args.batchSize,
      load: (after, limit) => loadCandidates(args, after, limit, cutoff),
      process: async (candidates) => {
        const validations = await validateCandidates(candidates, args);
        const counts = summarizeRepairValidations(validations);
        deferred += counts.deferred;
        errors += counts.errors;
        if (counts.errors && args.venues.includes("kalshi")) {
          const failed = validations.filter(
            (row) => row.venue === "kalshi" && row.validation_state === "error",
          );
          if (failed.length)
            console.warn("[market:active-status-repair] Kalshi unverified", {
              count: failed.length,
              reasons: [...new Set(failed.map((row) => row.reason))],
            });
        }
        if (counts.errors === validations.length) {
          throw new Error(
            "Entire repair page failed validation; stopped without advancing its checkpoint",
          );
        }
        await processBatch(args, validations, client, reports);
        batches += 1;
      },
      checkpoint: async (next) => {
        if (!args.execute || !redis) return;
        if (next) await redis.set(key, JSON.stringify(next));
        else await redis.del(key);
      },
    });
    const summary = {
      ...sweep,
      batches,
      unverified: deferred + errors,
      deferred,
      errors,
      status: errors
        ? "partial_error"
        : deferred
          ? "completed_with_deferred"
          : "ok",
      readOnly: !args.execute,
    };
    if (args.json)
      console.log(
        JSON.stringify({ args, batches: reports, sweep: summary }, null, 2),
      );
    else console.log("[market:active-status-repair] sweep", summary);
    if (deferred) {
      console.warn(
        "[market:active-status-repair] DEFERRED: missing upstream records remain unchanged; retry on next sweep",
        { deferred },
      );
    }
    if (errors) {
      console.error(
        "[market:active-status-repair] PARTIAL: unverified markets remain unchanged and will be revisited next sweep",
      );
      process.exitCode = 1;
    }
  } finally {
    // Destroying this dedicated session releases its advisory lock even if
    // rollback/unlock or Redis shutdown fails. Never return a locked session.
    client.release(true);
    if (redis?.isOpen) redis.destroy();
  }
}

export const HELD_KALSHI_SQL = `
SELECT m.id AS market_id, m.venue::text AS venue, m.venue_market_id,
       m.slug, m.event_id, m.title, coalesce(m.close_time, m.expiration_time) AS terminal_at,
       ''::text AS cursor_terminal_at, m.status AS held_status, m.market_ledger,
       m.redemption_status, m.resolved_outcome AS previous_result,
       held.yes_ids, held.no_ids
FROM (
  SELECT t.market_id, array_agg(DISTINCT t.token_id) FILTER (WHERE t.side = 'YES') AS yes_ids,
         array_agg(DISTINCT t.token_id) FILTER (WHERE t.side = 'NO') AS no_ids
  FROM positions p
  JOIN unified_tokens t ON t.token_id = p.token_id AND t.venue = 'kalshi'
  WHERE p.venue = 'kalshi' AND p.position_scope = 'own' AND p.size > 0
  GROUP BY t.market_id
) AS held
JOIN unified_markets m ON m.id = held.market_id AND m.venue = 'kalshi'
WHERE m.status IN ('ACTIVE','CLOSED','SETTLED') AND m.venue_market_id IS NOT NULL
  AND m.resolved_outcome_pct IS NULL
  AND (m.resolved_outcome IS NULL OR (m.resolved_outcome IN ('YES','NO') AND m.redemption_status = 'pending'))
ORDER BY m.id`;

type HeldMarket = CandidateRow & {
  held_status: UnifiedStatus;
  market_ledger: string | null;
  redemption_status: string | null;
  previous_result: string | null;
  yes_ids: string[] | null;
  no_ids: string[] | null;
};

// A public outcome cannot open Solana redemption. Ask only for contracts
// with confirmed results; a missing/denied batch is retried on the next pass.
function hasOpenRedemption(
  held: HeldMarket,
  result: string,
  batch: KalshiBatch,
) {
  if (!("byTicker" in batch)) return false;
  const market = batch.byTicker.get(held.venue_market_id.trim().toUpperCase());
  if (
    !market ||
    !isRecord(market.accounts) ||
    !["finalized", "settled", "determined", "resolved"].includes(
      stringValue(market.status)?.toLowerCase() ?? "",
    ) ||
    stringValue(market.result)?.toUpperCase() !== result ||
    resolveDflowOutcome(market).resolvedOutcomePct !== null
  )
    return false;
  const instrument = market.accounts[env.solanaUsdcMint];
  if (
    !isRecord(instrument) ||
    !held.market_ledger ||
    instrument.marketLedger !== held.market_ledger ||
    stringValue(instrument.redemptionStatus)?.toLowerCase() !== "open"
  )
    return false;
  const yes = stringValue(instrument.yesMint);
  const no = stringValue(instrument.noMint);
  return Boolean(
    yes &&
    no &&
    yes !== no &&
    (held.yes_ids?.length || held.no_ids?.length) &&
    (held.yes_ids ?? []).every((id) => id === "sol:" + yes) &&
    (held.no_ids ?? []).every((id) => id === "sol:" + no),
  );
}

type HeldChange = {
  held: HeldMarket;
  validation: ValidationRow;
};

// Lock and compare before including a held contract in the existing atomic
// market + event repair. Never overwrite newer results / ledger transitions.
async function prepareHeldChanges(client: PoolClient, changes: HeldChange[]) {
  const validated: ValidationRow[] = [];
  for (const { held, validation } of changes) {
    const changed = await client.query(
      `
      UPDATE unified_markets m SET redemption_status = $1, updated_at_db = now()
      WHERE m.id = $2 AND m.venue = 'kalshi' AND m.venue_market_id = $3
        AND m.status = $4::unified_status AND m.market_ledger IS NOT DISTINCT FROM $5
        AND m.redemption_status IS NOT DISTINCT FROM $6
        AND m.resolved_outcome IS NOT DISTINCT FROM $7 AND m.resolved_outcome_pct IS NULL
      RETURNING m.id`,
      [
        "open",
        held.market_id,
        held.venue_market_id,
        held.held_status,
        held.market_ledger,
        held.redemption_status,
        held.previous_result,
      ],
    );
    if (changed.rowCount)
      validated.push({ ...validation, current_status: held.held_status });
  }
  return validated;
}

export async function checkHeldKalshiMarkets(db: Pool, apply = false) {
  const reader = await db.connect();
  let rows: HeldMarket[];
  try {
    await reader.query("BEGIN READ ONLY");
    await reader.query("SET LOCAL statement_timeout = '15s'");
    rows = (await reader.query<HeldMarket>(HELD_KALSHI_SQL)).rows;
  } finally {
    try {
      await reader.query("ROLLBACK");
    } finally {
      reader.release();
    }
  }
  const summary = {
    checked: rows.length,
    active: 0,
    finalized: 0,
    redemptionPending: 0,
    deferred: 0,
    errors: 0,
    updated: 0,
  };
  for (const batch of chunkArray(rows, DFLOW_BATCH_SIZE)) {
    const validated = await validateKalshiChunk(batch, 8000, true);
    const confirmed: ValidationRow[] = [];
    for (const row of validated) {
      if (row.validation_state === "error") summary.errors++;
      else if (row.validation_state === "deferred") summary.deferred++;
      else if (row.target_status === null) summary.active++;
      else {
        summary.finalized++;
        confirmed.push(row);
      }
    }
    if (!confirmed.length) continue;
    const native = await fetchRepairBatch(
      confirmed.map((row) => row.venue_market_id),
      8000,
      "dflow",
    );
    const changes: HeldChange[] = [];
    for (const validation of confirmed) {
      const held = batch.find(
        (item) => item.market_id === validation.market_id,
      );
      const result = validation.resolved_outcome;
      if (
        !held ||
        !result ||
        (held.previous_result && held.previous_result !== result) ||
        (held.redemption_status &&
          !["pending", "closed", "open"].includes(
            held.redemption_status.toLowerCase(),
          ))
      ) {
        summary.deferred++;
        continue;
      }
      // Loss-close also consumes resolved_outcome. Do not write even a
      // provisional result until the native instrument independently agrees.
      if (!hasOpenRedemption(held, result, native)) {
        summary.redemptionPending++;
        continue;
      }
      changes.push({ held, validation });
    }
    if (!apply || !changes.length) continue;
    const client = await db.connect();
    try {
      const result = await executeRepair(
        { statementTimeoutSec: 15 },
        [],
        client,
        changes,
      );
      summary.updated += result.outcomeMarketIds.length;
    } finally {
      client.release();
    }
  }
  return summary;
}

export const marketRepairValidationTestHooks = {
  validateLimitless,
  validateKalshiChunk,
  buildValidation,
};

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main()
    .catch((error) => {
      console.error("[market:active-status-repair] failed", error);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}
