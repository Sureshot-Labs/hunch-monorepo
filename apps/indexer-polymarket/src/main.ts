import {
  processPriceRefreshQueue,
  refreshScreeningDepth,
  selectHotTokenIds,
  selectWsTokenIds,
  snapshotBooks,
  syncCatchUpFromCursor,
  syncHotEventStatuses,
  syncHotWindow,
  syncV2CatchUp,
  syncGammaEventRepairs,
} from "./bootstrap.js";
import { startMarketWS, updateMarketWSSubscriptions } from "./wsMarket.js";
import { log } from "./log.js";
import {
  formatPgError,
  isPgSetupIssue,
  updateIndexerStats,
} from "@hunch/infra";
import { env } from "./env.js";
import { ensureRedis, redis } from "./redis.js";
import { HOLDER_DEPTH_HINT } from "@hunch/shared";

let running = false;
let wsStarted = false;
let wsRefreshRunning = false;
let priceRefreshRunning = false;
let urgentPriceRefreshRunning = false;
let screeningRunning = false;

type PriceRefreshResult = Awaited<ReturnType<typeof processPriceRefreshQueue>>;

async function writeStats(
  patch: Parameters<typeof updateIndexerStats>[2],
): Promise<void> {
  try {
    await ensureRedis();
    await updateIndexerStats(redis, "polymarket", patch);
  } catch (error) {
    log.warn("Polymarket indexer stats update failed", { error });
  }
}

function aggregatePriceRefreshResults(results: PriceRefreshResult[]) {
  return results.reduce(
    (acc, result) => ({
      claimed: acc.claimed + result.claimed,
      refreshed: acc.refreshed + result.refreshed,
      failed: acc.failed + result.failed,
      backlog: Math.max(acc.backlog, result.backlog),
      freshSkipped: acc.freshSkipped + (result.freshSkipped ?? 0),
      stale: acc.stale + (result.stale ?? 0),
      marketRefreshed: acc.marketRefreshed + (result.marketRefreshed ?? 0),
      topRefreshed: acc.topRefreshed + (result.topRefreshed ?? 0),
      httpFallback: acc.httpFallback + (result.httpFallback ?? 0),
      claimedBySide: {
        oldest:
          acc.claimedBySide.oldest +
          (result.side === "oldest" ? result.claimed : 0),
        newest:
          acc.claimedBySide.newest +
          (result.side === "newest" ? result.claimed : 0),
      },
    }),
    {
      claimed: 0,
      refreshed: 0,
      failed: 0,
      backlog: 0,
      freshSkipped: 0,
      stale: 0,
      marketRefreshed: 0,
      topRefreshed: 0,
      httpFallback: 0,
      claimedBySide: { oldest: 0, newest: 0 },
    },
  );
}

function priceRefreshSideForConsumer(index: number): "oldest" | "newest" {
  return index % 2 === 0 ? "oldest" : "newest";
}

async function periodicBootstrap() {
  if (running) return; // skip if one is running
  running = true;
  const startedAt = Date.now();
  try {
    const hot = await syncHotWindow();
    await syncHotEventStatuses();
    if (wsStarted) {
      const hotTokenIds = await selectHotTokenIds();
      log.info("Polymarket hot refresh snapshot", {
        hotTokens: hotTokenIds.length,
      });
      if (hotTokenIds.length > 0) await snapshotBooks(hotTokenIds);
    }
    await writeStats({
      hotRefresh: {
        lastRunAt: new Date(startedAt).toISOString(),
        durationMs: Date.now() - startedAt,
        processedEvents: hot.processedEvents,
        processedMarkets: hot.processedMarkets,
        pages: hot.pages,
        lanes: hot.lanes,
      },
      lastError: null,
    });
  } catch (e) {
    await writeStats({
      lastError: {
        phase: "hot_refresh",
        message: e instanceof Error ? e.message : String(e),
        at: new Date().toISOString(),
      },
    });
    if (isPgSetupIssue(e)) {
      log.warn(`bootstrap blocked: ${formatPgError(e)}`);
      log.warn("Start infra with `pnpm infra:up` and run `pnpm migrate`.");
    } else {
      log.warn("periodic bootstrap err", e);
    }
  } finally {
    // Independent of hot/status/quote failures; resume the persisted V2 page
    // on the next existing cycle. Never restart a completed catalog pass.
    try {
      const v2 = await syncV2CatchUp();
      await writeStats({
        maintenance: { gammaV2: v2, at: new Date().toISOString() },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.warn("Polymarket V2 catch-up deferred", { message });
      await writeStats({
        maintenance: {
          gammaV2: { error: message, unfinished: true },
          at: new Date().toISOString(),
        },
      });
    }
    try {
      const repairs = await syncGammaEventRepairs();
      await writeStats({
        lifecycle: { gammaEventRepairs: repairs, at: new Date().toISOString() },
      });
    } catch (error) {
      log.warn("Polymarket Gamma event repair deferred", {
        message: error instanceof Error ? error.message : String(error),
      });
    }
    running = false;
  }
}

async function periodicWsRefresh() {
  if (wsRefreshRunning) return;
  wsRefreshRunning = true;
  const startedAt = Date.now();
  try {
    const tokenIds = await selectWsTokenIds();
    if (!wsStarted && tokenIds.length > 0) {
      const hotTokenIds = await selectHotTokenIds();
      const combined =
        hotTokenIds.length > 0
          ? Array.from(new Set([...hotTokenIds, ...tokenIds]))
          : tokenIds;
      log.info("Polymarket bootstrap snapshot", {
        wsTokens: tokenIds.length,
        hotTokens: hotTokenIds.length,
        snapshotTokens: combined.length,
      });
      await snapshotBooks(combined);
      startMarketWS(tokenIds);
      wsStarted = true;
      await writeStats({
        ws: {
          lastSyncAt: new Date(startedAt).toISOString(),
          durationMs: Date.now() - startedAt,
          desiredTokens: tokenIds.length,
          hotTokens: hotTokenIds.length,
          snapshotTokens: combined.length,
          started: true,
        },
        lastError: null,
      });
      return;
    }
    if (wsStarted) updateMarketWSSubscriptions(tokenIds);
    await writeStats({
      ws: {
        lastSyncAt: new Date(startedAt).toISOString(),
        durationMs: Date.now() - startedAt,
        desiredTokens: tokenIds.length,
        started: wsStarted,
      },
      lastError: null,
    });
  } catch (e) {
    await writeStats({
      lastError: {
        phase: "ws_refresh",
        message: e instanceof Error ? e.message : String(e),
        at: new Date().toISOString(),
      },
    });
    if (isPgSetupIssue(e)) {
      log.warn(`ws refresh blocked: ${formatPgError(e)}`);
      log.warn("Start infra with `pnpm infra:up` and run `pnpm migrate`.");
    } else {
      log.warn("periodic ws refresh err", e);
    }
  } finally {
    wsRefreshRunning = false;
  }
}

async function periodicPriceRefresh() {
  if (!env.priceRefreshQueueEnabled || priceRefreshRunning) return;
  priceRefreshRunning = true;
  const startedAt = Date.now();
  try {
    const consumers = env.priceRefreshQueueConsumers;
    const results = await Promise.all(
      Array.from({ length: consumers }, (_, consumerIndex) =>
        processPriceRefreshQueue({
          side: priceRefreshSideForConsumer(consumerIndex),
          logSuccess: false,
          priority: env.urgentPriceRefreshEnabled ? "normal" : undefined,
        }),
      ),
    );
    const aggregate = aggregatePriceRefreshResults(results);
    const durationMs = Date.now() - startedAt;
    if (
      aggregate.claimed > 0 ||
      aggregate.failed > 0 ||
      aggregate.backlog > 0
    ) {
      log.info("Polymarket price refresh queue wave processed", {
        consumers,
        batch: env.priceRefreshQueueBatch,
        claimed: aggregate.claimed,
        claimedBySide: aggregate.claimedBySide,
        freshSkipped: aggregate.freshSkipped,
        stale: aggregate.stale,
        refreshed: aggregate.refreshed,
        marketRefreshed: aggregate.marketRefreshed,
        topRefreshed: aggregate.topRefreshed,
        httpFallback: aggregate.httpFallback,
        failed: aggregate.failed,
        backlog: aggregate.backlog,
        durationMs,
      });
    }
    await writeStats({
      priceRefresh: {
        lastRunAt: new Date(startedAt).toISOString(),
        durationMs,
        consumers,
        batch: env.priceRefreshQueueBatch,
        ...aggregate,
      },
      lastError: null,
    });
  } catch (e) {
    await writeStats({
      lastError: {
        phase: "price_refresh",
        message: e instanceof Error ? e.message : String(e),
        at: new Date().toISOString(),
      },
    });
    if (isPgSetupIssue(e)) {
      log.warn(`price refresh blocked: ${formatPgError(e)}`);
      log.warn("Start infra with `pnpm infra:up` and run `pnpm migrate`.");
    } else {
      log.warn("periodic price refresh err", e);
    }
  } finally {
    priceRefreshRunning = false;
  }
}

async function periodicUrgentPriceRefresh() {
  if (
    !env.priceRefreshQueueEnabled ||
    !env.urgentPriceRefreshEnabled ||
    urgentPriceRefreshRunning
  )
    return;
  urgentPriceRefreshRunning = true;
  const startedAt = Date.now();
  try {
    const result = await processPriceRefreshQueue({
      priority: "high",
      topOnly: true,
      side: "oldest",
      limit: Math.min(20, env.topBookSnapshot),
      logSuccess: false,
    });
    if (result.claimed > 0) {
      log.info("Polymarket urgent price refresh processed", result);
      await writeStats({
        priceRefreshHttpFallback: {
          mode: "urgent_book_only",
          lastRunAt: new Date(startedAt).toISOString(),
          durationMs: Date.now() - startedAt,
          ...result,
        },
      });
    }
  } catch (error) {
    log.warn("Polymarket urgent price refresh failed", { error });
  } finally {
    urgentPriceRefreshRunning = false;
  }
}

async function periodicScreeningDepth() {
  if (!env.priceRefreshQueueEnabled || screeningRunning || !redis.isReady)
    return;
  screeningRunning = true;
  try {
    const raw = await redis.getDel(HOLDER_DEPTH_HINT);
    if (!raw) return;
    const started = Date.now();
    const result = await refreshScreeningDepth(raw);
    if (result)
      log.info("Polymarket screening depth", {
        requested: result.requested,
        failed: result.failedTokenIds.length,
        durationMs: Date.now() - started,
      });
  } catch {
    log.warn("Screening depth hint failed; normal refresh remains queued");
  } finally {
    screeningRunning = false;
  }
}

async function main() {
  void periodicBootstrap();
  void periodicUrgentPriceRefresh();
  void periodicPriceRefresh();
  void periodicWsRefresh();
  void syncCatchUpFromCursor().catch((e) => {
    if (isPgSetupIssue(e)) {
      log.warn(`catch-up blocked: ${formatPgError(e)}`);
      log.warn("Start infra with `pnpm infra:up` and run `pnpm migrate`.");
    } else {
      log.warn("catch-up err", e);
    }
  });

  // Keep refreshing background data to catch new/changed markets.
  setInterval(periodicBootstrap, env.refreshMinutes * 60 * 1000);
  // Refresh WS desired subscriptions independently from HTTP refresh cadence.
  setInterval(periodicWsRefresh, env.wsRefreshSec * 1000);
  // Urgent canonical books never wait behind a full metadata-refresh wave.
  // One bounded batch per tick; all snapshot lanes share the /books limiter.
  setInterval(
    periodicUrgentPriceRefresh,
    Math.min(env.priceRefreshQueueIntervalMs, 1_000),
  );
  setInterval(periodicPriceRefresh, env.priceRefreshQueueIntervalMs);
  setInterval(
    periodicScreeningDepth,
    Math.min(env.priceRefreshQueueIntervalMs, 1000),
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
