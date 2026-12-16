import {
  chunkArray,
  bookCheck,
  moonDepthKey,
  moonDemandKey,
  moonTopDemandKey,
  moonUrgentDemandKey,
  ACK_MOON_TOP,
  WRITE_MOON_DEPTH,
  MOON_DEPTH_TTL_SEC,
  MOON_URGENT_DEPTH_HINTS_KEY,
  MOON_URGENT_DEPTH_SEC,
  MOON_URGENT_DEPTH_SLOTS,
  HOLDER_DEPTH_CAP,
  HOLDER_DEPTH_WINDOW_MS,
  readPolymarketIndexedAssets,
  type GammaVersion,
} from "@hunch/shared";
import { runGammaHotLanes, runGammaV2CatchUp } from "./gamma-sync.js";
import {
  GAMMA_EVENT_REPAIR_KEY,
  repairGammaEvents,
} from "./gamma-event-repair.js";
import { ensureRedis, redis } from "./redis.js";
import { env } from "./env.js";
import {
  fetchEventsByIds,
  fetchEventsByIdsDetailed,
  fetchMarketById,
  fetchEventsPage,
  iterateEventPages,
} from "./gammaClient.js";
import { postBooksOnce } from "./clobClient.js";
import {
  mapPolymarketEventRow,
  mapPolymarketMarketRow,
  mapToUnifiedEvent,
  mapToUnifiedMarket,
} from "./mappers.js";
import {
  flushUnifiedBookTopLatestTouches,
  writeResolvedTerminalTokenTops,
  writeUnifiedBookTops,
  type UnifiedEventRow,
  type UnifiedMarketRow,
} from "@hunch/db";
import {
  type UpsertEventsConsistentlyResult,
  type UpsertMarketsConsistentlyResult,
  upsertEventsConsistently,
  upsertMarketsConsistently,
} from "./consistentUpserts.js";
import {
  buildEmbeddingEventTitles,
  claimDuePriceRefreshTokens,
  claimDueUrgentPriceRefreshWithPreference,
  clampHotTokenProbeLimit,
  enqueueEmbedItems,
  filterStalePriceRefreshTokens,
  getPriceRefreshQueueBacklog,
  isPgSetupIssue,
  publishMarketState,
  publishMarketUpdate,
  requeuePriceRefreshTokens,
  selectRecentHotTokenIds,
  type EmbedQueueItem,
  type PriceRefreshQueueClaimSide,
  type PriceRefreshRedis,
  type PriceRefreshPriority,
} from "@hunch/infra";
import { pool } from "./db.js";
import {
  PolymarketEvent,
  PolymarketMarket,
  type TEvent,
  type TPolymarketEvent,
  type TPolymarketMarket,
} from "./types.js";
import { log } from "./log.js";
import PQueue from "p-queue";
import {
  getPolymarketEventsOffset,
  resetPolymarketEventsOffset,
  setPolymarketEventsOffset,
  getPolymarketV2Checkpoint,
  setPolymarketV2Checkpoint,
} from "./cursor.js";

function parsePrice(value: unknown): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function bestBid(levels: Array<{ price: string }> | undefined): number | null {
  if (!levels || levels.length === 0) return null;
  let best: number | null = null;
  for (const level of levels) {
    const p = parsePrice(level.price);
    if (p == null) continue;
    if (best == null || p > best) best = p;
  }
  return best;
}

function bestAsk(levels: Array<{ price: string }> | undefined): number | null {
  if (!levels || levels.length === 0) return null;
  let best: number | null = null;
  for (const level of levels) {
    const p = parsePrice(level.price);
    if (p == null) continue;
    if (best == null || p < best) best = p;
  }
  return best;
}

function clobTokenPair(market: TPolymarketMarket): {
  yes: string | null;
  no: string | null;
} {
  const assets = readPolymarketIndexedAssets(market).assetIds;
  return { yes: assets[0] ?? null, no: assets[1] ?? null };
}

function publishedMarketStatus(
  market: ReturnType<typeof mapToUnifiedMarket> | undefined,
): string | null {
  if (!market) return null;
  if (market.resolved_outcome || market.resolved_outcome_pct != null) {
    return "SETTLED";
  }
  return market.status ?? null;
}

type MarketUpdateEventMetrics = Pick<
  UnifiedEventRow,
  "volume_total" | "volume_24h" | "liquidity" | "open_interest"
>;

function logEventUpsertStats(
  context: "processEvents" | "refreshMarketRefs",
  events: number,
  result: UpsertEventsConsistentlyResult,
): void {
  const stats = {
    telemetryVersion: 1,
    observedAt: new Date().toISOString(),
    kind: "events",
    context,
    events,
    unifiedInputRows: result.unified.inputRows,
    unifiedDedupedRows: result.unified.dedupedRows,
    unifiedChangedRows: result.unified.changedRows,
    unifiedSkippedRows: result.unified.skippedRows,
    unifiedUpsertedRows: result.unified.upsertedRows,
    unifiedBatches: result.unified.batches,
    unifiedChangeReasons: result.unified.changeReasons,
    polymarketInputRows: result.polymarket.inputRows,
    polymarketDedupedRows: result.polymarket.dedupedRows,
    polymarketChangedRows: result.polymarket.changedRows,
    polymarketSkippedRows: result.polymarket.skippedRows,
    polymarketUpsertedRows: result.polymarket.upsertedRows,
    polymarketBatches: result.polymarket.batches,
    polymarketChangeReasons: result.polymarket.changeReasons,
    ...result.timings,
    unifiedPayloadBytes: result.payloadBytes.unified,
    polymarketPayloadBytes: result.payloadBytes.polymarket,
    totalPayloadBytes: result.payloadBytes.total,
  };
  log.info("Polymarket event upsert stats", JSON.stringify(stats));
}

function logMarketUpsertStats(
  context: "processEvents" | "refreshMarketRefs",
  markets: number,
  result: UpsertMarketsConsistentlyResult,
): void {
  const stats = {
    telemetryVersion: 1,
    observedAt: new Date().toISOString(),
    kind: "markets",
    context,
    markets,
    polymarketInputRows: result.polymarket.inputRows,
    polymarketDedupedRows: result.polymarket.dedupedRows,
    polymarketChangedRows: result.polymarket.changedRows,
    polymarketSkippedRows: result.polymarket.skippedRows,
    polymarketUpsertedRows: result.polymarket.upsertedRows,
    polymarketBatches: result.polymarket.batches,
    polymarketChangeReasons: result.polymarket.changeReasons,
    unifiedInputRows: result.unified.inputRows,
    unifiedDedupedRows: result.unified.dedupedRows,
    unifiedChangedRows: result.unified.changedRows,
    unifiedSkippedRows: result.unified.skippedRows,
    unifiedUpsertedRows: result.unified.upsertedRows,
    unifiedBatches: result.unified.batches,
    unifiedTokenSyncMarketCount: result.unified.tokenSyncMarketCount,
    unifiedChangeReasons: result.unified.changeReasons,
    unifiedTimings: result.unified.timings,
    ...result.timings,
    unifiedPayloadBytes: result.payloadBytes.unified,
    polymarketPayloadBytes: result.payloadBytes.polymarket,
    totalPayloadBytes: result.payloadBytes.total,
  };
  log.info("Polymarket market upsert stats", JSON.stringify(stats));
}

async function publishPolymarketMarketUpdates(
  rows: Array<{
    sourceMarket: TPolymarketMarket;
    market: UnifiedMarketRow;
    event?: MarketUpdateEventMetrics;
  }>,
): Promise<void> {
  if (!rows.length) return;

  const tsMs = Date.now();
  const q = new PQueue({ concurrency: 20 });
  await Promise.all(
    rows.map(({ sourceMarket, market, event }) => {
      const { yes, no } = clobTokenPair(sourceMarket);
      return q.add(() =>
        publishMarketUpdate({
          redis,
          venue: "polymarket",
          tokenIds: [yes, no],
          marketId: market.id,
          eventId: market.event_id,
          conditionId: market.condition_id ?? null,
          volumeTotal: market.volume_total,
          volume24h: market.volume_24h,
          liquidity: market.liquidity,
          openInterest: market.open_interest,
          lastPrice: market.last_price,
          status: publishedMarketStatus(market),
          acceptingOrders:
            typeof sourceMarket.acceptingOrders === "boolean"
              ? sourceMarket.acceptingOrders
              : null,
          resolvedOutcome: market.resolved_outcome ?? null,
          resolvedOutcomePct: market.resolved_outcome_pct ?? null,
          eventVolumeTotal: event?.volume_total,
          eventVolume24h: event?.volume_24h,
          eventLiquidity: event?.liquidity,
          eventOpenInterest: event?.open_interest,
          tsMs,
        }),
      );
    }),
  );
}

async function publishPolymarketTerminalTops(
  rows: Array<{
    sourceMarket: TPolymarketMarket;
    market: UnifiedMarketRow;
  }>,
): Promise<number> {
  const observedAt = new Date();
  const tsMs = observedAt.getTime();
  const multi = redis.multi();
  let tokensPublished = 0;

  for (const row of rows) {
    if (
      !row.market.resolved_outcome &&
      row.market.resolved_outcome_pct == null
    ) {
      continue;
    }
    const { yes, no } = clobTokenPair(row.sourceMarket);
    if (!yes && !no) continue;

    const result = await writeResolvedTerminalTokenTops(pool, {
      marketId: row.market.id,
      noTokenId: no,
      observedAt,
      resolvedOutcome: row.market.resolved_outcome ?? null,
      resolvedOutcomePct: row.market.resolved_outcome_pct ?? null,
      yesTokenId: yes,
    });

    for (const tokenPrice of result.tokenPrices) {
      const tick = {
        token_id: tokenPrice.tokenId,
        best_bid: tokenPrice.price,
        best_ask: tokenPrice.price,
        ts: tsMs,
      };
      const tickJson = JSON.stringify(tick);
      multi.set(`top:${tokenPrice.tokenId}`, tickJson, { EX: 60 });
      multi.publish(`prices:${tokenPrice.tokenId}`, tickJson);
      tokensPublished += 1;
    }
  }

  if (tokensPublished > 0) await multi.exec();
  return tokensPublished;
}

type SyncCounters = {
  processedEvents: number;
  processedMarkets: number;
  pages: number;
};

type ProcessResult = {
  processedEvents: number;
  processedMarkets: number;
  timings?: Record<string, number>;
};

function createTimings(): Record<string, number> {
  return {};
}

async function timedPhase<T>(
  timings: Record<string, number>,
  phase: string,
  run: () => Promise<T>,
  context: Record<string, unknown> = {},
): Promise<T> {
  const startedAt = Date.now();
  try {
    return await run();
  } finally {
    recordPhaseDuration(timings, phase, Date.now() - startedAt, context);
  }
}

function recordPhaseDuration(
  timings: Record<string, number>,
  phase: string,
  durationMs: number,
  context: Record<string, unknown> = {},
): void {
  timings[phase] = (timings[phase] ?? 0) + durationMs;
  if (durationMs >= env.slowPhaseWarnMs) {
    log.warn("Polymarket slow phase", {
      phase,
      durationMs,
      ...context,
    });
  }
}

async function hasAnyPolymarketData(): Promise<boolean> {
  const { rows } = await pool.query("select 1 from polymarket_events limit 1");
  return rows.length > 0;
}

async function processEvents(events: unknown[]): Promise<ProcessResult> {
  const parsedEvents: TPolymarketEvent[] = [];
  const skippedIds: string[] = [];

  for (const e of events) {
    try {
      const polyEvent = PolymarketEvent.parse(e);
      parsedEvents.push(polyEvent);
    } catch (err) {
      if (isPgSetupIssue(err)) throw err;
      const id = (() => {
        if (typeof e !== "object" || e === null) return "?";
        if (!("id" in e)) return "?";
        const raw = (e as { id?: unknown }).id;
        return typeof raw === "string" ? raw : "?";
      })();
      log.warn(`Failed to process event ${id}:`, err);
      if (id !== "?") skippedIds.push(id);
    }
  }

  if (skippedIds.length) {
    await redis.zAdd(
      GAMMA_EVENT_REPAIR_KEY,
      skippedIds.map((value) => ({ value, score: Date.now() })),
    );
  }

  if (!parsedEvents.length) return { processedEvents: 0, processedMarkets: 0 };

  const timings = createTimings();
  const polymarketEventRows = parsedEvents.map(mapPolymarketEventRow);
  const unifiedEventRows = parsedEvents.map(mapToUnifiedEvent);

  const polymarketMarketRows = parsedEvents.flatMap((event) =>
    event.markets.map((market) => mapPolymarketMarketRow(event.id, market)),
  );
  const unifiedMarketRows = parsedEvents.flatMap((event) =>
    event.markets.map((market) => mapToUnifiedMarket(market, event.id, event)),
  );

  const eventUpsertResult = await timedPhase(
    timings,
    "processEvents.eventUpsert",
    () =>
      upsertEventsConsistently(pool, {
        unified: unifiedEventRows,
        polymarket: polymarketEventRows,
      }),
    { events: parsedEvents.length },
  );
  logEventUpsertStats("processEvents", parsedEvents.length, eventUpsertResult);
  recordPhaseDuration(
    timings,
    "processEvents.eventUpsert.queueWait",
    eventUpsertResult.timings.queueWaitMs,
    { events: parsedEvents.length },
  );
  recordPhaseDuration(
    timings,
    "processEvents.eventUpsert.unifiedEvents",
    eventUpsertResult.timings.unifiedEventsMs,
    {
      events: parsedEvents.length,
      inputRows: eventUpsertResult.unified.inputRows,
      changedRows: eventUpsertResult.unified.changedRows,
      payloadBytes: eventUpsertResult.payloadBytes.unified,
    },
  );
  recordPhaseDuration(
    timings,
    "processEvents.eventUpsert.polymarketEvents",
    eventUpsertResult.timings.polymarketEventsMs,
    {
      events: parsedEvents.length,
      inputRows: eventUpsertResult.polymarket.inputRows,
      changedRows: eventUpsertResult.polymarket.changedRows,
      payloadBytes: eventUpsertResult.payloadBytes.polymarket,
    },
  );

  const marketUpsertResult = await timedPhase(
    timings,
    "processEvents.marketUpsert",
    () =>
      upsertMarketsConsistently(
        pool,
        {
          unified: unifiedMarketRows,
          polymarket: polymarketMarketRows,
        },
        {
          unifiedBatchSize: env.marketUpsertBatchSize,
        },
      ),
    { markets: unifiedMarketRows.length },
  );
  logMarketUpsertStats(
    "processEvents",
    unifiedMarketRows.length,
    marketUpsertResult,
  );
  await redis.zRem(
    GAMMA_EVENT_REPAIR_KEY,
    parsedEvents.map((event) => event.id),
  );

  try {
    const eventById = new Map(unifiedEventRows.map((row) => [row.id, row]));
    const updateRows: Array<{
      sourceMarket: TPolymarketMarket;
      market: UnifiedMarketRow;
      event?: UnifiedEventRow;
    }> = [];
    let marketIndex = 0;
    for (const event of parsedEvents) {
      for (const market of event.markets) {
        const unifiedMarket = unifiedMarketRows[marketIndex];
        if (unifiedMarket) {
          updateRows.push({
            sourceMarket: market,
            market: unifiedMarket,
            event: eventById.get(unifiedMarket.event_id),
          });
        }
        marketIndex += 1;
      }
    }
    await timedPhase(
      timings,
      "processEvents.publishTerminalTops",
      () => publishPolymarketTerminalTops(updateRows),
      { markets: updateRows.length },
    );
    await timedPhase(
      timings,
      "processEvents.publishMarketUpdates",
      () => publishPolymarketMarketUpdates(updateRows),
      { markets: updateRows.length },
    );
  } catch (error) {
    log.warn("Polymarket market update publish failed", { error });
  }

  try {
    await timedPhase(
      timings,
      "processEvents.embedEnqueue",
      async () => {
        const eventTitleById = new Map(
          unifiedEventRows.map((row) => [row.id, row.title]),
        );
        const marketsByEvent = new Map<string, typeof unifiedMarketRows>();
        for (const row of unifiedMarketRows) {
          const list = marketsByEvent.get(row.event_id) ?? [];
          list.push(row);
          marketsByEvent.set(row.event_id, list);
        }
        const topMarketsByEvent = new Map<string, string[]>();
        for (const row of unifiedEventRows) {
          const markets = marketsByEvent.get(row.id) ?? [];
          topMarketsByEvent.set(row.id, buildEmbeddingEventTitles(markets));
        }
        const embedEvents: EmbedQueueItem[] = unifiedEventRows.map((row) => ({
          entity_type: "event",
          event_id: row.id,
          venue: row.venue,
          status: row.status,
          event_title: row.title,
          top_markets: topMarketsByEvent.get(row.id),
          description: row.description,
          category: row.category,
          updated_at: row.updated_at ?? row.created_at,
          source: "polymarket",
        }));
        const embedMarkets: EmbedQueueItem[] = unifiedMarketRows.map((row) => ({
          entity_type: "market",
          market_id: row.id,
          venue: row.venue,
          status: row.status,
          market_title: row.title,
          event_title: eventTitleById.get(row.event_id),
          description: row.description,
          category: row.category,
          outcomes: row.outcomes,
          market_type: row.market_type,
          updated_at: row.updated_at ?? row.created_at,
          source: "polymarket",
        }));
        await enqueueEmbedItems(redis, [...embedEvents, ...embedMarkets]);
      },
      { events: unifiedEventRows.length, markets: unifiedMarketRows.length },
    );
  } catch (err) {
    if (isPgSetupIssue(err)) throw err;
    log.warn("Polymarket embed enqueue failed", err);
  }

  return {
    processedEvents: parsedEvents.length,
    processedMarkets: polymarketMarketRows.length,
    timings,
  };
}

function parseDateOrNull(v: unknown): Date | null {
  if (typeof v !== "string") return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

export async function syncCatchUpFromCursor(): Promise<SyncCounters> {
  await ensureRedis();
  await pool.query("select 1");

  const hasData = await hasAnyPolymarketData();
  if (!hasData) await resetPolymarketEventsOffset();

  const cursorOffset = await getPolymarketEventsOffset();
  const overlap = env.overlapPages * env.pageSize;
  const startOffset = Math.max(0, cursorOffset - overlap);
  const maxOffset = env.gammaMaxEventsOffset;

  log.info("Polymarket catch-up…", {
    cursorOffset,
    startOffset,
    pageSize: env.pageSize,
    overlapPages: env.overlapPages,
    maxOffset,
  });

  const totals: SyncCounters = {
    processedEvents: 0,
    processedMarkets: 0,
    pages: 0,
  };

  if (startOffset > maxOffset) {
    log.warn("Polymarket catch-up skipped: cursor exceeds Gamma offset cap", {
      cursorOffset,
      startOffset,
      maxOffset,
      reason:
        "Gamma /events rejects offsets above this cap; hot refresh and websocket sync still cover recent/active changes.",
    });
    return totals;
  }

  for await (const page of iterateEventPages({
    version: "v1",
    label: "catch-up",
    startOffset,
    pageSize: env.pageSize,
    maxOffset,
    order: "id",
    ascending: true,
    active: true,
    archived: false,
  })) {
    totals.pages += 1;
    const r = await processEvents(page.events as unknown[]);
    totals.processedEvents += r.processedEvents;
    totals.processedMarkets += r.processedMarkets;

    const nextOffset = page.offset + page.events.length;
    await setPolymarketEventsOffset(nextOffset);

    if (totals.pages % 5 === 0) {
      log.info("Polymarket catch-up progress", {
        pages: totals.pages,
        events: totals.processedEvents,
        markets: totals.processedMarkets,
        cursor: nextOffset,
      });
    }
  }

  log.info("Polymarket catch-up complete", totals);
  return totals;
}

export async function syncV2CatchUp() {
  const checkpoint = await getPolymarketV2Checkpoint();
  const result = await runGammaV2CatchUp({
    checkpoint,
    pageSize: env.pageSize,
    maxPages: env.hotMaxPages,
    maxOffset: env.gammaMaxEventsOffset,
    fetchPage: fetchEventsPage,
    processPage: processEvents,
    saveCheckpoint: setPolymarketV2Checkpoint,
  });
  if (result.pages || result.unfinished || checkpoint.phase !== "complete") {
    log.info(
      "Polymarket Gamma catch-up",
      JSON.stringify({ version: "v2", ...result }),
    );
  }
  return result;
}

export async function syncGammaEventRepairs() {
  await ensureRedis();
  const result = await repairGammaEvents({
    redis,
    limit: env.pageSize,
    fetchEvents: fetchEventsByIdsDetailed,
    processEvents,
  });
  if (result.requested)
    log.info("Polymarket Gamma skipped-event repair", JSON.stringify(result));
  return result;
}

async function syncHotPass(
  version: GammaVersion,
  closed: boolean,
): Promise<SyncCounters> {
  const label = `${version}:${closed ? "hot-closed" : "hot-open"}`;
  const lookbackMin = env.hotLookbackMinutes;
  const threshold = new Date(Date.now() - lookbackMin * 60_000);

  log.info("Polymarket hot refresh…", {
    label,
    closed,
    pageSize: env.pageSize,
    lookbackMin,
    maxPages: env.hotMaxPages,
  });

  const totals: SyncCounters = {
    processedEvents: 0,
    processedMarkets: 0,
    pages: 0,
  };

  let stoppedByLookback = false;
  let hitMaxPages = false;

  for await (const page of iterateEventPages({
    version,
    label,
    startOffset: 0,
    pageSize: env.pageSize,
    maxPages: env.hotMaxPages,
    order: "updatedAt",
    ascending: false,
    closed,
    active: true,
    archived: false,
  })) {
    totals.pages += 1;
    const r = await processEvents(page.events as unknown[]);
    totals.processedEvents += r.processedEvents;
    totals.processedMarkets += r.processedMarkets;

    const oldestUpdatedAt = (() => {
      if (page.events.length === 0) return null;
      const last = page.events[page.events.length - 1] as unknown;
      if (typeof last !== "object" || last === null) return null;
      if (!("updatedAt" in last)) return null;
      return parseDateOrNull((last as { updatedAt?: unknown }).updatedAt);
    })();

    if (oldestUpdatedAt && oldestUpdatedAt < threshold) {
      stoppedByLookback = true;
      break;
    }
  }

  if (!stoppedByLookback && totals.pages >= env.hotMaxPages) {
    hitMaxPages = true;
  }

  if (hitMaxPages) {
    log.warn("Polymarket hot refresh hit max pages cap", { label, ...totals });
  } else {
    log.info("Polymarket hot refresh complete", { label, ...totals });
  }

  return totals;
}

export async function syncHotWindow() {
  await ensureRedis();
  await pool.query("select 1");

  const lanes = await runGammaHotLanes(syncHotPass);
  for (const lane of lanes) {
    if (lane.error)
      log.warn("Polymarket Gamma hot lane failed", JSON.stringify(lane));
  }
  return {
    ...lanes.reduce(
      (totals, lane) => ({
        processedEvents:
          totals.processedEvents + (lane.result?.processedEvents ?? 0),
        processedMarkets:
          totals.processedMarkets + (lane.result?.processedMarkets ?? 0),
        pages: totals.pages + (lane.result?.pages ?? 0),
      }),
      { processedEvents: 0, processedMarkets: 0, pages: 0 },
    ),
    lanes,
  };
}

export function createBookSnapshotQueue(
  options: { intervalMs?: number; intervalCap?: number } = {},
) {
  return new PQueue({
    interval: options.intervalMs ?? 10_000,
    intervalCap: options.intervalCap ?? 45,
  });
}
// All HTTP snapshots share the existing /books budget, including hot/WS/urgent.
const bookSnapshotQueue = createBookSnapshotQueue();

export async function snapshotBooks(
  tokenIds: string[],
  options: {
    persistLatestBeforeReturn?: boolean;
    depthDemand?: ReadonlySet<string>;
    topDemand?: ReadonlySet<string>;
    fetchTimeoutMs?: number;
    priority?: PriceRefreshPriority;
    // Screening hints can write only clock-guarded depth, never live ticks.
    depthOnlyUntil?: number;
  } = {},
): Promise<{
  requested: number;
  failedTokenIds: string[];
  timings: Record<string, number>;
}> {
  if (tokenIds.length === 0) {
    return { requested: 0, failedTokenIds: [], timings: {} };
  }
  await ensureRedis();
  const depthOnly = options.depthOnlyUntil !== undefined;
  if (!depthOnly) await pool.query("select 1");

  const snapIds = tokenIds.slice(0, env.topBookSnapshot);
  const failedTokenIds = new Set<string>();
  const timings = createTimings();
  log.info(`Snapshotting ${snapIds.length} top books`);

  const batches = chunkArray(snapIds, 20);
  const q = bookSnapshotQueue;
  await Promise.all(
    batches.map((group) =>
      q.add(
        async () => {
          try {
            const readAt = Date.now();
            if (
              options.depthOnlyUntil !== undefined &&
              readAt >= options.depthOnlyUntil
            ) {
              for (const id of group) failedTokenIds.add(id);
              return;
            }
            const books = await timedPhase(
              timings,
              "snapshotBooks.fetchBooks",
              () => postBooksOnce(group, { timeoutMs: options.fetchTimeoutMs }),
              { tokens: group.length },
            );
            const returnedTokenIds = new Set(
              books.map((book) => book.asset_id),
            );
            for (const tokenId of group) {
              if (!returnedTokenIds.has(tokenId)) failedTokenIds.add(tokenId);
            }
            await timedPhase(
              timings,
              "snapshotBooks.persistBooks",
              async () => {
                // /books timestamps can reflect last book-change time. For HTTP
                // snapshots, freshness should mean when we verified the top.
                const observedAt = new Date();
                const bookTops = books.map((b) => {
                  const bb = bestBid(b.bids);
                  const ba = bestAsk(b.asks);
                  const ts = observedAt;
                  return { book: b, bestBid: bb, bestAsk: ba, ts };
                });

                if (!depthOnly)
                  await writeUnifiedBookTops(
                    pool,
                    bookTops.map((entry) => ({
                      tokenId: entry.book.asset_id,
                      bestBid: entry.bestBid,
                      bestAsk: entry.bestAsk,
                      ts: entry.ts,
                      touchLatestWhenUnchanged: true,
                    })),
                  );

                if (!depthOnly && options.persistLatestBeforeReturn) {
                  await flushUnifiedBookTopLatestTouches(
                    pool,
                    bookTops.map((entry) => entry.book.asset_id),
                  );
                }

                await Promise.all(
                  bookTops.map(async (entry) => {
                    const token = entry.book.asset_id;
                    if (
                      !depthOnly &&
                      options.topDemand?.has(token) &&
                      group.includes(token) &&
                      books.filter((b) => b.asset_id === token).length === 1
                    )
                      await redis
                        .eval(ACK_MOON_TOP, {
                          keys: [moonTopDemandKey(token)],
                          arguments: [String(readAt)],
                        })
                        .catch(() => undefined); // the short-lived marker also expires
                    if (
                      options.depthDemand?.has(token) &&
                      group.includes(token) &&
                      books.filter((b) => b.asset_id === token).length === 1
                    ) {
                      const result = bookCheck(entry.book, token, readAt);
                      await redis
                        .eval(WRITE_MOON_DEPTH, {
                          keys: [moonDepthKey(token), moonDemandKey(token)],
                          arguments: [
                            String(readAt),
                            JSON.stringify({
                              token,
                              at: readAt,
                              bid: entry.bestBid,
                              ask: entry.bestAsk,
                              result,
                            }),
                            String(MOON_DEPTH_TTL_SEC),
                          ],
                        })
                        .catch(() => {
                          failedTokenIds.add(token);
                        });
                    }
                    if (depthOnly) return;
                    const tickJson = JSON.stringify({
                      token_id: entry.book.asset_id,
                      best_bid: entry.bestBid,
                      best_ask: entry.bestAsk,
                      ts: entry.ts.getTime(),
                    });
                    await Promise.all([
                      redis.set(
                        `book:${entry.book.asset_id}`,
                        JSON.stringify(entry.book),
                        { EX: 5 },
                      ),
                      redis.set(`top:${entry.book.asset_id}`, tickJson, {
                        EX: 60,
                      }),
                      redis.publish(`prices:${entry.book.asset_id}`, tickJson),
                    ]);
                  }),
                );
              },
              { tokens: books.length },
            );
          } catch (e) {
            if (isPgSetupIssue(e)) throw e;
            for (const tokenId of group) failedTokenIds.add(tokenId);
            log.warn("book snapshot failed batch", group[0], String(e));
          }
        },
        { priority: options.priority === "high" ? 1 : 0 },
      ),
    ),
  );
  return {
    requested: snapIds.length,
    failedTokenIds: [...failedTokenIds],
    timings,
  };
}

async function fetchEventIdsForTokenIds(
  tokenIds: string[],
  limit?: number,
): Promise<string[]> {
  if (!tokenIds.length) return [];

  const params: Array<string[] | number> = [tokenIds];
  const limitSql =
    limit != null
      ? (() => {
          params.push(Math.max(1, Math.trunc(limit)));
          return `limit $${params.length}`;
        })()
      : "";

  const { rows } = await pool.query<{ venue_event_id: string | null }>(
    `
      with requested_tokens as (
        select token_id
        from unnest($1::text[]) as t(token_id)
      ),
      token_markets as (
        select distinct m.event_id
        from requested_tokens rt
        join unified_market_tokens mt
          on mt.token_id = rt.token_id
         and mt.venue = 'polymarket'
        join unified_markets m
          on m.id = mt.market_id
         and m.venue = 'polymarket'
        union
        select distinct m.event_id
        from requested_tokens rt
        join unified_tokens t
          on t.token_id = rt.token_id
         and t.venue = 'polymarket'
        join unified_markets m
          on m.id = t.market_id
         and m.venue = 'polymarket'
      )
      select distinct e.venue_event_id
      from token_markets tm
      join unified_events e
        on e.id = tm.event_id
      where e.venue = 'polymarket'
        and e.venue_event_id is not null
      order by e.venue_event_id
      ${limitSql}
    `,
    params,
  );

  return rows
    .map((row) => row.venue_event_id)
    .filter((eventId): eventId is string => Boolean(eventId));
}

async function fetchMarketRefsForTokenIds(tokenIds: string[]): Promise<
  Array<{
    marketId: string;
    eventId: string;
  }>
> {
  if (!tokenIds.length) return [];

  const { rows } = await pool.query<{
    venue_market_id: string | null;
    venue_event_id: string | null;
  }>(
    `
      with requested_tokens as (
        select token_id, ord::int as ord
        from unnest($1::text[]) with ordinality as t(token_id, ord)
      ),
      token_markets as (
        select rt.ord, m.venue_market_id, e.venue_event_id
        from requested_tokens rt
        join unified_market_tokens mt
          on mt.token_id = rt.token_id
         and mt.venue = 'polymarket'
        join unified_markets m
          on m.id = mt.market_id
         and m.venue = 'polymarket'
        join unified_events e
          on e.id = m.event_id
         and e.venue = 'polymarket'
        union
        select rt.ord, m.venue_market_id, e.venue_event_id
        from requested_tokens rt
        join unified_tokens t
          on t.token_id = rt.token_id
         and t.venue = 'polymarket'
        join unified_markets m
          on m.id = t.market_id
         and m.venue = 'polymarket'
        join unified_events e
          on e.id = m.event_id
         and e.venue = 'polymarket'
      )
      select distinct on (venue_market_id)
        venue_market_id,
        venue_event_id
      from token_markets
      where venue_market_id is not null
        and venue_event_id is not null
      order by venue_market_id, ord
    `,
    [tokenIds],
  );

  return rows
    .map((row) =>
      row.venue_market_id && row.venue_event_id
        ? {
            marketId: row.venue_market_id,
            eventId: row.venue_event_id,
          }
        : null,
    )
    .filter((row): row is { marketId: string; eventId: string } => row != null);
}

type PolymarketMarketRef = {
  marketId: string;
  eventId: string;
};

type RefreshedPolymarketMarket = {
  eventId: string;
  market: TPolymarketMarket;
  event?: TPolymarketEvent;
};

type RefreshMarketRefsResult = {
  requestedMarkets: number;
  refreshed: number;
  eventsFetched: number;
  fallbackMarketFetches: number;
  timings: Record<string, number>;
};

function dedupeMarketRefs(refs: PolymarketMarketRef[]): PolymarketMarketRef[] {
  const out: PolymarketMarketRef[] = [];
  const seen = new Set<string>();
  for (const ref of refs) {
    if (seen.has(ref.marketId)) continue;
    seen.add(ref.marketId);
    out.push(ref);
  }
  return out;
}

function collectMarketsFromEvents(
  events: TEvent[],
  refsByMarketId: Map<string, PolymarketMarketRef>,
): Map<string, RefreshedPolymarketMarket> {
  const rowsByMarketId = new Map<string, RefreshedPolymarketMarket>();

  for (const event of events) {
    const parsedEvent = (() => {
      try {
        return PolymarketEvent.parse(event) as TPolymarketEvent;
      } catch (error) {
        log.warn("Failed to parse Polymarket refreshed event", {
          eventId: event.id,
          error,
        });
        return undefined;
      }
    })();

    for (const rawMarket of event.markets) {
      const marketId = String(rawMarket.id);
      const ref = refsByMarketId.get(marketId);
      if (!ref || rowsByMarketId.has(marketId)) continue;
      try {
        rowsByMarketId.set(marketId, {
          eventId: ref.eventId,
          market: PolymarketMarket.parse(rawMarket) as TPolymarketMarket,
          event: parsedEvent,
        });
      } catch (error) {
        log.warn("Failed to parse Polymarket refreshed market from event", {
          eventId: event.id,
          marketId,
          error,
        });
      }
    }
  }

  return rowsByMarketId;
}

async function fetchFallbackMarketRows(
  refs: PolymarketMarketRef[],
): Promise<RefreshedPolymarketMarket[]> {
  if (!refs.length) return [];

  const q = new PQueue({ concurrency: env.priceRefreshMarketConcurrency });
  const rows = await Promise.all(
    refs.map((ref) =>
      q.add(async () => {
        try {
          const market = await fetchMarketById(ref.marketId);
          if (!market) return null;
          return {
            eventId: ref.eventId,
            market: PolymarketMarket.parse(market) as TPolymarketMarket,
          };
        } catch (error) {
          log.warn("Failed to fetch/parse Polymarket refreshed market", {
            marketId: ref.marketId,
            error,
          });
          return null;
        }
      }),
    ),
  );

  return rows.filter((row): row is RefreshedPolymarketMarket => row != null);
}

async function loadExistingPolymarketMarketDurations(
  marketIds: string[],
): Promise<Map<string, number | null>> {
  if (!marketIds.length) return new Map();
  const result = await pool.query<{
    venue_market_id: string;
    duration_minutes: number | null;
  }>(
    `
      select venue_market_id, duration_minutes
      from unified_markets
      where venue = 'polymarket'
        and venue_market_id = any($1::text[])
    `,
    [marketIds],
  );
  return new Map(
    result.rows.map((row) => [row.venue_market_id, row.duration_minutes]),
  );
}

async function loadExistingUnifiedEventIds(
  eventIds: string[],
): Promise<Set<string>> {
  if (!eventIds.length) return new Set();
  const result = await pool.query<{ id: string }>(
    `
      select id
      from unified_events
      where id = any($1::text[])
    `,
    [eventIds],
  );
  return new Set(result.rows.map((row) => row.id));
}

function parseEventDependencies(
  events: TEvent[],
): Map<string, TPolymarketEvent> {
  const parsed = new Map<string, TPolymarketEvent>();
  for (const event of events) {
    try {
      const polyEvent = PolymarketEvent.parse(event) as TPolymarketEvent;
      parsed.set(String(polyEvent.id), polyEvent);
    } catch (error) {
      log.warn("Failed to parse Polymarket refreshed event dependency", {
        eventId: event.id,
        error,
      });
    }
  }
  return parsed;
}

async function loadStoredPolymarketEventDependencies(
  eventIds: string[],
): Promise<Map<string, TPolymarketEvent>> {
  if (!eventIds.length) return new Map();
  const result = await pool.query<{ id: string; raw: unknown }>(
    `
      select id, raw
      from polymarket_events
      where id = any($1::text[])
    `,
    [eventIds],
  );
  const parsed = new Map<string, TPolymarketEvent>();
  for (const row of result.rows) {
    try {
      parsed.set(row.id, PolymarketEvent.parse(row.raw) as TPolymarketEvent);
    } catch (error) {
      log.warn("Failed to parse stored Polymarket event dependency", {
        eventId: row.id,
        error,
      });
    }
  }
  return parsed;
}

async function refreshMarketRefs(
  refs: PolymarketMarketRef[],
): Promise<RefreshMarketRefsResult> {
  const dedupedRefs = dedupeMarketRefs(refs);
  const resultBase = {
    requestedMarkets: dedupedRefs.length,
    eventsFetched: 0,
    fallbackMarketFetches: 0,
  };
  if (!dedupedRefs.length) {
    return { ...resultBase, refreshed: 0, timings: {} };
  }

  const timings = createTimings();
  const refsByMarketId = new Map(dedupedRefs.map((ref) => [ref.marketId, ref]));
  const eventIds = Array.from(new Set(dedupedRefs.map((ref) => ref.eventId)));

  const eventRefresh = await timedPhase(
    timings,
    "refreshMarketRefs.fetchEvents",
    () => fetchEventsByIdsDetailed(eventIds),
    { eventIds: eventIds.length, marketRefs: dedupedRefs.length },
  );
  const events = eventRefresh.events;
  const eventDependenciesById = parseEventDependencies(events);
  const storedDependencyIds = eventIds.filter(
    (eventId) => !eventDependenciesById.has(eventId),
  );
  if (storedDependencyIds.length) {
    const storedDependencies = await timedPhase(
      timings,
      "refreshMarketRefs.loadStoredEvents",
      () => loadStoredPolymarketEventDependencies(storedDependencyIds),
      { events: storedDependencyIds.length },
    );
    for (const [eventId, event] of storedDependencies) {
      eventDependenciesById.set(eventId, event);
    }
  }
  if (eventRefresh.failedIds.length) {
    log.warn("Polymarket event batch market refresh partially failed", {
      eventIds: eventIds.length,
      failedEventIds: eventRefresh.failedIds.length,
      marketRefs: dedupedRefs.length,
    });
  }

  const rowsByMarketId = collectMarketsFromEvents(events, refsByMarketId);
  const missingRefs = dedupedRefs.filter(
    (ref) => !rowsByMarketId.has(ref.marketId),
  );
  const fallbackRows = missingRefs.length
    ? await timedPhase(
        timings,
        "refreshMarketRefs.fallbackMarkets",
        () => fetchFallbackMarketRows(missingRefs),
        { marketRefs: missingRefs.length },
      )
    : [];
  for (const row of fallbackRows) {
    rowsByMarketId.set(String(row.market.id), row);
  }

  const parsed = Array.from(rowsByMarketId.values()).map((row) =>
    row.event
      ? row
      : {
          ...row,
          event: eventDependenciesById.get(row.eventId),
        },
  );
  if (!parsed.length) {
    return {
      ...resultBase,
      eventsFetched: events.length,
      fallbackMarketFetches: missingRefs.length,
      refreshed: 0,
      timings,
    };
  }

  const unifiedEventIds = Array.from(
    new Set(parsed.map((row) => `polymarket:${row.eventId}`)),
  );
  const existingUnifiedEventIds = await timedPhase(
    timings,
    "refreshMarketRefs.loadExistingEvents",
    () => loadExistingUnifiedEventIds(unifiedEventIds),
    { events: unifiedEventIds.length },
  );
  const eventsToUpsertById = new Map<string, TPolymarketEvent>();
  for (const row of parsed) {
    if (row.event)
      eventsToUpsertById.set(`polymarket:${row.eventId}`, row.event);
  }
  const parsedWithEventDependencies = parsed.filter((row) => {
    const unifiedEventId = `polymarket:${row.eventId}`;
    return (
      existingUnifiedEventIds.has(unifiedEventId) ||
      eventsToUpsertById.has(unifiedEventId)
    );
  });
  const skippedMissingEventCount =
    parsed.length - parsedWithEventDependencies.length;
  if (skippedMissingEventCount > 0) {
    log.warn("Skipped Polymarket refreshed markets with missing events", {
      context: "refreshMarketRefs",
      skippedMarkets: skippedMissingEventCount,
      requestedMarkets: dedupedRefs.length,
    });
  }

  const eventsToUpsert = Array.from(eventsToUpsertById.values());
  if (eventsToUpsert.length) {
    const eventUpsertResult = await timedPhase(
      timings,
      "refreshMarketRefs.eventUpsert",
      () =>
        upsertEventsConsistently(pool, {
          unified: eventsToUpsert.map(mapToUnifiedEvent),
          polymarket: eventsToUpsert.map(mapPolymarketEventRow),
        }),
      { events: eventsToUpsert.length },
    );
    logEventUpsertStats(
      "refreshMarketRefs",
      eventsToUpsert.length,
      eventUpsertResult,
    );
  }

  if (!parsedWithEventDependencies.length) {
    return {
      ...resultBase,
      eventsFetched: events.length,
      fallbackMarketFetches: missingRefs.length,
      refreshed: 0,
      timings,
    };
  }

  const polymarketMarketRows = parsedWithEventDependencies.map(
    ({ eventId, market }) => mapPolymarketMarketRow(eventId, market),
  );
  const fallbackDurationMarketIds = parsedWithEventDependencies
    .filter((row) => !row.event)
    .map((row) => String(row.market.id));
  const existingDurations = fallbackDurationMarketIds.length
    ? await timedPhase(
        timings,
        "refreshMarketRefs.loadExistingDurations",
        () => loadExistingPolymarketMarketDurations(fallbackDurationMarketIds),
        { markets: fallbackDurationMarketIds.length },
      )
    : new Map<string, number | null>();
  const unifiedMarketRows = parsedWithEventDependencies.map(
    ({ eventId, market, event }) =>
      mapToUnifiedMarket(market, eventId, event, {
        existingDurationMinutes: event
          ? undefined
          : existingDurations.get(String(market.id)),
      }),
  );
  const eventById = new Map<string, MarketUpdateEventMetrics>(
    parsedWithEventDependencies
      .filter(
        (row): row is RefreshedPolymarketMarket & { event: TPolymarketEvent } =>
          Boolean(row.event),
      )
      .map(
        (row) =>
          [
            `polymarket:${row.eventId}`,
            {
              volume_total: parsePrice(row.event.volume) ?? undefined,
              volume_24h: parsePrice(row.event.volume24hr) ?? undefined,
              liquidity: parsePrice(row.event.liquidity) ?? undefined,
            },
          ] as const,
      ),
  );

  const marketUpsertResult = await timedPhase(
    timings,
    "refreshMarketRefs.marketUpsert",
    () =>
      upsertMarketsConsistently(
        pool,
        {
          unified: unifiedMarketRows,
          polymarket: polymarketMarketRows,
        },
        {
          unifiedBatchSize: env.marketUpsertBatchSize,
        },
      ),
    { markets: unifiedMarketRows.length },
  );
  logMarketUpsertStats(
    "refreshMarketRefs",
    unifiedMarketRows.length,
    marketUpsertResult,
  );

  const refreshedMarketPairs = parsedWithEventDependencies.flatMap(
    (row, index) => {
      const unifiedMarket = unifiedMarketRows[index];
      return unifiedMarket ? [{ row, unifiedMarket }] : [];
    },
  );
  await timedPhase(
    timings,
    "refreshMarketRefs.publishTerminalTops",
    () =>
      publishPolymarketTerminalTops(
        refreshedMarketPairs.map(({ row, unifiedMarket }) => ({
          sourceMarket: row.market,
          market: unifiedMarket,
        })),
      ),
    { markets: refreshedMarketPairs.length },
  );
  const tsMs = Date.now();
  const stateQueue = new PQueue({ concurrency: 20 });
  await timedPhase(
    timings,
    "refreshMarketRefs.publishState",
    () =>
      Promise.all(
        refreshedMarketPairs.flatMap(({ row, unifiedMarket }) => {
          const { market } = row;
          const { yes, no } = clobTokenPair(market);
          const tokenIds = [yes, no].filter((tokenId): tokenId is string =>
            Boolean(tokenId),
          );
          return tokenIds.map((tokenId) =>
            stateQueue.add(() =>
              publishMarketState({
                redis,
                venue: "polymarket",
                tokenId,
                market: market.conditionId ?? null,
                conditionId: market.conditionId ?? null,
                status: publishedMarketStatus(unifiedMarket),
                acceptingOrders:
                  typeof market.acceptingOrders === "boolean"
                    ? market.acceptingOrders
                    : null,
                resolvedOutcome: unifiedMarket?.resolved_outcome ?? null,
                tsMs,
              }),
            ),
          );
        }),
      ),
    { markets: refreshedMarketPairs.length },
  );

  try {
    await timedPhase(
      timings,
      "refreshMarketRefs.publishMarketUpdates",
      () =>
        publishPolymarketMarketUpdates(
          refreshedMarketPairs.map(({ row, unifiedMarket }) => ({
            sourceMarket: row.market,
            market: unifiedMarket,
            event: eventById.get(unifiedMarket.event_id),
          })),
        ),
      { markets: refreshedMarketPairs.length },
    );
  } catch (error) {
    log.warn("Polymarket market update publish failed", {
      context: "refreshMarketRefs",
      error,
    });
  }

  return {
    ...resultBase,
    eventsFetched: events.length,
    fallbackMarketFetches: missingRefs.length,
    refreshed: refreshedMarketPairs.length,
    timings,
  };
}

export async function fetchTradableTokenIdsForSnapshot(
  tokenIds: string[],
  canonicalOnly = false,
  db: Pick<typeof pool, "query"> = pool,
): Promise<string[]> {
  if (!tokenIds.length) return [];

  const { rows } = await db.query<{ token_id: string }>(
    `
      with requested_tokens as (
        select token_id, ord::int as ord
        from unnest($1::text[]) with ordinality as t(token_id, ord)
      ),
      token_markets as (
        select rt.token_id, rt.ord, m.id as market_id, m.venue_market_id
        from requested_tokens rt
        join unified_market_tokens mt
          on mt.token_id = rt.token_id
         and mt.venue = 'polymarket'
        join unified_markets m
          on m.id = mt.market_id
         and m.venue = 'polymarket'
        where m.status = 'ACTIVE'
        union
        select rt.token_id, rt.ord, m.id as market_id, m.venue_market_id
        from requested_tokens rt
        join unified_tokens t
          on t.token_id = rt.token_id
         and t.venue = 'polymarket'
        join unified_markets m
          on m.id = t.market_id
         and m.venue = 'polymarket'
        where m.status = 'ACTIVE'
          and not $2::boolean
      )
      select distinct on (tm.token_id) tm.token_id
      from token_markets tm
      left join polymarket_markets pm
        on pm.id = tm.venue_market_id
      where coalesce(pm.closed, false) = false
        and coalesce(pm.archived, false) = false
        and coalesce(pm.enable_order_book, true) = true
        and coalesce(pm.accepting_orders, true) = true
      order by tm.token_id, tm.ord
    `,
    [tokenIds, canonicalOnly],
  );

  const requestedOrder = new Map<string, number>();
  tokenIds.forEach((tokenId, index) => {
    if (!requestedOrder.has(tokenId)) requestedOrder.set(tokenId, index);
  });

  return rows
    .map((row) => row.token_id)
    .sort(
      (a, b) =>
        (requestedOrder.get(a) ?? Number.MAX_SAFE_INTEGER) -
        (requestedOrder.get(b) ?? Number.MAX_SAFE_INTEGER),
    );
}

// No metadata writes or queue claims here: the normal wave may be blocked
// behind a bulk upsert. Share the standard /books limiter at normal priority.
export async function refreshScreeningDepth(
  raw: string,
  deps = {
    pending: (keys: string[]) => redis.mGet(keys),
    tradable: (ids: string[]) => fetchTradableTokenIdsForSnapshot(ids, true),
    snapshot: snapshotBooks,
  },
  now = Date.now(),
) {
  const hint = JSON.parse(raw);
  if (
    !Number.isSafeInteger(hint?.at) ||
    hint.at > now ||
    now - hint.at >= HOLDER_DEPTH_WINDOW_MS ||
    !Array.isArray(hint.tokens)
  )
    return;
  const tokens = [
    ...new Set<string>(
      hint.tokens
        .slice(0, HOLDER_DEPTH_CAP)
        .filter(
          (id: unknown) => typeof id === "string" && /^\d{1,78}$/.test(id),
        ),
    ),
  ];
  if (!tokens.length) return;
  const markers = await deps.pending(tokens.map(moonDemandKey));
  const pending = tokens.filter((_, i) => markers[i] === String(hint.at));
  if (!pending.length) return;
  const active = await deps.tradable(pending);
  if (!active.length) return;
  return deps.snapshot(active, {
    depthOnlyUntil: hint.at + HOLDER_DEPTH_WINDOW_MS,
    depthDemand: new Set(active),
    fetchTimeoutMs: HOLDER_DEPTH_WINDOW_MS,
  });
}

export function planDepthRefresh(
  freshTokenIds: string[],
  staleTokenIds: string[],
  demand: ReadonlySet<string>,
  urgent: boolean,
  urgentDepth: ReadonlySet<string> = new Set(),
  topDemand: ReadonlySet<string> = new Set(),
) {
  const markedFresh = freshTokenIds.filter((id) => demand.has(id));
  const readyDepth = urgent
    ? markedFresh.filter((id) => urgentDepth.has(id))
    : markedFresh;
  const fastFresh = [
    ...new Set([
      ...readyDepth,
      ...freshTokenIds.filter((id) => topDemand.has(id)),
    ]),
  ];
  return {
    snapshotScope: [...staleTokenIds, ...fastFresh],
    normalHandoff: urgent
      ? markedFresh.filter((id) => !urgentDepth.has(id) && !topDemand.has(id))
      : [],
    freshSkipped: freshTokenIds.length - fastFresh.length,
  };
}
export async function processPriceRefreshQueue(
  options: {
    side?: PriceRefreshQueueClaimSide;
    logSuccess?: boolean;
    priority?: PriceRefreshPriority;
    topOnly?: boolean;
    limit?: number;
  } = {},
): Promise<{
  claimed: number;
  refreshed: number;
  failed: number;
  backlog: number;
  side: PriceRefreshQueueClaimSide;
  freshSkipped?: number;
  stale?: number;
  marketRefreshed?: number;
  topRefreshed?: number;
  httpFallback?: number;
  durationMs?: number;
  preferredDepthClaimed?: number;
}> {
  const side = options.side ?? "oldest";
  if (!env.priceRefreshQueueEnabled) {
    return { claimed: 0, refreshed: 0, failed: 0, backlog: 0, side };
  }

  await ensureRedis();
  const redisClient = redis as unknown as PriceRefreshRedis;
  const claim = {
    venue: "polymarket" as const,
    limit: Math.min(
      options.limit ?? env.priceRefreshQueueBatch,
      env.priceRefreshQueueBatch,
    ),
  };
  const { tokenIds, preferredClaimed: preferredDepthClaimed } =
    options.topOnly && options.priority === "high" && side === "oldest"
      ? await claimDueUrgentPriceRefreshWithPreference(redisClient, {
          ...claim,
          preferenceKey: MOON_URGENT_DEPTH_HINTS_KEY,
          preferenceLimit: MOON_URGENT_DEPTH_SLOTS,
          preferenceMaxAgeMs: MOON_URGENT_DEPTH_SEC * 1000,
        })
      : {
          tokenIds: await claimDuePriceRefreshTokens(redisClient, {
            ...claim,
            side,
            priority: options.priority,
          }),
          preferredClaimed: 0,
        };
  if (!tokenIds.length) {
    return { claimed: 0, refreshed: 0, failed: 0, backlog: 0, side };
  }

  const startedAt = Date.now();
  let refreshed = 0;
  let failed = 0;
  let marketRefreshed = 0;
  let bookRefreshed = 0;
  let skippedBookTokens = 0;
  let marketRefs = 0;
  let eventsFetched = 0;
  let fallbackMarketFetches = 0;
  let snapshotTokens = 0;
  let refreshTimings: Record<string, number> = {};
  let bookTimings: Record<string, number> = {};
  let freshSkipped = 0;
  let staleTokenIds = tokenIds,
    retryScope = tokenIds;
  const timings = createTimings();
  try {
    const freshness = await filterStalePriceRefreshTokens(pool, tokenIds, {
      maxAgeMs: env.priceRefreshFreshTopMaxAgeMs,
      now: new Date(startedAt),
    });
    // A fresh top is not proof of executable depth. Only explicitly marked
    // tokens bypass freshness. Most depth work stays in the normal queue;
    // only the bounded shortlist explicitly gets expedited depth.
    const wanted = await redis.mGet([
      ...tokenIds.map(moonDemandKey),
      ...tokenIds.map(moonTopDemandKey),
    ]);
    const demand = new Set(tokenIds.filter((_, i) => wanted[i] != null));
    const topDemand = new Set(
      tokenIds.filter((_, i) => wanted[tokenIds.length + i] != null),
    );
    const urgentCandidates =
      options.priority === "high"
        ? freshness.freshTokenIds.filter((id) => demand.has(id))
        : [];
    const urgentMarkers = urgentCandidates.length
      ? await redis.mGet(urgentCandidates.map(moonUrgentDemandKey))
      : [];
    staleTokenIds = freshness.staleTokenIds;
    const plan = planDepthRefresh(
      freshness.freshTokenIds,
      staleTokenIds,
      demand,
      options.priority === "high",
      new Set(urgentCandidates.filter((_, i) => urgentMarkers[i] === "1")),
      topDemand,
    );
    const { snapshotScope, normalHandoff } = plan;
    // A high-priority claim removed the same member from the shared sorted set.
    // Re-arm existing depth work at NORMAL priority without adding urgent HTTP.
    if (normalHandoff.length)
      await requeuePriceRefreshTokens(redisClient, {
        venue: "polymarket",
        tokenIds: normalHandoff,
        delayMs: 0,
        maxQueueSize: env.priceRefreshQueueMax,
      });
    retryScope = snapshotScope;
    freshSkipped = plan.freshSkipped;
    if (!snapshotScope.length) {
      const backlog = await getPriceRefreshQueueBacklog(
        redisClient,
        "polymarket",
      );
      if (options.logSuccess !== false) {
        log.info("Polymarket price refresh queue processed", {
          side,
          claimed: tokenIds.length,
          freshSkipped,
          stale: 0,
          refreshed: 0,
          marketRefs: 0,
          marketRefreshed: 0,
          eventsFetched: 0,
          fallbackMarketFetches: 0,
          snapshotTokens: 0,
          bookRefreshed: 0,
          topRefreshed: 0,
          httpFallback: 0,
          failed: 0,
          skippedBookTokens: 0,
          backlog,
          durationMs: Date.now() - startedAt,
          timings,
        });
      }
      return {
        claimed: tokenIds.length,
        preferredDepthClaimed,
        refreshed: 0,
        failed: 0,
        backlog,
        side,
        freshSkipped,
        stale: 0,
        marketRefreshed: 0,
        topRefreshed: 0,
        httpFallback: 0,
        durationMs: Date.now() - startedAt,
      };
    }

    if (!options.topOnly && staleTokenIds.length) {
      const refs = await timedPhase(
        timings,
        "priceRefresh.fetchMarketRefs",
        () => fetchMarketRefsForTokenIds(staleTokenIds),
        { tokens: staleTokenIds.length },
      );
      const marketResult = await refreshMarketRefs(refs);
      marketRefs = marketResult.requestedMarkets;
      marketRefreshed = marketResult.refreshed;
      eventsFetched = marketResult.eventsFetched;
      fallbackMarketFetches = marketResult.fallbackMarketFetches;
      refreshTimings = marketResult.timings;
    }

    const snapshotTokenIds = await timedPhase(
      timings,
      "priceRefresh.fetchTradableSnapshotTokens",
      () =>
        fetchTradableTokenIdsForSnapshot(
          snapshotScope,
          options.topOnly === true,
        ),
      { tokens: snapshotScope.length },
    );
    snapshotTokens = snapshotTokenIds.length;
    skippedBookTokens = Math.max(
      0,
      snapshotScope.length - snapshotTokenIds.length,
    );
    if (snapshotTokenIds.length) {
      const result = await snapshotBooks(snapshotTokenIds, {
        persistLatestBeforeReturn: true,
        depthDemand: demand,
        topDemand,
        // Bound HTTP independently; DB/Redis persistence is not an HTTP deadline.
        fetchTimeoutMs: options.topOnly ? 10_000 : undefined,
        priority: options.topOnly ? "high" : undefined,
      });
      bookTimings = result.timings;
      bookRefreshed = result.requested - result.failedTokenIds.length;
      // A configured snapshot batch cap is not a successful depth observation.
      result.failedTokenIds.push(
        ...snapshotTokenIds
          .slice(result.requested)
          .filter((id) => demand.has(id) || topDemand.has(id)),
      );
      failed = result.failedTokenIds.length;
      if (result.failedTokenIds.length) {
        await requeuePriceRefreshTokens(redisClient, {
          venue: "polymarket",
          tokenIds: result.failedTokenIds,
          delayMs: env.priceRefreshRetryDelayMs,
          maxQueueSize: env.priceRefreshQueueMax,
        });
      }
    }
    if (options.topOnly && skippedBookTokens > 0) {
      const tradable = new Set(snapshotTokenIds);
      // Unknown/closed/obsolete mappings need normal metadata repair, not an
      // urgent busy loop. Preserve them in the existing queue without delay.
      await requeuePriceRefreshTokens(redisClient, {
        venue: "polymarket",
        tokenIds: snapshotScope.filter((tokenId) => !tradable.has(tokenId)),
        delayMs: 0,
        maxQueueSize: env.priceRefreshQueueMax,
      });
    }
    refreshed = marketRefreshed + bookRefreshed;
  } catch (error) {
    failed = retryScope.length;
    await requeuePriceRefreshTokens(redisClient, {
      venue: "polymarket",
      tokenIds: retryScope,
      delayMs: env.priceRefreshRetryDelayMs,
      maxQueueSize: env.priceRefreshQueueMax,
    });
    log.warn("Polymarket price refresh queue failed", { error });
  }

  const backlog = await getPriceRefreshQueueBacklog(redisClient, "polymarket");
  if (options.logSuccess !== false) {
    log.info("Polymarket price refresh queue processed", {
      side,
      claimed: tokenIds.length,
      freshSkipped,
      stale: staleTokenIds.length,
      refreshed,
      marketRefs,
      marketRefreshed,
      eventsFetched,
      fallbackMarketFetches,
      snapshotTokens,
      bookRefreshed,
      topRefreshed: bookRefreshed,
      httpFallback: marketRefs + snapshotTokens,
      failed,
      skippedBookTokens,
      backlog,
      durationMs: Date.now() - startedAt,
      timings: {
        ...timings,
        ...refreshTimings,
        ...bookTimings,
      },
    });
  }
  return {
    claimed: tokenIds.length,
    preferredDepthClaimed,
    refreshed,
    failed,
    backlog,
    side,
    freshSkipped,
    stale: staleTokenIds.length,
    marketRefreshed,
    topRefreshed: bookRefreshed,
    httpFallback: marketRefs + snapshotTokens,
    durationMs: Date.now() - startedAt,
  };
}

function parseJsonStringArray(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === "string")
      : [];
  } catch {
    return [];
  }
}

function splitBudget(total: number, hotShare: number): { hotBudget: number } {
  const clampedShare = Math.max(0, Math.min(1, hotShare));
  const hotBudget = Math.max(
    0,
    Math.min(total, Math.round(total * clampedShare)),
  );
  return { hotBudget };
}

async function fetchHotTokenIds(limit?: number): Promise<string[]> {
  if (env.hotTokensMax <= 0 && env.hotStreamTokensMax <= 0) return [];
  await ensureRedis();
  try {
    return await selectRecentHotTokenIds(redis, {
      hotStreamTokensMax: env.hotStreamTokensMax,
      hotStreamTokensTtlSec: env.hotStreamTokensTtlSec,
      hotTokensMax: env.hotTokensMax,
      hotTokensTtlSec: env.hotTokensTtlSec,
      limit,
      venue: "polymarket",
    });
  } catch (error) {
    log.warn("Failed to fetch hot tokens", error);
    return [];
  }
}

async function fetchHotMarketsByTokenIds(
  tokenIds: string[],
): Promise<Array<{ marketId: string; tokenIds: string[] }>> {
  if (!tokenIds.length) return [];
  const { rows } = await pool.query<{
    market_id: string | null;
    token_ids: string[] | null;
  }>(
    `
      with requested_tokens as (
        select token_id
        from unnest($1::text[]) as t(token_id)
      ),
      matched_markets as (
        select distinct mt.market_id
        from requested_tokens rt
        join unified_market_tokens mt
          on mt.token_id = rt.token_id
         and mt.venue = 'polymarket'
        union
        select distinct t.market_id
        from requested_tokens rt
        join unified_tokens t
          on t.token_id = rt.token_id
         and t.venue = 'polymarket'
      ),
      market_tokens as (
        select
          mm.market_id,
          mt.token_id,
          mt.outcome_side as side
        from matched_markets mm
        join unified_market_tokens mt
          on mt.market_id = mm.market_id
         and mt.venue = 'polymarket'
        union
        select
          mm.market_id,
          t.token_id,
          t.side
        from matched_markets mm
        join unified_tokens t
          on t.market_id = mm.market_id
         and t.venue = 'polymarket'
      )
      select
        mm.market_id,
        array_agg(
          mt.token_id
          order by
            case mt.side
              when 'YES' then 0
              when 'NO' then 1
              else 2
            end,
            mt.token_id
        ) as token_ids
      from matched_markets mm
      join market_tokens mt
        on mt.market_id = mm.market_id
      group by mm.market_id
    `,
    [tokenIds],
  );

  const markets: Array<{ marketId: string; tokenIds: string[] }> = [];
  for (const row of rows) {
    if (!row.market_id) continue;
    const ids = Array.isArray(row.token_ids) ? row.token_ids : [];
    if (!ids.length) continue;
    markets.push({ marketId: row.market_id, tokenIds: ids });
  }
  return markets;
}

async function buildHotTokenList(
  hotTokenIds: string[],
  hotBudget: number,
): Promise<string[]> {
  if (!hotTokenIds.length || hotBudget <= 0) return [];
  const markets = await fetchHotMarketsByTokenIds(hotTokenIds);
  if (!markets.length) return [];

  const tokenToMarket = new Map<
    string,
    { marketId: string; tokenIds: string[] }
  >();
  for (const market of markets) {
    for (const tokenId of market.tokenIds) {
      if (!tokenToMarket.has(tokenId)) tokenToMarket.set(tokenId, market);
    }
  }

  const seenMarkets = new Set<string>();
  const seenTokens = new Set<string>();
  const out: string[] = [];

  for (const tokenId of hotTokenIds) {
    const market = tokenToMarket.get(tokenId);
    if (!market) continue;
    if (seenMarkets.has(market.marketId)) continue;
    seenMarkets.add(market.marketId);
    for (const next of market.tokenIds) {
      if (seenTokens.has(next)) continue;
      seenTokens.add(next);
      out.push(next);
      if (out.length >= hotBudget) return out;
    }
  }

  return out;
}

async function fetchTopTokens(
  limitTokens: number,
  exclude: Set<string>,
): Promise<string[]> {
  if (limitTokens <= 0) return [];
  const limitMarkets = Math.max(100, limitTokens * 2);
  const out: string[] = [];

  const sourceScanFactors = [1, 5, 15, 40];
  for (const factor of sourceScanFactors) {
    const scanMarkets = Math.max(limitMarkets * factor, 1_000);
    const sourceRows = await fetchTopTokensFromSourceScan(
      scanMarkets,
      limitTokens - out.length,
      exclude,
    );
    out.push(...sourceRows);
    if (out.length >= limitTokens) return out;
  }
  if (out.length < limitTokens) {
    log.warn("Polymarket top token source scan underfilled", {
      limitTokens,
      returned: out.length,
      limitMarkets,
    });
  }
  return out;
}

async function fetchTopTokensFromSourceScan(
  limitMarkets: number,
  limitTokens: number,
  exclude: Set<string>,
): Promise<string[]> {
  const { rows } = await pool.query<{ clob_token_ids: unknown }>(
    `
      select clob_token_ids
      from polymarket_markets
      where closed = false
        and archived = false
        and enable_order_book = true
        and accepting_orders = true
        and clob_token_ids is not null
        and clob_token_ids <> '[]'
      order by
        coalesce(volume24hr_clob, 0) desc,
        coalesce(liquidity_clob, 0) desc,
        coalesce(volume24hr, 0) desc,
        coalesce(liquidity, 0) desc,
        id
      limit $1
    `,
    [limitMarkets],
  );

  return collectTopTokensFromRows(rows, limitTokens, exclude);
}

function collectTopTokensFromRows(
  rows: Array<{ clob_token_ids?: unknown }>,
  limitTokens: number,
  exclude: Set<string>,
): string[] {
  const out: string[] = [];
  for (const row of rows) {
    const tokenIds = parseJsonStringArray(row.clob_token_ids);
    for (const tokenId of tokenIds) {
      if (exclude.has(tokenId)) continue;
      exclude.add(tokenId);
      out.push(tokenId);
      if (out.length >= limitTokens) return out;
    }
  }
  return out;
}

export function appendUniqueWsTokens(
  target: string[],
  tokens: ReadonlyArray<string>,
  limit: number,
): void {
  const seen = new Set(target);
  for (const tokenId of tokens) {
    if (target.length >= limit) break;
    if (!tokenId || seen.has(tokenId)) continue;
    seen.add(tokenId);
    target.push(tokenId);
    if (target.length >= limit) break;
  }
}

export function appendUniqueWsTokenPairs(
  target: string[],
  tokenPairs: ReadonlyArray<ReadonlyArray<string>>,
  limit: number,
): void {
  const seen = new Set(target);
  for (const pair of tokenPairs) {
    const missing: string[] = [];
    const pairSeen = new Set<string>();
    for (const tokenId of pair) {
      if (!tokenId || pairSeen.has(tokenId)) continue;
      pairSeen.add(tokenId);
      if (!seen.has(tokenId)) missing.push(tokenId);
    }
    if (pairSeen.size < 2) continue;
    if (target.length + missing.length > limit) continue;
    for (const tokenId of missing) {
      seen.add(tokenId);
      target.push(tokenId);
    }
    if (target.length >= limit) break;
  }
}

async function fetchDurationReserveTokens(): Promise<string[]> {
  if (!env.durationWsReserveEnabled || env.durationWsReserveMax <= 0) {
    return [];
  }

  const limit = Math.min(env.wsSubset, env.durationWsReserveMax);
  if (limit <= 0) return [];

  const { rows } = await pool.query<{ token_ids: string[] | null }>(
    `
      select
        array_agg(
          mt.token_id
          order by
            case mt.outcome_side
              when 'YES' then 0
              when 'NO' then 1
              else 2
            end,
            mt.token_id
        ) as token_ids
      from unified_markets m
      join unified_market_tokens mt
        on mt.market_id = m.id
       and mt.venue = 'polymarket'
      where m.venue = 'polymarket'
        and m.status = 'ACTIVE'
        and m.duration_minutes = any($1::int[])
        and m.close_time is not null
        and m.close_time > now()
        and m.close_time <= now()
          + make_interval(mins => m.duration_minutes)
          + ($2::int * interval '1 second')
        and (m.expiration_time is null or m.expiration_time > now())
        and mt.token_id is not null
        and mt.outcome_side in ('YES', 'NO')
      group by m.id, m.close_time, m.duration_minutes
      having count(distinct mt.outcome_side) = 2
      order by
        m.close_time asc,
        m.duration_minutes asc,
        m.id asc
      limit $3
    `,
    [env.durationWsReserveDurations, env.durationWsReservePrewarmSec, limit],
  );

  const out: string[] = [];
  appendUniqueWsTokenPairs(
    out,
    rows.map((row) => row.token_ids ?? []),
    limit,
  );
  return out;
}

export async function selectHotTokenIds(): Promise<string[]> {
  const probeLimit = clampHotTokenProbeLimit(env.wsSubset * 10);
  return fetchHotTokenIds(probeLimit);
}

async function fetchHotEventIdsFromTokens(): Promise<string[]> {
  const probeLimit = clampHotTokenProbeLimit(env.hotStatusMaxEvents * 10);
  const tokenIds = await fetchHotTokenIds(probeLimit);
  if (!tokenIds.length) return [];
  return fetchEventIdsForTokenIds(tokenIds, env.hotStatusMaxEvents);
}

export async function syncHotEventStatuses(): Promise<void> {
  const eventIds = await fetchHotEventIdsFromTokens();
  if (!eventIds.length) return;

  log.info("Polymarket hot status refresh", {
    events: eventIds.length,
  });

  const events = await fetchEventsByIds(eventIds);
  if (!events.length) return;
  const result = await processEvents(events as unknown[]);

  log.info("Polymarket hot status refresh complete", {
    events: result.processedEvents,
    markets: result.processedMarkets,
  });
}

export async function selectWsTokenIds(): Promise<string[]> {
  const { hotBudget } = splitBudget(env.wsSubset, env.wsHotShare);
  const durationTokens = await fetchDurationReserveTokens();
  const probeLimit = clampHotTokenProbeLimit(
    Math.max(env.wsSubset * 10, hotBudget * 20),
  );
  const hotTokenIds = await fetchHotTokenIds(probeLimit);
  const hotTokens = await buildHotTokenList(hotTokenIds, hotBudget);

  const out: string[] = [];
  appendUniqueWsTokens(out, durationTokens, env.wsSubset);
  appendUniqueWsTokens(out, hotTokens, env.wsSubset);

  const seen = new Set<string>(out);
  const remaining = Math.max(0, env.wsSubset - out.length);
  const topTokens = await fetchTopTokens(remaining, seen);
  appendUniqueWsTokens(out, topTokens, env.wsSubset);

  return out;
}
