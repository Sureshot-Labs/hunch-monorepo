import type { FastifyPluginAsync, FastifyReply } from "fastify";
import type { output } from "zod";
import {
  embeddingKey,
  embeddingIndex,
  readActiveGeneration,
  parseEmbeddingVector,
} from "@hunch/embeddings";
import { withEmbeddingPinScope } from "../lib/embedding-consumer.js";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { buildObservedCanonicalMarketTop } from "@hunch/shared";
import crypto from "node:crypto";
import { RESP_TYPES } from "redis";
import { createAuthMiddleware } from "../auth.js";
import { env } from "../env.js";
import { pool } from "../db.js";
import { getRedis, getRedisStatus } from "../redis.js";
import {
  computeAcceptingOrders,
  readDflowNativeAcceptingOrders,
} from "../lib/market-availability.js";
import { markHotTokens } from "../lib/hot-tokens.js";
import { requestPriceRefreshForTokens } from "../lib/price-refresh.js";
import { isPgStatementTimeoutError } from "../lib/postgres-errors.js";
import { createReadSingleflight } from "../lib/read-singleflight.js";
import {
  fetchProbabilityFeedEventPage,
  fetchProbabilityFeedMarketPage,
  PROBABILITY_MARKET_PROBE_BATCH,
  PROBABILITY_MARKET_PROBE_MAX_CANDIDATES,
  PROBABILITY_MARKET_PROBE_WINDOW,
  resolveProbabilityEventProbePolicy,
} from "../probability-feed-page.js";
import type { FeedEvent, TokenPair } from "../server-types.js";
import {
  feedQuerySchema,
  feedResponseSchema,
  resolveMinTotalVolumeFilter,
} from "../schemas/feed.js";
import { forYouQuerySchema } from "../schemas/for-you.js";
import {
  buildEventDurationExistsSql,
  buildFeedCandidateEventSearchFilter,
  buildFeedSearchResultWindow,
  fetchFavoriteFeedEventPage,
  fetchFeedEventIds,
  fetchFeedMarketIdsForProbabilityProbe,
  fetchFeedMarkets,
  fetchFeedMarketsBatched,
  fetchFeedMarketsByIds,
  fetchFeedMarketsDirect,
  fetchObservedCanonicalProbabilityMarketIds,
  fetchWorldDiscovery,
  type FeedMarketRow,
} from "../repos/unified-read.js";
import { filterVenuesForLifecycleCapability } from "../services/venue-lifecycle.js";
import { readWorldDepth, type WorldDepth } from "../world/depth.js";
import { catalogValue, eventMetrics, marketMetrics } from "../world/metrics.js";
import { catalogHighlights, trendingWindow } from "../world/discovery.js";
import { selectDiscoveryIds } from "../services/discovery-selection.js";
import {
  fetchUserMarketInteractions,
  type UserMarketInteractionRow as ForYouInteractionRow,
} from "../repos/user-market-interactions.js";

const FOR_YOU_MIN_VOLUME_24H = 100;
const FOR_YOU_MIN_LIQUIDITY = 1000;
const FOR_YOU_HALF_LIFE_DAYS = 14;
const FOR_YOU_KNN_PAD = 50;
const FOR_YOU_KNN_MULTIPLIER = 8;
const FOR_YOU_MAX_KNN = 300;
const FOR_YOU_RECENT_CLOSE_HOURS = 24;
type FeedQueryPhase =
  | "candidate"
  | "market_rank_prefix"
  | "market_scope_filter"
  | "probability_mapping"
  | "filtered_events"
  | "hydration";

function applyFeedCacheHeaders(input: {
  reply: FastifyReply;
  hit: boolean;
  cacheStatus: "disabled" | "ready" | "loading" | "error";
}) {
  input.reply.header("x-cache", input.hit ? "hit" : "miss");
  input.reply.header("x-cache-layer", input.hit ? "redis" : "none");
  input.reply.header("x-cache-status", input.cacheStatus);
}

type ForYouEventFilterMode = "volume_or_liquidity" | "volume_only" | "none";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function collectFeedTokenIdsFromData(data: unknown): string[] {
  if (!Array.isArray(data)) return [];

  const tokenIds = new Set<string>();
  for (const event of data) {
    if (!isRecord(event) || !Array.isArray(event.markets)) continue;
    for (const market of event.markets) {
      if (!isRecord(market) || !isRecord(market.tokens)) continue;
      const yes = market.tokens.yes;
      const no = market.tokens.no;
      if (typeof yes === "string" && yes.trim()) tokenIds.add(yes);
      if (typeof no === "string" && no.trim()) tokenIds.add(no);
    }
  }
  return Array.from(tokenIds);
}

function enqueueFeedMarketRefreshForData(data: unknown): void {
  const tokenIds = collectFeedTokenIdsFromData(data);
  if (!tokenIds.length) return;

  void Promise.all([
    markHotTokens({ tokenIds }),
    requestPriceRefreshForTokens({ tokenIds }),
  ]).catch((error) => {
    console.warn("[feed] market refresh enqueue failed", error);
  });
}

function enqueueFeedMarketRefreshForBody(body: string): void {
  try {
    const parsed = JSON.parse(body) as unknown;
    if (isRecord(parsed)) enqueueFeedMarketRefreshForData(parsed.data);
  } catch {
    // Cache body is controlled by this route. If it is somehow invalid, skip warming.
  }
}

function filterCachedFeedBodyForVenues(
  body: string,
  allowedVenues: ReadonlySet<string>,
): string | null {
  try {
    const parsed = JSON.parse(body) as unknown;
    if (!isRecord(parsed) || !Array.isArray(parsed.data)) return null;
    // A cached page can straddle a short World book's deadline. Refill
    // the whole page so neither the cursor nor the representative drifts.
    const now = Date.now();
    if (
      allowedVenues.has("world") &&
      parsed.data.some(
        (event) =>
          isRecord(event) &&
          Array.isArray(event.markets) &&
          event.markets.some(
            (market: unknown) =>
              isRecord(market) &&
              market.venue === "world" &&
              typeof market.closeTime === "string" &&
              Date.parse(market.closeTime) <= now,
          ),
      )
    )
      return null;
    let changed = false;
    const data = parsed.data.flatMap((event) => {
      if (!isRecord(event) || !Array.isArray(event.markets)) {
        changed = true;
        return [];
      }
      const markets = event.markets.filter(
        (market) =>
          isRecord(market) &&
          typeof market.venue === "string" &&
          allowedVenues.has(market.venue),
      );
      if (markets.length !== event.markets.length) changed = true;
      if (markets.length === 0) {
        changed = true;
        return [];
      }
      const representative = event.representative;
      const representativeVisible =
        !isRecord(representative) ||
        markets.some(
          (market) =>
            isRecord(market) &&
            market.venue === representative.venue &&
            market.marketId === representative.marketId,
        );
      return [
        {
          ...event,
          markets,
          ...(representativeVisible ? {} : { representative: null }),
        },
      ];
    });
    if (!changed) return body;
    return JSON.stringify({ ...parsed, count: data.length, data });
  } catch {
    return null;
  }
}

function marketMatchesObservedProbability(input: {
  market: FeedEvent["markets"][number];
  minProb?: number;
  maxProb?: number;
}): boolean {
  if (input.minProb == null && input.maxProb == null) return true;
  const probability = buildObservedCanonicalMarketTop({
    yesTop: {
      bestBid: input.market.top.yesBid,
      bestAsk: input.market.top.yesAsk,
      ts: input.market.topAsOf?.YES ?? null,
    },
    noTop: {
      bestBid: input.market.top.noBid,
      bestAsk: input.market.top.noAsk,
      ts: input.market.topAsOf?.NO ?? null,
    },
  }).probability;
  if (probability == null) return false;
  if (input.minProb != null && probability < input.minProb) return false;
  if (input.maxProb != null && probability > input.maxProb) return false;
  return true;
}

function filterFeedByObservedProbability(input: {
  data: FeedEvent[];
  minProb?: number;
  maxProb?: number;
}): FeedEvent[] {
  if (input.minProb == null && input.maxProb == null) return input.data;
  return input.data.flatMap((event) => {
    const markets = event.markets.filter((market) =>
      marketMatchesObservedProbability({
        market,
        minProb: input.minProb,
        maxProb: input.maxProb,
      }),
    );
    return markets.length ? [{ ...event, markets }] : [];
  });
}

function parseTimestampMs(value: unknown): number | null {
  if (value == null) return null;
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? time : null;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1_000_000_000_000 ? value : value * 1000;
  }
  const parsed = Date.parse(String(value));
  if (Number.isNaN(parsed)) return null;
  return parsed;
}

function decayWeight(
  tsMs: number,
  nowMs: number,
  halfLifeDays: number,
): number {
  const ageMs = Math.max(0, nowMs - tsMs);
  const ageDays = ageMs / (24 * 60 * 60 * 1000);
  const lambda = Math.log(2) / halfLifeDays;
  return Math.exp(-lambda * ageDays);
}

function normalizeVector(vec: Float32Array): Float32Array {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i += 1) sumSq += vec[i] * vec[i];
  const norm = Math.sqrt(sumSq) || 1;
  for (let i = 0; i < vec.length; i += 1) vec[i] /= norm;
  return vec;
}

function vectorToBuffer(vec: Float32Array): Buffer {
  const slice = vec.buffer.slice(
    vec.byteOffset,
    vec.byteOffset + vec.byteLength,
  );
  return Buffer.from(slice);
}

function buildFeedMarket(
  rRow: FeedMarketRow,
  depth?: WorldDepth,
): FeedEvent["markets"][number] {
  const metrics = marketMetrics(rRow.venue, rRow.market_uuid, rRow, depth);
  const tokens: TokenPair = {
    yes: rRow.token_yes != null ? String(rRow.token_yes) : null,
    no: rRow.token_no != null ? String(rRow.token_no) : null,
  };

  let outcomes: unknown = null;
  if (rRow.outcomes) {
    try {
      outcomes = JSON.parse(rRow.outcomes);
    } catch {
      // ignore parse errors
    }
  }

  const negRiskExchange =
    rRow.venue === "limitless" ? (rRow.venue_exchange ?? null) : null;
  const negRiskAdapter =
    rRow.venue === "limitless" ? (rRow.venue_adapter ?? null) : null;
  const tradeType =
    rRow.venue === "limitless" ? (rRow.trade_type ?? null) : null;
  const marketAddress =
    rRow.venue === "limitless" ? (rRow.market_address ?? null) : null;

  const marketStatus =
    typeof rRow.market_status === "string" ? rRow.market_status : null;
  const acceptingOrders = computeAcceptingOrders({
    venue: rRow.venue,
    status: marketStatus,
    closeTime: rRow.market_close_time,
    expirationTime: rRow.market_expiration_time,
    eventEndTime: rRow.end_date,
    pmAcceptingOrders: rRow.pm_accepting_orders ?? null,
    dflowNativeAcceptingOrders:
      rRow.venue?.toLowerCase() === "kalshi"
        ? readDflowNativeAcceptingOrders(rRow.market_metadata)
        : null,
  });
  const observedTop = buildObservedCanonicalMarketTop({
    yesTop: {
      bestBid: rRow.best_bid_yes,
      bestAsk: rRow.best_ask_yes,
      ts: rRow.top_ts_yes as Date | string | number | null,
    },
    noTop: {
      bestBid: rRow.best_bid_no,
      bestAsk: rRow.best_ask_no,
      ts: rRow.top_ts_no as Date | string | number | null,
    },
  });

  return {
    venue: String(rRow.venue),
    marketId:
      rRow.venue === "world" ? rRow.market_uuid : String(rRow.venue_market_id),
    marketTitle: rRow.market_title ?? "",
    marketSlug: rRow.market_slug ?? null,
    marketType: rRow.market_type ?? null,
    durationMinutes: rRow.market_duration_minutes ?? null,
    status: marketStatus,
    ...metrics,
    volumeDisplay: catalogValue(rRow.venue, rRow.volume_display),
    liquidityDisplay:
      rRow.venue === "world"
        ? metrics.liquidity
        : Number(rRow.liquidity_display ?? 0),
    acceptingOrders,
    tokens,
    outcomes,
    negRiskExchange,
    negRiskAdapter,
    tradeType,
    marketAddress,
    conditionId: (rRow.condition_id as string | null) || null,
    category: rRow.market_category ?? null,
    image: rRow.market_image ?? null,
    icon: rRow.market_icon ?? null,
    lastPrice: rRow.last_price != null ? Number(rRow.last_price) : null,
    resolvedOutcome: rRow.resolved_outcome ?? null,
    resolvedOutcomePct:
      rRow.resolved_outcome_pct != null
        ? Number(rRow.resolved_outcome_pct)
        : null,
    top: {
      yesBid: observedTop.yesBid,
      yesAsk: observedTop.yesAsk,
      noBid: observedTop.noBid,
      noAsk: observedTop.noAsk,
    },
    topAsOf: observedTop.topAsOf,
    change24h: rRow.change_24h != null ? Number(rRow.change_24h) : null,
    createdAt: rRow.market_created_at ?? null,
    startAt: rRow.market_open_time ?? null,
    ...(rRow.venue === "world"
      ? { closeTime: rRow.market_close_time ?? null }
      : {}),
    lastUpdate: rRow.last_update,
  };
}

function buildFeedEvent(rRow: FeedMarketRow, depth?: WorldDepth): FeedEvent {
  const measured = depth?.byEvent.get(rRow.event_id) ?? 0;
  return {
    eventId: String(rRow.event_id),
    eventTitle: rRow.event_title ?? null,
    durationMinutes: rRow.event_duration_minutes ?? null,
    category: rRow.category ?? null,
    startTime: rRow.start_date,
    endTime: rRow.end_date,
    ...eventMetrics(
      rRow.venue,
      rRow.event_volume,
      rRow.event_volume_24h,
      rRow.event_open_interest,
      rRow.event_liquidity,
      measured,
    ),
    eventVolumeDisplay: catalogValue(rRow.venue, rRow.event_volume_display),
    eventLiquidityDisplay:
      rRow.venue === "world"
        ? measured
        : Number(rRow.event_liquidity_display ?? 0),
    eventSlug: rRow.event_slug ?? null,
    image: rRow.event_image ?? null,
    icon: rRow.event_icon ?? null,
    markets: [],
  };
}

function buildFeedData(input: {
  depth?: WorldDepth;
  eventIds: string[];
  rows: FeedMarketRow[];
  view: "events" | "markets";
  includeRepresentative?: boolean;
}): FeedEvent[] {
  if (input.view === "markets") {
    return input.rows.map((row) => ({
      ...buildFeedEvent(row, input.depth),
      markets: [buildFeedMarket(row, input.depth)],
    }));
  }

  const eventMap: Record<string, FeedEvent> = {};
  const volumeByMarket = new WeakMap<FeedEvent["markets"][number], number>();
  for (const row of input.rows) {
    const eventId = String(row.event_id);
    if (!eventMap[eventId])
      eventMap[eventId] = buildFeedEvent(row, input.depth);
    const market = buildFeedMarket(row, input.depth);
    eventMap[eventId].markets.push(market);
    if (input.includeRepresentative) {
      const volume = Number(row.representative_volume_24h);
      if (volume > 0 && Number.isFinite(volume))
        volumeByMarket.set(market, volume);
    }
  }
  return input.eventIds.flatMap((eventId) => {
    const event = eventMap[eventId];
    if (event && input.includeRepresentative) {
      const candidate = [...event.markets]
        .filter((market) => market.acceptingOrders)
        .sort(
          (a, b) =>
            (volumeByMarket.get(b) ?? 0) - (volumeByMarket.get(a) ?? 0) ||
            b.liquidityDisplay - a.liquidityDisplay ||
            a.venue.localeCompare(b.venue) ||
            a.marketId.localeCompare(b.marketId),
        )[0];
      event.representative = candidate
        ? {
            marketId: candidate.marketId,
            venue: candidate.venue,
            basis: volumeByMarket.has(candidate)
              ? "observed_volume_24h"
              : "liquidity_fallback",
          }
        : null;
    }
    return event ? [event] : [];
  });
}

export const feedRoutes: FastifyPluginAsync = async (app) => {
  const z = app.withTypeProvider<ZodTypeProvider>();
  const loadSharedFeed = createReadSingleflight<{
    body: string;
    etag: string;
    cacheControl?: string;
    cacheHit: boolean;
  }>();

  /**
   * GET /feed
   * Query:
   *  - limit?: number (default env.defaultLimit, max env.maxLimit)
   *  - offset?: number (default 0)
   *  - min_total_volume?: number (preferred, default > 0)
   *  - min_volume24hr?: number (legacy alias for min_total_volume)
   *  - venue?: string | string[] ("polymarket" | "kalshi" | "limitless", supports CSV)
   *  - category?: string (exact match)
   *  - sort?: string ("trending" | "trending_v2" | "totalvol" | "liquidity", default: "trending")
   *
   * Default sorting uses trending algorithm: 40% volume + 30% liquidity + 20% new events + 10% ending soon
   * trending_v2 favors recent trade volume for Polymarket/Kalshi and liquidity/book for Limitless
   * Adds ETag + Cache-Control. Uses Redis string body as the single source of truth
   * so ETag always matches the exact bytes sent.
   */
  // This handler sends pre-serialized cache bytes and a body-less 304.
  app.get<{ Querystring: output<typeof feedQuerySchema> }>(
    "/feed",
    {
      schema: {
        querystring: feedQuerySchema,
        response: { 200: feedResponseSchema },
      },
    },
    async (req, reply) => {
      const q = req.query;

      const limit = q.limit;
      const offset = q.offset;
      const minVol = resolveMinTotalVolumeFilter(q);
      const minLiquidity = q.min_liquidity;
      const search = q.q;
      const view: "events" | "markets" =
        q.view === "markets" ? "markets" : "events";
      const eventScope: "grouped" | "single" | undefined =
        q.event_scope === "grouped"
          ? "grouped"
          : q.event_scope === "single"
            ? "single"
            : undefined;
      const lifecycle = await filterVenuesForLifecycleCapability(
        pool,
        q.venue,
        "discovery",
        {
          includeCatalog:
            !q.filter &&
            (!q.sort || q.sort === "trending" || q.sort === "trending_v2") &&
            (q.q?.length ?? 0) <= 256,
        },
      );
      const { venues } = lifecycle;
      const worldCatalog = venues.length === 1 && venues[0] === "world";
      const mixed = !worldCatalog && venues.includes("world");
      if (worldCatalog && q.q && q.q.length > 256)
        return reply
          .code(400)
          .send({ error: "World search is limited to 256 characters." });
      if (!venues.length) {
        return reply.send({
          count: 0,
          limit,
          offset,
          minVolume24h: minVol,
          data: [],
        });
      }
      const category = q.category;
      const categories = q.categories;
      const filter = q.filter;
      // `filter=newest|endingsoon` is itself an ordering mode. If a stale UI
      // URL also carries `sort`, the explicit filter wins instead of forcing
      // an unrelated (and potentially expensive) secondary ordering path.
      const sort = filter ? undefined : q.sort;
      if (worldCatalog && (sort === "liquidity" || sort === "change24h")) {
        return reply.code(400).send({
          error: "World supports volume, open interest and time rankings only.",
        });
      }
      const sortDir: "asc" | "desc" =
        q.sort_dir === "asc" ? "asc" : sort === "time" ? "asc" : "desc";
      const minProb = q.min_prob;
      const maxProb = q.max_prob;
      const maxSpread = q.max_spread;
      const durationMinutes = q.duration_minutes;
      const durationKey = durationMinutes?.join(",") ?? "";
      const endWithinHours = q.end_within_hours;
      const ageWithinHours = q.age_within_hours;

      // Normalize category to lowercase for consistent caching
      const normalizedCategory = category ? category.toLowerCase() : "";
      const categoriesKey = categories?.length
        ? categories.join(",")
        : normalizedCategory;

      // `change24h` is a discovery ranking, not a live execution price. Its
      // canonical-book calculation is materially heavier than the other feed
      // sorts, so keep a bounded shared result long enough to avoid making
      // every pagination request rebuild the same ranking.
      const cacheEnabled = env.feedTtlSec > 0;
      const cacheTtl = cacheEnabled
        ? worldCatalog || mixed
          ? Math.min(env.feedTtlSec, 10)
          : sort === "change24h"
            ? Math.max(env.feedTtlSec, 120)
            : env.feedTtlSec
        : 0;

      // Create cache key with all parameters normalized
      const venueKey = venues?.length ? venues.join(",") : "";
      const feedCacheControl =
        worldCatalog || mixed
          ? "private, max-age=0, must-revalidate"
          : `private, max-age=${cacheTtl}, stale-while-revalidate=${cacheTtl * 2}`;
      const catalogMinVol =
        q.min_total_volume == null && minVol === 1e-9 ? 0 : minVol;
      const cacheKey = `feed:v36:${worldCatalog || mixed ? "units1:" : ""}${mixed ? "mixed:" + catalogMinVol + ":" : ""}${lifecycle.revision}:${view}:${eventScope ?? ""}:${limit}:${offset}:${minVol}:${minLiquidity}:${search ?? ""}:${venueKey}:${categoriesKey}:${minProb ?? ""}:${maxProb ?? ""}:${maxSpread ?? ""}:${durationKey}:${endWithinHours ?? ""}:${ageWithinHours ?? ""}:${filter ?? ""}:${sort ?? ""}:${sortDir ?? ""}`;
      const redisContext = await getRedisStatus();
      const r = redisContext.redis;
      let redisStatus = redisContext.status;
      const readCachedBody = async () => {
        if (!cacheEnabled || !r) return null;
        try {
          const raw = await r.get(cacheKey);
          return raw
            ? filterCachedFeedBodyForVenues(raw, new Set(venues))
            : null;
        } catch {
          redisStatus = "error";
          req.log.warn("Feed cache read unavailable; using database");
          return null;
        }
      };

      // serve from cache if present, with proper ETag/304 handling
      if (cacheEnabled && r) {
        const cachedBody = await readCachedBody();
        if (cachedBody) {
          const etag = `W/"${crypto
            .createHash("sha1")
            .update(cachedBody)
            .digest("hex")}"`;
          enqueueFeedMarketRefreshForBody(cachedBody);
          if (req.headers["if-none-match"] === etag) {
            applyFeedCacheHeaders({
              reply,
              hit: true,
              cacheStatus: redisStatus,
            });
            reply.header("ETag", etag);
            reply.code(304);
            return reply.send();
          }
          applyFeedCacheHeaders({
            reply,
            hit: true,
            cacheStatus: redisStatus,
          });
          reply.header("ETag", etag);
          reply.header("Cache-Control", feedCacheControl);
          reply.header("Content-Type", "application/json; charset=utf-8");
          return reply.send(cachedBody);
        }
      }

      try {
        const loaded = await loadSharedFeed(cacheKey, async () => {
          // A request can have read a miss just before another flight completed.
          // Recheck Redis rather than start the same expensive hydration again.
          const cached = await readCachedBody();
          if (cached)
            return {
              body: cached,
              etag: `W/"${crypto.createHash("sha1").update(cached).digest("hex")}"`,
              cacheControl: feedCacheControl,
              cacheHit: true,
            };
          // Pre-calculate now() as a parameter to allow index usage
          const nowTs = new Date();
          const nowParam = nowTs.toISOString();
          const sevenDaysAgo = new Date(
            nowTs.getTime() - 7 * 24 * 60 * 60 * 1000,
          ).toISOString();
          const sevenDaysFromNow = new Date(
            nowTs.getTime() + 7 * 24 * 60 * 60 * 1000,
          ).toISOString();

          const endWithin =
            endWithinHours != null
              ? new Date(
                  nowTs.getTime() + endWithinHours * 60 * 60 * 1000,
                ).toISOString()
              : undefined;
          const ageSince =
            ageWithinHours != null
              ? new Date(
                  nowTs.getTime() - ageWithinHours * 60 * 60 * 1000,
                ).toISOString()
              : undefined;

          const baseInputs = {
            limit,
            offset,
            minVol,
            minLiquidity,
            q: search,
            view,
            eventScope,
            venues: mixed
              ? venues.filter((venue) => venue !== "world")
              : venues,
            category,
            categories,
            filter,
            sort,
            sortDir,
            minProb,
            maxProb,
            maxSpread,
            durationMinutes,
            endWithin,
            ageSince,
            nowParam,
            sevenDaysAgo,
            sevenDaysFromNow,
          };
          // Probe only the bounded catalog window concurrently. Missing picks
          // shift legacy rows back into place, without a second ranking query.
          const page = trendingWindow(
            offset,
            limit,
            mixed ? catalogHighlights : 0,
          );
          const depth =
            worldCatalog || mixed ? await readWorldDepth(r) : undefined;
          const depthFilter =
            minLiquidity > 0 && depth
              ? {
                  marketIds: [...depth.values()]
                    .filter((r) => r.amount >= minLiquidity)
                    .map((r) => r.id),
                }
              : {};
          const highlights = mixed
            ? fetchWorldDiscovery(
                pool,
                {
                  ...baseInputs,
                  ...depthFilter,
                  venues: ["world"],
                  minVol: catalogMinVol,
                  limit: catalogHighlights,
                  offset: 0,
                },
                750,
              )
                .then((rows) =>
                  buildFeedData({
                    depth,
                    rows,
                    view,
                    eventIds: [...new Set(rows.map((row) => row.event_id))],
                  }),
                )
                .catch(() => {
                  req.log.warn(
                    "World highlights unavailable; retaining ranked feed",
                  );
                  return null;
                })
            : [];
          const inputs = {
            ...baseInputs,
            limit: page.limit,
            offset: page.offset,
          };
          const hasProbabilityFilter =
            !worldCatalog && (minProb != null || maxProb != null);

          let data: FeedEvent[] = [];
          let feedQueryPhase: FeedQueryPhase = "candidate";
          const feedQueryStartedAt = performance.now();
          let phaseStartedAt = feedQueryStartedAt;
          const phaseMs: Partial<Record<FeedQueryPhase, number>> = {};
          const phaseCalls: Partial<Record<FeedQueryPhase, number>> = {};
          let candidateCount = 0;
          const setFeedQueryPhase = (phase: FeedQueryPhase) => {
            const now = performance.now();
            phaseMs[feedQueryPhase] =
              (phaseMs[feedQueryPhase] ?? 0) + now - phaseStartedAt;
            feedQueryPhase = phase;
            phaseCalls[phase] = (phaseCalls[phase] ?? 0) + 1;
            phaseStartedAt = now;
          };
          try {
            let probabilityEventRows: Awaited<
              ReturnType<typeof fetchFeedEventIds>
            > | null = null;
            let observedProbabilityMarketIds: string[] | null = null;
            let usedProgressiveProbabilityMarketPage = false;

            if (hasProbabilityFilter && view !== "markets") {
              const eventProbabilityPolicy = resolveProbabilityEventProbePolicy(
                minProb,
                maxProb,
              );
              const probabilityPage = await fetchProbabilityFeedEventPage({
                requestedLimit: inputs.limit,
                candidateWindowSize: eventProbabilityPolicy.candidateWindowSize,
                probabilityBatchSize:
                  eventProbabilityPolicy.probabilityBatchSize,
                maxCandidates: eventProbabilityPolicy.maxCandidates,
                fetchCandidateEvents: async ({
                  limit: candidateLimit,
                  offset,
                }) => {
                  setFeedQueryPhase("candidate");
                  const candidates = await fetchFeedEventIds(
                    pool,
                    {
                      ...inputs,
                      limit: candidateLimit,
                      offset,
                      minProb: undefined,
                      maxProb: undefined,
                      // Scope is an exact result filter, not a ranking predicate.
                      // Applying it here counts siblings across the full market
                      // universe for every probe window and dominates the request.
                      eventScope: undefined,
                    },
                    { acceptPartialMetricPage: true },
                  );
                  candidateCount += candidates.length;
                  return candidates;
                },
                fetchBatchProbabilityMarketIds: (candidateEventIds) => {
                  setFeedQueryPhase("probability_mapping");
                  return fetchObservedCanonicalProbabilityMarketIds(pool, {
                    ...inputs,
                    candidateEventIds,
                  });
                },
                fetchFilteredEvents: (marketIds) => {
                  setFeedQueryPhase("filtered_events");
                  return fetchFeedEventIds(pool, {
                    ...inputs,
                    marketIds,
                    minProb: undefined,
                    maxProb: undefined,
                  });
                },
              });
              probabilityEventRows = probabilityPage.eventRows;
              observedProbabilityMarketIds = probabilityPage.marketIds;
            } else if (hasProbabilityFilter) {
              const probabilityPage = await fetchProbabilityFeedMarketPage({
                requestedLimit: inputs.limit,
                requestedOffset: inputs.offset,
                candidateWindowSize: PROBABILITY_MARKET_PROBE_WINDOW,
                probabilityBatchSize: PROBABILITY_MARKET_PROBE_BATCH,
                maxCandidates: PROBABILITY_MARKET_PROBE_MAX_CANDIDATES,
                fetchCandidateMarketIds: ({
                  limit: candidateLimit,
                  offset: candidateOffset,
                }) => {
                  setFeedQueryPhase("candidate");
                  return fetchFeedMarketIdsForProbabilityProbe(
                    pool,
                    {
                      ...inputs,
                      limit: candidateLimit,
                      offset: candidateOffset,
                    },
                    {
                      onPhase: (phase) => {
                        setFeedQueryPhase(phase);
                      },
                    },
                  );
                },
                fetchBatchProbabilityMarketIds: (candidateMarketIds) => {
                  setFeedQueryPhase("probability_mapping");
                  return fetchObservedCanonicalProbabilityMarketIds(pool, {
                    ...inputs,
                    candidateMarketIds,
                  });
                },
              });
              usedProgressiveProbabilityMarketPage = true;
              observedProbabilityMarketIds = probabilityPage.marketIds;
            }
            const databaseInputs = hasProbabilityFilter
              ? {
                  ...inputs,
                  marketIds: observedProbabilityMarketIds ?? [],
                  minProb: undefined,
                  maxProb: undefined,
                }
              : inputs;

            if (worldCatalog) {
              const rows = await fetchWorldDiscovery(pool, {
                ...inputs,
                ...depthFilter,
              });
              const eventIds = [...new Set(rows.map((row) => row.event_id))];
              data = buildFeedData({ rows, eventIds, view, depth });
            } else if (observedProbabilityMarketIds?.length === 0) {
              data = [];
            } else if (view === "markets") {
              setFeedQueryPhase(
                usedProgressiveProbabilityMarketPage
                  ? "hydration"
                  : "candidate",
              );
              const rows = usedProgressiveProbabilityMarketPage
                ? await fetchFeedMarketsByIds(
                    pool,
                    inputs,
                    observedProbabilityMarketIds ?? [],
                    { useCachedChange24h: true },
                  )
                : await fetchFeedMarketsDirect(
                    pool,
                    databaseInputs,
                    undefined,
                    {
                      onPhase: (phase) => {
                        setFeedQueryPhase(phase);
                      },
                    },
                  );
              data = buildFeedData({ rows, eventIds: [], view });
            } else {
              setFeedQueryPhase("candidate");
              const eventRows =
                probabilityEventRows ??
                (await fetchFeedEventIds(pool, databaseInputs));
              const eventIds = eventRows.map((row) => row.id);
              const useCachedChange24h = eventRows.some(
                (row) => row.cached_change_24h === true,
              );
              setFeedQueryPhase("hydration");
              const rows = eventIds.length
                ? await fetchFeedMarketsBatched(
                    pool,
                    databaseInputs,
                    eventIds,
                    {
                      useCachedChange24h,
                      // The event response never exposes raw metadata; only
                      // DFlow availability consumes it. Preserve other readers.
                      compactResponseMetadata: true,
                    },
                  )
                : [];
              data = buildFeedData({
                rows,
                eventIds,
                view,
                includeRepresentative: sort === "trending_v2",
              });
            }
          } catch (error) {
            if (isPgStatementTimeoutError(error)) {
              req.log.warn(
                {
                  error,
                  phase: feedQueryPhase,
                  q: search,
                  view,
                  sort,
                  limit,
                  offset,
                },
                search ? "Feed search timed out" : "Feed filter timed out",
              );
            }
            throw error;
          } finally {
            const elapsedMs = performance.now() - feedQueryStartedAt;
            phaseMs[feedQueryPhase] =
              (phaseMs[feedQueryPhase] ?? 0) +
              performance.now() -
              phaseStartedAt;
            if (elapsedMs >= 1_500) {
              req.log.warn(
                {
                  elapsedMs: Math.round(elapsedMs),
                  phaseMs,
                  phaseCalls,
                  candidateCount,
                  cacheHit: false,
                  view,
                  sort,
                  limit,
                  offset,
                  venues,
                  minProb,
                  maxProb,
                  endWithinHours,
                  eventCount: data.length,
                },
                "Feed query slow",
              );
            }
          }

          const picks = await highlights;
          if (mixed) data = page.merge(data, picks ?? []);
          if (!data.length) {
            const payload = {
              count: 0,
              limit,
              offset,
              minVolume24h: minVol,
              data: [],
            };
            const body = JSON.stringify(payload);
            const etag = `W/"${crypto.createHash("sha1").update(body).digest("hex")}"`;
            return { body, etag, cacheHit: false };
          }

          if (
            !worldCatalog &&
            view === "events" &&
            r &&
            !search &&
            (sort === "trending" || sort === "trending_v2")
          ) {
            const uniqueTokenIds: string[] = [];
            const seen = new Set<string>();

            const ranked = mixed
              ? data.filter((event) => !event.eventId.startsWith("world:"))
              : data;
            for (const event of ranked) {
              for (const market of event.markets) {
                const tokenId = market.tokens?.yes;
                if (!tokenId) continue;
                if (seen.has(tokenId)) continue;
                seen.add(tokenId);
                uniqueTokenIds.push(tokenId);
              }
            }

            if (uniqueTokenIds.length) {
              const topKeys = uniqueTokenIds.map((id) => `top:${id}`);
              const tops = await r.mGet(topKeys).catch(() => []);
              const hotTokenIds = new Set<string>();
              for (let i = 0; i < uniqueTokenIds.length; i += 1) {
                if (tops[i] != null) hotTokenIds.add(uniqueTokenIds[i]);
              }

              if (hotTokenIds.size) {
                for (const event of ranked) {
                  if (event.markets.length < 2) continue;

                  const hotMarkets: FeedEvent["markets"] = [];
                  const coldMarkets: FeedEvent["markets"] = [];
                  for (const market of event.markets) {
                    const tokenId = market.tokens?.yes;
                    if (tokenId && hotTokenIds.has(tokenId))
                      hotMarkets.push(market);
                    else coldMarkets.push(market);
                  }

                  if (hotMarkets.length && coldMarkets.length) {
                    event.markets = [...hotMarkets, ...coldMarkets];
                  }
                }

                const eventMeta = ranked.map((event, index) => {
                  const hotCount =
                    event.markets.reduce((acc, market) => {
                      const tokenId = market.tokens?.yes;
                      return (
                        acc + (tokenId && hotTokenIds.has(tokenId) ? 1 : 0)
                      );
                    }, 0) ?? 0;
                  return { event, index, hotCount };
                });

                eventMeta.sort((a, b) => {
                  const byHot = b.hotCount - a.hotCount;
                  if (byHot) return byHot;
                  return a.index - b.index;
                });
                let cursor = 0;
                data = data.map((event) =>
                  mixed && event.eventId.startsWith("world:")
                    ? event
                    : eventMeta[cursor++].event,
                );
              }
            }
          }

          const payload = {
            count: data.length,
            limit,
            offset,
            minVolume24h: minVol,
            data,
          };

          enqueueFeedMarketRefreshForData(data);

          // serialize once, hash those exact bytes for ETag, then cache/send same bytes
          const body = JSON.stringify(payload);
          const etag = `W/"${crypto.createHash("sha1").update(body).digest("hex")}"`;

          if (cacheEnabled && r && picks !== null) {
            // Use longer cache TTL for better performance
            await r.set(cacheKey, body, { EX: cacheTtl }).catch(() => {
              redisStatus = "error";
              req.log.warn("Feed cache write unavailable; response retained");
            });
          }
          return {
            body,
            etag,
            cacheHit: false,
            cacheControl:
              cacheEnabled && picks !== null ? feedCacheControl : "no-store",
          };
        });
        applyFeedCacheHeaders({
          reply,
          hit: loaded.cacheHit,
          cacheStatus: redisStatus,
        });
        reply.header("ETag", loaded.etag);
        if (loaded.cacheControl)
          reply.header("Cache-Control", loaded.cacheControl);
        reply.header("Content-Type", "application/json; charset=utf-8");
        if (loaded.cacheHit) {
          enqueueFeedMarketRefreshForBody(loaded.body);
          if (req.headers["if-none-match"] === loaded.etag)
            return reply.code(304).send();
        }
        return reply.send(loaded.body);
      } catch (error) {
        if (isPgStatementTimeoutError(error))
          return reply
            .code(504)
            .send({ error: search ? "Search timed out" : "Feed timed out" });
        throw error;
      }
    },
  );

  /**
   * GET /feed/favorites
   * Feed-like response scoped to the authenticated user's watchlist markets.
   * Keeps /watchlist unchanged for compatibility while reusing feed filters/sorting.
   */
  z.get(
    "/feed/favorites",
    {
      preHandler: createAuthMiddleware(),
      schema: {
        querystring: feedQuerySchema,
      },
    },
    async (req, reply) => {
      const user = req.user;
      if (!user) {
        reply.code(401);
        return reply.send({ error: "Unauthorized" });
      }

      const q = req.query;
      const limit = q.limit;
      const offset = q.offset;
      const minVol = resolveMinTotalVolumeFilter(q);
      const minLiquidity = q.min_liquidity;
      const search = q.q;
      const view: "events" | "markets" =
        q.view === "markets" ? "markets" : "events";
      const eventScope: "grouped" | "single" | undefined =
        q.event_scope === "grouped"
          ? "grouped"
          : q.event_scope === "single"
            ? "single"
            : undefined;
      const { venues } = await filterVenuesForLifecycleCapability(
        pool,
        q.venue,
        "discovery",
      );
      if (!venues.length) {
        return reply.send({
          count: 0,
          limit,
          offset,
          minVolume24h: minVol,
          data: [],
        });
      }
      const category = q.category;
      const categories = q.categories;
      const filter = q.filter;
      const sort = filter ? undefined : q.sort;
      const sortDir: "asc" | "desc" =
        q.sort_dir === "asc" ? "asc" : sort === "time" ? "asc" : "desc";
      const minProb = q.min_prob;
      const maxProb = q.max_prob;
      const maxSpread = q.max_spread;
      const durationMinutes = q.duration_minutes;
      const endWithinHours = q.end_within_hours;
      const ageWithinHours = q.age_within_hours;

      const { rows: favoriteRows } = await pool.query<{ market_id: string }>(
        `
        select w.market_id
        from user_watchlist w
        join unified_markets m on m.id = w.market_id
        where w.user_id = $1
          and m.status = 'ACTIVE'
          and (m.expiration_time is null or m.expiration_time > now())
          and (m.close_time is null or m.close_time > now())
        `,
        [user.id],
      );

      const favoriteMarketIds = Array.from(
        new Set(favoriteRows.map((row) => row.market_id).filter(Boolean)),
      );

      if (!favoriteMarketIds.length) {
        return reply.send({
          count: 0,
          limit,
          offset,
          minVolume24h: minVol,
          data: [],
        });
      }

      const nowTs = new Date();
      const nowParam = nowTs.toISOString();
      const sevenDaysAgo = new Date(
        nowTs.getTime() - 7 * 24 * 60 * 60 * 1000,
      ).toISOString();
      const sevenDaysFromNow = new Date(
        nowTs.getTime() + 7 * 24 * 60 * 60 * 1000,
      ).toISOString();
      const endWithin =
        endWithinHours != null
          ? new Date(
              nowTs.getTime() + endWithinHours * 60 * 60 * 1000,
            ).toISOString()
          : undefined;
      const ageSince =
        ageWithinHours != null
          ? new Date(
              nowTs.getTime() - ageWithinHours * 60 * 60 * 1000,
            ).toISOString()
          : undefined;

      const baseInputs = {
        minVol,
        minLiquidity,
        marketIds: favoriteMarketIds,
        q: search,
        view,
        eventScope,
        venues,
        category,
        categories,
        filter,
        sort,
        sortDir,
        minProb,
        maxProb,
        maxSpread,
        durationMinutes,
        endWithin,
        ageSince,
        nowParam,
        sevenDaysAgo,
        sevenDaysFromNow,
      };
      let data: FeedEvent[] = [];
      let responseCount = 0;
      let totalEvents = 0;
      let totalMarkets = 0;
      if (view === "markets") {
        const summary = await fetchFavoriteFeedEventPage(pool, {
          ...baseInputs,
          limit: 1,
          offset: 0,
        });
        totalEvents = summary.totalEvents;
        totalMarkets = summary.totalMarkets;
        const rows = await fetchFeedMarketsDirect(pool, {
          ...baseInputs,
          limit,
          offset,
        });
        if (!rows.length) {
          return reply.send({
            count: 0,
            limit,
            offset,
            minVolume24h: minVol,
            data: [],
          });
        }
        data = rows.map((rRow) => {
          const market = buildFeedMarket(rRow);
          return { ...buildFeedEvent(rRow), markets: [market] };
        });
        responseCount = totalMarkets;
      } else {
        // event_scope in favorites mode is favorites-relative:
        // grouped/single is evaluated on favorited markets that match filters.
        const summary = await fetchFavoriteFeedEventPage(pool, {
          ...baseInputs,
          limit,
          offset,
        });
        totalEvents = summary.totalEvents;
        totalMarkets = summary.totalMarkets;
        if (!summary.eventIds.length) {
          return reply.send({
            count: 0,
            limit,
            offset,
            minVolume24h: minVol,
            totalEvents: 0,
            totalMarkets: 0,
            data: [],
          });
        }
        const allRows = await fetchFeedMarkets(
          pool,
          {
            ...baseInputs,
            limit,
            offset,
          },
          summary.eventIds,
        );
        const eventMap: Record<string, FeedEvent> = {};
        for (const rRow of allRows) {
          const eventId = String(rRow.event_id);
          if (!eventMap[eventId]) {
            eventMap[eventId] = buildFeedEvent(rRow);
          }
          eventMap[eventId].markets.push(buildFeedMarket(rRow));
        }
        data = summary.eventIds
          .map((eventId) => eventMap[eventId])
          .filter((event): event is FeedEvent => Boolean(event));
        responseCount = totalEvents;
      }

      enqueueFeedMarketRefreshForData(data);

      return reply.send({
        count: responseCount,
        limit,
        offset,
        minVolume24h: minVol,
        totalEvents,
        totalMarkets,
        data,
      });
    },
  );

  /**
   * GET /feed/for-you/status
   * Returns whether the user has enough data to show the For You tab.
   */
  z.get(
    "/feed/for-you/status",
    { preHandler: createAuthMiddleware() },
    withEmbeddingPinScope(async (acquirePin, request, reply) => {
      const user = request.user;
      if (!user) {
        reply.code(401);
        return reply.send({ error: "Unauthorized" });
      }

      const nowMs = Date.now();
      const interactionRows = await fetchUserMarketInteractions(pool, user.id);

      const activeInteractions: ForYouInteractionRow[] = [];
      const activeEventIds = new Set<string>();
      for (const row of interactionRows) {
        const endMs = parseTimestampMs(row.end_date);
        const active =
          row.market_status === "ACTIVE" &&
          row.event_status === "ACTIVE" &&
          (endMs == null || endMs > nowMs);
        if (!active) continue;
        activeInteractions.push(row);
        activeEventIds.add(row.event_id);
      }

      const activeInteractionCount = activeInteractions.length;
      const activeEventCount = activeEventIds.size;

      let embeddedEventCount = 0;
      const redis = await getRedis();
      if (redis && activeEventIds.size) {
        const generation = await readActiveGeneration(redis);
        const pin = await acquirePin(
          redis,
          generation,
          `for-you-status:${user.id}:${crypto.randomUUID()}`,
        );
        if (pin) {
          const bufferClient = redis.withTypeMapping({
            [RESP_TYPES.BLOB_STRING]: Buffer,
          });
          pin.assertHeld();
          const checks = await Promise.allSettled(
            Array.from(activeEventIds).map((id) =>
              bufferClient.hGet(
                embeddingKey(generation, "event", id),
                "embedding",
              ),
            ),
          );
          pin.assertHeld();
          for (const res of checks) {
            if (res.status === "rejected") throw res.reason;
            if (parseEmbeddingVector(res.value, generation))
              embeddedEventCount += 1;
          }
        }
      }

      return reply.send({
        hasInteractions: activeInteractionCount > 0,
        activeInteractionCount,
        activeEventCount,
        embeddedEventCount,
      });
    }),
  );

  /**
   * GET /feed/for-you
   * Event-level personalized feed. Requires auth.
   */
  z.get(
    "/feed/for-you",
    {
      preHandler: createAuthMiddleware(),
      schema: { querystring: forYouQuerySchema },
    },
    withEmbeddingPinScope(async (acquirePin, request, reply) => {
      const user = request.user;
      if (!user) {
        reply.code(401);
        return reply.send({ error: "Unauthorized" });
      }

      const query = request.query;
      const limit = query.limit;
      const offset = query.offset;
      const nowMs = Date.now();
      const minVol = resolveMinTotalVolumeFilter(query);
      const minLiquidity = query.min_liquidity;
      const { venues } = await filterVenuesForLifecycleCapability(
        pool,
        query.venue,
        "discovery",
      );
      if (venues.length === 0) {
        return reply.send({
          count: 0,
          limit,
          offset,
          minVolume24h: 0,
          data: [],
        });
      }
      const categories = query.categories;
      const minProb = query.min_prob;
      const maxProb = query.max_prob;
      const maxSpread = query.max_spread;
      const durationMinutes = query.duration_minutes;
      const sort = query.sort;
      const sortDir: "asc" | "desc" =
        query.sort_dir === "asc" ? "asc" : sort === "time" ? "asc" : "desc";
      const endWithinHours = query.end_within_hours;
      const ageWithinHours = query.age_within_hours;
      const search = query.q;

      const interactionRows = await fetchUserMarketInteractions(pool, user.id);

      const activeInteractions: ForYouInteractionRow[] = [];
      const interactedEventIds = new Set<string>();
      for (const row of interactionRows) {
        const endMs = parseTimestampMs(row.end_date);
        const active =
          row.market_status === "ACTIVE" &&
          row.event_status === "ACTIVE" &&
          (endMs == null || endMs > nowMs);
        if (!active) continue;
        activeInteractions.push(row);
        interactedEventIds.add(row.event_id);
      }

      if (!activeInteractions.length) {
        return reply.send({
          count: 0,
          limit,
          offset,
          minVolume24h: 0,
          data: [],
        });
      }

      const redis = await getRedis();
      if (!redis) {
        return reply.send({
          count: 0,
          limit,
          offset,
          minVolume24h: 0,
          data: [],
        });
      }

      const bufferClient = redis.withTypeMapping({
        [RESP_TYPES.BLOB_STRING]: Buffer,
      });
      const generation = await readActiveGeneration(redis);
      const pin = await acquirePin(
        redis,
        generation,
        `for-you:${user.id}:${crypto.randomUUID()}`,
      );
      if (!pin) {
        return reply.send({
          count: 0,
          limit,
          offset,
          minVolume24h: 0,
          data: [],
        });
      }

      // Aggregate event weights with EMA decay.
      const eventWeights = new Map<string, number>();
      for (const row of activeInteractions) {
        const tsMs = parseTimestampMs(row.ts) ?? nowMs;
        const weight =
          row.weight * decayWeight(tsMs, nowMs, FOR_YOU_HALF_LIFE_DAYS);
        eventWeights.set(
          row.event_id,
          (eventWeights.get(row.event_id) ?? 0) + weight,
        );
      }

      let sum: Float32Array | null = null;
      let weightSum = 0;
      const interestVectors: { vector: Float32Array; weight: number }[] = [];
      for (const [eventId, weight] of eventWeights.entries()) {
        pin.assertHeld();
        const raw = await bufferClient.hGet(
          embeddingKey(generation, "event", eventId),
          "embedding",
        );
        pin.assertHeld();
        if (!Buffer.isBuffer(raw)) continue;
        const vec = parseEmbeddingVector(raw, generation);
        if (!vec) continue;
        interestVectors.push({ vector: new Float32Array(vec), weight });
        if (!sum) sum = new Float32Array(vec.length);
        if (sum.length !== vec.length) continue;
        for (let i = 0; i < vec.length; i += 1) {
          sum[i] += vec[i] * weight;
        }
        weightSum += weight;
      }

      if (!sum || weightSum <= 0) {
        return reply.send({
          count: 0,
          limit,
          offset,
          minVolume24h: 0,
          data: [],
        });
      }

      for (let i = 0; i < sum.length; i += 1) sum[i] /= weightSum;
      const userVector = normalizeVector(sum);

      // For You is rendered as ACTIVE markets/events; querying CLOSED embeddings
      // reduces recall without improving returned rows.
      const knnLimit = Math.min(
        FOR_YOU_MAX_KNN,
        Math.max(
          limit + offset + FOR_YOU_KNN_PAD,
          limit * FOR_YOU_KNN_MULTIPLIER,
          50,
        ),
      );
      // Apply venue scope before KNN, so excluded venues do not consume recall.
      const venueFilter = venues.length ? ` @venue:{${venues.join("|")}}` : "";
      const queryText = `(@status:{ACTIVE}${venueFilter})=>[KNN ${knnLimit} @embedding $vec AS score]`;

      const searchVector = async (vector: Float32Array): Promise<string[]> => {
        pin.assertHeld();
        const raw = (await redis.sendCommand([
          "FT.SEARCH",
          embeddingIndex(generation, "event"),
          queryText,
          "PARAMS",
          "2",
          "vec",
          vectorToBuffer(vector),
          "SORTBY",
          "score",
          "RETURN",
          "1",
          "score",
          "LIMIT",
          "0",
          String(knnLimit),
          "DIALECT",
          "2",
        ])) as unknown[];
        pin.assertHeld();

        const candidateEventIds: string[] = [];
        for (let i = 1; i < raw.length; i += 2) {
          const key = raw[i];
          const prefix = embeddingKey(generation, "event", "");
          if (!String(key).startsWith(prefix)) continue;
          const id = String(key).slice(prefix.length);
          if (interactedEventIds.has(id)) continue;
          candidateEventIds.push(id);
        }
        return candidateEventIds;
      };
      const centroidIds = await searchVector(userVector);
      const sources = [{ ids: centroidIds, share: 0.7 }];
      // Retain a bounded slice of distinct interests instead of letting their
      // average erase them. Candidate/hydration cap stays unchanged.
      const strongest = interestVectors
        .sort((a, b) => b.weight - a.weight)
        .slice(0, 2);
      if (interestVectors.length > 1) {
        for (const interest of strongest)
          sources.push({
            ids: await searchVector(interest.vector),
            share: 0.15,
          });
      }
      const candidateEventIds = selectDiscoveryIds(sources, knnLimit);

      if (!candidateEventIds.length) {
        return reply.send({
          count: 0,
          limit,
          offset,
          minVolume24h: 0,
          data: [],
        });
      }

      const nowTs = new Date();
      const nowParam = nowTs.toISOString();
      const sevenDaysAgo = new Date(
        nowTs.getTime() - 7 * 24 * 60 * 60 * 1000,
      ).toISOString();
      const sevenDaysFromNow = new Date(
        nowTs.getTime() + 7 * 24 * 60 * 60 * 1000,
      ).toISOString();
      const endWithin =
        endWithinHours != null
          ? new Date(
              nowTs.getTime() + endWithinHours * 60 * 60 * 1000,
            ).toISOString()
          : undefined;
      const ageSince =
        ageWithinHours != null
          ? new Date(
              nowTs.getTime() - ageWithinHours * 60 * 60 * 1000,
            ).toISOString()
          : undefined;

      const safeEventLiquidityExpr =
        "case when e.liquidity >= 9e16 then null else e.liquidity end";
      const eventVolumeDisplayExpr = `
        case
          when e.volume_total is not null and e.volume_total > 0 then e.volume_total
          else null
        end
      `;
      const eventLiquidityDisplayExpr = `
        coalesce(nullif(${safeEventLiquidityExpr}, 0), nullif(e.open_interest, 0))
      `;

      const shouldFilterEvents =
        (venues?.length ?? 0) > 0 ||
        (categories?.length ?? 0) > 0 ||
        endWithin != null ||
        ageSince != null ||
        durationMinutes != null ||
        minVol > 1e-9 ||
        minLiquidity > 0 ||
        search != null;

      let filteredEventIds = candidateEventIds;
      if (shouldFilterEvents) {
        const params: unknown[] = [];
        const add = (value: unknown) => {
          params.push(value);
          return `$${params.length}`;
        };
        const eventIdsParam = add(candidateEventIds);
        const nowParamSql = add(nowParam);
        const searchWindow = buildFeedSearchResultWindow({
          limit,
          offset,
          sort,
        });
        const searchFilter = buildFeedCandidateEventSearchFilter({
          add,
          q: search,
          nowParam: nowParamSql,
          matchLimit: searchWindow.matchLimit,
          fallbackThreshold: searchWindow.fallbackThreshold,
          earlyFilterInputs: {
            venues,
            categories,
            endWithin,
            ageSince,
          },
        });
        const where: string[] = [
          "e.status = 'ACTIVE'",
          `(e.end_date is null or e.end_date > ${nowParamSql}::timestamptz)`,
        ];
        if (venues?.length) {
          where.push(`e.venue = ANY(${add(venues)}::text[])`);
        }
        if (categories?.length) {
          where.push(`lower(e.category) = ANY(${add(categories)}::text[])`);
        }
        if (endWithin) {
          where.push(
            `e.end_date is not null and e.end_date <= ${add(endWithin)}::timestamptz`,
          );
        }
        if (ageSince) {
          where.push(
            `e.start_date is not null and e.start_date >= ${add(ageSince)}::timestamptz`,
          );
        }
        const durationExistsSql = buildEventDurationExistsSql({
          inputs: { durationMinutes },
          add,
          nowParam: nowParamSql,
        });
        if (durationExistsSql) {
          where.push(durationExistsSql);
        }
        if (minVol > 1e-9) {
          where.push(`${eventVolumeDisplayExpr} >= ${add(minVol)}`);
        }
        if (minLiquidity > 0) {
          where.push(`${eventLiquidityDisplayExpr} >= ${add(minLiquidity)}`);
        }
        if (searchFilter.hasSearch) {
          where.push(searchFilter.searchFilterExpr);
        }

        const sql = `
          ${searchFilter.searchCte ? `with ${searchFilter.searchCte}` : ""}
          select c.event_id
          from unnest(${eventIdsParam}::text[]) with ordinality as c(event_id, ord)
          join unified_events e on e.id = c.event_id
          ${searchFilter.searchEventJoin}
          where ${where.join(" and ")}
          order by c.ord
        `;
        const { rows } = await pool.query<{ event_id: string }>(sql, params);
        filteredEventIds = rows.map((row) => row.event_id);
      }

      if (!filteredEventIds.length) {
        return reply.send({
          count: 0,
          limit,
          offset,
          minVolume24h: 0,
          data: [],
        });
      }

      const inputs = {
        limit,
        offset,
        minVol,
        minLiquidity,
        q: search,
        view: "events" as const,
        eventScope: "grouped" as const,
        venues,
        category: undefined,
        categories,
        filter: undefined,
        sort: undefined,
        sortDir: "desc" as const,
        minProb: undefined,
        maxProb: undefined,
        maxSpread,
        durationMinutes,
        endWithin,
        ageSince,
        nowParam,
        sevenDaysAgo,
        sevenDaysFromNow,
      };

      const feedRows = await fetchFeedMarkets(pool, inputs, filteredEventIds, {
        directTokenLookup: true,
      });
      if (!feedRows.length) {
        return reply.send({
          count: 0,
          limit,
          offset,
          minVolume24h: 0,
          data: [],
        });
      }

      const eventMap: Record<string, FeedEvent> = {};
      for (const rRow of feedRows) {
        const eid = String(rRow.event_id);
        if (!eventMap[eid]) {
          eventMap[eid] = buildFeedEvent(rRow);
        }
        eventMap[eid].markets.push(buildFeedMarket(rRow));
      }

      const orderedEvents = filterFeedByObservedProbability({
        data: candidateEventIds.flatMap((eid) => {
          const event = eventMap[eid];
          return event ? [event] : [];
        }),
        minProb,
        maxProb,
      });

      const pickRepresentative = (event: FeedEvent) => {
        const candidates = event.markets.filter(
          (market) => market.acceptingOrders,
        );
        if (!candidates.length) return null;
        candidates.sort((a, b) => {
          const byVol24h = b.volume24h - a.volume24h;
          if (byVol24h) return byVol24h;
          const byVolTotal = b.volumeTotal - a.volumeTotal;
          if (byVolTotal) return byVolTotal;
          const byLiquidity = b.liquidity - a.liquidity;
          if (byLiquidity) return byLiquidity;
          const byOpenInterest = b.openInterest - a.openInterest;
          if (byOpenInterest) return byOpenInterest;
          return a.marketId.localeCompare(b.marketId);
        });
        return candidates[0];
      };

      const recentCloseWindowMs = FOR_YOU_RECENT_CLOSE_HOURS * 60 * 60 * 1000;

      const filterEvents = (
        mode: ForYouEventFilterMode,
        allowRecentlyClosed: boolean,
      ): FeedEvent[] => {
        const filtered: FeedEvent[] = [];
        for (const event of orderedEvents) {
          const rep = pickRepresentative(event);
          if (!rep) continue;
          const endMs = parseTimestampMs(event.endTime);
          const endOk =
            endMs == null ||
            endMs > nowMs ||
            (allowRecentlyClosed && endMs > nowMs - recentCloseWindowMs);
          if (!endOk) continue;

          let qualityOk = true;
          if (mode === "volume_or_liquidity") {
            qualityOk =
              event.eventVolume24h >= FOR_YOU_MIN_VOLUME_24H ||
              event.eventLiquidity >= FOR_YOU_MIN_LIQUIDITY;
          } else if (mode === "volume_only") {
            qualityOk = event.eventVolume24h >= FOR_YOU_MIN_VOLUME_24H;
          }
          if (!qualityOk) continue;

          filtered.push(event);
        }
        return filtered;
      };

      let filtered = filterEvents("volume_or_liquidity", false);
      if (filtered.length < limit) {
        filtered = filterEvents("volume_only", false);
      }
      if (filtered.length < limit) {
        filtered = filterEvents("none", false);
      }
      if (filtered.length < limit) {
        filtered = filterEvents("none", true);
      }

      const rankByEventId = new Map<string, number>();
      for (let i = 0; i < orderedEvents.length; i += 1) {
        rankByEventId.set(orderedEvents[i].eventId, i);
      }
      const compareNullableNumber = (
        a: number | null | undefined,
        b: number | null | undefined,
      ): number => {
        const aNullish = a == null || Number.isNaN(a);
        const bNullish = b == null || Number.isNaN(b);
        if (aNullish && bNullish) return 0;
        if (aNullish) return 1;
        if (bNullish) return -1;
        return sortDir === "asc" ? a - b : b - a;
      };
      const eventChange24hById = new Map<string, number | null>();
      if (sort === "change24h") {
        for (const event of filtered) {
          const values = event.markets
            .map((market) => market.change24h)
            .filter(
              (value): value is number =>
                value != null && Number.isFinite(value),
            );
          eventChange24hById.set(
            event.eventId,
            values.length
              ? values.reduce((sum, value) => sum + value, 0) / values.length
              : null,
          );
        }
      }
      const sorted = sort
        ? [...filtered].sort((a, b) => {
            let cmp = 0;
            if (sort === "totalvol") {
              cmp = compareNullableNumber(
                a.eventVolumeDisplay,
                b.eventVolumeDisplay,
              );
            } else if (sort === "liquidity") {
              cmp = compareNullableNumber(
                a.eventLiquidityDisplay,
                b.eventLiquidityDisplay,
              );
            } else if (sort === "openinterest") {
              cmp = compareNullableNumber(
                a.eventOpenInterest,
                b.eventOpenInterest,
              );
            } else if (sort === "change24h") {
              cmp = compareNullableNumber(
                eventChange24hById.get(a.eventId),
                eventChange24hById.get(b.eventId),
              );
            } else if (sort === "time") {
              cmp = compareNullableNumber(
                parseTimestampMs(a.endTime),
                parseTimestampMs(b.endTime),
              );
            } else if (sort === "newest") {
              cmp = compareNullableNumber(
                parseTimestampMs(a.startTime),
                parseTimestampMs(b.startTime),
              );
            }
            if (cmp !== 0) return cmp;
            return (
              (rankByEventId.get(a.eventId) ?? Number.MAX_SAFE_INTEGER) -
              (rankByEventId.get(b.eventId) ?? Number.MAX_SAFE_INTEGER)
            );
          })
        : filtered;

      const totalCount = sorted.length;
      const page = sorted.slice(offset, offset + limit);

      const payload = {
        count: totalCount,
        limit,
        offset,
        minVolume24h: 0,
        data: page,
      };

      enqueueFeedMarketRefreshForData(page);

      reply.header("Cache-Control", "no-store");
      reply.header("Content-Type", "application/json; charset=utf-8");
      return reply.send(JSON.stringify(payload));
    }),
  );
};
