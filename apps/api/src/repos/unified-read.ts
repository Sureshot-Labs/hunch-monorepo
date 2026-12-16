import { tx, type Pool, type PoolClient } from "@hunch/infra";
import { visibleTopSql } from "../world/book-sql.js";
import { worldDiscoveryQuery } from "../world/discovery.js";
import { boundedPages } from "../lib/pg-bounded-pages.js";
import {
  buildObservedCanonicalMarketTop,
  type PolymarketAssetContext,
} from "@hunch/shared";
import { createHash } from "node:crypto";
import type { QueryResultRow } from "pg";
import { env } from "../env.js";
import { isPgStatementTimeoutError } from "../lib/postgres-errors.js";
import {
  buildBroadOrderableMarketSql,
  buildEventHasBroadOrderableMarketSql,
  buildOrderableEventFreshnessSql,
  buildOrderableMarketSql,
  buildPolymarketGraceCandidateSql,
  buildPolymarketGraceMarketSql,
  buildNativeTradableMarketSql,
  listedVenueSql,
  POLYMARKET_ACCEPTING_ORDERS_GRACE_INTERVAL_SQL,
  buildStrictIndexedMarketSql,
} from "../lib/market-availability.js";
import { buildRenderableMarketSql } from "../lib/market-renderability.js";
import type { PgParams } from "../server-types.js";
import {
  canonicalMarketTokenIdSql,
  canonicalMarketTokenPairSql,
} from "./canonical-market-token-sql.js";

export type FeedInputs = {
  limit: number;
  offset: number;
  minVol: number;
  minLiquidity: number;
  marketIds?: string[];
  q?: string;
  view?: "events" | "markets";
  eventScope?: "grouped" | "single";
  venues?: string[];
  category?: string;
  categories?: string[];
  filter?: string;
  sort?: string;
  sortDir?: "asc" | "desc";
  minProb?: number;
  maxProb?: number;
  maxSpread?: number;
  durationMinutes?: number[];
  endWithin?: string;
  ageSince?: string;
  nowParam: string;
  sevenDaysAgo: string;
  sevenDaysFromNow: string;
};

export type FeedFacetInputs = Omit<
  FeedInputs,
  "limit" | "offset" | "sort" | "sortDir" | "category" | "categories"
>;

export type FeedCategoryFacetRow = {
  venue: string;
  category: string;
  events: number;
};

export type FeedMarketQueryPhase = "market_rank_prefix" | "market_scope_filter";

type FeedMarketFastPathOptions = {
  acceptPartialMetricPage?: boolean;
  preRankEventFilterInputs?: FeedEventFilterInputs;
  onPhase?: (phase: FeedMarketQueryPhase) => void;
};

export type FavoriteFeedEventPage = {
  eventIds: string[];
  totalEvents: number;
  totalMarkets: number;
};

const LIMITLESS_AMM_STALE_FALLBACK_INTERVAL = "interval '15 minutes'";
const FEED_HEAVY_QUERY_WORK_MEM = "32MB";
const FEED_EVENT_FAST_MIN_CANDIDATES = 1000;
const FEED_EVENT_FAST_CANDIDATE_FACTOR = 20;
const FEED_EVENT_BOUNDED_CANDIDATE_FACTOR = 2;
const FEED_EVENT_FAST_MAX_CANDIDATES = 10000;
const FEED_MARKET_GRACE_MIN_CANDIDATES = 100;
const FEED_MARKET_FILTER_MIN_CANDIDATES = 300;
const FEED_MARKET_SCOPE_FILTER_MIN_CANDIDATES = 300;
const FEED_MARKET_CATEGORY_FILTER_MIN_CANDIDATES = 1200;
const FEED_MARKET_CATEGORY_EXACT_MAX_EVENTS = 5000;
const FEED_MARKET_CATEGORY_EXACT_MAX_CANDIDATES = 20000;
const FEED_MARKET_CATEGORY_EXACT_TIMEOUT_MS = 2000;
const FEED_PROJECTED_METRIC_CANDIDATE_LIMIT = 4000;
// Category/scope filtering is deliberately capped at one bounded rank prefix.
// Larger prefixes re-scan the multi-gigabyte market relations long enough to
// cross the request timeout; a partial page is safer than a 504.
const FEED_MARKET_FILTER_MAX_CANDIDATES = 1200;
const FEED_CANDIDATE_EXPANSION_FACTOR = 4;
const FEED_CHANGE24H_V2_CANDIDATE_LIMITS = [500, 2000, 8000] as const;
const FEED_SEARCH_PREFIX_MIN_CHARS = 3;
const FEED_SEARCH_PREFIX_MAX_CHARS = 6;
const FEED_PROBABILITY_CACHE_TTL_MS = 30_000;
const FEED_PROBABILITY_CACHE_MAX_ENTRIES = 16;
const FEED_SEARCH_STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "for",
  "from",
  "how",
  "in",
  "is",
  "it",
  "of",
  "on",
  "or",
  "that",
  "the",
  "this",
  "to",
  "was",
  "will",
  "with",
]);

function assertSafeSqlIdentifier(value: string, label: string): void {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(value)) {
    throw new Error(`Unsafe ${label}: ${value}`);
  }
}

function buildLimitlessAmmFallbackAllowedExpr(
  nowParam: string,
  yesAlias: string,
  noAlias: string,
  tradeTypeExpr = "m.metadata->>'tradeType'",
): string {
  return `
    not (
      m.venue = 'limitless'
      and coalesce(${tradeTypeExpr}, 'clob') = 'amm'
      and coalesce(${yesAlias}.best_bid, ${yesAlias}.best_ask, ${noAlias}.best_bid, ${noAlias}.best_ask) is null
      and (m.updated_at is null or m.updated_at <= (${nowParam}::timestamptz - ${LIMITLESS_AMM_STALE_FALLBACK_INTERVAL}))
    )
  `;
}

function createParamBuilder() {
  const params: PgParams = [];
  const add = (value: PgParams[number]): string => {
    params.push(value);
    return `$${params.length}`;
  };
  return { params, add };
}

type PgParamAdder = ReturnType<typeof createParamBuilder>["add"];

function buildMarketDurationSql(
  inputs: Pick<FeedInputs, "durationMinutes">,
  add: PgParamAdder,
  alias = "m",
): string | null {
  if (!inputs.durationMinutes?.length) return null;
  return `${alias}.duration_minutes = ANY(${add(inputs.durationMinutes)}::int[])`;
}

function buildFutureEventEndSortSql(alias: string, nowParam: string): string {
  return `case
    when ${alias}.end_date is not null and ${alias}.end_date > ${nowParam}::timestamptz then ${alias}.end_date
    else null
  end`;
}

function buildFutureMarketEndSortSql(nowParam: string): string {
  const sortTime = "coalesce(m.close_time, m.expiration_time, e.end_date)";
  return `case
    when ${sortTime} is not null and ${sortTime} > ${nowParam}::timestamptz then ${sortTime}
    else null
  end`;
}

function buildEventHasOrderableMarketSql(args: {
  eventAlias?: string;
  nowParam: string;
  nowCloseParam?: string;
  extraMarketSql?: string[];
}): string {
  return buildEventHasBroadOrderableMarketSql({
    ...args,
    renderableMarketSql: buildRenderableMarketSql({ alias: "om" }),
  });
}

function buildExactEventMetricSortSql(args: {
  eventMetricExpr: string;
  metric: "volume_total" | "open_interest";
  nowParam: string;
}): string {
  const marketAlias = "fallback_volume_market";
  const polymarketAlias = "fallback_volume_polymarket";
  const marketVolumeExpr =
    args.metric === "open_interest"
      ? `${marketAlias}.open_interest`
      : `case
    when ${marketAlias}.volume_total is not null
     and ${marketAlias}.volume_total > 0
      then ${marketAlias}.volume_total
    else null
  end`;
  const amountPredicate = `${marketAlias}.${args.metric} ${args.metric === "volume_total" ? ">" : "<>"} 0`;
  return `coalesce(
    ${args.eventMetricExpr},
    (
      select ${args.metric === "volume_total" ? "coalesce" : "nullif"}(sum(orderable_volume.volume_total), 0)
      from (
        select ${marketVolumeExpr} as volume_total
        from unified_markets ${marketAlias}
        where ${marketAlias}.event_id = e.id
          and ${amountPredicate}
          and ${buildRenderableMarketSql({ alias: marketAlias })}
          and ${buildStrictIndexedMarketSql({
            marketAlias,
            eventAlias: "e",
            nowParam: args.nowParam,
          })}
        union all
        select ${marketVolumeExpr} as volume_total
        from unified_markets ${marketAlias}
        join polymarket_markets ${polymarketAlias}
          on ${polymarketAlias}.id = ${marketAlias}.venue_market_id
        where ${marketAlias}.event_id = e.id
          and ${amountPredicate}
          and ${buildRenderableMarketSql({ alias: marketAlias })}
          and ${buildPolymarketGraceMarketSql({
            marketAlias,
            eventAlias: "e",
            nowParam: args.nowParam,
            pmAlias: polymarketAlias,
          })}
      ) orderable_volume
    )
  )`;
}

export function buildEventDurationExistsSql(args: {
  inputs: Pick<FeedInputs, "durationMinutes">;
  add: PgParamAdder;
  nowParam: string;
}): string | null {
  const durationSql = buildMarketDurationSql(args.inputs, args.add, "dm");
  if (!durationSql) return null;
  return `(
    exists (
      select 1
      from unified_markets dm
      where dm.event_id = e.id
        and ${buildStrictIndexedMarketSql({
          marketAlias: "dm",
          eventAlias: "e",
          nowParam: args.nowParam,
        })}
        and ${buildRenderableMarketSql({ alias: "dm" })}
        and ${durationSql}
    )
    or exists (
      select 1
      from unified_markets dm
      join polymarket_markets pm_dm
        on pm_dm.id = dm.venue_market_id
       and dm.venue = 'polymarket'
      where dm.event_id = e.id
        and ${buildPolymarketGraceMarketSql({
          marketAlias: "dm",
          eventAlias: "e",
          nowParam: args.nowParam,
          pmAlias: "pm_dm",
        })}
        and ${buildRenderableMarketSql({ alias: "dm" })}
        and ${durationSql}
    )
  )`;
}

function feedMarketCandidateColumns(marketAlias: string): string {
  return `
    ${marketAlias}.id, ${marketAlias}.event_id, ${marketAlias}.venue_market_id,
    ${marketAlias}.venue, ${marketAlias}.volume_total, ${marketAlias}.volume_24h,
    ${marketAlias}.liquidity, ${marketAlias}.open_interest,
    ${marketAlias}.best_bid, ${marketAlias}.best_ask, ${marketAlias}.last_price,
    ${marketAlias}.close_time, ${marketAlias}.expiration_time,
    ${marketAlias}.duration_minutes
  `;
}

function buildBroadOrderableMarketCandidatesCte(args: {
  marketSourceCte?: string | null;
  candidateMarketIdsCte?: string | null;
  candidateEventIdsCte?: string | null;
  candidateMarketIdsParam?: string | null;
  cteName?: string;
  includeRankingColumns?: boolean;
  materialized?: boolean;
  inlineStrictCandidates?: boolean;
  nowParam: string;
  nowCloseParam?: string;
  extraMarketSql?: string[];
  preRankMarketSql?: string[];
  ranking?: {
    graceLimitParam: string;
    rankStrictBeforeEvent?: boolean;
    sortDir: "asc" | "desc";
    sortValueSql: string;
    targetParam: string;
  };
}): string {
  const cteName = args.cteName ?? "orderable_market_candidates";
  const materialized = args.materialized ? " as materialized" : " as";
  const safeCtePrefix = cteName.replace(/[^a-zA-Z0-9_]/g, "_");
  const strictMarketBaseCte = `${safeCtePrefix}_strict_market_base`;
  const strictCandidatesCte = `${safeCtePrefix}_strict_candidates`;
  const strictRankedCandidatesCte = `${safeCtePrefix}_strict_ranked_candidates`;
  const pmRecentCandidatesCte = `${safeCtePrefix}_pm_recent_candidates`;
  const pmUnvalidatedCandidatesCte = `${safeCtePrefix}_pm_unvalidated_candidates`;
  const pmRankedCandidatesCte = `${safeCtePrefix}_pm_ranked_candidates`;
  const pmCandidateIdsCte = `${safeCtePrefix}_pm_candidate_ids`;
  const pmAvailabilityCte = `${safeCtePrefix}_pm_availability`;
  const pmGraceCandidatesCte = `${safeCtePrefix}_pm_grace_candidates`;
  const candidateMarketIdsCte = args.candidateMarketIdsCte ?? null;
  const marketSource = args.marketSourceCte ?? "unified_markets";
  assertSafeSqlIdentifier(marketSource, "market source CTE");
  if (candidateMarketIdsCte) {
    assertSafeSqlIdentifier(candidateMarketIdsCte, "candidate market ids CTE");
  }
  const candidateEventIdsCte = args.candidateEventIdsCte ?? null;
  if (candidateEventIdsCte) {
    assertSafeSqlIdentifier(candidateEventIdsCte, "candidate event ids CTE");
  }
  const candidateMarketJoin = candidateMarketIdsCte
    ? `join ${candidateMarketIdsCte} candidate_filter on candidate_filter.market_id = m.id`
    : args.candidateMarketIdsParam
      ? `join unnest(${args.candidateMarketIdsParam}::text[]) as candidate_filter(market_id) on candidate_filter.market_id = m.id`
      : "";
  const candidateEventJoin = candidateEventIdsCte
    ? `join ${candidateEventIdsCte} candidate_event_filter on candidate_event_filter.id = m.event_id`
    : "";
  const extraSql = (args.extraMarketSql ?? [])
    .filter(Boolean)
    .map((clause) => `and ${clause}`)
    .join("\n        ");
  const preRankMarketSql = (args.preRankMarketSql ?? [])
    .filter(Boolean)
    .map((clause) => `and ${clause}`)
    .join("\n        ");
  const rankedCandidateColumns = (marketAlias: string, eventAlias: string) => `
        ${marketAlias}.id as market_id,
        ${marketAlias}.event_id,
        ${marketAlias}.venue_market_id,
        ${marketAlias}.venue,
        ${marketAlias}.volume_total,
        ${marketAlias}.volume_24h,
        ${marketAlias}.liquidity,
        ${marketAlias}.open_interest,
        ${marketAlias}.best_bid,
        ${marketAlias}.best_ask,
        ${marketAlias}.last_price,
        ${marketAlias}.close_time,
        ${marketAlias}.expiration_time,
        ${marketAlias}.duration_minutes,
        ${eventAlias}.start_date as event_start_date,
        ${eventAlias}.end_date as event_end_date
  `;
  const finalCandidateColumns = `
        market_id,
        event_id,
        venue_market_id,
        venue,
        volume_total,
        volume_24h,
        liquidity,
        open_interest,
        best_bid,
        best_ask,
        last_price,
        close_time,
        expiration_time,
        duration_minutes,
        event_start_date,
        event_end_date
  `;
  const includeRankingColumns = args.includeRankingColumns ?? false;
  const strictMarketBaseColumns = includeRankingColumns
    ? feedMarketCandidateColumns("m")
    : `
        m.id as market_id,
        m.event_id
      `;
  const strictCandidateColumns = includeRankingColumns
    ? rankedCandidateColumns("m", "e")
    : `
        m.id as market_id,
        m.event_id
      `;
  const strictCandidateSource = includeRankingColumns
    ? `
      from ${strictMarketBaseCte} m
      join unified_events e on e.id = m.event_id
    `
    : `
      from ${strictMarketBaseCte} c
      join ${marketSource} m on m.id = c.market_id
      join unified_events e on e.id = c.event_id
    `;
  const graceCandidateColumns = includeRankingColumns
    ? rankedCandidateColumns("m", "e")
    : `
        m.id as market_id,
        m.event_id
      `;
  const selectedFinalCandidateColumns = includeRankingColumns
    ? finalCandidateColumns
    : `
        market_id,
        event_id
      `;
  if (args.ranking && !includeRankingColumns) {
    throw new Error("Market candidate ranking requires ranking columns");
  }
  const strictMarketBaseSql = `
      select
        ${strictMarketBaseColumns}
      from ${marketSource} m
      ${candidateMarketJoin}
      ${candidateEventJoin}
      where ${buildStrictIndexedMarketSql({
        marketAlias: "m",
        nowParam: args.nowParam,
        nowCloseParam: args.nowCloseParam,
      })}
        ${preRankMarketSql}
  `;
  const boundedStrictMarketBaseSql = args.ranking?.rankStrictBeforeEvent
    ? `
      select candidate_market.*
      from (
        ${strictMarketBaseSql}
      ) candidate_market
      order by (${args.ranking.sortValueSql}) ${args.ranking.sortDir} nulls last,
        candidate_market.venue_market_id
      limit ${args.ranking.targetParam}
    `
    : strictMarketBaseSql;
  const candidateTailSql = args.ranking
    ? `
    ${strictRankedCandidatesCte} as materialized (
      select ${finalCandidateColumns}
      from ${strictCandidatesCte} candidate_market
      order by (${args.ranking.sortValueSql}) ${args.ranking.sortDir} nulls last,
        candidate_market.venue_market_id
      limit ${args.ranking.targetParam}
    ),
    ${pmUnvalidatedCandidatesCte} as materialized (
      select
        ${rankedCandidateColumns("m", "e")}
      ${
        args.marketSourceCte
          ? `from ${marketSource} m`
          : `from ${pmRecentCandidatesCte} c
      join ${marketSource} m on m.id = c.market_id`
      }
      join unified_events e on e.id = m.event_id
      where ${buildPolymarketGraceCandidateSql({
        marketAlias: "m",
        eventAlias: "e",
        nowParam: args.nowParam,
      })}
        ${extraSql}
    ),
    ${pmRankedCandidatesCte} as materialized (
      select ${finalCandidateColumns}
      from ${pmUnvalidatedCandidatesCte} candidate_market
      order by (${args.ranking.sortValueSql}) ${args.ranking.sortDir} nulls last,
        candidate_market.venue_market_id
      limit ${args.ranking.graceLimitParam}
    ),
    ${pmCandidateIdsCte} as materialized (
      select array_agg(distinct venue_market_id) as venue_market_ids
      from ${pmRankedCandidatesCte}
    ),
    ${pmAvailabilityCte} as materialized (
      select pm.id
      from polymarket_markets pm
      cross join ${pmCandidateIdsCte} candidate_ids
      where pm.id = any(candidate_ids.venue_market_ids)
        and pm.accepting_orders = true
        and coalesce(pm.active, true) = true
        and coalesce(pm.closed, false) = false
        and coalesce(pm.archived, false) = false
    ),
    ${pmGraceCandidatesCte} as materialized (
      select ${finalCandidateColumns}
      from ${pmRankedCandidatesCte} candidate_market
      join ${pmAvailabilityCte} pm_filter
        on pm_filter.id = candidate_market.venue_market_id
    ),
    ${cteName}${materialized} (
      select ${selectedFinalCandidateColumns}
      from ${strictRankedCandidatesCte}
      union all
      select ${selectedFinalCandidateColumns}
      from ${pmGraceCandidatesCte}
    )
  `
    : `
    ${pmCandidateIdsCte} as materialized (
      select array_agg(distinct venue_market_id) as venue_market_ids
      from ${pmRecentCandidatesCte}
    ),
    ${pmAvailabilityCte} as materialized (
      select
        pm.id,
        pm.accepting_orders,
        pm.active,
        pm.closed,
        pm.archived
      from polymarket_markets pm
      cross join ${pmCandidateIdsCte} candidate_ids
      where pm.id = any(candidate_ids.venue_market_ids)
    ),
    ${pmGraceCandidatesCte} as materialized (
      select
        ${graceCandidateColumns}
      from ${pmRecentCandidatesCte} c
      join ${marketSource} m on m.id = c.market_id
      join unified_events e on e.id = m.event_id
      join ${pmAvailabilityCte} pm_filter
        on pm_filter.id = c.venue_market_id
      where ${buildPolymarketGraceMarketSql({
        marketAlias: "m",
        eventAlias: "e",
        nowParam: args.nowParam,
        pmAlias: "pm_filter",
      })}
        ${extraSql}
    ),
    ${cteName}${materialized} (
      select ${selectedFinalCandidateColumns}
      from ${strictCandidatesCte}
      union all
      select ${selectedFinalCandidateColumns}
      from ${pmGraceCandidatesCte}
    )
  `;
  return `
    ${strictMarketBaseCte} as ${args.inlineStrictCandidates ? "not materialized" : "materialized"} (
      ${boundedStrictMarketBaseSql}
    ),
    ${strictCandidatesCte} as ${args.inlineStrictCandidates ? "not materialized" : "materialized"} (
      select
        ${strictCandidateColumns}
      ${strictCandidateSource}
      where e.status = 'ACTIVE'
        and (e.end_date is null or e.end_date > ${args.nowParam}::timestamptz)
        ${extraSql}
    ),
    ${pmRecentCandidatesCte} as materialized (
      select
        m.id as market_id,
        m.event_id,
        m.venue_market_id
      from ${marketSource} m
      ${candidateMarketJoin}
      ${candidateEventJoin}
      where m.status = 'ACTIVE'
        and m.venue = 'polymarket'
        and (
          (
            m.close_time is not null
            and m.close_time <= ${args.nowParam}::timestamptz
            and m.close_time > (${args.nowParam}::timestamptz - ${POLYMARKET_ACCEPTING_ORDERS_GRACE_INTERVAL_SQL})
          )
          or (
            m.expiration_time is not null
            and m.expiration_time <= ${args.nowParam}::timestamptz
            and m.expiration_time > (${args.nowParam}::timestamptz - ${POLYMARKET_ACCEPTING_ORDERS_GRACE_INTERVAL_SQL})
          )
        )
      union
      select
        m.id as market_id,
        m.event_id,
        m.venue_market_id
      from unified_events e
      join ${marketSource} m on m.event_id = e.id
      ${candidateMarketJoin}
      ${candidateEventJoin}
      where e.status = 'ACTIVE'
        and e.end_date is not null
        and e.end_date <= ${args.nowParam}::timestamptz
        and e.end_date > (${args.nowParam}::timestamptz - ${POLYMARKET_ACCEPTING_ORDERS_GRACE_INTERVAL_SQL})
        and m.status = 'ACTIVE'
        and m.venue = 'polymarket'
    ),
    ${candidateTailSql}
  `;
}

type FeedSqlExpressions = {
  safeEventLiquidityExpr: string;
  eventVolumeDisplayExpr: string;
  marketVolumeDisplayExpr: string;
  eventLiquidityDisplayExpr: string;
  marketLiquidityDisplayExpr: string;
  eventOpenInterestExpr: string;
  eventVolumeSortExpr: string;
  supportedLimitlessMarketExpr: string;
  renderableMarketExpr: string;
};

type FeedSearchContext = {
  hasSearch: boolean;
  searchCte: string;
  searchEventJoin: string;
  searchMarketJoin: string;
  searchFilterExpr: string;
  joinedRankExpr: string;
};

type FeedSearchMode = "ranked" | "membership";
type FeedSearchProfile = "primary" | "full";
type FeedSearchStrategy = "primary" | "primary_with_fallback" | "full";
type FeedSearchVenueFilterTarget = "event" | "market";

type FeedSearchPlan = {
  hasSearch: boolean;
  rankMode: FeedSearchMode;
  strategy: FeedSearchStrategy;
  searchText: string;
  prefixQueryText: string | null;
};

type FeedSearchEarlyFilterInputs = Pick<
  FeedInputs,
  "venues" | "category" | "categories" | "endWithin" | "ageSince"
>;

type FeedSearchEarlyFilterSql = {
  eventWhere: string[];
  marketWhere: string[];
  fallbackEventWhere: string[];
  fallbackMarketWhere: string[];
  hasDeferredFallbackFilters: boolean;
};

export type FeedCandidateEventSearchFilter = {
  hasSearch: boolean;
  searchCte: string;
  searchEventJoin: string;
  searchFilterExpr: string;
};

export type FeedSearchResultWindow = {
  matchLimit: number | null;
  fallbackThreshold: number | null;
};

type FeedEventFilterInputs = Pick<
  FeedInputs,
  | "venues"
  | "category"
  | "categories"
  | "filter"
  | "durationMinutes"
  | "endWithin"
  | "ageSince"
  | "sevenDaysAgo"
  | "sevenDaysFromNow"
>;

function buildFeedSqlExpressions(
  marketAlias = "m",
  eventAlias = "e",
): FeedSqlExpressions {
  const safeEventLiquidityExpr = `case when ${eventAlias}.liquidity >= 9e16 then null else ${eventAlias}.liquidity end`;
  const eventVolumeDisplayExpr = `
    case
      when ${eventAlias}.volume_total is not null and ${eventAlias}.volume_total > 0 then ${eventAlias}.volume_total
      else null
    end
  `;
  const marketVolumeDisplayExpr = `
    case
      when ${marketAlias}.volume_total is not null and ${marketAlias}.volume_total > 0 then ${marketAlias}.volume_total
      else null
    end
  `;
  const eventLiquidityDisplayExpr = `
    coalesce(nullif(${safeEventLiquidityExpr}, 0), nullif(${eventAlias}.open_interest, 0))
  `;
  const marketLiquidityDisplayExpr = `
    coalesce(nullif(${marketAlias}.liquidity, 0), nullif(${marketAlias}.open_interest, 0))
  `;
  const eventOpenInterestExpr = `
    coalesce(nullif(${eventAlias}.open_interest, 0), nullif(sum(coalesce(${marketAlias}.open_interest, 0)), 0))
  `;
  const eventVolumeSortExpr = `
    coalesce(${eventVolumeDisplayExpr}, sum(coalesce(${marketVolumeDisplayExpr}, 0)))
  `;
  const supportedLimitlessMarketExpr = "true";
  const renderableMarketExpr = buildRenderableMarketSql({
    alias: marketAlias,
  });
  return {
    safeEventLiquidityExpr,
    eventVolumeDisplayExpr,
    marketVolumeDisplayExpr,
    eventLiquidityDisplayExpr,
    marketLiquidityDisplayExpr,
    eventOpenInterestExpr,
    eventVolumeSortExpr,
    supportedLimitlessMarketExpr,
    renderableMarketExpr,
  };
}

const CANONICAL_PROBABILITY_CONSISTENCY_TOLERANCE = 0.02;

export function buildObservedCanonicalProbabilityFromTopSql(args: {
  yesAlias: string;
  noAlias: string;
}): string {
  const sideMid = (alias: string) => {
    return `
      case
        when ${alias}.best_bid between 0 and 1
          and ${alias}.best_ask between 0 and 1
          and ${alias}.best_bid <= ${alias}.best_ask
          then (${alias}.best_bid + ${alias}.best_ask) / 2
        else null
      end
    `;
  };
  const crossed = (alias: string) => `
    coalesce(
      ${alias}.best_bid between 0 and 1
        and ${alias}.best_ask between 0 and 1
        and ${alias}.best_bid > ${alias}.best_ask,
      false
    )
  `;
  const yesMid = sideMid(args.yesAlias);
  const noMid = sideMid(args.noAlias);

  return `
    (
      select case
        when canonical_top.yes_crossed or canonical_top.no_crossed then null
        when canonical_top.yes_mid is not null
          and canonical_top.no_mid is not null
          and abs(canonical_top.yes_mid - (1 - canonical_top.no_mid)) > ${CANONICAL_PROBABILITY_CONSISTENCY_TOLERANCE}
          then null
        else coalesce(canonical_top.yes_mid, 1 - canonical_top.no_mid)
      end
      from (
        select
          ${yesMid} as yes_mid,
          ${noMid} as no_mid,
          ${crossed(args.yesAlias)} as yes_crossed,
          ${crossed(args.noAlias)} as no_crossed
      ) canonical_top
    )
  `;
}

function buildHistoricalCanonicalBookSql(args: {
  tokenSetName: string;
}): string {
  return `
    select
      token.token_id,
      cached.avg_mid_24h as best_bid,
      cached.avg_mid_24h as best_ask
    from ${args.tokenSetName} token
    join unified_token_change_24h cached on cached.token_id = token.token_id
    where cached.avg_mid_24h is not null
  `;
}

function buildObservedCanonicalMarketChange24hCte(args: {
  cteName: string;
  sourceSql: string;
  nowParam: string;
}): string {
  const currentProbability = buildObservedCanonicalProbabilityFromTopSql({
    yesAlias: "current_yes_top",
    noAlias: "current_no_top",
  });
  const historicalProbability = buildObservedCanonicalProbabilityFromTopSql({
    yesAlias: "historical_yes_top",
    noAlias: "historical_no_top",
  });

  return `
    ${args.cteName} as materialized (
      with source_markets as materialized (
        select distinct market_id
        from (${args.sourceSql}) source
        where market_id is not null
      ),
      mapped_markets as materialized (
        select
          source.market_id,
          ${canonicalMarketTokenIdSql("market", "YES")} as token_yes,
          ${canonicalMarketTokenIdSql("market", "NO")} as token_no
        from source_markets source
        join unified_markets market on market.id = source.market_id
      ),
      current_probabilities as materialized (
        select
          mapped.market_id,
          mapped.token_yes,
          mapped.token_no,
          ${currentProbability} as current_probability
        from mapped_markets mapped
        left join unified_token_top_latest current_yes_top
          on current_yes_top.token_id = mapped.token_yes
        left join unified_token_top_latest current_no_top
          on current_no_top.token_id = mapped.token_no
      ),
      history_token_set as materialized (
        select token_yes as token_id
        from current_probabilities
        where current_probability is not null
          and token_yes is not null
        union
        select token_no as token_id
        from current_probabilities
        where current_probability is not null
          and token_no is not null
      ),
      historical_book as materialized (
        ${buildHistoricalCanonicalBookSql({
          tokenSetName: "history_token_set",
        })}
      ),
      probabilities as materialized (
        select
          current.market_id,
          current.current_probability,
          ${historicalProbability} as historical_probability
        from current_probabilities current
        left join historical_book historical_yes_top
          on historical_yes_top.token_id = current.token_yes
        left join historical_book historical_no_top
          on historical_no_top.token_id = current.token_no
        where current.current_probability is not null
      )
      select
        market_id,
        case
          when current_probability is null
            or historical_probability is null
            or historical_probability = 0
            then null
          else
            (current_probability - historical_probability)
            / historical_probability
        end as change_24h
      from probabilities
    )
  `;
}

export function buildObservedCanonicalMarketProbabilitySql(args: {
  marketAlias: string;
}): string {
  const yesAlias = "canonical_yes_top";
  const noAlias = "canonical_no_top";
  const probability = buildObservedCanonicalProbabilityFromTopSql({
    yesAlias,
    noAlias,
  });

  return `
    (
      select ${probability}
      from (values (1)) canonical_seed(value)
      left join unified_token_top_latest ${yesAlias}
        on ${yesAlias}.token_id = ${canonicalMarketTokenIdSql(args.marketAlias, "YES")}
      left join unified_token_top_latest ${noAlias}
        on ${noAlias}.token_id = ${canonicalMarketTokenIdSql(args.marketAlias, "NO")}
    )
  `;
}

export function buildObservedCanonicalMarketProbabilityPredicateSql(args: {
  marketAlias: string;
  minProbParam?: string | null;
  maxProbParam?: string | null;
}): string | null {
  const conditions: string[] = [];
  if (args.minProbParam) {
    conditions.push(
      `canonical_probability.probability >= ${args.minProbParam}`,
    );
  }
  if (args.maxProbParam) {
    conditions.push(
      `canonical_probability.probability <= ${args.maxProbParam}`,
    );
  }
  if (!conditions.length) return null;
  const probability = buildObservedCanonicalMarketProbabilitySql({
    marketAlias: args.marketAlias,
  });
  return `
    coalesce(
      (
        select ${conditions.join(" and ")}
        from (
          select ${probability} as probability
          offset 0
        ) canonical_probability
      ),
      false
    )
  `;
}

function addObservedCanonicalMarketProbabilityPredicate(args: {
  add: PgParamAdder;
  inputs: Pick<FeedInputs, "minProb" | "maxProb">;
  marketAlias: string;
}): string | null {
  return buildObservedCanonicalMarketProbabilityPredicateSql({
    marketAlias: args.marketAlias,
    minProbParam:
      args.inputs.minProb == null ? null : args.add(args.inputs.minProb),
    maxProbParam:
      args.inputs.maxProb == null ? null : args.add(args.inputs.maxProb),
  });
}

type ProbabilityMarketFilterInputs = Pick<
  FeedInputs,
  | "minProb"
  | "maxProb"
  | "view"
  | "venues"
  | "category"
  | "categories"
  | "filter"
  | "durationMinutes"
  | "endWithin"
  | "ageSince"
  | "nowParam"
  | "sevenDaysAgo"
  | "sevenDaysFromNow"
> &
  (
    | { candidateEventIds: string[]; candidateMarketIds?: string[] }
    | { candidateEventIds?: string[]; candidateMarketIds: string[] }
  );

type ProbabilityMarketCacheState = {
  values: Map<
    string,
    { expiresAt: number; rows: ObservedProbabilityMarketRow[] }
  >;
  inFlight: Map<string, Promise<ObservedProbabilityMarketRow[]>>;
};

type ObservedProbabilityMarketRow = {
  market_id: string;
  probability: number | string;
};

type CanonicalProbabilityTokenPairRow = {
  market_id: string;
  token_yes: string | null;
  token_no: string | null;
};

type CanonicalProbabilityMarketTokenSourceRow =
  CanonicalProbabilityTokenPairRow & {
    clob_token_ids: string | null;
  };

type CanonicalProbabilityTopRow = {
  token_id: string;
  best_bid: number | string | null;
  best_ask: number | string | null;
};

function canonicalProbabilityTokenPairFromMarketSource(
  marketTokenSource: CanonicalProbabilityMarketTokenSourceRow,
): CanonicalProbabilityTokenPairRow {
  let clobTokenIds: string[] = [];
  if (marketTokenSource.clob_token_ids) {
    try {
      const parsed = JSON.parse(marketTokenSource.clob_token_ids);
      if (Array.isArray(parsed)) {
        clobTokenIds = parsed.filter(
          (tokenId): tokenId is string => typeof tokenId === "string",
        );
      }
    } catch {
      clobTokenIds = [];
    }
  }
  return {
    market_id: marketTokenSource.market_id,
    token_yes: marketTokenSource.token_yes || clobTokenIds[0] || null,
    token_no: marketTokenSource.token_no || clobTokenIds[1] || null,
  };
}

async function resolveCanonicalProbabilityTokenPairs(
  pool: Pool,
  marketTokenSources: CanonicalProbabilityMarketTokenSourceRow[],
): Promise<CanonicalProbabilityTokenPairRow[]> {
  // The mapping table is synchronized from these market fields. Read the
  // authoritative source first and touch the large mapping table only for
  // incomplete legacy rows.
  const tokenPairs = marketTokenSources.map(
    canonicalProbabilityTokenPairFromMarketSource,
  );
  const incompleteMarketIds = tokenPairs
    .filter((tokenPair) => !tokenPair.token_yes || !tokenPair.token_no)
    .map((tokenPair) => tokenPair.market_id);
  if (incompleteMarketIds.length === 0) return tokenPairs;

  const fallbackMappings = await queryRowsWithLocalSettings<{
    market_id: string;
    outcome_side: "YES" | "NO";
    token_id: string;
  }>(
    pool,
    `
      select distinct on (
        token_mapping.market_id,
        token_mapping.outcome_side
      )
        token_mapping.market_id,
        token_mapping.outcome_side,
        token_mapping.token_id
      from unnest($1::text[]) as incomplete_market(market_id)
      join unified_market_tokens token_mapping
        on token_mapping.market_id = incomplete_market.market_id
      where token_mapping.outcome_side in ('YES', 'NO')
      order by
        token_mapping.market_id,
        token_mapping.outcome_side,
        token_mapping.updated_at desc nulls last,
        token_mapping.token_id
    `,
    [incompleteMarketIds],
    {
      jitOff: true,
      statementTimeoutMs: env.feedFilterTimeoutMs,
      workMem: FEED_HEAVY_QUERY_WORK_MEM,
    },
  );
  const fallbackByMarketAndSide = new Map(
    fallbackMappings.map((mapping) => [
      `${mapping.market_id}\0${mapping.outcome_side}`,
      mapping.token_id,
    ]),
  );
  return tokenPairs.map((tokenPair) => ({
    ...tokenPair,
    token_yes:
      tokenPair.token_yes ??
      fallbackByMarketAndSide.get(`${tokenPair.market_id}\0YES`) ??
      null,
    token_no:
      tokenPair.token_no ??
      fallbackByMarketAndSide.get(`${tokenPair.market_id}\0NO`) ??
      null,
  }));
}

const probabilityMarketCacheByPool = new WeakMap<
  Pool,
  ProbabilityMarketCacheState
>();

function probabilityMarketCacheState(pool: Pool): ProbabilityMarketCacheState {
  const existing = probabilityMarketCacheByPool.get(pool);
  if (existing) return existing;
  const created: ProbabilityMarketCacheState = {
    values: new Map(),
    inFlight: new Map(),
  };
  probabilityMarketCacheByPool.set(pool, created);
  return created;
}

function relativeBoundaryMinutes(
  boundary: string | undefined,
  nowParam: string,
): number | null {
  if (!boundary) return null;
  const boundaryMs = Date.parse(boundary);
  const nowMs = Date.parse(nowParam);
  if (!Number.isFinite(boundaryMs) || !Number.isFinite(nowMs)) return null;
  return Math.round((boundaryMs - nowMs) / 60_000);
}

function probabilityMarketCacheKey(
  inputs: ProbabilityMarketFilterInputs,
): string {
  return JSON.stringify({
    view: inputs.view ?? "events",
    venues: inputs.venues ? [...inputs.venues].sort() : null,
    category: inputs.category?.toLowerCase() ?? null,
    categories: inputs.categories
      ? [...inputs.categories].map((value) => value.toLowerCase()).sort()
      : null,
    filter: inputs.filter ?? null,
    durationMinutes: inputs.durationMinutes
      ? [...inputs.durationMinutes].sort((left, right) => left - right)
      : null,
    endWithinMinutes: relativeBoundaryMinutes(
      inputs.endWithin,
      inputs.nowParam,
    ),
    ageSinceMinutes: relativeBoundaryMinutes(inputs.ageSince, inputs.nowParam),
    minProb: inputs.minProb ?? null,
    maxProb: inputs.maxProb ?? null,
    candidateEventIdsHash: inputs.candidateEventIds
      ? createHash("sha1")
          .update([...inputs.candidateEventIds].sort().join("\0"))
          .digest("hex")
      : null,
    candidateMarketIdsHash: inputs.candidateMarketIds
      ? createHash("sha1")
          .update([...inputs.candidateMarketIds].sort().join("\0"))
          .digest("hex")
      : null,
  });
}

function filterObservedProbabilityMarketRows(
  rows: ObservedProbabilityMarketRow[],
  inputs: Pick<ProbabilityMarketFilterInputs, "minProb" | "maxProb">,
): string[] {
  const marketIds: string[] = [];
  for (const row of rows) {
    const probability = Number(row.probability);
    if (!Number.isFinite(probability)) continue;
    if (inputs.minProb != null && probability < inputs.minProb) continue;
    if (inputs.maxProb != null && probability > inputs.maxProb) continue;
    marketIds.push(row.market_id);
  }
  return marketIds;
}

function pruneProbabilityMarketCache(
  state: ProbabilityMarketCacheState,
  nowMs: number,
): void {
  for (const [key, cached] of state.values) {
    if (cached.expiresAt <= nowMs) state.values.delete(key);
  }
  while (state.values.size >= FEED_PROBABILITY_CACHE_MAX_ENTRIES) {
    const oldestKey = state.values.keys().next().value as string | undefined;
    if (!oldestKey) break;
    state.values.delete(oldestKey);
  }
}

async function fetchObservedCanonicalProbabilityMarketsUncached(
  pool: Pool,
  inputs: ProbabilityMarketFilterInputs,
): Promise<ObservedProbabilityMarketRow[]> {
  let tokenPairs: CanonicalProbabilityTokenPairRow[];
  if (inputs.candidateMarketIds != null) {
    if (inputs.candidateMarketIds.length === 0) return [];
    const marketTokenSources =
      await queryRowsWithLocalSettings<CanonicalProbabilityMarketTokenSourceRow>(
        pool,
        `
          select
            selected_market.market_id,
            m.token_yes,
            m.token_no,
            m.clob_token_ids
          from unnest($1::text[]) as selected_market(market_id)
          join unified_markets m on m.id = selected_market.market_id
        `,
        [inputs.candidateMarketIds],
        {
          jitOff: true,
          statementTimeoutMs: env.feedFilterTimeoutMs,
          workMem: FEED_HEAVY_QUERY_WORK_MEM,
        },
      );
    tokenPairs = await resolveCanonicalProbabilityTokenPairs(
      pool,
      marketTokenSources,
    );
  } else {
    if (!inputs.candidateEventIds?.length) return [];
    const { params, add } = createParamBuilder();
    const nowParam = add(inputs.nowParam);
    const expressions = buildFeedSqlExpressions();
    const probabilityEventInputs =
      inputs.view === "markets" && inputs.venues
        ? { ...inputs, venues: undefined }
        : inputs;
    const probabilityEventWhere = buildFeedEventWhere({
      add,
      inputs: probabilityEventInputs,
      nowParam,
      hasSearch: false,
      includeOrderableExists: false,
      includeDurationExists: false,
    });
    const candidateEventIdsParam = add(inputs.candidateEventIds);
    const probabilityCandidateEventsCte = `
      probability_candidate_events as materialized (
        select e.id, e.status, e.end_date
        from unnest(${candidateEventIdsParam}::text[]) as selected_event(event_id)
        join unified_events e on e.id = selected_event.event_id
        where ${probabilityEventWhere.join(" and ")}
      )
    `;
    const marketOnlyExtraSql = buildFeedMarketCandidateExtraSql({
      add,
      inputs,
      nowParam,
      venueTarget: "event",
      renderableMarketExpr: expressions.renderableMarketExpr,
      supportedLimitlessMarketExpr: expressions.supportedLimitlessMarketExpr,
      marketOnly: true,
    });
    const marketWhere = [
      expressions.supportedLimitlessMarketExpr,
      expressions.renderableMarketExpr,
      ...marketOnlyExtraSql,
    ];
    const strictMarketSql = buildStrictIndexedMarketSql({
      marketAlias: "m",
      eventAlias: "candidate_event",
      nowParam,
    });
    const graceMarketSql = buildPolymarketGraceCandidateSql({
      marketAlias: "m",
      eventAlias: "candidate_event",
      nowParam,
    });
    const candidateEventMarketSql = `
            with ${probabilityCandidateEventsCte},
            probability_market_sources as materialized (
              select selected_market.*
              from probability_candidate_events candidate_event
              join lateral (
                select
                  m.id as market_id,
                  m.venue_market_id,
                  m.token_yes,
                  m.token_no,
                  m.clob_token_ids,
                  ${strictMarketSql} as is_strict
                from unified_markets m
                where m.event_id = candidate_event.id
                  and m.status = 'ACTIVE'
                  and ${buildNativeTradableMarketSql("m")}
                  and (${strictMarketSql} or ${graceMarketSql})
                  and ${marketWhere.join(" and ")}
              ) selected_market on true
            ),
            probability_strict_markets as materialized (
              select market_id, token_yes, token_no, clob_token_ids
              from probability_market_sources
              where is_strict
            ),
            probability_grace_markets as materialized (
              select market_id, venue_market_id, token_yes, token_no, clob_token_ids
              from probability_market_sources
              where not is_strict
            ),
            probability_grace_market_ids as materialized (
              select array_agg(distinct venue_market_id) as venue_market_ids
              from probability_grace_markets
            ),
            probability_grace_availability as materialized (
              select pm_filter.id
              from polymarket_markets pm_filter
              cross join probability_grace_market_ids grace_market_ids
              where pm_filter.id = any(grace_market_ids.venue_market_ids)
                and pm_filter.accepting_orders = true
                and coalesce(pm_filter.active, true) = true
                and coalesce(pm_filter.closed, false) = false
                and coalesce(pm_filter.archived, false) = false
            )
            select
              strict_market.market_id,
              strict_market.token_yes,
              strict_market.token_no,
              strict_market.clob_token_ids
            from probability_strict_markets strict_market
            union all
            select
              grace_market.market_id,
              grace_market.token_yes,
              grace_market.token_no,
              grace_market.clob_token_ids
            from probability_grace_markets grace_market
            join probability_grace_availability available_grace_market
              on available_grace_market.id = grace_market.venue_market_id
          `;
    const marketTokenSources =
      await queryRowsWithLocalSettings<CanonicalProbabilityMarketTokenSourceRow>(
        pool,
        candidateEventMarketSql,
        params,
        {
          jitOff: true,
          statementTimeoutMs: env.feedFilterTimeoutMs,
          workMem: FEED_HEAVY_QUERY_WORK_MEM,
        },
      );
    tokenPairs = await resolveCanonicalProbabilityTokenPairs(
      pool,
      marketTokenSources,
    );
  }

  const fetchTopRows = async (
    tokenIds: string[],
  ): Promise<Map<string, CanonicalProbabilityTopRow>> => {
    if (!tokenIds.length) return new Map();

    // Keep the array cardinality visible to the planner. The compact token
    // hash index supports these exact (often negative) lookups without the
    // wide primary-key working set; hash collisions are rechecked by PG.
    const topRows =
      await queryRowsWithLocalSettings<CanonicalProbabilityTopRow>(
        pool,
        `
          select token_id, best_bid, best_ask
          from unified_token_top_latest
          where token_id = any($1::text[])
        `,
        [tokenIds],
        {
          jitOff: true,
          statementTimeoutMs: env.feedFilterTimeoutMs,
          workMem: FEED_HEAVY_QUERY_WORK_MEM,
        },
      );
    return new Map(topRows.map((topRow) => [topRow.token_id, topRow]));
  };

  const yesTokenIds = Array.from(
    new Set(
      tokenPairs
        .map((tokenPair) => tokenPair.token_yes)
        .filter((tokenId): tokenId is string => tokenId != null),
    ),
  );
  const yesTopByTokenId = await fetchTopRows(yesTokenIds);
  const narrowedTokenPairs = tokenPairs.filter((tokenPair) => {
    const yesTop = tokenPair.token_yes
      ? yesTopByTokenId.get(tokenPair.token_yes)
      : undefined;
    const observedYes = buildObservedCanonicalMarketTop({
      yesTop: yesTop
        ? { bestBid: yesTop.best_bid, bestAsk: yesTop.best_ask }
        : undefined,
    });
    if (observedYes.blockers.includes("crossed_book")) return false;
    if (observedYes.probability == null) return true;
    if (inputs.minProb != null && observedYes.probability < inputs.minProb) {
      return false;
    }
    return !(
      inputs.maxProb != null && observedYes.probability > inputs.maxProb
    );
  });
  const noTokenIds = Array.from(
    new Set(
      narrowedTokenPairs
        .map((tokenPair) => tokenPair.token_no)
        .filter((tokenId): tokenId is string => tokenId != null),
    ),
  );
  const noTopByTokenId = await fetchTopRows(noTokenIds);

  return narrowedTokenPairs.flatMap(
    (tokenPair): ObservedProbabilityMarketRow[] => {
      const yesTop = tokenPair.token_yes
        ? yesTopByTokenId.get(tokenPair.token_yes)
        : undefined;
      const noTop = tokenPair.token_no
        ? noTopByTokenId.get(tokenPair.token_no)
        : undefined;
      const probability = buildObservedCanonicalMarketTop({
        yesTop: yesTop
          ? { bestBid: yesTop.best_bid, bestAsk: yesTop.best_ask }
          : undefined,
        noTop: noTop
          ? { bestBid: noTop.best_bid, bestAsk: noTop.best_ask }
          : undefined,
      }).probability;
      if (probability == null) return [];
      if (inputs.minProb != null && probability < inputs.minProb) return [];
      if (inputs.maxProb != null && probability > inputs.maxProb) return [];
      return [{ market_id: tokenPair.market_id, probability }];
    },
  );
}

export async function fetchObservedCanonicalProbabilityMarketIds(
  pool: Pool,
  inputs: ProbabilityMarketFilterInputs,
): Promise<string[]> {
  if (inputs.minProb == null && inputs.maxProb == null) return [];
  const key = probabilityMarketCacheKey(inputs);
  const state = probabilityMarketCacheState(pool);
  const nowMs = Date.now();
  const cached = state.values.get(key);
  if (cached && cached.expiresAt > nowMs) {
    return filterObservedProbabilityMarketRows(cached.rows, inputs);
  }

  let pending = state.inFlight.get(key);
  if (!pending) {
    pending = fetchObservedCanonicalProbabilityMarketsUncached(pool, inputs)
      .then((rows) => {
        pruneProbabilityMarketCache(state, Date.now());
        state.values.set(key, {
          expiresAt: Date.now() + FEED_PROBABILITY_CACHE_TTL_MS,
          rows,
        });
        return rows;
      })
      .finally(() => {
        state.inFlight.delete(key);
      });
    state.inFlight.set(key, pending);
  }
  const rows = await pending;
  return filterObservedProbabilityMarketRows(rows, inputs);
}

function buildFeedMarketCandidateExtraSql(args: {
  add: PgParamAdder;
  inputs: FeedEventFilterInputs & Pick<FeedInputs, "marketIds">;
  nowParam: string;
  venueTarget: FeedSearchVenueFilterTarget;
  renderableMarketExpr: string;
  supportedLimitlessMarketExpr: string;
  eventAlias?: string;
  marketAlias?: string;
  marketIdsParam?: string | null;
  hasSearch?: boolean;
  marketOnly?: boolean;
  requireNamedCategory?: boolean;
}): string[] {
  const {
    add,
    inputs,
    nowParam,
    venueTarget,
    renderableMarketExpr,
    supportedLimitlessMarketExpr,
    marketIdsParam = null,
    hasSearch = false,
    marketOnly = false,
    requireNamedCategory = false,
  } = args;
  const eventAlias = args.eventAlias ?? "e";
  const marketAlias = args.marketAlias ?? "m";
  const clauses: string[] = marketOnly
    ? []
    : [supportedLimitlessMarketExpr, renderableMarketExpr];

  if (!marketOnly && requireNamedCategory) {
    clauses.push(
      `${eventAlias}.category is not null`,
      `btrim(${eventAlias}.category) <> ''`,
    );
  }
  if (marketIdsParam) {
    clauses.push(`${marketAlias}.id = ANY(${marketIdsParam}::text[])`);
  }
  if (hasSearch) {
    clauses.push(`${marketAlias}.event_id in (select id from search_events)`);
  }
  if (inputs.venues) {
    if (!marketOnly || venueTarget === "market") {
      clauses.push(
        inputs.venues.length
          ? `${venueTarget === "market" ? marketAlias : eventAlias}.venue = ANY(${add(inputs.venues)}::text[])`
          : "false",
      );
    }
  }
  if (!marketOnly) {
    if (inputs.categories?.length) {
      clauses.push(
        `lower(${eventAlias}.category) = ANY(${add(inputs.categories)}::text[])`,
      );
    } else if (inputs.category) {
      clauses.push(
        `lower(${eventAlias}.category) = ${add(inputs.category.toLowerCase())}`,
      );
    }
    if (inputs.filter === "newest") {
      clauses.push(
        `${eventAlias}.start_date >= ${add(inputs.sevenDaysAgo)}::timestamptz`,
      );
    } else if (inputs.filter === "endingsoon") {
      clauses.push(
        `${eventAlias}.end_date is not null and ${eventAlias}.end_date > ${nowParam}::timestamptz and ${eventAlias}.end_date <= ${add(inputs.sevenDaysFromNow)}::timestamptz`,
      );
    }
    if (inputs.endWithin) {
      clauses.push(
        `${eventAlias}.end_date is not null and ${eventAlias}.end_date > ${nowParam}::timestamptz and ${eventAlias}.end_date <= ${add(inputs.endWithin)}::timestamptz`,
      );
    }
    if (inputs.ageSince) {
      clauses.push(
        `${eventAlias}.start_date is not null and ${eventAlias}.start_date >= ${add(inputs.ageSince)}::timestamptz`,
      );
    }
  }
  const durationSql = buildMarketDurationSql(inputs, add, marketAlias);
  if (durationSql) {
    clauses.push(durationSql);
  }

  return clauses;
}

function buildFeedSearchDocumentExpr(
  alias: string,
  profile: FeedSearchProfile,
): string {
  const primary = `
    setweight(to_tsvector('english', coalesce(${alias}.title, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(${alias}.category, '')), 'B')
  `;

  if (profile === "primary") return primary;

  return `
    setweight(to_tsvector('english', coalesce(${alias}.title, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(${alias}.slug, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(${alias}.category, '')), 'B') ||
    setweight(to_tsvector('english', coalesce(${alias}.description, '')), 'D')
  `;
}

function buildFeedDirectMarketSearchDocumentExpr(alias: string): string {
  return `
    setweight(to_tsvector('english', coalesce(${alias}.title, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(${alias}.outcomes, '')), 'A')
  `;
}

function extractFeedSearchPrefixTerms(q?: string): string[] {
  const terms = (q?.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter(
    (term) => term.length >= 2,
  );
  return Array.from(new Set(terms)).slice(0, 8);
}

function shouldUseFeedSearchPrefix(
  q: string | undefined,
  term: string,
): boolean {
  const rawTerms = q?.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  return (
    rawTerms.length === 1 &&
    term.length >= FEED_SEARCH_PREFIX_MIN_CHARS &&
    term.length <= FEED_SEARCH_PREFIX_MAX_CHARS &&
    !/^\d+$/.test(term)
  );
}

function buildFeedSearchPlan(q?: string): FeedSearchPlan {
  const searchText = q?.trim() ?? "";
  const prefixTerms = extractFeedSearchPrefixTerms(searchText);
  const rawTerms = searchText.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const hasEffectiveTerms =
    rawTerms.length > 0 &&
    rawTerms.some((term) => !FEED_SEARCH_STOP_WORDS.has(term));
  const prefixTerm =
    prefixTerms.length === 1 &&
    hasEffectiveTerms &&
    shouldUseFeedSearchPrefix(searchText, prefixTerms[0])
      ? prefixTerms[0]
      : null;
  return {
    hasSearch: searchText.length > 0 && hasEffectiveTerms,
    rankMode: rawTerms.length >= 2 ? "ranked" : "membership",
    strategy: rawTerms.length <= 1 ? "primary_with_fallback" : "full",
    searchText,
    prefixQueryText: prefixTerm ? `${prefixTerm}:*` : null,
  };
}

function buildFeedDirectMarketRelaxedQueryText(q?: string): string | null {
  const terms = q?.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const relaxedTerms = Array.from(
    new Set(
      terms.filter(
        (term) => term.length >= 4 && !FEED_SEARCH_STOP_WORDS.has(term),
      ),
    ),
  ).slice(0, 2);

  if (relaxedTerms.length < 2) return null;
  return relaxedTerms.join(" | ");
}

function buildFeedSearchQueryCte(searchParam: string, prefixParam: string) {
  return `
      search_query as not materialized (
        select
          prepared.query,
          prepared.prefix_query,
          (
            querytree(prepared.query) <> ''
            or (prepared.prefix_query is not null and querytree(prepared.prefix_query) <> '')
          ) as applies
        from (
          select
            raw.query,
            case
              when querytree(raw.query) = '' then null::tsquery
              else raw.prefix_query
            end as prefix_query
          from (
            select
              websearch_to_tsquery('english', ${searchParam}::text) as query,
              case
                when ${prefixParam}::text is null then null::tsquery
                else to_tsquery('english', ${prefixParam}::text)
              end as prefix_query
          ) raw
        ) prepared
      )
    `;
}

function buildFeedSearchEarlyFilterSql(args: {
  add: PgParamAdder;
  inputs?: FeedSearchEarlyFilterInputs;
  venueTarget?: FeedSearchVenueFilterTarget;
}): FeedSearchEarlyFilterSql {
  const { add, inputs, venueTarget = "event" } = args;
  const eventWhere: string[] = [];
  const marketWhere: string[] = [];
  const fallbackEventWhere: string[] = [];
  const fallbackMarketWhere: string[] = [];
  let hasDeferredFallbackFilters = false;
  if (!inputs) {
    return {
      eventWhere,
      marketWhere,
      fallbackEventWhere,
      fallbackMarketWhere,
      hasDeferredFallbackFilters,
    };
  }

  const pushFilter = (
    eventClause: string,
    marketClause: string,
    options?: { deferFromFallback?: boolean },
  ) => {
    eventWhere.push(eventClause);
    marketWhere.push(marketClause);
    if (!options?.deferFromFallback) {
      fallbackEventWhere.push(eventClause);
      fallbackMarketWhere.push(marketClause);
    } else {
      hasDeferredFallbackFilters = true;
    }
  };

  if (inputs.venues) {
    if (inputs.venues.length) {
      const venuesParam = add(inputs.venues);
      pushFilter(
        `e.venue = ANY(${venuesParam}::text[])`,
        `${venueTarget === "market" ? "m" : "e"}.venue = ANY(${venuesParam}::text[])`,
      );
    } else {
      pushFilter("false", "false");
    }
  }
  if (inputs.categories?.length) {
    const categoriesParam = add(inputs.categories);
    pushFilter(
      `lower(e.category) = ANY(${categoriesParam}::text[])`,
      `lower(e.category) = ANY(${categoriesParam}::text[])`,
      { deferFromFallback: true },
    );
  } else if (inputs.category) {
    const categoryParam = add(inputs.category.toLowerCase());
    pushFilter(
      `lower(e.category) = ${categoryParam}`,
      `lower(e.category) = ${categoryParam}`,
      { deferFromFallback: true },
    );
  }
  if (inputs.endWithin) {
    const endWithinParam = add(inputs.endWithin);
    pushFilter(
      `e.end_date is not null and e.end_date <= ${endWithinParam}::timestamptz`,
      `e.end_date is not null and e.end_date <= ${endWithinParam}::timestamptz`,
    );
  }
  if (inputs.ageSince) {
    const ageSinceParam = add(inputs.ageSince);
    pushFilter(
      `e.start_date is not null and e.start_date >= ${ageSinceParam}::timestamptz`,
      `e.start_date is not null and e.start_date >= ${ageSinceParam}::timestamptz`,
    );
  }

  return {
    eventWhere,
    marketWhere,
    fallbackEventWhere,
    fallbackMarketWhere,
    hasDeferredFallbackFilters,
  };
}

function buildFeedSearchLimitClause(limit: number | null): string {
  return limit != null ? `limit ${limit}` : "";
}

function buildFeedSearchMatchesSql(args: {
  mode: FeedSearchMode;
  matchLimit?: number | null;
  fallbackThreshold?: number | null;
  primaryEventSearchDocExpr: string;
  primaryMarketSearchDocExpr: string;
  fullEventSearchDocExpr: string;
  fullMarketSearchDocExpr: string;
  renderableMarketExpr: string;
  orderableMarketExpr: string;
  strategy: FeedSearchStrategy;
  earlyFilters?: FeedSearchEarlyFilterSql;
}): string {
  const {
    mode,
    matchLimit = null,
    fallbackThreshold = null,
    primaryEventSearchDocExpr,
    primaryMarketSearchDocExpr,
    fullEventSearchDocExpr,
    fullMarketSearchDocExpr,
    renderableMarketExpr,
    orderableMarketExpr,
    strategy,
    earlyFilters,
  } = args;
  const marketRankFactor = mode === "ranked" ? " * 2" : "";
  const eventRankFactor = mode === "ranked" ? " * 2" : "";
  const eventMembershipScore =
    "coalesce(e.volume_total, e.open_interest, e.liquidity, 0)";
  const marketMembershipScore =
    "coalesce(m.volume_total, m.open_interest, m.liquidity, 0)";
  const finalMatchLimit =
    matchLimit != null ? Math.max(1, Math.floor(matchLimit)) : null;
  const fallbackMatchLimit =
    finalMatchLimit != null &&
    strategy === "primary_with_fallback" &&
    earlyFilters?.hasDeferredFallbackFilters
      ? Math.min(feedSearchResultMatchLimit(), Math.max(finalMatchLimit, 500))
      : finalMatchLimit;
  const finalLimitClause = buildFeedSearchLimitClause(finalMatchLimit);
  const fallbackLimitClause = buildFeedSearchLimitClause(fallbackMatchLimit);
  const searchEventsLimitClause =
    buildFeedSearchLimitClause(fallbackMatchLimit);
  const fallbackRunExpr =
    fallbackThreshold != null
      ? `(select matched from primary_search_state) < ${Math.max(1, Math.floor(fallbackThreshold))}`
      : "false";

  const buildProfileSql = (
    profile: FeedSearchProfile,
    sourcePriority: 1 | 0,
    profileLimitClause: string,
  ) => {
    const eventSearchDocExpr =
      profile === "primary"
        ? primaryEventSearchDocExpr
        : fullEventSearchDocExpr;
    const marketSearchDocExpr =
      profile === "primary"
        ? primaryMarketSearchDocExpr
        : fullMarketSearchDocExpr;
    const profileGate =
      profile === "full" && strategy === "primary_with_fallback"
        ? `and ${fallbackRunExpr}`
        : "";
    const useFallbackEarlyFilters =
      profile === "full" && strategy === "primary_with_fallback";
    const eventEarlyClauses = useFallbackEarlyFilters
      ? earlyFilters?.fallbackEventWhere
      : earlyFilters?.eventWhere;
    const marketEarlyClauses = useFallbackEarlyFilters
      ? earlyFilters?.fallbackMarketWhere
      : earlyFilters?.marketWhere;
    const eventEarlyWhere = eventEarlyClauses?.length
      ? `and ${eventEarlyClauses.join(" and ")}`
      : "";
    const marketEarlyWhere = marketEarlyClauses?.length
      ? `and ${marketEarlyClauses.join(" and ")}`
      : "";
    const eventRank = (queryExpr: "sq.query" | "sq.prefix_query") =>
      mode === "ranked"
        ? `ts_rank_cd((${eventSearchDocExpr}), ${queryExpr})${eventRankFactor}`
        : eventMembershipScore;
    const marketRank = (queryExpr: "sq.query" | "sq.prefix_query") =>
      mode === "ranked"
        ? `ts_rank_cd((${marketSearchDocExpr}), ${queryExpr})${marketRankFactor}`
        : marketMembershipScore;
    const eventMatchesSql = (args: {
      queryExpr: "sq.query" | "sq.prefix_query";
      prefix: boolean;
    }) => `
      select e.id, ${eventRank(args.queryExpr)} as rank
      from unified_events e
      cross join search_query sq
      where ${
        args.prefix
          ? `${args.queryExpr} is not null and querytree(${args.queryExpr}) <> ''`
          : `querytree(${args.queryExpr}) <> ''`
      }
        ${profileGate}
        and e.status = 'ACTIVE'
        ${eventEarlyWhere}
        and (${eventSearchDocExpr}) @@ ${args.queryExpr}
    `;
    const marketFtsMatchesCte = (args: {
      cteName: string;
      queryExpr: "sq.query" | "sq.prefix_query";
      prefix: boolean;
    }) => `
      ${args.cteName} as materialized (
        select
          m.id as market_id,
          m.event_id,
          ${marketRank(args.queryExpr)} as rank
        from unified_markets m
        cross join search_query sq
        where ${
          args.prefix
            ? `${args.queryExpr} is not null and querytree(${args.queryExpr}) <> ''`
            : `querytree(${args.queryExpr}) <> ''`
        }
          and m.status = 'ACTIVE'
          and (${marketSearchDocExpr}) @@ ${args.queryExpr}
      )
    `;
    const marketMatchesSql = (cteName: string) => `
      select matched.event_id as id, matched.rank
      from ${cteName} matched
      -- Keep the FTS matches as the outer side. PostgreSQL substantially
      -- overestimates some short prefix searches (for example, nba:*); without
      -- this lateral fence it can reverse the join and scan every market in a
      -- category before applying the handful of matched market IDs.
      join lateral (
        select m.*
        from unified_markets m
        where m.id = matched.market_id
        offset 0
      ) m on true
      join unified_events e on e.id = m.event_id
      left join polymarket_markets pm_search
        on pm_search.id = m.venue_market_id
       and m.venue = 'polymarket'
      where true
        ${profileGate}
        and ${orderableMarketExpr}
        ${marketEarlyWhere}
        and ${renderableMarketExpr}
    `;
    const exactMarketMatchesCte = `${profile}_market_exact_fts_matches`;
    const prefixMarketMatchesCte = `${profile}_market_prefix_fts_matches`;

    return `
      with
      ${marketFtsMatchesCte({
        cteName: exactMarketMatchesCte,
        queryExpr: "sq.query",
        prefix: false,
      })},
      ${marketFtsMatchesCte({
        cteName: prefixMarketMatchesCte,
        queryExpr: "sq.prefix_query",
        prefix: true,
      })}
      select id, max(rank) as rank, ${sourcePriority}::int as search_priority
      from (
        ${eventMatchesSql({ queryExpr: "sq.query", prefix: false })}
        union all
        ${eventMatchesSql({ queryExpr: "sq.prefix_query", prefix: true })}
        union all
        ${marketMatchesSql(exactMarketMatchesCte)}
        union all
        ${marketMatchesSql(prefixMarketMatchesCte)}
      ) matches
      group by id
      order by search_priority desc, rank desc nulls last, id
      ${profileLimitClause}
    `;
  };

  if (strategy === "full") {
    return `
      search_events as materialized (
        ${buildProfileSql("full", 1, finalLimitClause)}
      )
    `;
  }

  const primarySql = buildProfileSql("primary", 1, finalLimitClause);
  if (strategy === "primary") {
    return `
      search_events as materialized (
        ${primarySql}
      )
    `;
  }
  const fallbackSql = buildProfileSql("full", 0, fallbackLimitClause);
  return `
    primary_search_events as materialized (
      ${primarySql}
    ),
    primary_search_state as materialized (
      select count(*)::int as matched from primary_search_events
    ),
    fallback_search_events as materialized (
      ${fallbackSql}
    ),
    search_events as materialized (
      select id, rank, search_priority
      from (
        select id, rank, search_priority
        from primary_search_events
        union all
        select f.id, f.rank, f.search_priority
        from fallback_search_events f
        where not exists (
          select 1
          from primary_search_events p
          where p.id = f.id
        )
      ) merged_search_events
      order by search_priority desc, rank desc nulls last, id
      ${searchEventsLimitClause}
    )
  `;
}

function buildFeedSearchContext(args: {
  add: PgParamAdder;
  q?: string;
  nowParam: string;
  renderableMarketExpr: string;
  mode?: FeedSearchMode;
  strategy?: FeedSearchStrategy;
  matchLimit?: number | null;
  fallbackThreshold?: number | null;
  earlyFilterInputs?: FeedSearchEarlyFilterInputs;
  venueFilterTarget?: FeedSearchVenueFilterTarget;
}): FeedSearchContext {
  const {
    add,
    q,
    nowParam,
    renderableMarketExpr,
    mode = "ranked",
    strategy: requestedStrategy,
    matchLimit = null,
    fallbackThreshold = null,
    earlyFilterInputs,
    venueFilterTarget = "event",
  } = args;
  const plan = buildFeedSearchPlan(q);
  const searchParam = plan.hasSearch ? add(plan.searchText) : null;
  const prefixParam = plan.hasSearch ? add(plan.prefixQueryText) : null;
  const primaryEventSearchDocExpr = buildFeedSearchDocumentExpr("e", "primary");
  const primaryMarketSearchDocExpr = buildFeedSearchDocumentExpr(
    "m",
    "primary",
  );
  const fullEventSearchDocExpr = buildFeedSearchDocumentExpr("e", "full");
  const fullMarketSearchDocExpr = buildFeedSearchDocumentExpr("m", "full");
  const effectiveMode = mode === "ranked" ? plan.rankMode : mode;
  const orderableMarketExpr = buildOrderableMarketSql({
    marketAlias: "m",
    eventAlias: "e",
    nowParam,
    pmAlias: "pm_search",
  });
  const earlyFilters = plan.hasSearch
    ? buildFeedSearchEarlyFilterSql({
        add,
        inputs: earlyFilterInputs,
        venueTarget: venueFilterTarget,
      })
    : undefined;
  const searchMatchesSql = plan.hasSearch
    ? buildFeedSearchMatchesSql({
        mode: effectiveMode,
        matchLimit,
        fallbackThreshold,
        primaryEventSearchDocExpr,
        primaryMarketSearchDocExpr,
        fullEventSearchDocExpr,
        fullMarketSearchDocExpr,
        renderableMarketExpr,
        orderableMarketExpr,
        strategy: requestedStrategy ?? plan.strategy,
        earlyFilters,
      })
    : "";
  let searchCte = "";
  if (plan.hasSearch) {
    if (!searchParam || !prefixParam) {
      throw new Error("Feed search params were not initialized");
    }
    searchCte = `
      ${buildFeedSearchQueryCte(searchParam, prefixParam)},
      ${searchMatchesSql}
    `;
  }

  return {
    hasSearch: plan.hasSearch,
    searchCte,
    searchEventJoin: plan.hasSearch
      ? "join search_events se on se.id = e.id"
      : "",
    searchMarketJoin: plan.hasSearch
      ? "join search_events se on se.id = m.event_id"
      : "",
    searchFilterExpr: plan.hasSearch ? "true" : "true",
    joinedRankExpr: plan.hasSearch
      ? "(coalesce(se.search_priority, 0) * 1000000000000000000000000000000::numeric + coalesce(se.rank, 0))"
      : "0::double precision",
  };
}

export function buildFeedCandidateEventSearchFilter(args: {
  add: (value: PgParams[number]) => string;
  q?: string;
  nowParam: string;
  nowCloseParam?: string;
  matchLimit?: number | null;
  fallbackThreshold?: number | null;
  earlyFilterInputs?: FeedSearchEarlyFilterInputs;
}): FeedCandidateEventSearchFilter {
  const context = buildFeedSearchContext({
    add: args.add,
    q: args.q,
    nowParam: args.nowParam,
    renderableMarketExpr: buildRenderableMarketSql({ alias: "m" }),
    mode: "membership",
    matchLimit: args.matchLimit,
    fallbackThreshold: args.fallbackThreshold,
    earlyFilterInputs: args.earlyFilterInputs,
  });

  return {
    hasSearch: context.hasSearch,
    searchCte: context.searchCte,
    searchEventJoin: context.searchEventJoin,
    searchFilterExpr: context.searchFilterExpr,
  };
}

function buildFeedEventWhere(args: {
  add: PgParamAdder;
  inputs: FeedEventFilterInputs;
  nowParam: string;
  hasSearch: boolean;
  requireNamedCategory?: boolean;
  includeOrderableExists?: boolean;
  includeDurationExists?: boolean;
  includeSearchCondition?: boolean;
  searchFilterExpr?: string;
}): string[] {
  const {
    add,
    inputs,
    nowParam,
    hasSearch,
    requireNamedCategory = false,
    includeOrderableExists = true,
    includeDurationExists = true,
    includeSearchCondition = true,
    searchFilterExpr = "e.id in (select id from search_events)",
  } = args;
  const where: string[] = ["e.status = 'ACTIVE'"];
  if (includeOrderableExists) {
    where.push(buildOrderableEventFreshnessSql({ eventAlias: "e", nowParam }));
    where.push(buildEventHasOrderableMarketSql({ eventAlias: "e", nowParam }));
  }

  if (requireNamedCategory) {
    where.push("e.category is not null", "btrim(e.category) <> ''");
  }
  if (inputs.venues) {
    where.push(
      inputs.venues.length
        ? `e.venue = ANY(${add(inputs.venues)}::text[])`
        : "false",
    );
  }
  if (inputs.categories?.length) {
    where.push(`lower(e.category) = ANY(${add(inputs.categories)}::text[])`);
  } else if (inputs.category) {
    where.push(`lower(e.category) = ${add(inputs.category.toLowerCase())}`);
  }
  if (includeDurationExists) {
    const durationExistsSql = buildEventDurationExistsSql({
      inputs,
      add,
      nowParam,
    });
    if (durationExistsSql) {
      where.push(durationExistsSql);
    }
  }
  if (hasSearch && includeSearchCondition) {
    where.push(searchFilterExpr);
  }
  if (inputs.filter === "newest") {
    where.push(`e.start_date >= ${add(inputs.sevenDaysAgo)}::timestamptz`);
  } else if (inputs.filter === "endingsoon") {
    where.push(
      `e.end_date is not null and e.end_date > ${nowParam}::timestamptz and e.end_date <= ${add(inputs.sevenDaysFromNow)}::timestamptz`,
    );
  }
  if (inputs.endWithin) {
    where.push(
      `e.end_date is not null and e.end_date > ${nowParam}::timestamptz and e.end_date <= ${add(inputs.endWithin)}::timestamptz`,
    );
  }
  if (inputs.ageSince) {
    where.push(
      `e.start_date is not null and e.start_date >= ${add(inputs.ageSince)}::timestamptz`,
    );
  }

  return where;
}

function requiresFeedEventMarketJoin(
  inputs: Pick<
    FeedInputs,
    "minProb" | "maxProb" | "maxSpread" | "eventScope" | "marketIds"
  >,
): boolean {
  return (
    Boolean(inputs.marketIds?.length) ||
    inputs.minProb != null ||
    inputs.maxProb != null ||
    inputs.maxSpread != null ||
    inputs.eventScope != null
  );
}

function canUseFeedEventQualificationFastPath(inputs: FeedInputs): boolean {
  return (
    (inputs.maxSpread != null || inputs.eventScope != null) &&
    !inputs.marketIds?.length &&
    inputs.minProb == null &&
    inputs.maxProb == null &&
    !inputs.durationMinutes?.length &&
    // Preserve the existing metric-backed trending_v2 rollout. Its partial
    // generation semantics are not an exact substitute for the scope join.
    (inputs.sort !== "trending_v2" ||
      (inputs.maxSpread != null &&
        inputs.minVol <= 1e-9 &&
        inputs.minLiquidity <= 0)) &&
    (inputs.sort == null ||
      inputs.sort === "trending" ||
      inputs.sort === "trending_v2" ||
      inputs.sort === "totalvol" ||
      inputs.sort === "liquidity" ||
      inputs.sort === "openinterest" ||
      inputs.sort === "time")
  );
}

function buildFeedEventJoinHaving(args: {
  add: PgParamAdder;
  inputs: Pick<
    FeedInputs,
    | "minVol"
    | "minLiquidity"
    | "minProb"
    | "maxProb"
    | "maxSpread"
    | "eventScope"
  >;
  eventVolumeSortExpr: string;
  marketLiquidityDisplayExpr: string;
  probabilityPredicate: string | null;
}) {
  const {
    add,
    inputs,
    eventVolumeSortExpr,
    marketLiquidityDisplayExpr,
    probabilityPredicate,
  } = args;
  const marketQual: string[] = [];

  if (inputs.minLiquidity > 0) {
    marketQual.push(
      `${marketLiquidityDisplayExpr} >= ${add(inputs.minLiquidity)}`,
    );
  }
  if (probabilityPredicate) marketQual.push(probabilityPredicate);
  if (inputs.maxSpread != null) {
    marketQual.push(
      `m.best_bid is not null and m.best_ask is not null and (m.best_ask - m.best_bid) <= ${add(inputs.maxSpread)}`,
    );
  }
  const marketQualSql = marketQual.length
    ? marketQual.map((clause) => `(${clause})`).join(" and ")
    : "true";

  const having: string[] = [];
  if (inputs.minVol > 1e-9) {
    having.push(`${eventVolumeSortExpr} >= ${add(inputs.minVol)}`);
  }
  having.push(`bool_or(${marketQualSql})`);
  if (inputs.eventScope === "grouped") {
    having.push("count(m.id) > 1");
  } else if (inputs.eventScope === "single") {
    having.push("count(m.id) = 1");
  }

  return having;
}

function feedEventFastCandidateLimit(
  inputs: Pick<FeedInputs, "limit" | "offset" | "sort">,
  preservesRank: boolean,
): number {
  const pageTarget = inputs.limit + inputs.offset;
  // Filtering preserves this prefix's order; the existing expansion loop still
  // visits later candidates when orderable events are sparse. Qualification
  // reranking and other sorts retain their existing starting allocation.
  if (
    preservesRank &&
    (inputs.sort == null ||
      inputs.sort === "trending" ||
      inputs.sort === "trending_v2")
  ) {
    return Math.max(100, pageTarget * 4);
  }
  const minCandidates =
    inputs.sort === "liquidity"
      ? FEED_EVENT_FAST_MAX_CANDIDATES
      : FEED_EVENT_FAST_MIN_CANDIDATES;
  return Math.max(minCandidates, pageTarget * FEED_EVENT_FAST_CANDIDATE_FACTOR);
}

function expandFeedCandidateLimit(candidateLimit: number): number {
  return candidateLimit * FEED_CANDIDATE_EXPANSION_FACTOR;
}

function isFeedEventFastPathSort(
  inputs: Pick<FeedInputs, "sort" | "filter" | "sortDir">,
): boolean {
  if (inputs.sort === "trending_v2") {
    return inputs.sortDir !== "asc";
  }
  if (
    inputs.sort == null ||
    inputs.sort === "trending" ||
    inputs.sort === "totalvol" ||
    inputs.sort === "liquidity" ||
    inputs.sort === "openinterest" ||
    inputs.sort === "time"
  ) {
    return true;
  }
  return inputs.filter === "newest" || inputs.filter === "endingsoon";
}

type FeedEventIdRow = {
  id: string;
  cached_change_24h?: boolean;
};

async function fetchFeedChange24hEventIdsFast(
  pool: Pool,
  inputs: FeedInputs,
): Promise<FeedEventIdRow[] | null> {
  const hasMarketQualificationFilter =
    Boolean(inputs.marketIds?.length) ||
    inputs.maxSpread != null ||
    inputs.minLiquidity > 0 ||
    Boolean(inputs.durationMinutes?.length);
  if (
    inputs.sort !== "change24h" ||
    inputs.eventScope ||
    inputs.minProb != null ||
    inputs.maxProb != null ||
    (inputs.minVol > 1e-9 && hasMarketQualificationFilter) ||
    buildFeedSearchPlan(inputs.q).hasSearch
  ) {
    return null;
  }

  const sortDir = inputs.sortDir === "asc" ? "asc" : "desc";
  const pageTarget = inputs.limit + inputs.offset;

  for (const candidateLimit of FEED_CHANGE24H_V2_CANDIDATE_LIMITS) {
    if (candidateLimit < pageTarget) continue;

    const { params, add } = createParamBuilder();
    const expressions = buildFeedSqlExpressions();
    const nowParam = add(inputs.nowParam);
    const selectedMarketIdsParam = inputs.marketIds?.length
      ? add(inputs.marketIds)
      : null;
    const marketQual: string[] = [];
    if (selectedMarketIdsParam) {
      marketQual.push("om.id in (select market_id from selected_market_ids)");
    }
    const durationSql = buildMarketDurationSql(inputs, add, "om");
    if (durationSql) marketQual.push(durationSql);
    if (inputs.minLiquidity > 0) {
      marketQual.push(
        `coalesce(nullif(om.liquidity, 0), nullif(om.open_interest, 0)) >= ${add(inputs.minLiquidity)}`,
      );
    }
    if (inputs.maxSpread != null) {
      marketQual.push(
        "om.best_bid is not null",
        "om.best_ask is not null",
        `(om.best_ask - om.best_bid) <= ${add(inputs.maxSpread)}`,
      );
    }
    const limitParam = add(inputs.limit);
    const offsetParam = add(inputs.offset);
    const candidateLimitParam = add(candidateLimit);
    const eventWhere = buildFeedEventWhere({
      add,
      inputs,
      nowParam,
      hasSearch: false,
      includeOrderableExists: false,
      includeDurationExists: false,
    });
    eventWhere.push(
      buildEventHasOrderableMarketSql({
        eventAlias: "e",
        nowParam,
        extraMarketSql: marketQual,
      }),
    );
    if (inputs.minVol > 1e-9) {
      eventWhere.push(
        `${buildExactEventMetricSortSql({
          eventMetricExpr: expressions.eventVolumeDisplayExpr,
          metric: "volume_total",
          nowParam,
        })} >= ${add(inputs.minVol)}`,
      );
    }
    const selectedMarketIdsCte = selectedMarketIdsParam
      ? `
        selected_market_ids as materialized (
          select market_id
          from unnest(${selectedMarketIdsParam}::text[]) as selected_market(market_id)
        ),
      `
      : "";
    const rows = await queryRowsWithLocalSettings<{
      candidate_count: number;
      ids: string[];
    }>(
      pool,
      `
        with ${selectedMarketIdsCte}
        change24h_v2_ranked_events as materialized (
          select cache.event_id, cache.change_24h
          from unified_event_change_24h cache
          where cache.calculation_version = 2
            and cache.change_24h is not null
          order by cache.change_24h ${sortDir}, cache.event_id
          limit ${candidateLimitParam}
        ),
        valid_ranked_events as materialized (
          select ranked_event.event_id, ranked_event.change_24h
          from unified_events e
          join change24h_v2_ranked_events ranked_event
            on ranked_event.event_id = e.id
          where ${[...eventWhere, `${nowParam}::timestamptz is not null`].join(" and ")}
        ),
        complete_ranked_events as (
          select event_id, change_24h from valid_ranked_events
          union all
          select e.id, missing_cache.change_24h
          from unified_events e
          left join unified_event_change_24h missing_cache
            on missing_cache.event_id = e.id
           and missing_cache.calculation_version = 2
          where (select count(*) from change24h_v2_ranked_events) < ${candidateLimitParam}
            and (select count(*) from valid_ranked_events) < ${limitParam}::bigint + ${offsetParam}::bigint
            and ${eventWhere.join(" and ")}
            and missing_cache.change_24h is null
        )
        select
          coalesce(
            (
              select array_agg(
                page.event_id
                order by page.change_24h ${sortDir} nulls last, page.event_id
              )
              from (
                select event_id, change_24h
                from complete_ranked_events
                order by change_24h ${sortDir} nulls last, event_id
                limit ${limitParam} offset ${offsetParam}
              ) page
            ),
            '{}'::text[]
          ) as ids,
          (select count(*)::int from change24h_v2_ranked_events) as candidate_count
      `,
      params,
      {
        workMem: FEED_HEAVY_QUERY_WORK_MEM,
        statementTimeoutMs: feedFilterStatementTimeoutMs(),
        jitOff: true,
      },
    );

    const state = rows[0];
    const ids = state?.ids ?? [];
    const candidateCount = Number(state?.candidate_count ?? 0);
    const eventRows = ids.map((id) => ({
      id,
      cached_change_24h: true,
    }));
    if (eventRows.length >= inputs.limit) return eventRows;
    if (candidateCount < candidateLimit) {
      return eventRows;
    }
  }

  return null;
}

async function fetchFeedEventIdsFast(
  pool: Pool,
  inputs: FeedInputs,
  options?: { acceptPartialMetricPage?: boolean },
): Promise<FeedEventIdRow[] | null> {
  if (inputs.sort === "change24h") {
    return fetchFeedChange24hEventIdsFast(pool, inputs);
  }
  if (!isFeedEventFastPathSort(inputs)) return null;
  const useQualificationFastPath = canUseFeedEventQualificationFastPath(inputs);
  if (requiresFeedEventMarketJoin(inputs) && !useQualificationFastPath)
    return null;
  if (buildFeedSearchPlan(inputs.q).hasSearch) return null;

  const pageTarget = inputs.limit + inputs.offset;
  const boundedPartialMetricPage = options?.acceptPartialMetricPage === true;
  let candidateLimit = boundedPartialMetricPage
    ? pageTarget * FEED_EVENT_BOUNDED_CANDIDATE_FACTOR
    : feedEventFastCandidateLimit(inputs, !useQualificationFastPath);

  const { params, add } = createParamBuilder();
  const expressions = buildFeedSqlExpressions();
  const { eventVolumeDisplayExpr, eventLiquidityDisplayExpr } = expressions;
  const sortDir = inputs.sortDir === "asc" ? "asc" : "desc";
  const nowParam = add(inputs.nowParam);
  const rankedEventVolumeExpr = useQualificationFastPath
    ? buildExactEventMetricSortSql({
        eventMetricExpr: eventVolumeDisplayExpr,
        metric: "volume_total",
        nowParam,
      })
    : eventVolumeDisplayExpr;
  const eventWhere = buildFeedEventWhere({
    add,
    inputs,
    nowParam,
    hasSearch: false,
    includeOrderableExists: false,
  });
  eventWhere.push(
    buildOrderableEventFreshnessSql({ eventAlias: "e", nowParam }),
  );
  if (inputs.minVol > 1e-9) {
    eventWhere.push(`${rankedEventVolumeExpr} >= ${add(inputs.minVol)}`);
  }
  if (inputs.minLiquidity > 0 && !useQualificationFastPath) {
    eventWhere.push(
      `${eventLiquidityDisplayExpr} >= ${add(inputs.minLiquidity)}`,
    );
  }
  const maxSpreadParam =
    useQualificationFastPath && inputs.maxSpread != null
      ? add(inputs.maxSpread)
      : null;
  const marketQualificationSql: string[] = [];
  if (maxSpreadParam) {
    marketQualificationSql.push(
      "om.best_bid is not null",
      "om.best_ask is not null",
      `(om.best_ask - om.best_bid) <= ${maxSpreadParam}`,
    );
  }
  if (useQualificationFastPath && inputs.minLiquidity > 0) {
    marketQualificationSql.push(
      `coalesce(nullif(om.liquidity, 0), nullif(om.open_interest, 0)) >= ${add(inputs.minLiquidity)}`,
    );
  }
  const eventWhereSql = eventWhere.length ? eventWhere.join(" and ") : "true";
  const candidateLimitParam = add(candidateLimit);
  const candidateLimitParamIndex = params.length - 1;
  const targetParam = add(pageTarget);

  let eventScopeCtes = "";
  let eventScopeJoin = "";
  if (useQualificationFastPath && inputs.eventScope) {
    // Scope only distinguishes 0, 1 and >=2. Stop after two orderable rows;
    // never count every child of a large event or apply spread/liquidity here.
    eventScopeCtes = `,
      ranked_event_scope as materialized (
        select e.id as event_id
        from ranked_event_candidates ranked_event
        join unified_events e on e.id = ranked_event.id
        where (
          select count(*) from (
            select 1 from unified_markets scope_market
            where scope_market.event_id = e.id
              and ${buildRenderableMarketSql({ alias: "scope_market" })}
              and ${buildStrictIndexedMarketSql({
                marketAlias: "scope_market",
                eventAlias: "e",
                nowParam,
              })}
            union all
            select 1 from unified_markets scope_market
            join polymarket_markets scope_polymarket
              on scope_polymarket.id = scope_market.venue_market_id
            where scope_market.event_id = e.id
              and ${buildRenderableMarketSql({ alias: "scope_market" })}
              and ${buildPolymarketGraceMarketSql({
                marketAlias: "scope_market",
                eventAlias: "e",
                nowParam,
                pmAlias: "scope_polymarket",
              })}
            limit 2
          ) scope_rows
        ) ${inputs.eventScope === "grouped" ? "> 1" : "= 1"}
      )
    `;
    eventScopeJoin = `
      join ranked_event_scope matched_event_scope
        on matched_event_scope.event_id = c.id
    `;
  }

  const eventOpenInterestSortExpr = useQualificationFastPath
    ? buildExactEventMetricSortSql({
        eventMetricExpr: "nullif(e.open_interest, 0)",
        metric: "open_interest",
        nowParam,
      })
    : "coalesce(nullif(e.open_interest, 0), 0)";
  let filteredEventSortValue: string | null = null;
  let candidateSourceSql: string | null = null;

  if (inputs.sort === "trending_v2") {
    const limitlessTrendExpr = `(coalesce(${eventLiquidityDisplayExpr}, 0) + 0.5 * coalesce(${eventVolumeDisplayExpr}, 0))`;
    candidateSourceSql = `
      select
        candidate.id,
        row_number() over (
          order by candidate.trend_score ${sortDir} nulls last, candidate.id
        ) as full_ord
      from (
        select
          e.id,
          et.volume_24h as trend_score
        from unified_event_trade_24h et
        join unified_events e on e.id = et.event_id
        where ${eventWhereSql}
          and e.venue <> 'limitless'
          and et.volume_24h > 0
          and et.updated_at = (
            select max(event_metric_generation.updated_at)
            from unified_event_trade_24h event_metric_generation
          )
        union all
        select
          e.id,
          ${limitlessTrendExpr} as trend_score
        from unified_events e
        where ${eventWhereSql}
          and e.venue = 'limitless'
          and ${limitlessTrendExpr} > 0
      ) candidate
      order by candidate.trend_score ${sortDir} nulls last, candidate.id
      limit ${candidateLimitParam}
    `;
  } else {
    let eventOrder = "";
    if (inputs.sort === "totalvol")
      eventOrder = `(${rankedEventVolumeExpr}) ${sortDir} nulls last, e.id`;
    else if (inputs.sort === "liquidity")
      eventOrder = `(${eventLiquidityDisplayExpr}) ${sortDir} nulls last, e.id`;
    else if (inputs.sort === "openinterest")
      eventOrder = `(${eventOpenInterestSortExpr}) ${sortDir} nulls last, e.id`;
    else if (inputs.sort === "time")
      eventOrder = `${buildFutureEventEndSortSql("e", nowParam)} ${sortDir} nulls last, e.id`;
    else if (inputs.filter === "newest")
      eventOrder = "e.start_date desc nulls last, e.id";
    else if (inputs.filter === "endingsoon")
      eventOrder = `${buildFutureEventEndSortSql("e", nowParam)} asc nulls last, e.id`;
    else if (inputs.sort == null || inputs.sort === "trending") {
      const sevenDaysAgo = add(inputs.sevenDaysAgo);
      const sevenDaysFromNow = add(inputs.sevenDaysFromNow);
      const buildTrendingSortValue = (volumeSql: string) => `
        (coalesce(${volumeSql}, 0) * 0.4 +
         coalesce(${eventLiquidityDisplayExpr}, 0) * 0.3 +
         case when e.start_date >= ${sevenDaysAgo}::timestamptz then 1000 else 0 end * 0.2 +
         case when e.end_date > ${nowParam}::timestamptz and e.end_date <= ${sevenDaysFromNow}::timestamptz then 500 else 0 end * 0.1
        )
      `;
      const candidateSortValue = buildTrendingSortValue(rankedEventVolumeExpr);
      eventOrder = `${candidateSortValue} ${sortDir} nulls last, e.id`;
      if (useQualificationFastPath) {
        filteredEventSortValue = buildTrendingSortValue(rankedEventVolumeExpr);
      }
    }

    if (eventOrder) {
      candidateSourceSql = `
        select
          e.id,
          row_number() over (order by ${eventOrder}) as full_ord
        from unified_events e
        where ${eventWhereSql}
        order by ${eventOrder}
        limit ${candidateLimitParam}
      `;
    }
  }

  if (!candidateSourceSql) return null;

  const sql = `
    with ranked_event_candidates as materialized (
      ${candidateSourceSql}
    )
    ${eventScopeCtes},
    valid_ranked_events as materialized (
      select
        c.id,
        c.full_ord,
        ${
          filteredEventSortValue
            ? `${filteredEventSortValue} as filtered_sort_value`
            : "null::numeric as filtered_sort_value"
        }
      from ranked_event_candidates c
      join unified_events e on e.id = c.id
      ${eventScopeJoin}
      where ${buildEventHasOrderableMarketSql({
        eventAlias: "e",
        nowParam,
        extraMarketSql: marketQualificationSql,
      })}
    )
    select
      coalesce(
        (
          select array_agg(
            page.id
            order by ${
              filteredEventSortValue
                ? `page.filtered_sort_value ${sortDir} nulls last, page.id`
                : "page.full_ord"
            }
          )
          from (
            select id, full_ord, filtered_sort_value
            from valid_ranked_events
            order by ${
              filteredEventSortValue
                ? `filtered_sort_value ${sortDir} nulls last, id`
                : "full_ord"
            }
            limit ${targetParam}
          ) page
        ),
        '{}'::text[]
      ) as ids,
      (select count(*)::int from ranked_event_candidates) as candidate_count
  `;

  for (;;) {
    params[candidateLimitParamIndex] = candidateLimit;
    const rows = await queryRowsWithSearchHint<{
      ids: string[];
      candidate_count: number;
    }>(pool, sql, params, false, FEED_HEAVY_QUERY_WORK_MEM, null, true);
    const ids = rows[0]?.ids ?? [];
    const candidateCount = Number(rows[0]?.candidate_count ?? 0);
    if (ids.length >= pageTarget) {
      return ids
        .slice(inputs.offset, inputs.offset + inputs.limit)
        .map((id) => ({
          id,
        }));
    }
    if (candidateCount < candidateLimit) {
      return ids
        .slice(inputs.offset, inputs.offset + inputs.limit)
        .map((id) => ({
          id,
        }));
    }
    if (boundedPartialMetricPage) {
      return ids
        .slice(inputs.offset, inputs.offset + inputs.limit)
        .map((id) => ({ id }));
    }
    candidateLimit = expandFeedCandidateLimit(candidateLimit);
  }
}

function buildFeedMarketViewContext(args: {
  add: PgParamAdder;
  candidateMarketIdsCte?: string | null;
  inputs: FeedEventFilterInputs &
    Pick<
      FeedInputs,
      | "marketIds"
      | "minVol"
      | "minLiquidity"
      | "minProb"
      | "maxProb"
      | "maxSpread"
      | "eventScope"
      | "q"
    >;
  nowParam: string;
  nowCloseParam: string;
  expressions: FeedSqlExpressions;
  requireNamedCategory?: boolean;
  searchMode?: FeedSearchMode;
  searchMatchLimit?: number | null;
  searchFallbackThreshold?: number | null;
  venueFilterTarget?: FeedSearchVenueFilterTarget;
}) {
  const {
    add,
    inputs,
    nowParam,
    nowCloseParam,
    expressions,
    requireNamedCategory = false,
    searchMode = "ranked",
    searchMatchLimit = null,
    searchFallbackThreshold = null,
    venueFilterTarget = "market",
  } = args;
  const { supportedLimitlessMarketExpr, renderableMarketExpr } = expressions;
  const marketIdsParam = inputs.marketIds?.length
    ? add(inputs.marketIds)
    : null;
  const search = buildFeedSearchContext({
    add,
    q: inputs.q,
    nowParam,
    renderableMarketExpr,
    mode: searchMode,
    matchLimit: searchMatchLimit,
    fallbackThreshold: searchFallbackThreshold,
    earlyFilterInputs: inputs,
    venueFilterTarget,
  });
  const needsMarketCount =
    inputs.eventScope === "grouped" || inputs.eventScope === "single";
  const candidateEventIdsCte = search.hasSearch ? "search_events" : null;
  const orderableMarketCandidatesCte = buildBroadOrderableMarketCandidatesCte({
    candidateMarketIdsCte: args.candidateMarketIdsCte,
    candidateEventIdsCte,
    candidateMarketIdsParam: marketIdsParam,
    materialized: true,
    nowParam,
    nowCloseParam,
    extraMarketSql: buildFeedMarketCandidateExtraSql({
      add,
      inputs,
      nowParam,
      venueTarget: venueFilterTarget,
      renderableMarketExpr,
      supportedLimitlessMarketExpr,
      hasSearch: false,
      requireNamedCategory,
    }),
  });
  const scopedOrderableMarketCandidatesCte = needsMarketCount
    ? `
    scoped_orderable_market_candidates as materialized (
      select market_id, event_id
      from (
        select
          omc.market_id,
          omc.event_id,
          count(*) over (partition by omc.event_id) as market_count
        from orderable_market_candidates omc
      ) counted
      where market_count ${inputs.eventScope === "grouped" ? "> 1" : "= 1"}
    )
  `
    : "";
  const orderableMarketCandidateSource = needsMarketCount
    ? "scoped_orderable_market_candidates"
    : "orderable_market_candidates";
  const where = buildFeedMarketPostCandidateWhere({
    add,
    inputs,
    expressions,
  });

  return {
    marketIdsParam,
    orderableMarketCandidatesCte,
    scopedOrderableMarketCandidatesCte,
    orderableMarketCandidateSource,
    where,
    ...search,
  };
}

function buildFeedMarketPostCandidateWhere(args: {
  add: PgParamAdder;
  expressions: FeedSqlExpressions;
  inputs: Pick<
    FeedInputs,
    "maxProb" | "maxSpread" | "minLiquidity" | "minProb" | "minVol"
  >;
}): string[] {
  const { add, expressions, inputs } = args;
  const { marketLiquidityDisplayExpr, marketVolumeDisplayExpr } = expressions;
  const probabilityPredicate = addObservedCanonicalMarketProbabilityPredicate({
    add,
    inputs,
    marketAlias: "m",
  });
  const where: string[] = [];
  if (inputs.minLiquidity > 0) {
    where.push(`${marketLiquidityDisplayExpr} >= ${add(inputs.minLiquidity)}`);
  }
  if (inputs.minVol > 1e-9) {
    where.push(`${marketVolumeDisplayExpr} >= ${add(inputs.minVol)}`);
  }
  if (probabilityPredicate) where.push(probabilityPredicate);
  if (inputs.maxSpread != null) {
    where.push(
      `m.best_bid is not null and m.best_ask is not null and (m.best_ask - m.best_bid) <= ${add(inputs.maxSpread)}`,
    );
  }
  return where.length ? where : ["true"];
}

function isSafeLocalWorkMem(value: string): boolean {
  return /^[1-9][0-9]*(kB|MB|GB)$/i.test(value);
}

function isSafeStatementTimeoutMs(value: number): boolean {
  return Number.isInteger(value) && value > 0 && value <= 120_000;
}

function feedSearchWorkMem(): string {
  return `${env.feedSearchWorkMemMb}MB`;
}

export async function fetchWorldDiscovery(
  pool: Pool,
  inputs: FeedInputs,
  budgetMs?: number,
) {
  const { sql, values } = worldDiscoveryQuery(inputs);
  const timeoutMs = inputs.q
    ? feedSearchStatementTimeoutMs()
    : feedFilterStatementTimeoutMs();
  return queryRowsWithLocalSettings<FeedMarketRow>(pool, sql, values, {
    statementTimeoutMs:
      budgetMs == null ? timeoutMs : Math.min(timeoutMs || budgetMs, budgetMs),
    jitOff: true,
  });
}

function feedSearchStatementTimeoutMs(): number {
  return env.feedSearchTimeoutMs;
}

function feedFilterStatementTimeoutMs(): number {
  return env.feedFilterTimeoutMs;
}

function feedSearchResultMatchLimit(): number {
  return env.feedSearchResultMatchLimit;
}

function feedSearchResultMatchLimitForInputs(
  inputs: Pick<
    FeedInputs,
    "limit" | "offset" | "marketIds" | "sort" | "filter"
  >,
): number | null {
  if (inputs.marketIds?.length) return null;
  if (
    inputs.sort === "time" ||
    inputs.filter === "endingsoon" ||
    inputs.filter === "newest"
  ) {
    return null;
  }
  return feedSearchResultMatchLimit();
}

function feedSearchFallbackThresholdForInputs(
  inputs: Pick<
    FeedInputs,
    "limit" | "offset" | "marketIds" | "sort" | "filter"
  >,
): number | null {
  const matchLimit = feedSearchResultMatchLimitForInputs(inputs);
  if (matchLimit == null) return null;
  return Math.min(matchLimit, 50);
}

export function buildFeedSearchResultWindow(
  inputs: Pick<
    FeedInputs,
    "limit" | "offset" | "marketIds" | "sort" | "filter"
  >,
): FeedSearchResultWindow {
  return {
    matchLimit: feedSearchResultMatchLimitForInputs(inputs),
    fallbackThreshold: feedSearchFallbackThresholdForInputs(inputs),
  };
}

export async function queryRowsWithLocalSettings<T extends QueryResultRow>(
  pool: Pool,
  sql: string,
  params: PgParams,
  options?: {
    useSearchHint?: boolean;
    workMem?: string | null;
    statementTimeoutMs?: number | null;
    jitOff?: boolean;
    transactionClient?: PoolClient;
  },
): Promise<T[]> {
  const useSearchHint = options?.useSearchHint ?? false;
  const workMem = options?.workMem ?? null;
  const statementTimeoutMs = options?.statementTimeoutMs ?? null;
  const jitOff = options?.jitOff ?? false;
  if (
    !useSearchHint &&
    !workMem &&
    !statementTimeoutMs &&
    !jitOff &&
    !options?.transactionClient
  ) {
    const { rows } = await pool.query<T>(sql, params);
    return rows;
  }

  const client = options?.transactionClient ?? (await pool.connect());
  try {
    if (!options?.transactionClient) await client.query("BEGIN");
    if (useSearchHint) {
      await client.query("SET LOCAL enable_seqscan = off");
    }
    if (jitOff) {
      await client.query("SET LOCAL jit = off");
    }
    if (workMem) {
      if (!isSafeLocalWorkMem(workMem)) {
        throw new Error(`Unsafe local work_mem value: ${workMem}`);
      }
      await client.query(`SET LOCAL work_mem = '${workMem}'`);
    }
    if (statementTimeoutMs) {
      if (!isSafeStatementTimeoutMs(statementTimeoutMs)) {
        throw new Error(
          `Unsafe local statement_timeout value: ${statementTimeoutMs}`,
        );
      }
      await client.query(
        `SET LOCAL statement_timeout = '${statementTimeoutMs}ms'`,
      );
    }
    const { rows } = await client.query<T>(sql, params);
    if (!options?.transactionClient) await client.query("COMMIT");
    return rows;
  } catch (error) {
    try {
      if (!options?.transactionClient) await client.query("ROLLBACK");
    } catch {
      // Best-effort rollback for failed search hints.
    }
    throw error;
  } finally {
    if (!options?.transactionClient) client.release();
  }
}

async function queryRowsWithSearchHint<T extends QueryResultRow>(
  pool: Pool,
  sql: string,
  params: PgParams,
  useSearchHint: boolean,
  workMem?: string | null,
  statementTimeoutMs?: number | null,
  jitOff?: boolean,
): Promise<T[]> {
  return queryRowsWithLocalSettings<T>(pool, sql, params, {
    useSearchHint,
    workMem,
    statementTimeoutMs: statementTimeoutMs ?? feedFilterStatementTimeoutMs(),
    jitOff,
  });
}

function buildFeedBookSnapshotCtes(args: {
  nowParam: string;
  include24h: boolean;
  directTokenLookup?: boolean;
  sourceCteName?: string;
  tokenYesColumn?: string;
  tokenNoColumn?: string;
}): {
  ctes: string[];
  yesTopJoin: string;
  noTopJoin: string;
  yes24hJoin: string;
  no24hJoin: string;
} {
  const sourceCteName = args.sourceCteName ?? "market_base";
  const tokenYesColumn = args.tokenYesColumn ?? "resolved_token_yes";
  const tokenNoColumn = args.tokenNoColumn ?? "resolved_token_no";
  if (args.directTokenLookup) {
    // Event pages (including personalized candidates) can contain thousands
    // of markets. Repeated joins to unindexed materialized price sets become
    // quadratic when cardinality is underestimated; use token-keyed tables.
    const history = `(select token_id, avg_mid_24h as best_bid, avg_mid_24h as best_ask
      from unified_token_change_24h where avg_mid_24h is not null)`;
    return {
      ctes: [],
      yesTopJoin: `left join unified_token_top_latest yes_top on yes_top.token_id = m.${tokenYesColumn}`,
      noTopJoin: `left join unified_token_top_latest no_top on no_top.token_id = m.${tokenNoColumn}`,
      yes24hJoin: args.include24h
        ? `left join ${history} yes_24h on yes_24h.token_id = m.${tokenYesColumn}`
        : "",
      no24hJoin: args.include24h
        ? `left join ${history} no_24h on no_24h.token_id = m.${tokenNoColumn}`
        : "",
    };
  }
  const ctes = [
    `
      token_set as materialized (
        select ${tokenYesColumn} as token_id
        from ${sourceCteName}
        where ${tokenYesColumn} is not null
        union
        select ${tokenNoColumn} as token_id
        from ${sourceCteName}
        where ${tokenNoColumn} is not null
      )
    `,
    `
      latest_book as materialized (
        select
          b.token_id,
          b.ts,
          b.best_bid,
          b.best_ask
        from unified_token_top_latest b
        join token_set ts on ts.token_id = b.token_id
      )
    `,
  ];
  if (args.include24h) {
    ctes.push(`
      book_24h as materialized (
        ${buildHistoricalCanonicalBookSql({
          tokenSetName: "token_set",
        })}
      )
    `);
  }
  return {
    ctes,
    yesTopJoin: `left join latest_book yes_top on yes_top.token_id = m.${tokenYesColumn}`,
    noTopJoin: `left join latest_book no_top on no_top.token_id = m.${tokenNoColumn}`,
    yes24hJoin: args.include24h
      ? `left join book_24h yes_24h on yes_24h.token_id = m.${tokenYesColumn}`
      : "",
    no24hJoin: args.include24h
      ? `left join book_24h no_24h on no_24h.token_id = m.${tokenNoColumn}`
      : "",
  };
}

export async function fetchFeedCategoryFacetRows(
  pool: Pool,
  inputs: FeedFacetInputs,
): Promise<FeedCategoryFacetRow[]> {
  const view: "events" | "markets" =
    inputs.view === "markets" ? "markets" : "events";
  const expressions = buildFeedSqlExpressions();

  if (view === "markets") {
    const { params, add } = createParamBuilder();
    const nowParam = add(inputs.nowParam);
    const nowCloseParam = add(inputs.nowParam);
    const marketContext = buildFeedMarketViewContext({
      add,
      inputs,
      nowParam,
      nowCloseParam,
      expressions,
      requireNamedCategory: true,
      searchMode: "membership",
      venueFilterTarget: "market",
    });

    const withParts: string[] = [];
    if (marketContext.searchCte) withParts.push(marketContext.searchCte);
    withParts.push(marketContext.orderableMarketCandidatesCte);
    if (marketContext.scopedOrderableMarketCandidatesCte) {
      withParts.push(marketContext.scopedOrderableMarketCandidatesCte);
    }
    const withClause = withParts.length ? `with ${withParts.join(",\n")}` : "";

    const sql = `
      ${withClause}
      select
        m.venue as venue,
        lower(e.category) as category,
        count(distinct m.event_id)::int as events
      from ${marketContext.orderableMarketCandidateSource} omc
      join unified_markets m on m.id = omc.market_id
      join unified_events e on e.id = omc.event_id
      ${marketContext.searchEventJoin}
      where ${marketContext.where.join(" and ")}
      group by m.venue, lower(e.category)
    `;

    return await queryRowsWithSearchHint<FeedCategoryFacetRow>(
      pool,
      sql,
      params,
      marketContext.hasSearch,
      marketContext.hasSearch ? feedSearchWorkMem() : FEED_HEAVY_QUERY_WORK_MEM,
      marketContext.hasSearch ? feedSearchStatementTimeoutMs() : null,
      true,
    );
  }

  const { params, add } = createParamBuilder();
  const {
    eventVolumeDisplayExpr,
    eventLiquidityDisplayExpr,
    marketLiquidityDisplayExpr,
    eventVolumeSortExpr,
    supportedLimitlessMarketExpr,
    renderableMarketExpr,
  } = expressions;
  const nowParam = add(inputs.nowParam);
  const marketIdsParam = inputs.marketIds?.length
    ? add(inputs.marketIds)
    : null;
  const probabilityPredicate = addObservedCanonicalMarketProbabilityPredicate({
    add,
    inputs,
    marketAlias: "m",
  });
  const search = buildFeedSearchContext({
    add,
    q: inputs.q,
    nowParam,
    renderableMarketExpr,
    mode: "membership",
    earlyFilterInputs: inputs,
    venueFilterTarget: "event",
  });
  const requiresMarketJoin = requiresFeedEventMarketJoin(inputs);

  if (
    !requiresMarketJoin &&
    !search.hasSearch &&
    !inputs.durationMinutes?.length
  ) {
    const eventOnlyWhere = buildFeedEventWhere({
      add,
      inputs,
      nowParam,
      hasSearch: false,
      requireNamedCategory: true,
      includeOrderableExists: true,
      includeDurationExists: true,
    });
    if (inputs.minVol > 1e-9) {
      eventOnlyWhere.push(`${eventVolumeDisplayExpr} >= ${add(inputs.minVol)}`);
    }
    if (inputs.minLiquidity > 0) {
      eventOnlyWhere.push(
        `${eventLiquidityDisplayExpr} >= ${add(inputs.minLiquidity)}`,
      );
    }

    return await queryRowsWithSearchHint<FeedCategoryFacetRow>(
      pool,
      `
        select
          e.venue as venue,
          lower(e.category) as category,
          count(*)::int as events
        from unified_events e
        where ${eventOnlyWhere.join(" and ")}
        group by e.venue, lower(e.category)
      `,
      params,
      false,
      FEED_HEAVY_QUERY_WORK_MEM,
      null,
      true,
    );
  }

  const eventWhere = buildFeedEventWhere({
    add,
    inputs,
    nowParam,
    hasSearch: search.hasSearch,
    requireNamedCategory: true,
    includeOrderableExists: false,
    includeDurationExists: false,
    searchFilterExpr: search.searchFilterExpr,
  });

  if (!requiresMarketJoin) {
    const eventOnlyWhere = [...eventWhere];
    if (inputs.minVol > 1e-9) {
      eventOnlyWhere.push(`${eventVolumeDisplayExpr} >= ${add(inputs.minVol)}`);
    }
    if (inputs.minLiquidity > 0) {
      eventOnlyWhere.push(
        `${eventLiquidityDisplayExpr} >= ${add(inputs.minLiquidity)}`,
      );
    }

    const withParts: string[] = [];
    if (search.searchCte) withParts.push(search.searchCte);
    withParts.push(
      buildBroadOrderableMarketCandidatesCte({
        candidateEventIdsCte: search.hasSearch ? "search_events" : null,
        candidateMarketIdsParam: marketIdsParam,
        materialized: true,
        nowParam,
        extraMarketSql: [
          ...buildFeedMarketCandidateExtraSql({
            add,
            inputs,
            nowParam,
            venueTarget: "event",
            renderableMarketExpr,
            supportedLimitlessMarketExpr,
            hasSearch: false,
            requireNamedCategory: true,
          }),
        ],
      }),
    );
    withParts.push(`
      orderable_events as materialized (
        select distinct event_id
        from orderable_market_candidates
      )
    `);
    const withClause = `with ${withParts.join(",\n")}`;

    const sql = `
      ${withClause}
      select
        e.venue as venue,
        lower(e.category) as category,
        count(*)::int as events
      from orderable_events oe
      join unified_events e on e.id = oe.event_id
      ${search.searchEventJoin}
      where ${eventOnlyWhere.join(" and ")}
      group by e.venue, lower(e.category)
    `;

    return await queryRowsWithSearchHint<FeedCategoryFacetRow>(
      pool,
      sql,
      params,
      search.hasSearch,
      search.hasSearch ? feedSearchWorkMem() : FEED_HEAVY_QUERY_WORK_MEM,
      search.hasSearch ? feedSearchStatementTimeoutMs() : null,
      true,
    );
  }

  const having = buildFeedEventJoinHaving({
    add,
    inputs,
    eventVolumeSortExpr,
    marketLiquidityDisplayExpr,
    probabilityPredicate,
  });
  const withParts: string[] = [];
  if (search.searchCte) withParts.push(search.searchCte);
  withParts.push(
    buildBroadOrderableMarketCandidatesCte({
      candidateEventIdsCte: search.hasSearch ? "search_events" : null,
      candidateMarketIdsParam: marketIdsParam,
      materialized: true,
      nowParam,
      extraMarketSql: [
        ...buildFeedMarketCandidateExtraSql({
          add,
          inputs,
          nowParam,
          venueTarget: "event",
          renderableMarketExpr,
          supportedLimitlessMarketExpr,
          hasSearch: false,
          requireNamedCategory: true,
        }),
      ],
    }),
  );
  withParts.push(`
    filtered_events as (
      select
        e.id,
        e.venue,
        lower(e.category) as category
      from unified_events e
      ${search.searchEventJoin}
      join orderable_market_candidates omc on omc.event_id = e.id
      join unified_markets m on m.id = omc.market_id
      where ${eventWhere.join(" and ")}
      group by
        e.id,
        e.venue,
        lower(e.category),
        e.volume_total,
        e.liquidity,
        e.open_interest
      having ${having.map((clause) => `(${clause})`).join(" and ")}
    )
  `);
  const withClause = `with ${withParts.join(",\n")}`;
  const sql = `
    ${withClause}
    select
      venue,
      category,
      count(*)::int as events
    from filtered_events
    group by venue, category
  `;

  return await queryRowsWithSearchHint<FeedCategoryFacetRow>(
    pool,
    sql,
    params,
    search.hasSearch,
    search.hasSearch ? feedSearchWorkMem() : FEED_HEAVY_QUERY_WORK_MEM,
    search.hasSearch ? feedSearchStatementTimeoutMs() : null,
    true,
  );
}

async function fetchFeedEventIdsExact(
  pool: Pool,
  inputs: FeedInputs,
  options?: { searchStrategy?: FeedSearchStrategy },
): Promise<FeedEventIdRow[]> {
  const { params, add } = createParamBuilder();
  const expressions = buildFeedSqlExpressions();
  const {
    eventVolumeDisplayExpr,
    eventLiquidityDisplayExpr,
    marketLiquidityDisplayExpr,
    eventOpenInterestExpr,
    eventVolumeSortExpr,
    supportedLimitlessMarketExpr,
    renderableMarketExpr,
  } = expressions;
  const sortDir = inputs.sortDir === "asc" ? "asc" : "desc";
  const nowParam = add(inputs.nowParam);
  const marketIdsParam = inputs.marketIds?.length
    ? add(inputs.marketIds)
    : null;
  const probabilityPredicate = addObservedCanonicalMarketProbabilityPredicate({
    add,
    inputs,
    marketAlias: "m",
  });
  const search = buildFeedSearchContext({
    add,
    q: inputs.q,
    nowParam,
    renderableMarketExpr,
    strategy: options?.searchStrategy,
    matchLimit: feedSearchResultMatchLimitForInputs(inputs),
    fallbackThreshold: feedSearchFallbackThresholdForInputs(inputs),
    earlyFilterInputs: inputs,
    venueFilterTarget: "event",
  });
  const filterRequiresMarketJoin = requiresFeedEventMarketJoin(inputs);
  const requiresMarketJoin =
    filterRequiresMarketJoin ||
    inputs.sort === "change24h" ||
    inputs.sort === "trending_v2";
  const eventWhere = buildFeedEventWhere({
    add,
    inputs,
    nowParam,
    hasSearch: search.hasSearch,
    includeOrderableExists: !requiresMarketJoin,
    includeDurationExists: !requiresMarketJoin,
    searchFilterExpr: search.searchFilterExpr,
  });

  if (!requiresMarketJoin) {
    const eventOnlyWhere = [...eventWhere];
    if (inputs.minVol > 1e-9) {
      eventOnlyWhere.push(`${eventVolumeDisplayExpr} >= ${add(inputs.minVol)}`);
    }
    if (inputs.minLiquidity > 0) {
      eventOnlyWhere.push(
        `${eventLiquidityDisplayExpr} >= ${add(inputs.minLiquidity)}`,
      );
    }

    const eventOpenInterestSortExpr = "coalesce(nullif(e.open_interest, 0), 0)";
    let eventOnlyOrder = "";
    const eventOnlySearchOrder = search.hasSearch
      ? `${search.joinedRankExpr} desc nulls last, `
      : "";
    if (inputs.sort === "totalvol")
      eventOnlyOrder = `(${eventVolumeDisplayExpr}) ${sortDir} nulls last, e.id`;
    else if (inputs.sort === "liquidity")
      eventOnlyOrder = `(${eventLiquidityDisplayExpr}) ${sortDir} nulls last, e.id`;
    else if (inputs.sort === "openinterest")
      eventOnlyOrder = `(${eventOpenInterestSortExpr}) ${sortDir} nulls last, e.id`;
    else if (inputs.sort === "time")
      eventOnlyOrder = `${buildFutureEventEndSortSql("e", nowParam)} ${sortDir} nulls last, e.id`;
    else if (inputs.filter === "newest")
      eventOnlyOrder = "e.start_date desc nulls last, e.id";
    else if (inputs.filter === "endingsoon")
      eventOnlyOrder = `${buildFutureEventEndSortSql("e", nowParam)} asc nulls last, e.id`;
    else if (inputs.sort == null || inputs.sort === "trending") {
      const sevenDaysAgo = add(inputs.sevenDaysAgo);
      const sevenDaysFromNow = add(inputs.sevenDaysFromNow);
      eventOnlyOrder = `
        ${eventOnlySearchOrder}(coalesce(${eventVolumeDisplayExpr}, 0) * 0.4 +
         coalesce(${eventLiquidityDisplayExpr}, 0) * 0.3 +
         case when e.start_date >= ${sevenDaysAgo}::timestamptz then 1000 else 0 end * 0.2 +
         case when e.end_date > ${nowParam}::timestamptz and e.end_date <= ${sevenDaysFromNow}::timestamptz then 500 else 0 end * 0.1
        ) ${sortDir} nulls last, e.id
      `;
    } else eventOnlyOrder = "e.start_date desc nulls last, e.id";

    const eventOnlySql = `
      ${search.searchCte ? `with ${search.searchCte}` : ""}
      select
        e.id
      from unified_events e
      ${search.searchEventJoin}
      ${eventOnlyWhere.length ? "where " + eventOnlyWhere.join(" and ") : ""}
      ${eventOnlyOrder ? `order by ${eventOnlyOrder}` : ""}
      limit ${inputs.limit} offset ${inputs.offset}
    `;

    return await queryRowsWithSearchHint<FeedEventIdRow>(
      pool,
      eventOnlySql,
      params,
      search.hasSearch,
      search.hasSearch ? feedSearchWorkMem() : FEED_HEAVY_QUERY_WORK_MEM,
      search.hasSearch ? feedSearchStatementTimeoutMs() : null,
      true,
    );
  }
  const having = buildFeedEventJoinHaving({
    add,
    inputs,
    eventVolumeSortExpr,
    marketLiquidityDisplayExpr,
    probabilityPredicate,
  });
  const eventChangeJoin =
    inputs.sort === "change24h"
      ? "left join observed_market_change_24h market_change on market_change.market_id = m.id"
      : "";
  const tradeJoin =
    inputs.sort === "trending_v2"
      ? "left join unified_event_trade_24h et on et.event_id = e.id"
      : "";

  let eventOrder = "";
  const eventSearchOrder = search.hasSearch
    ? `max(${search.joinedRankExpr}) desc nulls last, `
    : "";
  if (inputs.sort === "totalvol")
    eventOrder = `(${eventVolumeSortExpr}) ${sortDir} nulls last, e.id`;
  else if (inputs.sort === "liquidity")
    eventOrder = `(${eventLiquidityDisplayExpr}) ${sortDir} nulls last, e.id`;
  else if (inputs.sort === "openinterest")
    eventOrder = `(${eventOpenInterestExpr}) ${sortDir} nulls last, e.id`;
  else if (inputs.sort === "change24h")
    eventOrder = `avg(market_change.change_24h) ${sortDir} nulls last, e.id`;
  else if (inputs.sort === "time")
    eventOrder = `${buildFutureEventEndSortSql("e", nowParam)} ${sortDir} nulls last, e.id`;
  else if (inputs.filter === "newest")
    eventOrder = "e.start_date desc nulls last, e.id";
  else if (inputs.filter === "endingsoon")
    eventOrder = `${buildFutureEventEndSortSql("e", nowParam)} asc nulls last, e.id`;
  else if (inputs.sort === "trending_v2") {
    eventOrder = `
      case
        when e.venue = 'limitless'
          then max(coalesce(${eventLiquidityDisplayExpr}, 0) + 0.5 * coalesce(${eventVolumeDisplayExpr}, 0))
        else coalesce(max(et.volume_24h), 0)
      end ${sortDir} nulls last, e.id
    `;
  } else if (inputs.sort == null || inputs.sort === "trending") {
    const sevenDaysAgo = add(inputs.sevenDaysAgo);
    const sevenDaysFromNow = add(inputs.sevenDaysFromNow);
    eventOrder = `
      ${eventSearchOrder}(coalesce(${eventVolumeSortExpr}, 0) * 0.4 +
       coalesce(${eventLiquidityDisplayExpr}, 0) * 0.3 +
       case when e.start_date >= ${sevenDaysAgo}::timestamptz then 1000 else 0 end * 0.2 +
       case when e.end_date > ${nowParam}::timestamptz and e.end_date <= ${sevenDaysFromNow}::timestamptz then 500 else 0 end * 0.1
      ) ${sortDir} nulls last, e.id
    `;
  } else eventOrder = "e.start_date desc nulls last, e.id";

  const withParts: string[] = [];
  if (search.searchCte) withParts.push(search.searchCte);
  withParts.push(
    buildBroadOrderableMarketCandidatesCte({
      candidateEventIdsCte: search.hasSearch ? "search_events" : null,
      candidateMarketIdsParam: marketIdsParam,
      materialized: true,
      nowParam,
      extraMarketSql: [
        ...buildFeedMarketCandidateExtraSql({
          add,
          inputs,
          nowParam,
          venueTarget: "event",
          renderableMarketExpr,
          supportedLimitlessMarketExpr,
          hasSearch: false,
        }),
      ],
    }),
  );
  if (inputs.sort === "change24h") {
    withParts.push(
      buildObservedCanonicalMarketChange24hCte({
        cteName: "observed_market_change_24h",
        sourceSql: "select market_id from orderable_market_candidates",
        nowParam,
      }),
    );
  }
  const withClause = withParts.length ? `with ${withParts.join(",\n")}` : "";

  const eventSql = `
    ${withClause}
    select
      e.id
    from unified_events e
    ${search.searchEventJoin}
    join orderable_market_candidates omc on omc.event_id = e.id
    join unified_markets m on m.id = omc.market_id
    ${eventChangeJoin}
    ${tradeJoin}
    ${eventWhere.length ? "where " + eventWhere.join(" and ") : ""}
    group by e.id, e.start_date, e.end_date, e.liquidity
    having ${having.map((clause) => `(${clause})`).join(" and ")}
    ${eventOrder ? `order by ${eventOrder}` : ""}
    limit ${inputs.limit} offset ${inputs.offset}
  `;

  return await queryRowsWithSearchHint<FeedEventIdRow>(
    pool,
    eventSql,
    params,
    search.hasSearch,
    search.hasSearch ? feedSearchWorkMem() : FEED_HEAVY_QUERY_WORK_MEM,
    search.hasSearch ? feedSearchStatementTimeoutMs() : null,
    true,
  );
}

export async function fetchFeedEventIds(
  pool: Pool,
  inputs: FeedInputs,
  options?: { acceptPartialMetricPage?: boolean },
): Promise<FeedEventIdRow[]> {
  const fastRows = await fetchFeedEventIdsFast(pool, inputs, options);
  if (fastRows) return fastRows;

  if (buildFeedSearchPlan(inputs.q).strategy === "primary_with_fallback") {
    const primaryRows = await fetchFeedEventIdsExact(pool, inputs, {
      searchStrategy: "primary",
    });
    if (primaryRows.length === inputs.limit) return primaryRows;
  }

  return fetchFeedEventIdsExact(pool, inputs);
}

export type FeedMarketRow = {
  event_id: string;
  event_title: string | null;
  event_duration_minutes: number | null;
  category: string | null;
  start_date: unknown;
  end_date: unknown;
  event_liquidity: unknown;
  event_liquidity_display: unknown;
  event_volume: unknown;
  event_volume_24h: unknown;
  event_volume_display: unknown;
  event_open_interest: unknown;
  event_slug: string | null;
  event_image: string | null;
  event_icon: string | null;
  market_uuid: string;
  venue: string;
  venue_market_id: string;
  market_title: string | null;
  market_type: string | null;
  market_duration_minutes: number | null;
  market_status: string | null;
  pm_accepting_orders: boolean | null;
  market_open_time: unknown;
  market_close_time: unknown;
  market_expiration_time: unknown;
  volume_24h: unknown;
  volume_total: unknown;
  volume_display: unknown;
  open_interest: unknown;
  liquidity: unknown;
  liquidity_display: unknown;
  best_bid: unknown;
  best_ask: unknown;
  best_bid_yes: unknown;
  best_ask_yes: unknown;
  top_ts_yes: unknown;
  best_bid_no: unknown;
  best_ask_no: unknown;
  top_ts_no: unknown;
  last_price: unknown;
  resolved_outcome: string | null;
  resolved_outcome_pct: unknown;
  change_24h: unknown;
  outcomes: string | null;
  token_yes: unknown;
  token_no: unknown;
  clob_token_ids: unknown;
  condition_id: unknown;
  market_slug: string | null;
  market_category: string | null;
  market_image: string | null;
  market_icon: string | null;
  market_metadata: unknown;
  venue_exchange: string | null;
  venue_adapter: string | null;
  market_address: string | null;
  trade_type: string | null;
  last_update: unknown;
  market_created_at: unknown;
  representative_volume_24h?: unknown;
};

export async function fetchFeedMarkets(
  pool: Pool,
  inputs: FeedInputs,
  eventIds: string[],
  options?: {
    useCachedChange24h?: boolean;
    directTokenLookup?: boolean;
    transactionClient?: PoolClient;
    statementTimeoutMs?: number;
    compactResponseMetadata?: boolean;
    representativeAsOf?: string;
  },
): Promise<FeedMarketRow[]> {
  if (eventIds.length === 0) return [];
  const directTokenLookup = options?.directTokenLookup ?? true;
  const representativeVolume =
    options?.compactResponseMetadata && inputs.sort === "trending_v2";
  const useCachedChange24h =
    inputs.sort === "change24h" && options?.useCachedChange24h === true;
  const { params, add } = createParamBuilder();
  // Cap markets per event in feed responses to avoid timeouts on large events.
  const perEventMarketLimit = 100;
  const safeEventLiquidityExpr =
    "case when e.liquidity >= 9e16 then null else e.liquidity end";
  const eventVolumeDisplayExpr = `
    case
      when e.volume_total is not null and e.volume_total > 0 then e.volume_total
      else null
    end
  `;
  const marketVolumeDisplayExpr = `
    case
      when m.volume_total is not null and m.volume_total > 0 then m.volume_total
      else null
    end
  `;
  const eventLiquidityDisplayExpr = `
    coalesce(nullif(${safeEventLiquidityExpr}, 0), nullif(e.open_interest, 0))
  `;
  const marketLiquidityDisplayExpr = `
    coalesce(nullif(m.liquidity, 0), nullif(m.open_interest, 0))
  `;
  const supportedLimitlessMarketExpr = "true";
  const renderableMarketExpr = buildRenderableMarketSql({ alias: "m" });
  const eventVolumeWindowExpr = `
    coalesce(
      ${eventVolumeDisplayExpr},
      nullif(sum(coalesce(${marketVolumeDisplayExpr}, 0)) over (partition by e.id), 0)
    )
  `;
  const eventLiquidityWindowExpr = `
    coalesce(
      ${eventLiquidityDisplayExpr},
      nullif(
        sum(
          coalesce(nullif(m.liquidity, 0), nullif(m.open_interest, 0), 0)
        ) over (partition by e.id),
        0
      )
    )
  `;

  const eventIdsParam = add(eventIds);
  const nowParam = add(inputs.nowParam);
  const nowCloseParam = add(inputs.nowParam);
  const marketIdsParam = inputs.marketIds?.length
    ? add(inputs.marketIds)
    : null;
  const probabilityPredicate = addObservedCanonicalMarketProbabilityPredicate({
    add,
    inputs,
    marketAlias: "m",
  });
  const orderableMarket = buildOrderableMarketSql({
    marketAlias: "m",
    nowParam,
    nowCloseParam,
    pmAlias: "pm_filter",
  });
  const marketWhere: string[] = [
    orderableMarket,
    `m.event_id = ANY(${eventIdsParam}::text[])`,
    supportedLimitlessMarketExpr,
    renderableMarketExpr,
  ];
  if (marketIdsParam) {
    marketWhere.push(`m.id = ANY(${marketIdsParam}::text[])`);
  }
  const durationSql = buildMarketDurationSql(inputs, add);
  if (durationSql) {
    marketWhere.push(durationSql);
  }

  if (inputs.minLiquidity > 0) {
    marketWhere.push(
      `${marketLiquidityDisplayExpr} >= ${add(inputs.minLiquidity)}`,
    );
  }

  if (probabilityPredicate) marketWhere.push(probabilityPredicate);
  if (inputs.maxSpread != null) {
    marketWhere.push(
      `m.best_bid is not null and m.best_ask is not null and (m.best_ask - m.best_bid) <= ${add(inputs.maxSpread)}`,
    );
  }

  const directMarketSearchPlan = buildFeedSearchPlan(inputs.q);
  const directMarketSearchParam = directMarketSearchPlan.hasSearch
    ? add(directMarketSearchPlan.searchText)
    : null;
  const directMarketPrefixParam = directMarketSearchPlan.hasSearch
    ? add(directMarketSearchPlan.prefixQueryText)
    : null;
  const directMarketRelaxedQueryText = directMarketSearchPlan.hasSearch
    ? buildFeedDirectMarketRelaxedQueryText(inputs.q)
    : null;
  const directMarketRelaxedParam = directMarketRelaxedQueryText
    ? add(directMarketRelaxedQueryText)
    : null;
  const directMarketSearchDocExpr =
    buildFeedDirectMarketSearchDocumentExpr("m");
  const directMarketExactExpr = directMarketSearchParam
    ? `
      lower(regexp_replace(btrim(coalesce(m.title, '')), '\\s+', ' ', 'g')) =
        lower(regexp_replace(btrim(${directMarketSearchParam}::text), '\\s+', ' ', 'g'))
      or exists (
        select 1
        from jsonb_array_elements_text(
          case
            when m.outcomes is not null and btrim(m.outcomes) <> '' then m.outcomes::jsonb
            else '[]'::jsonb
          end
        ) as outcome(label)
        where lower(regexp_replace(btrim(outcome.label), '\\s+', ' ', 'g')) =
          lower(regexp_replace(btrim(${directMarketSearchParam}::text), '\\s+', ' ', 'g'))
      )
    `
    : "false";
  const directMarketRankExpr =
    directMarketSearchPlan.rankMode === "ranked"
      ? `ts_rank_cd((${directMarketSearchDocExpr}), SEARCH_QUERY_PLACEHOLDER) * 2`
      : "coalesce(m.volume_total, m.open_interest, m.liquidity, 0)";
  const buildDirectMarketMatchesSql = (
    queryExpr: "sq.query" | "sq.prefix_query",
    matchKind: "strict" | "relaxed" = "strict",
  ) => `
        select
          m.id as market_id,
          m.event_id,
          (${directMarketExactExpr}) as exact_match,
          ${matchKind === "strict" ? "true" : "false"} as strict_match,
          ${matchKind === "relaxed" ? "true" : "false"} as relaxed_match,
          ${directMarketRankExpr.replace("SEARCH_QUERY_PLACEHOLDER", queryExpr)} as rank
        from unified_markets m
        left join polymarket_markets pm_filter
          on pm_filter.id = m.venue_market_id and m.venue = 'polymarket'
        cross join search_query sq
        where ${queryExpr === "sq.query" ? "querytree(sq.query) <> ''" : "sq.prefix_query is not null and querytree(sq.prefix_query) <> ''"}
          and ${marketWhere.join(" and ")}
          and (${directMarketSearchDocExpr}) @@ ${queryExpr}
      `;
  const directMarketRelaxedMatchesSql = directMarketRelaxedParam
    ? `
        select
          m.id as market_id,
          m.event_id,
          false as exact_match,
          false as strict_match,
          true as relaxed_match,
          coalesce(m.volume_total, m.open_interest, m.liquidity, 0) as rank
        from unified_markets m
        left join polymarket_markets pm_filter
          on pm_filter.id = m.venue_market_id and m.venue = 'polymarket'
        where ${marketWhere.join(" and ")}
          and (${directMarketSearchDocExpr}) @@ to_tsquery('english', ${directMarketRelaxedParam}::text)
      `
    : null;
  const directMarketSearchCtes =
    directMarketSearchPlan.hasSearch &&
    directMarketSearchParam &&
    directMarketPrefixParam
      ? [
          buildFeedSearchQueryCte(
            directMarketSearchParam,
            directMarketPrefixParam,
          ),
          `
      direct_market_matches as materialized (
        select
          market_id,
          event_id,
          bool_or(exact_match) as exact_match,
          bool_or(strict_match) as strict_match,
          bool_or(relaxed_match) as relaxed_match,
          max(rank) as rank
        from (
          ${buildDirectMarketMatchesSql("sq.query")}
          union all
          ${buildDirectMarketMatchesSql("sq.prefix_query")}
          ${
            directMarketRelaxedMatchesSql
              ? `union all
          ${directMarketRelaxedMatchesSql}`
              : ""
          }
        ) matches
        group by market_id, event_id
      )
    `,
          `
      events_with_direct_market_matches as materialized (
        select distinct event_id
        from direct_market_matches
      )
    `,
          `
      events_with_exact_direct_market_matches as materialized (
        select distinct event_id
        from direct_market_matches
        where exact_match
      )
    `,
          `
      events_with_strict_direct_market_matches as materialized (
        select distinct event_id
        from direct_market_matches
        where strict_match
      )
    `,
          `
      events_with_relaxed_direct_market_matches as materialized (
        select distinct event_id
        from direct_market_matches
        where relaxed_match
      )
    `,
        ]
      : [];

  const marketOrder = "eo.ord, m.market_rank, m.venue_market_id";

  const volumeRank = `coalesce(${marketVolumeDisplayExpr}, 0)`;
  const liquidityRank = `coalesce(${marketLiquidityDisplayExpr}, 0)`;
  const rankOrder = (volume: string, liquidity: string) =>
    `${volume} desc nulls last, ${liquidity} desc nulls last, m.venue_market_id`;
  const volumeRankOrder = rankOrder(volumeRank, liquidityRank);
  const projectedOrder = rankOrder("m.rank_volume", "m.rank_liquidity");
  const marketRankExpr = `
    row_number() over (
      partition by m.event_id
      order by
        ${
          directMarketSearchPlan.hasSearch
            ? `case when dmm.exact_match then 0 when dmm.strict_match then 1 when dmm.relaxed_match then 2 else 3 end,
        dmm.rank desc nulls last,`
            : ""
        }
        ${volumeRankOrder}
    ) as market_rank
  `;
  const directMarketJoin = directMarketSearchPlan.hasSearch
    ? "left join direct_market_matches dmm on dmm.market_id = m.id"
    : "";
  const directMarketFilter = directMarketSearchPlan.hasSearch
    ? `
      and (
        (
          exists (
            select 1
            from events_with_exact_direct_market_matches edm
            where edm.event_id = m.event_id
          )
          and dmm.exact_match
        )
        or (
          not exists (
            select 1
            from events_with_exact_direct_market_matches edm
            where edm.event_id = m.event_id
          )
          and exists (
            select 1
            from events_with_strict_direct_market_matches edm
            where edm.event_id = m.event_id
          )
          and dmm.strict_match
        )
        or (
          not exists (
            select 1
            from events_with_exact_direct_market_matches edm
            where edm.event_id = m.event_id
          )
          and not exists (
            select 1
            from events_with_strict_direct_market_matches edm
            where edm.event_id = m.event_id
          )
          and exists (
            select 1
            from events_with_relaxed_direct_market_matches edm
            where edm.event_id = m.event_id
          )
          and dmm.relaxed_match
        )
        or not exists (
          select 1
          from events_with_direct_market_matches edm
          where edm.event_id = m.event_id
        )
      )
    `
    : "";
  const rankedMarketWhere = directTokenLookup
    ? marketWhere.map((predicate) =>
        predicate === `m.event_id = ANY(${eventIdsParam}::text[])`
          ? "m.event_id = selected_event.event_id"
          : predicate,
      )
    : marketWhere;
  const marketColumns = `m.id, m.event_id, m.venue, m.venue_market_id, m.title, m.market_type,
      m.duration_minutes, m.status, m.open_time, m.close_time, m.expiration_time,
      m.volume_24h, m.volume_total, m.open_interest, m.liquidity,
      m.best_bid, m.best_ask, m.last_price, m.resolved_outcome, m.resolved_outcome_pct,
      m.outcomes, m.clob_token_ids, m.condition_id, m.slug, m.category,
      m.image, m.icon, m.metadata, m.updated_at, m.created_at`;
  const marketLimitParam = add(perEventMarketLimit);
  // One event per lateral lookup. Order locally first so that a large event
  // stops probing raw venue rows after 100 *orderable* children, not before.
  const orderedProbe =
    directTokenLookup &&
    representativeVolume &&
    !directMarketSearchPlan.hasSearch;
  const rankedMarketSql = orderedProbe
    ? `
    select m.*, pm_filter.accepting_orders as pm_accepting_orders,
      row_number() over (order by ${projectedOrder}) as market_rank
    from (
      select ${marketColumns}, ${volumeRank} as rank_volume, ${liquidityRank} as rank_liquidity
      from unified_markets m
      where m.status='ACTIVE' and ${buildNativeTradableMarketSql("m")}
        and ${rankedMarketWhere.filter((predicate) => predicate !== orderableMarket).join(" and ")}
      order by ${volumeRankOrder}
      offset 0
    ) m
    left join lateral (
      select raw_pm.id,raw_pm.accepting_orders,raw_pm.active,raw_pm.closed,raw_pm.archived
      from polymarket_markets raw_pm
      where raw_pm.id=m.venue_market_id and m.venue='polymarket'
      offset 0
    ) pm_filter on true
    where ${orderableMarket}
    order by ${projectedOrder}
    limit ${marketLimitParam}
  `
    : `
    select
      ${marketColumns},
      pm_filter.accepting_orders as pm_accepting_orders,
      ${marketRankExpr}
    from unified_markets m
    left join polymarket_markets pm_filter
      on pm_filter.id = m.venue_market_id and m.venue = 'polymarket'
    ${directMarketJoin}
    where ${rankedMarketWhere.join(" and ")}
    ${directMarketFilter}
  `;

  const marketBaseSql = directTokenLookup
    ? `
    select selected_market.*,
      metadata_fields."venueExchange" as metadata_venue_exchange,
      metadata_fields."venueAdapter" as metadata_venue_adapter,
      metadata_fields.address as metadata_address,
      metadata_fields."tradeType" as metadata_trade_type,
      canonical_pair.token_yes as resolved_token_yes,
      canonical_pair.token_no as resolved_token_no
    from (select distinct event_id from event_order) selected_event
    cross join lateral (
      select ranked_market.*
      from (${rankedMarketSql}) ranked_market
      where ranked_market.market_rank <= ${marketLimitParam}
    ) selected_market
    cross join lateral (${canonicalMarketTokenPairSql("selected_market")}) canonical_pair
    cross join lateral (
      select ${options?.compactResponseMetadata ? "case when selected_market.venue = 'limitless' then selected_market.metadata || '{}'::jsonb end" : "selected_market.metadata || '{}'::jsonb"} as expanded_metadata
      offset 0
    ) metadata_expand
    cross join lateral jsonb_to_record(
      case
        when jsonb_typeof(metadata_expand.expanded_metadata) = 'object'
          then metadata_expand.expanded_metadata
        else '{}'::jsonb
      end
    ) as metadata_fields("venueExchange" text, "venueAdapter" text, address text, "tradeType" text)
  `
    : `
    select
      m.*,
      ${canonicalMarketTokenIdSql("m", "YES")} as resolved_token_yes,
      ${canonicalMarketTokenIdSql("m", "NO")} as resolved_token_no
    from (${rankedMarketSql}) m
    where m.market_rank <= ${marketLimitParam}
  `;
  const currentYesMidExpr = buildObservedCanonicalProbabilityFromTopSql({
    yesAlias: "yes_top",
    noAlias: "no_top",
  });
  const historicalYesMidExpr = buildObservedCanonicalProbabilityFromTopSql({
    yesAlias: "yes_24h",
    noAlias: "no_24h",
  });
  // FROM joins otherwise read history even when CASE must return NULL for an
  // unavailable current canonical probability. Fence each expression once and
  // make that proven-NULL case skip only the unnecessary historical I/O.
  const gateHistoricalLookup = directTokenLookup && !useCachedChange24h;
  const currentProbability = gateHistoricalLookup
    ? "feed_current_probability.probability"
    : currentYesMidExpr;
  const historicalProbability = gateHistoricalLookup
    ? "feed_historical_probability.probability"
    : historicalYesMidExpr;
  const change24hExpr = `
    case
      when ${currentProbability} is null
        or ${historicalProbability} is null
        or ${historicalProbability} = 0
        then null
      else
        (${currentProbability} - ${historicalProbability})
        / ${historicalProbability}
    end
  `;

  const eventOrderSql = `
    select
      event_id,
      ord
    from unnest(${eventIdsParam}::text[]) with ordinality as t(event_id, ord)
  `;
  const bookSnapshot = buildFeedBookSnapshotCtes({
    nowParam,
    include24h: !useCachedChange24h,
    directTokenLookup,
  });
  const historyJoins = gateHistoricalLookup
    ? `
    left join lateral (select ${currentYesMidExpr} as probability offset 0) feed_current_probability on true
    ${["yes", "no"]
      .map(
        (side) => `left join lateral (
      select avg_mid_24h as best_bid, avg_mid_24h as best_ask
      from unified_token_change_24h
      where token_id = m.resolved_token_${side}
        and avg_mid_24h is not null
        and feed_current_probability.probability is not null
      offset 0
    ) ${side}_24h on true`,
      )
      .join("\n")}
    left join lateral (select ${historicalYesMidExpr} as probability offset 0) feed_historical_probability on true
  `
    : `${bookSnapshot.yes24hJoin}\n${bookSnapshot.no24hJoin}`;
  const limitlessAmmFallbackAllowedExpr = buildLimitlessAmmFallbackAllowedExpr(
    nowParam,
    "yes_top",
    "no_top",
    directTokenLookup ? "m.metadata_trade_type" : undefined,
  );
  const marketBestBidExpr = `case when ${limitlessAmmFallbackAllowedExpr} then m.best_bid else null end`;
  const marketBestAskExpr = `case when ${limitlessAmmFallbackAllowedExpr} then m.best_ask else null end`;
  const marketLastPriceExpr = `case when ${limitlessAmmFallbackAllowedExpr} then m.last_price else null end`;
  const change24hCacheJoin = useCachedChange24h
    ? `
      left join unified_market_change_24h cached_change
        on cached_change.market_id = m.id
       and cached_change.calculation_version = 2
    `
    : "";
  const marketVenueExchangeExpr = directTokenLookup
    ? "m.metadata_venue_exchange"
    : "m.metadata->>'venueExchange'";
  const marketVenueAdapterExpr = directTokenLookup
    ? "m.metadata_venue_adapter"
    : "m.metadata->>'venueAdapter'";
  const marketAddressExpr = directTokenLookup
    ? "m.metadata_address"
    : "m.metadata->>'address'";
  const marketTradeTypeExpr = directTokenLookup
    ? "m.metadata_trade_type"
    : "m.metadata->>'tradeType'";
  const eventVenueExchangeExpr = directTokenLookup
    ? "e.event_venue_exchange"
    : "e.metadata->>'venueExchange'";
  const eventVenueAdapterExpr = directTokenLookup
    ? "e.event_venue_adapter"
    : "e.metadata->>'venueAdapter'";
  const withParts: string[] = [];
  if (directMarketSearchCtes.length) withParts.push(...directMarketSearchCtes);
  withParts.push(`event_order as (${eventOrderSql})`);
  if (directTokenLookup) {
    // A generic plan can underestimate market fanout and otherwise fetch the
    // same event heap row once per child. Read each selected event only once.
    withParts.push(`event_base as materialized (
      select e.id, e.title, e.duration_minutes, e.category, e.start_date, e.end_date,
        e.liquidity, e.open_interest, e.volume_total, e.volume_24h,
        e.slug, e.image, e.icon,
        e.metadata->>'venueExchange' as event_venue_exchange,
        e.metadata->>'venueAdapter' as event_venue_adapter
      from (select distinct event_id from event_order) selected_event
      join unified_events e on e.id = selected_event.event_id
    )`);
  }
  // Resolve canonical token IDs once per selected market. Direct price joins
  // otherwise inline this CTE and repeat the correlated mapping lookups.
  // The fenced JSON concatenation detoasts metadata once, then extracts only
  // four scalars before materialization; never store the expanded JSON blob.
  // Preserve the original metadata payload and ->> NULLs for non-object JSON.
  withParts.push(`market_base as materialized (${marketBaseSql})`);
  withParts.push(...bookSnapshot.ctes);
  const withClause = `with ${withParts.join(",\n")}`;
  // An imported MVCC snapshot does not inherit the exporter's now(). Keep
  // microseconds by passing the server timestamp as text, not a JS Date.
  const metricAsOf =
    representativeVolume && options?.representativeAsOf
      ? `${add(options.representativeAsOf)}::timestamptz`
      : "now()";
  const marketSql = `
    ${withClause}
    select
      e.id as event_id,
      e.title as event_title,
      e.duration_minutes as event_duration_minutes,
      e.category,
      e.start_date,
      e.end_date,
      (${safeEventLiquidityExpr}) as event_liquidity,
      (${eventLiquidityWindowExpr}) as event_liquidity_display,
      e.volume_total as event_volume,
      e.volume_24h as event_volume_24h,
      (${eventVolumeWindowExpr}) as event_volume_display,
      e.open_interest as event_open_interest,
      e.slug as event_slug,
      e.image as event_image,
      e.icon as event_icon,
      m.id as market_uuid,
      m.venue,
      m.venue_market_id,
      m.title as market_title,
      m.market_type as market_type,
      m.duration_minutes as market_duration_minutes,
      m.status as market_status,
      m.pm_accepting_orders,
      m.open_time as market_open_time,
      m.close_time as market_close_time,
      m.expiration_time as market_expiration_time,
      m.volume_24h,
      m.volume_total,
      (${marketVolumeDisplayExpr}) as volume_display,
      m.open_interest,
      m.liquidity,
      (${marketLiquidityDisplayExpr}) as liquidity_display,
      ${marketBestBidExpr} as best_bid,
      ${marketBestAskExpr} as best_ask,
      yes_top.best_bid as best_bid_yes,
      yes_top.best_ask as best_ask_yes,
      yes_top.ts as top_ts_yes,
      no_top.best_bid as best_bid_no,
      no_top.best_ask as best_ask_no,
      no_top.ts as top_ts_no,
      ${marketLastPriceExpr} as last_price,
      m.resolved_outcome,
      m.resolved_outcome_pct,
      ${useCachedChange24h ? "cached_change.change_24h" : `(${change24hExpr})`} as change_24h,
      m.outcomes,
      m.resolved_token_yes as token_yes,
      m.resolved_token_no as token_no,
      m.clob_token_ids,
      m.condition_id,
      m.slug as market_slug,
      m.category as market_category,
      m.image as market_image,
      m.icon as market_icon,
      ${options?.compactResponseMetadata && directTokenLookup ? "case when lower(m.venue) = 'kalshi' then m.metadata end" : "m.metadata"} as market_metadata,
      coalesce(${marketVenueExchangeExpr}, ${eventVenueExchangeExpr}) as venue_exchange,
      coalesce(${marketVenueAdapterExpr}, ${eventVenueAdapterExpr}) as venue_adapter,
      ${marketAddressExpr} as market_address,
      ${marketTradeTypeExpr} as trade_type,
      m.updated_at as last_update,
      m.created_at as market_created_at
      ${representativeVolume ? ", representative_trade.volume_24h as representative_volume_24h" : ""}
    from event_order eo
    join ${directTokenLookup ? "event_base" : "unified_events"} e on e.id = eo.event_id
    join market_base m on m.event_id = e.id
    ${bookSnapshot.yesTopJoin}
    ${bookSnapshot.noTopJoin}
    ${historyJoins}
    ${change24hCacheJoin}
    ${
      representativeVolume
        ? `left join lateral (
      select metric.volume_24h from unified_market_trade_24h metric
      where metric.market_id=m.id and metric.updated_at between ${metricAsOf}-interval '1 hour' and ${metricAsOf}
      and metric.volume_24h>0 offset 0
    ) representative_trade on true`
        : ""
    }
    ${marketOrder ? `order by ${marketOrder}` : ""}
  `;

  return await queryRowsWithLocalSettings<FeedMarketRow>(
    pool,
    marketSql,
    params,
    {
      workMem: FEED_HEAVY_QUERY_WORK_MEM,
      statementTimeoutMs:
        options?.statementTimeoutMs ?? feedFilterStatementTimeoutMs(),
      jitOff: true,
      transactionClient: options?.transactionClient,
    },
  );
}

// At most one spare reader per API pool, only for the two standard trending
// batches. Under pressure keep the serial path and never queue a second lease.
const hydratingWithPeer = new WeakSet<Pool>();

/** Bound event fanout, not returned data. One snapshot/as-of and one overall
 * SQL budget retain the original rows, order, per-event cap and freshness.
 * Small/default and duplicate-ID callers retain their single-query behavior. */
export async function fetchFeedMarketsBatched(
  pool: Pool,
  inputs: FeedInputs,
  eventIds: string[],
  options?: { useCachedChange24h?: boolean; compactResponseMetadata?: boolean },
): Promise<FeedMarketRow[]> {
  // The standard trending event page pays planning overhead for each batch.
  // Keep the existing size for search, probability and other hydration paths.
  const batchSize =
    inputs.view === "events" &&
    inputs.sort === "trending_v2" &&
    options?.compactResponseMetadata &&
    !inputs.q &&
    !inputs.filter &&
    !inputs.eventScope &&
    !inputs.category &&
    !inputs.categories?.length &&
    !inputs.marketIds?.length &&
    !inputs.durationMinutes?.length &&
    !inputs.endWithin &&
    !inputs.ageSince &&
    inputs.minLiquidity === 0 &&
    inputs.minVol <= 1e-9 &&
    inputs.minProb == null &&
    inputs.maxProb == null &&
    inputs.maxSpread == null
      ? 50
      : 20;
  if (
    eventIds.length <= batchSize ||
    new Set(eventIds).size !== eventIds.length
  )
    return fetchFeedMarkets(pool, inputs, eventIds, options);
  const client = await pool.connect();
  const deadline = performance.now() + feedFilterStatementTimeoutMs();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const readPage = async (
      reader: PoolClient,
      index: number,
      representativeAsOf?: string,
    ) => {
      const remaining = Math.floor(deadline - performance.now());
      if (remaining <= 0)
        throw Object.assign(new Error("Feed hydration budget exhausted"), {
          code: "57014",
        });
      const start = index * batchSize;
      return fetchFeedMarkets(
        pool,
        inputs,
        eventIds.slice(start, start + batchSize),
        {
          ...options,
          transactionClient: reader,
          representativeAsOf,
          statementTimeoutMs: remaining,
        },
      );
    };
    const pages = Math.ceil(eventIds.length / batchSize);
    let rows: FeedMarketRow[][];
    if (
      batchSize === 50 &&
      pages === 2 &&
      pool.idleCount >= 2 &&
      pool.waitingCount === 0 &&
      !hydratingWithPeer.has(pool)
    ) {
      hydratingWithPeer.add(pool);
      try {
        rows = await tx(pool, async (peer) => {
          await peer.query(
            "set transaction isolation level repeatable read, read only",
          );
          const { snapshot_id: snapshot, metric_as_of: asOf } = (
            await client.query(
              "select pg_export_snapshot() as snapshot_id, now()::text as metric_as_of",
            )
          ).rows[0];
          if (!/^[0-9a-f]{8}-[0-9a-f]{8}-[0-9]+$/i.test(snapshot) || !asOf)
            throw Error("Invalid feed snapshot");
          await peer.query(`set transaction snapshot '${snapshot}'`);
          // Wait for both readers even on error before rolling back their snapshot.
          return boundedPages(pages, 2, (index) =>
            readPage(index === 0 ? client : peer, index, asOf),
          );
        });
      } finally {
        hydratingWithPeer.delete(pool);
      }
    } else {
      rows = await boundedPages(pages, 1, (index) => readPage(client, index));
    }
    await client.query("COMMIT");
    return rows.flat();
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

type FeedMarketIdPageRow = {
  ids: string[];
};

type FeedProjectedMarketCandidateStateRow = FeedMarketIdPageRow & {
  pm_prefix_count: number;
  pm_remainder_below_page?: boolean;
  live_prefix_count?: number;
  live_remainder_below_page?: boolean;
};

type FeedTrendingV2CandidateStateRow = {
  ids: string[];
  limitless_remainder_below_page: boolean | null;
  non_limitless_prefix_count: number;
  non_limitless_remainder_below_page: boolean | null;
  non_limitless_valid_count: number;
  limitless_candidate_count: number;
  limitless_valid_count: number;
};

type FeedTrendingV2ScoreRow = {
  id: string;
  venue_market_id: string;
  trend_score: string | number;
};

async function fetchFeedPreselectedMarketIdsFast(
  pool: Pool,
  inputs: FeedInputs,
): Promise<string[] | null> {
  if (!inputs.marketIds?.length || buildFeedSearchPlan(inputs.q).hasSearch) {
    return null;
  }

  const { params, add } = createParamBuilder();
  const expressions = buildFeedSqlExpressions();
  const { marketVolumeDisplayExpr, marketLiquidityDisplayExpr } = expressions;
  const nowParam = add(inputs.nowParam);
  const nowCloseParam = add(inputs.nowParam);
  const marketContext = buildFeedMarketViewContext({
    add,
    inputs,
    nowParam,
    nowCloseParam,
    expressions,
    venueFilterTarget: "market",
  });
  const sortDir = inputs.sortDir === "asc" ? "asc" : "desc";
  const limitParam = add(inputs.limit);
  const offsetParam = add(inputs.offset);
  const withParts = [marketContext.orderableMarketCandidatesCte];
  if (marketContext.scopedOrderableMarketCandidatesCte) {
    withParts.push(marketContext.scopedOrderableMarketCandidatesCte);
  }

  let marketOrder: string;
  let metricJoin = "";
  if (inputs.sort === "totalvol") {
    marketOrder = `${marketVolumeDisplayExpr} ${sortDir} nulls last, m.venue_market_id`;
  } else if (inputs.sort === "liquidity") {
    marketOrder = `${marketLiquidityDisplayExpr} ${sortDir} nulls last, m.venue_market_id`;
  } else if (inputs.sort === "openinterest") {
    marketOrder = `m.open_interest ${sortDir} nulls last, m.venue_market_id`;
  } else if (inputs.sort === "change24h") {
    metricJoin = `
      left join unified_market_change_24h cached_change
        on cached_change.market_id = m.id
       and cached_change.calculation_version = 2
    `;
    marketOrder = `cached_change.change_24h ${sortDir} nulls last,
      case when cached_change.change_24h is null then e.start_date end desc nulls last,
      case when cached_change.change_24h is null then e.id end, m.id`;
  } else if (inputs.sort === "time") {
    marketOrder = `${buildFutureMarketEndSortSql(nowParam)} ${sortDir} nulls last, m.venue_market_id`;
  } else if (inputs.filter === "newest") {
    marketOrder = "e.start_date desc nulls last, m.venue_market_id";
  } else if (inputs.filter === "endingsoon") {
    marketOrder = `${buildFutureEventEndSortSql("e", nowParam)} asc nulls last, m.venue_market_id`;
  } else if (inputs.sort === "trending_v2") {
    metricJoin = `
      left join unified_market_trade_24h trade_24h
        on trade_24h.market_id = m.id
    `;
    const limitlessTrendExpr = `(coalesce(${marketLiquidityDisplayExpr}, 0) + 0.5 * coalesce(${marketVolumeDisplayExpr}, 0))`;
    marketOrder = `
      case
        when m.venue = 'limitless' then ${limitlessTrendExpr}
        else coalesce(trade_24h.volume_24h, 0)
      end ${sortDir} nulls last, m.venue_market_id
    `;
  } else {
    marketOrder = `
      (coalesce(${marketVolumeDisplayExpr}, 0) * 0.4 +
       coalesce(${marketLiquidityDisplayExpr}, 0) * 0.3 +
       case when e.start_date >= ${add(inputs.sevenDaysAgo)}::timestamptz then 1000 else 0 end * 0.2 +
       case when e.end_date > ${nowParam}::timestamptz and e.end_date <= ${add(inputs.sevenDaysFromNow)}::timestamptz then 500 else 0 end * 0.1
      ) ${sortDir} nulls last, m.venue_market_id
    `;
  }

  const rows = await queryRowsWithLocalSettings<{ id: string }>(
    pool,
    `
      with ${withParts.join(",\n")}
      select m.id
      from ${marketContext.orderableMarketCandidateSource} candidate_market
      join unified_markets m on m.id = candidate_market.market_id
      join unified_events e on e.id = candidate_market.event_id
      ${metricJoin}
      where ${marketContext.where.join(" and ")}
      order by ${marketOrder}
      limit ${limitParam} offset ${offsetParam}
    `,
    params,
    {
      workMem: FEED_HEAVY_QUERY_WORK_MEM,
      statementTimeoutMs: feedFilterStatementTimeoutMs(),
      jitOff: true,
    },
  );
  return rows.map((row) => row.id);
}

/** Missing metrics follow numeric rows, newest event first, then event/market ID.
 * Bound the event prefix BEFORE market hydration; expand until the page is exact.
 */
async function fetchFeedMissingChange24hMarketIds(
  pool: Pool,
  inputs: FeedInputs,
): Promise<string[]> {
  let batchSize = 32;
  const deadline = performance.now() + feedFilterStatementTimeoutMs();
  while (true) {
    const remainingMs = Math.floor(deadline - performance.now());
    if (remainingMs <= 0) {
      // Never report a scan-budget limit as an empty/exhausted result.
      throw Object.assign(new Error("Feed missing-metric scan timed out"), {
        code: "57014",
      });
    }
    const { params, add } = createParamBuilder();
    const nowParam = add(inputs.nowParam);
    const eventWhere = buildFeedEventWhere({
      add,
      inputs: { ...inputs, venues: undefined },
      nowParam,
      hasSearch: false,
      includeOrderableExists: false,
      includeDurationExists: false,
    });
    const batchParam = add(batchSize);
    const limitParam = add(inputs.limit);
    const offsetParam = add(inputs.offset);
    const context = buildFeedMarketViewContext({
      add,
      inputs,
      nowParam,
      nowCloseParam: nowParam,
      expressions: buildFeedSqlExpressions(),
      venueFilterTarget: "market",
      candidateMarketIdsCte: "missing_metric_scan_candidates",
    });
    const ctes = [context.orderableMarketCandidatesCte];
    if (context.scopedOrderableMarketCandidatesCte)
      ctes.push(context.scopedOrderableMarketCandidatesCte);
    const rows = await queryRowsWithLocalSettings<{
      ids: string[];
      scanned_count: number;
    }>(
      pool,
      `
      with missing_metric_dated_events as materialized (
        select e.id, e.start_date from unified_events e
        where ${eventWhere.join(" and ")} and e.start_date is not null
        order by e.start_date desc nulls last, e.id limit ${batchParam}
      ), missing_metric_event_prefix as materialized (
        select id, start_date from (
          select id, start_date from missing_metric_dated_events
          union all
          (select e.id, e.start_date from unified_events e
           where (select count(*) from missing_metric_dated_events) < ${batchParam}
             and ${eventWhere.join(" and ")} and e.start_date is null
           order by e.id limit ${batchParam})
        ) event_prefix
        order by start_date desc nulls last, id limit ${batchParam}
      ), missing_metric_scan_candidates as materialized (
        select m.id as market_id
        from missing_metric_event_prefix e
        join unified_markets m on m.event_id = e.id
        left join unified_market_change_24h cached_change
          on cached_change.market_id = m.id and cached_change.calculation_version = 2
        where m.status = 'ACTIVE' and ${nowParam}::timestamptz is not null
          and cached_change.change_24h is null
      ), ${ctes.join(",\n")}
      select coalesce((
        select array_agg(page.id order by page.start_date desc nulls last, page.event_id, page.id)
        from (
          select m.id, e.id as event_id, e.start_date
          from ${context.orderableMarketCandidateSource} candidate_market
          join unified_markets m on m.id = candidate_market.market_id
          join unified_events e on e.id = candidate_market.event_id
          where ${context.where.join(" and ")}
          order by e.start_date desc nulls last, e.id, m.id
          limit ${limitParam} offset ${offsetParam}
        ) page
      ), '{}'::text[]) as ids,
      (select count(*)::int from missing_metric_event_prefix) as scanned_count
    `,
      params,
      {
        workMem: FEED_HEAVY_QUERY_WORK_MEM,
        statementTimeoutMs: remainingMs,
        jitOff: true,
      },
    );
    const state = rows[0];
    const ids = state?.ids ?? [];
    if (
      ids.length >= inputs.limit ||
      Number(state?.scanned_count ?? 0) < batchSize
    )
      return ids;
    batchSize *= 4;
  }
}

async function fetchFeedChange24hMarketIdsFast(
  pool: Pool,
  inputs: FeedInputs,
): Promise<string[] | null> {
  if (
    inputs.sort !== "change24h" ||
    inputs.marketIds?.length ||
    buildFeedSearchPlan(inputs.q).hasSearch
  ) {
    return null;
  }

  const hasSelectiveLifecycleFilter = Boolean(
    inputs.endWithin ||
    inputs.ageSince ||
    inputs.filter === "newest" ||
    inputs.filter === "endingsoon",
  );
  if (hasSelectiveLifecycleFilter) {
    const { params, add } = createParamBuilder();
    const expressions = buildFeedSqlExpressions(
      "candidate_market",
      "candidate_event",
    );
    const nowParam = add(inputs.nowParam);
    const nowCloseParam = add(inputs.nowParam);
    const candidateWhere = buildFeedMarketCandidateExtraSql({
      add,
      inputs,
      nowParam,
      venueTarget: "market",
      eventAlias: "candidate_event",
      marketAlias: "candidate_market",
      renderableMarketExpr: buildRenderableMarketSql({
        alias: "candidate_market",
      }),
      supportedLimitlessMarketExpr: "true",
    });
    if (inputs.minLiquidity > 0) {
      candidateWhere.push(
        `${expressions.marketLiquidityDisplayExpr} >= ${add(inputs.minLiquidity)}`,
      );
    }
    if (inputs.minVol > 1e-9) {
      candidateWhere.push(
        `${expressions.marketVolumeDisplayExpr} >= ${add(inputs.minVol)}`,
      );
    }
    if (inputs.maxSpread != null) {
      candidateWhere.push(
        `candidate_market.best_bid is not null and candidate_market.best_ask is not null and (candidate_market.best_ask - candidate_market.best_bid) <= ${add(inputs.maxSpread)}`,
      );
    }
    const limitParam = add(inputs.limit);
    const offsetParam = add(inputs.offset);
    const sortDir = inputs.sortDir === "asc" ? "asc" : "desc";
    const baseQualificationSql = `
      candidate_event.status = 'ACTIVE'
      and candidate_market.status = 'ACTIVE'
      and ${candidateWhere.join(" and ")}
    `;
    const useCacheDrivenLifecycle =
      Boolean(inputs.ageSince || inputs.filter === "newest") &&
      !inputs.endWithin &&
      inputs.filter !== "endingsoon";
    const lifecycleFilteredCandidatesCte = useCacheDrivenLifecycle
      ? `
          select cached_candidate.market_id, cached_candidate.change_24h
          from lifecycle_change_candidates cached_candidate
          join lateral (
            select candidate_market.id
            from unified_markets candidate_market
            join unified_events candidate_event
              on candidate_event.id = candidate_market.event_id
            where candidate_market.id = cached_candidate.market_id
              and ${baseQualificationSql}
            offset 0
          ) qualified_market on true
      `
      : `
        select cached_candidate.market_id, cached_candidate.change_24h
        from unified_events candidate_event
        join unified_markets candidate_market
          on candidate_market.event_id = candidate_event.id
        join lifecycle_change_candidates cached_candidate
          on cached_candidate.market_id = candidate_market.id
        where ${baseQualificationSql}
      `;
    const strictAvailabilitySql = buildStrictIndexedMarketSql({
      marketAlias: "strict_market",
      eventAlias: "strict_event",
      nowParam,
      nowCloseParam,
    });
    const graceCandidateSql = buildPolymarketGraceCandidateSql({
      marketAlias: "grace_market",
      eventAlias: "grace_event",
      nowParam,
    });
    const candidateRows = await queryRowsWithLocalSettings<{
      ids: string[];
      valid_count: number;
    }>(
      pool,
      `
        with lifecycle_change_candidates as materialized (
          select cached_change.market_id, cached_change.change_24h
          from unified_market_change_24h cached_change
          where cached_change.calculation_version = 2
            and cached_change.change_24h is not null
        ),
        lifecycle_filtered_candidates as materialized (
          ${lifecycleFilteredCandidatesCte}
        ),
        lifecycle_strict_candidates as materialized (
          select filtered_candidate.market_id, filtered_candidate.change_24h
          from lifecycle_filtered_candidates filtered_candidate
          join unified_markets strict_market
            on strict_market.id = filtered_candidate.market_id
          join unified_events strict_event
            on strict_event.id = strict_market.event_id
          where ${strictAvailabilitySql}
        ),
        lifecycle_grace_candidates as materialized (
          select
            filtered_candidate.market_id,
            filtered_candidate.change_24h,
            grace_market.venue_market_id
          from lifecycle_filtered_candidates filtered_candidate
          join unified_markets grace_market
            on grace_market.id = filtered_candidate.market_id
          join unified_events grace_event
            on grace_event.id = grace_market.event_id
          where ${graceCandidateSql}
        ),
        lifecycle_orderable_candidates as materialized (
          select strict_candidate.market_id, strict_candidate.change_24h
          from lifecycle_strict_candidates strict_candidate
          union all
          select grace_candidate.market_id, grace_candidate.change_24h
          from lifecycle_grace_candidates grace_candidate
          join polymarket_markets grace_pm
            on grace_pm.id = grace_candidate.venue_market_id
          where grace_pm.accepting_orders = true
            and coalesce(grace_pm.active, true) = true
            and coalesce(grace_pm.closed, false) = false
            and coalesce(grace_pm.archived, false) = false
        )
        select coalesce((
          select array_agg(page.market_id order by page.change_24h ${sortDir}, page.market_id)
          from (
            select market_id, change_24h from lifecycle_orderable_candidates
            order by change_24h ${sortDir}, market_id
            limit ${limitParam} offset ${offsetParam}
          ) page
        ), '{}'::text[]) as ids,
        (select count(*)::int from lifecycle_orderable_candidates) as valid_count
      `,
      params,
      {
        workMem: FEED_HEAVY_QUERY_WORK_MEM,
        statementTimeoutMs: feedFilterStatementTimeoutMs(),
        jitOff: true,
      },
    );
    const state = candidateRows[0];
    const ids = state?.ids ?? [];
    if (ids.length >= inputs.limit) return ids;
    return [
      ...ids,
      ...(await fetchFeedMissingChange24hMarketIds(pool, {
        ...inputs,
        limit: inputs.limit - ids.length,
        offset: Math.max(0, inputs.offset - Number(state?.valid_count ?? 0)),
      })),
    ];
  }

  const sortDir = inputs.sortDir === "asc" ? "asc" : "desc";
  const pageTarget = inputs.limit + inputs.offset;

  for (const candidateLimit of FEED_CHANGE24H_V2_CANDIDATE_LIMITS) {
    if (candidateLimit < pageTarget) continue;

    const { params, add } = createParamBuilder();
    const expressions = buildFeedSqlExpressions();
    const nowParam = add(inputs.nowParam);
    const nowCloseParam = add(inputs.nowParam);
    const candidateCteName = "change24h_v2_ranked_market_candidates";
    let marketCandidateCtes: string;
    let marketCandidateFrom: string;
    let marketCandidateWhere: string[];
    if (inputs.eventScope) {
      const scopeMarketExtraSql = buildFeedMarketCandidateExtraSql({
        add,
        inputs,
        nowParam,
        venueTarget: "market",
        eventAlias: "scope_event",
        marketAlias: "scope_market",
        renderableMarketExpr: buildRenderableMarketSql({
          alias: "scope_market",
        }),
        supportedLimitlessMarketExpr: "true",
      });
      const candidateMarketExtraSql = buildFeedMarketCandidateExtraSql({
        add,
        inputs,
        nowParam,
        venueTarget: "market",
        renderableMarketExpr: expressions.renderableMarketExpr,
        supportedLimitlessMarketExpr: expressions.supportedLimitlessMarketExpr,
      });
      const postCandidateWhere = buildFeedMarketPostCandidateWhere({
        add,
        inputs,
        expressions,
      });
      marketCandidateCtes = `
        change24h_v2_candidate_events as materialized (
          select distinct candidate_market.event_id as id
          from ${candidateCteName} ranked_cache
          join unified_markets candidate_market
            on candidate_market.id = ranked_cache.market_id
        ),
        change24h_v2_candidate_event_scope as materialized (
          select
            candidate_event.id,
            (
              select count(*)::int
              from (
                select scope_market.id
                from unified_markets scope_market
                join unified_events scope_event
                  on scope_event.id = scope_market.event_id
                left join polymarket_markets scope_pm
                  on scope_pm.id = scope_market.venue_market_id
                 and scope_market.venue = 'polymarket'
                where scope_market.event_id = candidate_event.id
                  and ${buildBroadOrderableMarketSql({
                    marketAlias: "scope_market",
                    eventAlias: "scope_event",
                    nowParam,
                    nowCloseParam,
                    pmAlias: "scope_pm",
                  })}
                  and ${scopeMarketExtraSql.join(" and ")}
                limit 2
              ) qualified_scope_market
            ) as market_count
          from change24h_v2_candidate_events candidate_event
        ),
        change24h_v2_valid_candidate_events as materialized (
          select candidate_event_scope.id
          from change24h_v2_candidate_event_scope candidate_event_scope
          where candidate_event_scope.market_count ${inputs.eventScope === "grouped" ? "> 1" : "= 1"}
        )
      `;
      marketCandidateFrom = `
        ${candidateCteName} ranked_cache
        join unified_markets m on m.id = ranked_cache.market_id
        join unified_events e on e.id = m.event_id
        join change24h_v2_valid_candidate_events valid_candidate_event
          on valid_candidate_event.id = m.event_id
        left join polymarket_markets candidate_pm
          on candidate_pm.id = m.venue_market_id
         and m.venue = 'polymarket'
      `;
      marketCandidateWhere = [
        buildBroadOrderableMarketSql({
          marketAlias: "m",
          eventAlias: "e",
          nowParam,
          nowCloseParam,
          pmAlias: "candidate_pm",
        }),
        ...candidateMarketExtraSql,
        ...postCandidateWhere,
      ];
    } else {
      const marketContext = buildFeedMarketViewContext({
        add,
        candidateMarketIdsCte: candidateCteName,
        inputs,
        nowParam,
        nowCloseParam,
        expressions,
        venueFilterTarget: "market",
      });
      marketCandidateCtes = marketContext.orderableMarketCandidatesCte;
      marketCandidateFrom = `
        ${marketContext.orderableMarketCandidateSource} candidate_market
        join unified_markets m on m.id = candidate_market.market_id
        join unified_events e on e.id = candidate_market.event_id
        join ${candidateCteName} ranked_cache
          on ranked_cache.market_id = m.id
      `;
      marketCandidateWhere = marketContext.where;
    }
    const limitParam = add(inputs.limit);
    const offsetParam = add(inputs.offset);
    const candidateLimitParam = add(candidateLimit);
    const rows = await queryRowsWithLocalSettings<{
      ids: string[];
      candidate_count: number;
      valid_count: number;
    }>(
      pool,
      `
        with ${candidateCteName} as materialized (
          select cache.market_id, cache.change_24h
          from unified_market_change_24h cache
          where cache.calculation_version = 2
            and cache.change_24h is not null
          order by cache.change_24h ${sortDir}, cache.market_id
          limit ${candidateLimitParam}
        ),
        ${marketCandidateCtes},
        ranked_market_page as materialized (
          select m.id, ranked_cache.change_24h
          from ${marketCandidateFrom}
          where ${marketCandidateWhere.join(" and ")}
          order by ranked_cache.change_24h ${sortDir}, ranked_cache.market_id
          limit ${limitParam} offset ${offsetParam}
        )
        select coalesce((
          select array_agg(page.id order by page.change_24h ${sortDir}, page.id)
          from ranked_market_page page
        ), '{}'::text[]) as ids,
        (select count(*)::int from ${candidateCteName}) as candidate_count,
        case when (select count(*) from ${candidateCteName}) < ${candidateLimitParam}
               and (select count(*) from ranked_market_page) < ${limitParam}
          then (select count(*)::int from ${marketCandidateFrom} where ${marketCandidateWhere.join(" and ")})
          else 0 end as valid_count
      `,
      params,
      {
        workMem: FEED_HEAVY_QUERY_WORK_MEM,
        statementTimeoutMs: feedFilterStatementTimeoutMs(),
        jitOff: true,
      },
    );

    const state = rows[0];
    const ids = state?.ids ?? [];
    if (ids.length >= inputs.limit) return ids;
    if (Number(state?.candidate_count ?? 0) < candidateLimit) {
      // Numeric rows always precede the missing-metric tail, in either direction.
      const missingIds = await fetchFeedMissingChange24hMarketIds(pool, {
        ...inputs,
        limit: inputs.limit - ids.length,
        offset: Math.max(0, inputs.offset - Number(state?.valid_count ?? 0)),
      });
      return [...ids, ...missingIds];
    }
  }

  return null;
}

function hasFeedMarketCategoryFilter(
  inputs: Pick<FeedInputs, "category" | "categories">,
): boolean {
  return Boolean(inputs.category || inputs.categories?.length);
}

async function fetchCategoryFeedMarketCandidateIds(
  pool: Pool,
  inputs: FeedInputs,
): Promise<string[] | null> {
  const normalizedCategories = inputs.categories?.length
    ? inputs.categories.map((category) => category.toLowerCase())
    : inputs.category
      ? [inputs.category.toLowerCase()]
      : [];
  if (normalizedCategories.length === 0) return null;

  const { params, add } = createParamBuilder();
  const categoriesParam = add(normalizedCategories);
  const nowParam = add(inputs.nowParam);
  const eventLimitParam = add(FEED_MARKET_CATEGORY_EXACT_MAX_EVENTS + 1);

  try {
    const eventRows = await queryRowsWithLocalSettings<{ id: string }>(
      pool,
      `
        select candidate_event.id
        from unified_events candidate_event
        where candidate_event.status = 'ACTIVE'
          and candidate_event.category is not null
          and lower(candidate_event.category) = ANY(${categoriesParam}::text[])
          and (
            candidate_event.end_date is null
            or candidate_event.end_date > (
              ${nowParam}::timestamptz
              - ${POLYMARKET_ACCEPTING_ORDERS_GRACE_INTERVAL_SQL}
            )
          )
        limit ${eventLimitParam}
      `,
      params,
      {
        statementTimeoutMs: Math.min(
          FEED_MARKET_CATEGORY_EXACT_TIMEOUT_MS,
          feedFilterStatementTimeoutMs(),
        ),
        jitOff: true,
      },
    );
    if (eventRows.length > FEED_MARKET_CATEGORY_EXACT_MAX_EVENTS) return null;
    if (eventRows.length === 0) return [];

    const marketParams: PgParams = [eventRows.map((row) => row.id)];
    const venueSql = inputs.venues
      ? inputs.venues.length
        ? `and candidate_market.venue = ANY($2::text[])`
        : "and false"
      : "";
    if (inputs.venues?.length) marketParams.push(inputs.venues);
    marketParams.push(FEED_MARKET_CATEGORY_EXACT_MAX_CANDIDATES + 1);
    const candidateLimitParam = `$${marketParams.length}`;
    const marketRows = await queryRowsWithLocalSettings<{ id: string }>(
      pool,
      `
        select category_market.id
        from unnest($1::text[]) candidate_event(event_id)
        join lateral (
          select candidate_market.id
          from unified_markets candidate_market
          where candidate_market.event_id = candidate_event.event_id
            and candidate_market.status = 'ACTIVE'
            ${venueSql}
          offset 0
        ) category_market on true
        limit ${candidateLimitParam}
      `,
      marketParams,
      {
        statementTimeoutMs: Math.min(
          FEED_MARKET_CATEGORY_EXACT_TIMEOUT_MS,
          feedFilterStatementTimeoutMs(),
        ),
        jitOff: true,
      },
    );
    if (marketRows.length > FEED_MARKET_CATEGORY_EXACT_MAX_CANDIDATES) {
      return null;
    }
    return marketRows.map((row) => row.id);
  } catch (error) {
    if (isPgStatementTimeoutError(error)) return null;
    throw error;
  }
}

async function filterRankedFeedMarketCandidates(
  pool: Pool,
  inputs: FeedInputs,
  candidateMarketIds: string[],
): Promise<string[]> {
  if (!candidateMarketIds.length) return [];

  const { params, add } = createParamBuilder();
  const candidateMarketIdsParam = add(candidateMarketIds);
  const selectedMarketCte = `
    selected_market_candidates as materialized (
      select selected_market.market_id, selected_market.candidate_ordinal
      from unnest(${candidateMarketIdsParam}::text[])
        with ordinality selected_market(market_id, candidate_ordinal)
    )
  `;
  const selectedEventCte = `
    selected_event_candidates as materialized (
      select distinct candidate_market.event_id as id
      from selected_market_candidates selected_market
      join unified_markets candidate_market
        on candidate_market.id = selected_market.market_id
    )
  `;
  const categoryWhere: string[] = [];
  if (inputs.categories?.length) {
    categoryWhere.push(
      `lower(candidate_event.category) = ANY(${add(inputs.categories)}::text[])`,
    );
  } else if (inputs.category) {
    categoryWhere.push(
      `lower(candidate_event.category) = ${add(inputs.category.toLowerCase())}`,
    );
  }

  let eventScopeCtes = "";
  let eventScopeJoin = "";
  if (inputs.eventScope) {
    const expressions = buildFeedSqlExpressions("scope_market", "scope_event");
    const nowParam = add(inputs.nowParam);
    const scopeMarketExtraSql = buildFeedMarketCandidateExtraSql({
      add,
      inputs,
      nowParam,
      venueTarget: "market",
      eventAlias: "scope_event",
      marketAlias: "scope_market",
      renderableMarketExpr: expressions.renderableMarketExpr,
      supportedLimitlessMarketExpr: expressions.supportedLimitlessMarketExpr,
    });
    eventScopeCtes = `,
      selected_event_scope as materialized (
        select candidate_event.id as event_id, scoped_market.market_count
        from selected_event_candidates candidate_event
        join lateral (
          select count(*)::int as market_count
          from (
            select scope_market.id
            from unified_markets scope_market
            join unified_events scope_event
              on scope_event.id = scope_market.event_id
            left join polymarket_markets scope_pm
              on scope_pm.id = scope_market.venue_market_id
             and scope_market.venue = 'polymarket'
            where scope_market.event_id = candidate_event.id
              and ${buildBroadOrderableMarketSql({
                marketAlias: "scope_market",
                eventAlias: "scope_event",
                nowParam,
                nowCloseParam: nowParam,
                pmAlias: "scope_pm",
              })}
              and ${scopeMarketExtraSql.join(" and ")}
            limit 2
          ) qualified_scope_market
        ) scoped_market on true
      )
    `;
    eventScopeJoin = `
      join selected_event_scope matched_event_scope
        on matched_event_scope.event_id = candidate_market.event_id
       and matched_event_scope.market_count ${inputs.eventScope === "grouped" ? "> 1" : "= 1"}
    `;
  }

  const rows = await queryRowsWithLocalSettings<{ id: string }>(
    pool,
    `
      with ${selectedMarketCte},
      ${selectedEventCte}
      ${eventScopeCtes}
      select selected_market.market_id as id
      from selected_market_candidates selected_market
      join unified_markets candidate_market
        on candidate_market.id = selected_market.market_id
      join unified_events candidate_event
        on candidate_event.id = candidate_market.event_id
      ${eventScopeJoin}
      ${categoryWhere.length ? `where ${categoryWhere.join(" and ")}` : ""}
      order by selected_market.candidate_ordinal
    `,
    params,
    {
      workMem: FEED_HEAVY_QUERY_WORK_MEM,
      statementTimeoutMs: feedFilterStatementTimeoutMs(),
      jitOff: true,
    },
  );
  return rows.map((row) => row.id);
}

async function fetchProgressivelyFilteredFeedMarketIds(
  pool: Pool,
  inputs: FeedInputs,
  options?: Pick<FeedMarketFastPathOptions, "onPhase">,
): Promise<string[] | null> {
  const pageTarget = inputs.limit + inputs.offset;
  const hasCategoryFilter = hasFeedMarketCategoryFilter(inputs);
  const candidateLimit = Math.min(
    FEED_MARKET_FILTER_MAX_CANDIDATES,
    Math.max(
      hasCategoryFilter
        ? FEED_MARKET_CATEGORY_FILTER_MIN_CANDIDATES
        : inputs.eventScope
          ? FEED_MARKET_SCOPE_FILTER_MIN_CANDIDATES
          : FEED_MARKET_FILTER_MIN_CANDIDATES,
      pageTarget * (hasCategoryFilter ? FEED_EVENT_FAST_CANDIDATE_FACTOR : 4),
    ),
  );
  options?.onPhase?.("market_rank_prefix");
  const candidateMarketIds = await fetchFeedMarketIdsFast(
    pool,
    {
      ...inputs,
      limit: candidateLimit,
      offset: 0,
      eventScope: undefined,
      category: undefined,
      categories: undefined,
    },
    {
      acceptPartialMetricPage: true,
      preRankEventFilterInputs: hasCategoryFilter ? inputs : undefined,
      onPhase: options?.onPhase,
    },
  );
  if (candidateMarketIds == null) return null;

  options?.onPhase?.("market_scope_filter");
  const filteredMarketIds = await filterRankedFeedMarketCandidates(
    pool,
    inputs,
    candidateMarketIds,
  );
  const pageIds = filteredMarketIds.slice(
    inputs.offset,
    inputs.offset + inputs.limit,
  );
  if (pageIds.length >= inputs.limit || !hasCategoryFilter) return pageIds;

  const categoryCandidateIds = await fetchCategoryFeedMarketCandidateIds(
    pool,
    inputs,
  );
  if (categoryCandidateIds != null) {
    if (categoryCandidateIds.length === 0) return [];
    const exactCategoryPage = await fetchFeedMarketIdsFast(
      pool,
      { ...inputs, marketIds: categoryCandidateIds },
      { acceptPartialMetricPage: true },
    );
    if (exactCategoryPage != null) return exactCategoryPage;
  }

  // Category/scope filters are intentionally bounded. Re-running the same
  // ranking at 4x/16x prefixes scans the multi-gigabyte market tables and can
  // exceed the request timeout. Rare categories use the exact indexed path
  // above; broad categories keep a stable partial page instead of a 504.
  return pageIds;
}

async function fetchFeedProjectedMetricMarketIdsFast(
  pool: Pool,
  inputs: FeedInputs,
  options?: FeedMarketFastPathOptions,
): Promise<string[] | null> {
  if (
    inputs.sort !== "totalvol" &&
    inputs.sort !== "liquidity" &&
    inputs.sort !== "openinterest"
  ) {
    return null;
  }
  if (inputs.minProb != null || inputs.maxProb != null) return null;
  const eventFilterInputs = options?.preRankEventFilterInputs ?? inputs;
  if (
    eventFilterInputs.category ||
    eventFilterInputs.categories?.length ||
    eventFilterInputs.filter ||
    eventFilterInputs.endWithin ||
    eventFilterInputs.ageSince
  ) {
    return null;
  }

  const { params, add } = createParamBuilder();
  const metricSortValue =
    inputs.sort === "totalvol"
      ? "metric.volume_total_now"
      : inputs.sort === "liquidity"
        ? "coalesce(nullif(metric.liquidity_now, 0), nullif(metric.open_interest_now, 0))"
        : "metric.open_interest_now";
  const metricEligibleSql =
    inputs.sort === "totalvol"
      ? "metric.volume_total_now > 0"
      : `(${metricSortValue}) is not null`;
  const sortDir = inputs.sortDir === "asc" ? "asc" : "desc";
  const venueParam = inputs.venues?.length ? add(inputs.venues) : null;
  const candidateLimitParam = add(FEED_PROJECTED_METRIC_CANDIDATE_LIMIT);
  const rows = await queryRowsWithLocalSettings<FeedMarketIdPageRow>(
    pool,
    `
      with projected_metric_prefix as materialized (
        select metric.market_id, (${metricSortValue}) as sort_value
        from unified_market_activity_metrics_24h metric
        where ${metricEligibleSql}
          ${venueParam ? `and metric.venue = ANY(${venueParam}::text[])` : ""}
        order by sort_value ${sortDir} nulls last, metric.market_id
        limit ${candidateLimitParam}
      )
      select coalesce(
        array_agg(market_id order by sort_value ${sortDir} nulls last, market_id),
        '{}'::text[]
      ) as ids
      from projected_metric_prefix
    `,
    params,
    {
      workMem: FEED_HEAVY_QUERY_WORK_MEM,
      statementTimeoutMs: feedFilterStatementTimeoutMs(),
      jitOff: true,
    },
  );
  const candidateMarketIds = rows[0]?.ids ?? [];
  if (candidateMarketIds.length === 0) return [];

  // The hourly metrics relation is a compact rank source, not the response
  // source. Re-apply every live market/event predicate and the requested sort
  // to the bounded IDs so stale metrics can only affect candidate recall, not
  // the values, availability, or ordering returned to the client.
  return (
    (await fetchFeedPreselectedMarketIdsFast(pool, {
      ...inputs,
      marketIds: candidateMarketIds,
    })) ?? []
  );
}

async function fetchFeedMarketIdsFast(
  pool: Pool,
  inputs: FeedInputs,
  options?: FeedMarketFastPathOptions,
): Promise<string[] | null> {
  if (inputs.marketIds?.length) {
    return fetchFeedPreselectedMarketIdsFast(pool, inputs);
  }
  if (buildFeedSearchPlan(inputs.q).hasSearch) return null;
  if (inputs.eventScope || hasFeedMarketCategoryFilter(inputs)) {
    return fetchProgressivelyFilteredFeedMarketIds(pool, inputs, options);
  }
  if (inputs.sort === "change24h") {
    return fetchFeedChange24hMarketIdsFast(pool, inputs);
  }

  const isMetricSort = inputs.sort === "trending_v2";
  const isLegacyTrending = inputs.sort == null || inputs.sort === "trending";
  const isProjectedSort =
    isLegacyTrending ||
    inputs.sort === "totalvol" ||
    inputs.sort === "liquidity" ||
    inputs.sort === "openinterest" ||
    inputs.sort === "time";
  if (!isMetricSort && !isProjectedSort) return null;
  if (isMetricSort && inputs.sortDir === "asc") return null;
  const pageTarget = inputs.limit + inputs.offset;
  const mixedTrendingV2Venues =
    inputs.sort === "trending_v2" &&
    inputs.venues?.includes("limitless") &&
    inputs.venues.some((venue) => venue !== "limitless");
  if (mixedTrendingV2Venues) {
    const nonLimitlessVenues = inputs.venues?.filter(
      (venue) => venue !== "limitless",
    );
    const streamInputs = {
      ...inputs,
      limit: pageTarget,
      offset: 0,
    };
    const [nonLimitlessIds, limitlessIds] = await Promise.all([
      fetchFeedMarketIdsFast(
        pool,
        { ...streamInputs, venues: nonLimitlessVenues },
        { acceptPartialMetricPage: true },
      ),
      fetchFeedMarketIdsFast(
        pool,
        { ...streamInputs, venues: ["limitless"] },
        { acceptPartialMetricPage: true },
      ),
    ]);
    if (!nonLimitlessIds || !limitlessIds) return null;
    const candidateIds = [...new Set([...nonLimitlessIds, ...limitlessIds])];
    if (candidateIds.length === 0) {
      return [];
    }
    const expressions = buildFeedSqlExpressions();
    const limitlessTrendExpr = `(coalesce(${expressions.marketLiquidityDisplayExpr}, 0) + 0.5 * coalesce(${expressions.marketVolumeDisplayExpr}, 0))`;
    const scoreRows = await queryRowsWithLocalSettings<FeedTrendingV2ScoreRow>(
      pool,
      `
        select
          m.id,
          m.venue_market_id,
          case
            when m.venue = 'limitless' then ${limitlessTrendExpr}
            else metric.volume_24h
          end as trend_score
        from unified_markets m
        left join unified_market_trade_24h metric on metric.market_id = m.id
        where m.id = any($1::text[])
      `,
      [candidateIds],
      {
        statementTimeoutMs: feedFilterStatementTimeoutMs(),
        jitOff: true,
      },
    );
    const ids = scoreRows
      .sort((left, right) => {
        const scoreDelta = Number(right.trend_score) - Number(left.trend_score);
        if (scoreDelta !== 0) return scoreDelta;
        return left.venue_market_id.localeCompare(right.venue_market_id);
      })
      .map((row) => row.id)
      .slice(inputs.offset, inputs.offset + inputs.limit);
    return ids;
  }

  const { params, add } = createParamBuilder();
  const expressions = buildFeedSqlExpressions();
  const {
    marketVolumeDisplayExpr,
    marketLiquidityDisplayExpr,
    renderableMarketExpr,
    supportedLimitlessMarketExpr,
  } = expressions;
  const nowParam = add(inputs.nowParam);
  const nowCloseParam = add(inputs.nowParam);
  const candidateWhere = buildFeedMarketCandidateExtraSql({
    add,
    inputs,
    nowParam,
    venueTarget: "market",
    renderableMarketExpr,
    supportedLimitlessMarketExpr,
  });
  if (inputs.minLiquidity > 0) {
    candidateWhere.push(
      `${marketLiquidityDisplayExpr} >= ${add(inputs.minLiquidity)}`,
    );
  }
  if (inputs.minVol > 1e-9) {
    candidateWhere.push(`${marketVolumeDisplayExpr} >= ${add(inputs.minVol)}`);
  }
  const probabilityPredicate = addObservedCanonicalMarketProbabilityPredicate({
    add,
    inputs,
    marketAlias: "m",
  });
  if (probabilityPredicate) candidateWhere.push(probabilityPredicate);
  if (inputs.maxSpread != null) {
    candidateWhere.push(
      `m.best_bid is not null and m.best_ask is not null and (m.best_ask - m.best_bid) <= ${add(inputs.maxSpread)}`,
    );
  }

  const availabilitySql = buildBroadOrderableMarketSql({
    marketAlias: "m",
    eventAlias: "e",
    nowParam,
    nowCloseParam,
    pmAlias: "pm_filter",
  });
  const candidateWhereSql = candidateWhere.join(" and ");
  const limitParam = add(inputs.limit);
  const offsetParam = add(inputs.offset);

  if (inputs.sort === "trending_v2") {
    const streamTargetParam = add(pageTarget);
    const limitlessTrendExpr = `(coalesce(${marketLiquidityDisplayExpr}, 0) + 0.5 * coalesce(${marketVolumeDisplayExpr}, 0))`;
    const includeNonLimitless =
      !inputs.venues || inputs.venues.some((venue) => venue !== "limitless");
    const includeLimitless =
      !inputs.venues || inputs.venues.includes("limitless");
    const nonLimitlessVenues = inputs.venues?.filter(
      (venue) => venue !== "limitless",
    );
    const nonLimitlessVenuesParam = nonLimitlessVenues?.length
      ? add(nonLimitlessVenues)
      : null;
    const metricRenderableMarketExpr = buildRenderableMarketSql({
      alias: "metric_market",
    });
    const boundedPartialMetricPage = options?.acceptPartialMetricPage === true;
    let streamCandidateLimit = boundedPartialMetricPage
      ? pageTarget
      : Math.max(
          FEED_EVENT_FAST_MIN_CANDIDATES,
          pageTarget * FEED_EVENT_FAST_CANDIDATE_FACTOR,
        );
    const streamCandidateLimitParam = add(streamCandidateLimit);
    const streamCandidateLimitParamIndex = params.length - 1;
    const sql = `
        with non_limitless_metric_generation as materialized (
          select max(metric_generation.updated_at) as updated_at
          from unified_market_trade_24h metric_generation
        ),
        non_limitless_metric_prefix as materialized (
          ${
            includeNonLimitless
              ? `
          select
            metric.market_id,
            metric.volume_24h
          from unified_market_trade_24h metric
          where metric.volume_24h > 0
            and metric.updated_at = (
              select metric_generation.updated_at
              from non_limitless_metric_generation metric_generation
            )
          order by metric.volume_24h desc nulls last, metric.market_id
          limit ${streamCandidateLimitParam}
          `
              : `
          select
            null::text as market_id,
            null::numeric as volume_24h
          where ${streamCandidateLimitParam}::integer >= 0 and false
          `
          }
        ),
        non_limitless_ranked_candidates as materialized (
          select
            metric_prefix.market_id as id,
            metric_prefix.volume_24h as trend_score,
            row_number() over (
              order by metric_prefix.volume_24h desc nulls last, metric_prefix.market_id
            ) as full_ord
          from non_limitless_metric_prefix metric_prefix
          join unified_markets metric_market on metric_market.id = metric_prefix.market_id
          where metric_market.venue <> 'limitless'
            and metric_market.status = 'ACTIVE'
            and ${metricRenderableMarketExpr}
            ${
              nonLimitlessVenuesParam
                ? `and metric_market.venue = ANY(${nonLimitlessVenuesParam}::text[])`
                : ""
            }
          order by metric_prefix.volume_24h desc nulls last, metric_prefix.market_id
          limit ${streamCandidateLimitParam}
        ),
        non_limitless_candidates as materialized (
          select
            m.id,
            m.venue_market_id,
            ranked.trend_score
          from non_limitless_ranked_candidates ranked
          join unified_markets m on m.id = ranked.id
          join unified_events e on e.id = m.event_id
          left join polymarket_markets pm_filter
            on pm_filter.id = m.venue_market_id
           and m.venue = 'polymarket'
          where m.venue <> 'limitless'
            ${
              nonLimitlessVenuesParam
                ? `and m.venue = ANY(${nonLimitlessVenuesParam}::text[])`
                : ""
            }
            and ${candidateWhereSql}
            and ${availabilitySql}
          order by ranked.full_ord
          limit ${streamTargetParam}
        ),
        limitless_ranked_candidates as materialized (
          ${
            includeLimitless
              ? `
          select
            m.id,
            m.venue_market_id,
            ${limitlessTrendExpr} as trend_score,
            row_number() over (
              order by ${limitlessTrendExpr} desc nulls last, m.venue_market_id
            ) as full_ord
          from unified_markets m
          where m.venue = 'limitless'
            and m.status = 'ACTIVE'
            and ${renderableMarketExpr}
            and ${limitlessTrendExpr} > 0
          order by ${limitlessTrendExpr} desc nulls last, m.venue_market_id
          limit ${streamCandidateLimitParam}
          `
              : `
          select
            null::text as id,
            null::text as venue_market_id,
            null::numeric as trend_score,
            null::bigint as full_ord
          where ${streamCandidateLimitParam}::integer >= 0 and false
          `
          }
        ),
        limitless_candidates as materialized (
          select
            m.id,
            m.venue_market_id,
            ranked.trend_score
          from limitless_ranked_candidates ranked
          join unified_markets m on m.id = ranked.id
          join unified_events e on e.id = m.event_id
          left join polymarket_markets pm_filter
            on pm_filter.id = m.venue_market_id
           and m.venue = 'polymarket'
          where m.venue = 'limitless'
            and ${candidateWhereSql}
            and ${availabilitySql}
          order by ranked.full_ord
          limit ${streamTargetParam}
        ),
        combined_page as materialized (
          select *
          from (
            select * from non_limitless_candidates
            union all
            select * from limitless_candidates
          ) combined
          order by combined.trend_score desc nulls last, combined.venue_market_id
          limit ${streamTargetParam}
        )
        select
          coalesce(
            (select array_agg(id order by trend_score desc nulls last, venue_market_id) from combined_page),
            '{}'::text[]
          ) as ids,
          (select count(*)::int from non_limitless_metric_prefix) as non_limitless_prefix_count,
          (select count(*)::int from non_limitless_candidates) as non_limitless_valid_count,
          (select count(*)::int from limitless_ranked_candidates) as limitless_candidate_count,
          (select count(*)::int from limitless_candidates) as limitless_valid_count,
          (
            (select min(trend_score) from combined_page)
            > (select min(volume_24h) from non_limitless_metric_prefix)
          ) as non_limitless_remainder_below_page,
          (
            (select min(trend_score) from combined_page)
            > (select min(trend_score) from limitless_ranked_candidates)
          ) as limitless_remainder_below_page,
          ${limitParam}::integer as requested_limit,
          ${offsetParam}::integer as requested_offset
      `;

    for (;;) {
      params[streamCandidateLimitParamIndex] = streamCandidateLimit;
      const rows =
        await queryRowsWithLocalSettings<FeedTrendingV2CandidateStateRow>(
          pool,
          sql,
          params,
          {
            workMem: FEED_HEAVY_QUERY_WORK_MEM,
            statementTimeoutMs: feedFilterStatementTimeoutMs(),
            jitOff: true,
          },
        );
      const state = rows[0];
      const ids = state?.ids ?? [];
      const nonLimitlessPrefixCount = Number(
        state?.non_limitless_prefix_count ?? 0,
      );
      const nonLimitlessValidCount = Number(
        state?.non_limitless_valid_count ?? 0,
      );
      const limitlessCandidateCount = Number(
        state?.limitless_candidate_count ?? 0,
      );
      const limitlessValidCount = Number(state?.limitless_valid_count ?? 0);
      const pageIsFull = ids.length >= pageTarget;
      const nonLimitlessRemainderBelowPage =
        pageIsFull && state?.non_limitless_remainder_below_page === true;
      const limitlessRemainderBelowPage =
        pageIsFull && state?.limitless_remainder_below_page === true;
      if (
        !boundedPartialMetricPage &&
        ((includeNonLimitless &&
          nonLimitlessValidCount < pageTarget &&
          nonLimitlessPrefixCount >= streamCandidateLimit &&
          !nonLimitlessRemainderBelowPage) ||
          (includeLimitless &&
            limitlessValidCount < pageTarget &&
            limitlessCandidateCount >= streamCandidateLimit &&
            !limitlessRemainderBelowPage))
      ) {
        streamCandidateLimit = expandFeedCandidateLimit(streamCandidateLimit);
        continue;
      }
      const pageIds = ids.slice(inputs.offset, inputs.offset + inputs.limit);
      return pageIds;
    }
  }

  const projectedMetricIds = await fetchFeedProjectedMetricMarketIdsFast(
    pool,
    inputs,
    options,
  );
  if (projectedMetricIds != null) return projectedMetricIds;

  if (probabilityPredicate) return null;

  const sortDir = inputs.sortDir === "asc" ? "asc" : "desc";
  const projectedSortDir =
    inputs.filter === "endingsoon"
      ? "asc"
      : inputs.filter === "newest"
        ? "desc"
        : sortDir;
  const projectedVolumeDisplayExpr = `
    case
      when candidate_market.volume_total is not null
       and candidate_market.volume_total > 0
        then candidate_market.volume_total
      else null
    end
  `;
  const projectedLiquidityDisplayExpr = `
    coalesce(
      nullif(candidate_market.liquidity, 0),
      nullif(candidate_market.open_interest, 0)
    )
  `;
  let projectedSortValue: string;
  if (inputs.sort === "totalvol") {
    projectedSortValue = projectedVolumeDisplayExpr;
  } else if (inputs.sort === "liquidity") {
    projectedSortValue = projectedLiquidityDisplayExpr;
  } else if (inputs.sort === "openinterest") {
    projectedSortValue = "candidate_market.open_interest";
  } else if (inputs.sort === "time") {
    const projectedEndTime = `coalesce(
      candidate_market.close_time,
      candidate_market.expiration_time,
      candidate_market.event_end_date
    )`;
    projectedSortValue = `case
      when ${projectedEndTime} is not null
       and ${projectedEndTime} > ${nowParam}::timestamptz
        then ${projectedEndTime}
      else null
    end`;
  } else if (inputs.filter === "newest") {
    projectedSortValue = "candidate_market.event_start_date";
  } else if (inputs.filter === "endingsoon") {
    projectedSortValue = `case
      when candidate_market.event_end_date is not null
       and candidate_market.event_end_date > ${nowParam}::timestamptz
        then candidate_market.event_end_date
      else null
    end`;
  } else {
    const sevenDaysAgoParam = add(inputs.sevenDaysAgo);
    const sevenDaysFromNowParam = add(inputs.sevenDaysFromNow);
    projectedSortValue = `(
      coalesce(${projectedVolumeDisplayExpr}, 0) * 0.4
      + coalesce(${projectedLiquidityDisplayExpr}, 0) * 0.3
      + case
          when candidate_market.event_start_date >= ${sevenDaysAgoParam}::timestamptz
            then 1000
          else 0
        end * 0.2
      + case
          when candidate_market.event_end_date > ${nowParam}::timestamptz
           and candidate_market.event_end_date <= ${sevenDaysFromNowParam}::timestamptz
            then 500
          else 0
        end * 0.1
    )`;
  }
  const rankingTargetParam = add(pageTarget);
  const rankStrictBeforeEvent = Boolean(
    options?.acceptPartialMetricPage &&
    (inputs.sort === "totalvol" ||
      inputs.sort === "liquidity" ||
      inputs.sort === "openinterest"),
  );
  const preRankMarketWhere = rankStrictBeforeEvent
    ? buildFeedMarketCandidateExtraSql({
        add,
        inputs,
        nowParam,
        venueTarget: "market",
        renderableMarketExpr,
        supportedLimitlessMarketExpr,
        marketOnly: true,
      })
    : [];
  if (rankStrictBeforeEvent && inputs.minLiquidity > 0) {
    preRankMarketWhere.push(
      `${marketLiquidityDisplayExpr} >= ${add(inputs.minLiquidity)}`,
    );
  }
  if (rankStrictBeforeEvent && inputs.minVol > 1e-9) {
    preRankMarketWhere.push(
      `${marketVolumeDisplayExpr} >= ${add(inputs.minVol)}`,
    );
  }
  if (rankStrictBeforeEvent && inputs.maxSpread != null) {
    preRankMarketWhere.push(
      `m.best_bid is not null and m.best_ask is not null and (m.best_ask - m.best_bid) <= ${add(inputs.maxSpread)}`,
    );
  }
  const preRankEventFilterInputs = options?.preRankEventFilterInputs ?? inputs;
  const needsPreRankEventFilter = Boolean(
    preRankEventFilterInputs.category ||
    preRankEventFilterInputs.categories?.length ||
    preRankEventFilterInputs.filter ||
    preRankEventFilterInputs.endWithin ||
    preRankEventFilterInputs.ageSince,
  );
  const shouldPreRankEvents = Boolean(
    rankStrictBeforeEvent ||
    (options?.acceptPartialMetricPage &&
      isLegacyTrending &&
      (inputs.filter === "newest" || inputs.filter === "endingsoon")),
  );
  const preRankEventCteName = "projected_rank_event_candidates";
  const preRankEventCte =
    shouldPreRankEvents && needsPreRankEventFilter
      ? (() => {
          const eventWhere = buildFeedEventWhere({
            add,
            inputs: {
              ...preRankEventFilterInputs,
              durationMinutes: undefined,
              venues: undefined,
            },
            nowParam,
            hasSearch: false,
            includeOrderableExists: false,
            includeDurationExists: false,
          });
          eventWhere.push(
            buildOrderableEventFreshnessSql({
              eventAlias: "e",
              nowParam,
            }),
          );
          return `${preRankEventCteName} as materialized (
            select e.id
            from unified_events e
            where ${eventWhere.join(" and ")}
          )`;
        })()
      : null;
  let graceCandidateLimit = Math.max(
    FEED_MARKET_GRACE_MIN_CANDIDATES,
    pageTarget,
  );
  const graceCandidateLimitParam = add(graceCandidateLimit);
  const graceCandidateLimitParamIndex = params.length - 1;
  // Keep the existing exact rank and availability checks, but drive
  // descending trending pages from a live, indexed score prefix. The only
  // score not known by this index is the event bonus: 0, 50, 200, or 250.
  const useLiveTrendingPrefix = Boolean(
    isLegacyTrending && !inputs.filter && sortDir === "desc",
  );
  let livePrefixLimit = Math.max(1_000, pageTarget * 4);
  const livePrefixLimitParam = useLiveTrendingPrefix
    ? add(livePrefixLimit)
    : null;
  const livePrefixLimitParamIndex = params.length - 1;
  const liveVenueParam =
    useLiveTrendingPrefix && inputs.venues?.length ? add(inputs.venues) : null;
  const liveBaseScoreSql = `(coalesce(${marketVolumeDisplayExpr}, 0) * 0.4
    + coalesce(${marketLiquidityDisplayExpr}, 0) * 0.3)`;
  // Duration is a market-local predicate: exclude unrelated durations before
  // the score prefix, without weakening the exact unseen-score proof.
  const liveDurationSql = useLiveTrendingPrefix
    ? buildMarketDurationSql(inputs, add, "m")
    : null;
  const livePrefixCte = useLiveTrendingPrefix
    ? `live_trending_prefix as materialized (
        select m.id as market_id, ${liveBaseScoreSql} as base_score
        from unified_markets m
        where m.status = 'ACTIVE'
          and ${buildNativeTradableMarketSql("m")}
          and ${renderableMarketExpr}
          ${liveVenueParam ? `and m.venue = any(${liveVenueParam}::text[])` : ""}
          ${inputs.venues?.length === 0 ? "and false" : ""}
          ${liveDurationSql ? `and ${liveDurationSql}` : ""}
        order by ${liveBaseScoreSql} desc nulls last, m.id
        limit ${livePrefixLimitParam}
      ),
      live_trending_markets as materialized (
        select ${feedMarketCandidateColumns("m")}, m.status,
          case when m.venue = 'kalshi'
            then jsonb_build_object('dflowNativeAcceptingOrders', m.metadata->'dflowNativeAcceptingOrders')
            else '{}'::jsonb
          end as metadata
        from live_trending_prefix selected_market
        cross join lateral (
          select * from unified_markets source_market
          where source_market.id = selected_market.market_id
          offset 0
        ) m
      )`
    : null;
  const orderableCandidateCte = buildBroadOrderableMarketCandidatesCte({
    // Read the bounded rows once. A join to IDs alone lets PostgreSQL scan
    // broad availability indexes before intersecting the selected prefix.
    marketSourceCte: useLiveTrendingPrefix ? "live_trending_markets" : null,
    // Closing-soon has one strict-branch consumer. Let PostgreSQL push
    // predicates and joins through it instead of materializing the entire
    // active universe before ranking. Keep other sort plans unchanged.
    inlineStrictCandidates: inputs.sort === "time" && sortDir === "asc",
    candidateEventIdsCte: preRankEventCte ? preRankEventCteName : null,
    includeRankingColumns: true,
    materialized: true,
    nowParam,
    nowCloseParam,
    extraMarketSql: candidateWhere,
    preRankMarketSql: preRankMarketWhere,
    ranking: {
      graceLimitParam: graceCandidateLimitParam,
      rankStrictBeforeEvent,
      sortDir: projectedSortDir,
      sortValueSql: projectedSortValue,
      targetParam: rankingTargetParam,
    },
  });
  const sql = `
    with ${preRankEventCte ? `${preRankEventCte},` : ""}
    ${livePrefixCte ? `${livePrefixCte},` : ""}
    ${orderableCandidateCte},
    ranked_market_page as materialized (
      select
        candidate_market.market_id,
        candidate_market.venue_market_id,
        (${projectedSortValue}) as sort_value
      from orderable_market_candidates candidate_market
      where ${limitParam}::integer >= 0
        and ${offsetParam}::integer >= 0
      order by sort_value ${projectedSortDir} nulls last,
        candidate_market.venue_market_id
      limit ${limitParam}
      offset ${offsetParam}
    )
    select
      coalesce(
        array_agg(
          market_id
          order by sort_value ${projectedSortDir} nulls last, venue_market_id
        ),
        '{}'::text[]
      ) as ids,
      (
        select count(*)::int
        from orderable_market_candidates_pm_ranked_candidates
      ) as pm_prefix_count
      ${
        useLiveTrendingPrefix
          ? `, coalesce(
          (select min(sort_value) from ranked_market_page)
            > (select min((${projectedSortValue}))
              from orderable_market_candidates_pm_ranked_candidates candidate_market),
          false
        ) as pm_remainder_below_page,
        (select count(*)::int from live_trending_prefix) as live_prefix_count,
        coalesce(
          (select min(sort_value) from ranked_market_page)
            > (select min(base_score) from live_trending_prefix) + 250,
          false
        ) as live_remainder_below_page`
          : ""
      }
    from ranked_market_page
  `;

  for (;;) {
    params[graceCandidateLimitParamIndex] = graceCandidateLimit;
    if (useLiveTrendingPrefix) {
      params[livePrefixLimitParamIndex] = livePrefixLimit;
    }
    const rows =
      await queryRowsWithLocalSettings<FeedProjectedMarketCandidateStateRow>(
        pool,
        sql,
        params,
        {
          workMem: FEED_HEAVY_QUERY_WORK_MEM,
          statementTimeoutMs: feedFilterStatementTimeoutMs(),
          jitOff: true,
        },
      );
    const state = rows[0];
    const ids = state?.ids ?? [];
    const pmPrefixCount = Number(state?.pm_prefix_count ?? 0);
    if (
      useLiveTrendingPrefix &&
      pmPrefixCount >= graceCandidateLimit &&
      !(ids.length >= inputs.limit && state?.pm_remainder_below_page === true)
    ) {
      // Rejected grace candidates must not hide a later eligible winner,
      // even when the strict branch already filled the requested page.
      graceCandidateLimit = expandFeedCandidateLimit(graceCandidateLimit);
      continue;
    }
    if (
      useLiveTrendingPrefix &&
      Number(state?.live_prefix_count ?? 0) >= livePrefixLimit &&
      !(ids.length >= inputs.limit && state?.live_remainder_below_page === true)
    ) {
      // Equality cannot stop: an unseen market may tie with a smaller venue
      // ID. Re-read the enlarged prefix and its proof in one SQL snapshot.
      livePrefixLimit = expandFeedCandidateLimit(livePrefixLimit);
      continue;
    }
    if (
      !options?.acceptPartialMetricPage &&
      ids.length < inputs.limit &&
      pmPrefixCount >= graceCandidateLimit
    ) {
      graceCandidateLimit = expandFeedCandidateLimit(graceCandidateLimit);
      continue;
    }
    return ids;
  }
}

export async function fetchFeedMarketIdsForProbabilityProbe(
  pool: Pool,
  inputs: FeedInputs,
  options?: Pick<FeedMarketFastPathOptions, "onPhase">,
): Promise<{ marketIds: string[]; scannedCandidateCount: number }> {
  const probabilityFreeInputs = {
    ...inputs,
    minProb: undefined,
    maxProb: undefined,
  };
  const hasCategoryFilter = hasFeedMarketCategoryFilter(probabilityFreeInputs);
  const canUseExactCategoryCandidates =
    hasCategoryFilter &&
    !buildFeedSearchPlan(probabilityFreeInputs.q).hasSearch;
  const categoryCandidateIds = canUseExactCategoryCandidates
    ? await fetchCategoryFeedMarketCandidateIds(pool, probabilityFreeInputs)
    : null;
  if (categoryCandidateIds?.length === 0) {
    return { marketIds: [], scannedCandidateCount: 0 };
  }
  const hasExactCategoryCandidates = categoryCandidateIds != null;
  const needsBoundedPostFilter = Boolean(
    !hasExactCategoryCandidates &&
    (probabilityFreeInputs.eventScope || hasCategoryFilter),
  );
  const rankedInputs = hasExactCategoryCandidates
    ? { ...probabilityFreeInputs, marketIds: categoryCandidateIds }
    : needsBoundedPostFilter
      ? {
          ...probabilityFreeInputs,
          eventScope: undefined,
          category: undefined,
          categories: undefined,
        }
      : probabilityFreeInputs;
  if (needsBoundedPostFilter) {
    options?.onPhase?.("market_rank_prefix");
  }
  const fastMarketIds = await fetchFeedMarketIdsFast(pool, rankedInputs, {
    acceptPartialMetricPage: true,
    preRankEventFilterInputs:
      needsBoundedPostFilter && hasCategoryFilter
        ? probabilityFreeInputs
        : undefined,
    onPhase: options?.onPhase,
  });
  const rankedMarketIds =
    fastMarketIds ??
    (needsBoundedPostFilter && rankedInputs.sort !== "change24h"
      ? []
      : (await fetchFeedMarketsDirect(pool, rankedInputs)).map(
          (candidateRow) => candidateRow.market_uuid,
        ));
  let marketIds = rankedMarketIds;
  if (needsBoundedPostFilter) {
    options?.onPhase?.("market_scope_filter");
    marketIds = await filterRankedFeedMarketCandidates(
      pool,
      probabilityFreeInputs,
      rankedMarketIds,
    );
  }
  return {
    marketIds,
    // Broad category/scope filters deliberately inspect one bounded global
    // rank window. Reporting that stream as exhausted prevents the
    // probability pager from repeating the same multi-gigabyte rank scan for
    // a second window after a sparse first result.
    scannedCandidateCount: needsBoundedPostFilter ? 0 : rankedMarketIds.length,
  };
}

function preselectedMarketHydrationInputs(
  inputs: FeedInputs,
  marketCount: number,
): FeedInputs {
  return {
    ...inputs,
    limit: marketCount,
    offset: 0,
    marketIds: undefined,
    q: undefined,
    eventScope: undefined,
    venues: undefined,
    category: undefined,
    categories: undefined,
    filter: undefined,
    durationMinutes: undefined,
    endWithin: undefined,
    ageSince: undefined,
    minVol: 0,
    minLiquidity: 0,
    minProb: undefined,
    maxProb: undefined,
    maxSpread: undefined,
  };
}

export async function fetchFeedMarketsByIds(
  pool: Pool,
  inputs: FeedInputs,
  marketIds: string[],
  options?: { useCachedChange24h?: boolean },
): Promise<FeedMarketRow[]> {
  if (!marketIds.length) return [];
  return fetchFeedMarketsDirect(
    pool,
    preselectedMarketHydrationInputs(inputs, marketIds.length),
    marketIds,
    options,
  );
}

export async function fetchFeedMarketsDirect(
  pool: Pool,
  inputs: FeedInputs,
  preselectedMarketIds?: string[],
  options?: {
    useCachedChange24h?: boolean;
    onPhase?: (phase: FeedMarketQueryPhase) => void;
  },
): Promise<FeedMarketRow[]> {
  if (!preselectedMarketIds) {
    const fastMarketIds = await fetchFeedMarketIdsFast(pool, inputs, {
      onPhase: options?.onPhase,
    });
    if (fastMarketIds) {
      return fetchFeedMarketsByIds(pool, inputs, fastMarketIds, {
        useCachedChange24h: true,
      });
    }
    if (
      // change24h keeps its existing exact rollout fallback until the v2
      // cache is populated; other bounded scope/category paths must not
      // re-enter the multi-gigabyte exact query after declining fast rank.
      inputs.sort !== "change24h" &&
      !buildFeedSearchPlan(inputs.q).hasSearch &&
      (inputs.eventScope || hasFeedMarketCategoryFilter(inputs))
    ) {
      return [];
    }
  }
  const useCachedChange24h =
    inputs.sort === "change24h" && options?.useCachedChange24h === true;
  const { params, add } = createParamBuilder();
  const expressions = buildFeedSqlExpressions();
  const {
    safeEventLiquidityExpr,
    eventVolumeDisplayExpr,
    marketVolumeDisplayExpr,
    eventLiquidityDisplayExpr,
    marketLiquidityDisplayExpr,
  } = expressions;
  const eventVolumeWindowExpr = `
    coalesce(
      ${eventVolumeDisplayExpr},
      nullif(sum(coalesce(${marketVolumeDisplayExpr}, 0)) over (partition by e.id), 0)
    )
  `;
  const eventLiquidityWindowExpr = `
    coalesce(
      ${eventLiquidityDisplayExpr},
      nullif(
        sum(
          coalesce(nullif(m.liquidity, 0), nullif(m.open_interest, 0), 0)
        ) over (partition by e.id),
        0
      )
    )
  `;
  const sortDir = inputs.sortDir === "asc" ? "asc" : "desc";
  const nowParam = add(inputs.nowParam);
  const nowCloseParam = add(inputs.nowParam);
  const marketContext = buildFeedMarketViewContext({
    add,
    inputs,
    nowParam,
    nowCloseParam,
    expressions,
    searchMatchLimit: feedSearchResultMatchLimitForInputs(inputs),
    searchFallbackThreshold: feedSearchFallbackThresholdForInputs(inputs),
    venueFilterTarget: "market",
  });
  const where = marketContext.where;

  const directMarketSearchPlan = buildFeedSearchPlan(inputs.q);
  const directMarketSearchParam = directMarketSearchPlan.hasSearch
    ? add(directMarketSearchPlan.searchText)
    : null;
  const directMarketRelaxedQueryText = directMarketSearchPlan.hasSearch
    ? buildFeedDirectMarketRelaxedQueryText(inputs.q)
    : null;
  const directMarketRelaxedParam = directMarketRelaxedQueryText
    ? add(directMarketRelaxedQueryText)
    : null;
  const directMarketSearchDocExpr =
    buildFeedDirectMarketSearchDocumentExpr("m");
  const directMarketExactExpr = directMarketSearchParam
    ? `
      lower(regexp_replace(btrim(coalesce(m.title, '')), '\\s+', ' ', 'g')) =
        lower(regexp_replace(btrim(${directMarketSearchParam}::text), '\\s+', ' ', 'g'))
      or exists (
        select 1
        from jsonb_array_elements_text(
          case
            when m.outcomes is not null and btrim(m.outcomes) <> '' then m.outcomes::jsonb
            else '[]'::jsonb
          end
        ) as outcome(label)
        where lower(regexp_replace(btrim(outcome.label), '\\s+', ' ', 'g')) =
          lower(regexp_replace(btrim(${directMarketSearchParam}::text), '\\s+', ' ', 'g'))
      )
    `
    : "false";
  const directMarketRankExpr =
    directMarketSearchPlan.rankMode === "ranked"
      ? `ts_rank_cd((${directMarketSearchDocExpr}), SEARCH_QUERY_PLACEHOLDER) * 2`
      : "coalesce(m.volume_total, m.open_interest, m.liquidity, 0)";
  const buildDirectMarketViewMatchesSql = (
    queryExpr: "sq.query" | "sq.prefix_query",
    matchKind: "strict" | "relaxed" = "strict",
  ) => `
        select
          m.id as market_id,
          m.event_id,
          (${directMarketExactExpr}) as exact_match,
          ${matchKind === "strict" ? "true" : "false"} as strict_match,
          ${matchKind === "relaxed" ? "true" : "false"} as relaxed_match,
          ${directMarketRankExpr.replace("SEARCH_QUERY_PLACEHOLDER", queryExpr)} as rank
        from ${marketContext.orderableMarketCandidateSource} omc
        join unified_markets m on m.id = omc.market_id
        join unified_events e on e.id = omc.event_id
        cross join search_query sq
        where ${queryExpr === "sq.query" ? "querytree(sq.query) <> ''" : "sq.prefix_query is not null and querytree(sq.prefix_query) <> ''"}
          and ${where.join(" and ")}
          and (${directMarketSearchDocExpr}) @@ ${queryExpr}
      `;
  const directMarketRelaxedMatchesSql = directMarketRelaxedParam
    ? `
        select
          m.id as market_id,
          m.event_id,
          false as exact_match,
          false as strict_match,
          true as relaxed_match,
          coalesce(m.volume_total, m.open_interest, m.liquidity, 0) as rank
        from ${marketContext.orderableMarketCandidateSource} omc
        join unified_markets m on m.id = omc.market_id
        join unified_events e on e.id = omc.event_id
        where ${where.join(" and ")}
          and (${directMarketSearchDocExpr}) @@ to_tsquery('english', ${directMarketRelaxedParam}::text)
      `
    : null;
  const directMarketSearchCtes =
    directMarketSearchPlan.hasSearch && directMarketSearchParam
      ? [
          `
      direct_market_matches as materialized (
        select
          market_id,
          event_id,
          bool_or(exact_match) as exact_match,
          bool_or(strict_match) as strict_match,
          bool_or(relaxed_match) as relaxed_match,
          max(rank) as rank
        from (
          ${buildDirectMarketViewMatchesSql("sq.query")}
          union all
          ${buildDirectMarketViewMatchesSql("sq.prefix_query")}
          ${
            directMarketRelaxedMatchesSql
              ? `union all
          ${directMarketRelaxedMatchesSql}`
              : ""
          }
        ) matches
        group by market_id, event_id
      )
    `,
          `
      events_with_direct_market_matches as materialized (
        select distinct event_id
        from direct_market_matches
      )
    `,
          `
      events_with_exact_direct_market_matches as materialized (
        select distinct event_id
        from direct_market_matches
        where exact_match
      )
    `,
          `
      events_with_strict_direct_market_matches as materialized (
        select distinct event_id
        from direct_market_matches
        where strict_match
      )
    `,
          `
      events_with_relaxed_direct_market_matches as materialized (
        select distinct event_id
        from direct_market_matches
        where relaxed_match
      )
    `,
        ]
      : [];
  const directMarketJoin = directMarketSearchPlan.hasSearch
    ? "left join direct_market_matches dmm on dmm.market_id = m.id"
    : "";
  const directMarketFilter = directMarketSearchPlan.hasSearch
    ? `
      and (
        (
          exists (
            select 1
            from events_with_exact_direct_market_matches edm
            where edm.event_id = m.event_id
          )
          and dmm.exact_match
        )
        or (
          not exists (
            select 1
            from events_with_exact_direct_market_matches edm
            where edm.event_id = m.event_id
          )
          and exists (
            select 1
            from events_with_strict_direct_market_matches edm
            where edm.event_id = m.event_id
          )
          and dmm.strict_match
        )
        or (
          not exists (
            select 1
            from events_with_exact_direct_market_matches edm
            where edm.event_id = m.event_id
          )
          and not exists (
            select 1
            from events_with_strict_direct_market_matches edm
            where edm.event_id = m.event_id
          )
          and exists (
            select 1
            from events_with_relaxed_direct_market_matches edm
            where edm.event_id = m.event_id
          )
          and dmm.relaxed_match
        )
        or not exists (
          select 1
          from events_with_direct_market_matches edm
          where edm.event_id = m.event_id
        )
      )
    `
    : "";

  let marketOrder = "";
  if (inputs.sort === "totalvol")
    marketOrder = `${marketVolumeDisplayExpr} ${sortDir} nulls last, m.venue_market_id`;
  else if (inputs.sort === "liquidity")
    marketOrder = `${marketLiquidityDisplayExpr} ${sortDir} nulls last, m.venue_market_id`;
  else if (inputs.sort === "openinterest")
    marketOrder = `m.open_interest ${sortDir} nulls last, m.venue_market_id`;
  else if (inputs.sort === "change24h")
    marketOrder = `change_24h ${sortDir} nulls last, m.venue_market_id`;
  else if (inputs.sort === "time")
    marketOrder = `${buildFutureMarketEndSortSql(nowParam)} ${sortDir} nulls last, m.venue_market_id`;
  else if (inputs.filter === "newest")
    marketOrder = "e.start_date desc nulls last, m.venue_market_id";
  else if (inputs.filter === "endingsoon")
    marketOrder = `${buildFutureEventEndSortSql("e", nowParam)} asc nulls last, m.venue_market_id`;
  else if (inputs.sort === "trending_v2") {
    const marketTrendExpr = `
      case
        when m.venue = 'limitless'
          then (coalesce(${marketLiquidityDisplayExpr}, 0) + 0.5 * coalesce(${marketVolumeDisplayExpr}, 0))
        else coalesce(trade_24h.volume_24h, 0)
      end
    `;
    marketOrder = `${marketTrendExpr} ${sortDir} nulls last, m.venue_market_id`;
  } else if (inputs.sort == null || inputs.sort === "trending") {
    const directSearchOrder = directMarketSearchPlan.hasSearch
      ? `case when dmm.exact_match then 0 when dmm.strict_match then 1 when dmm.relaxed_match then 2 else 3 end,
         dmm.rank desc nulls last, `
      : "";
    const searchOrder = marketContext.hasSearch
      ? `${directSearchOrder}${marketContext.joinedRankExpr} desc nulls last, `
      : "";
    marketOrder = `
      ${searchOrder}(coalesce(${marketVolumeDisplayExpr}, 0) * 0.4 +
       coalesce(${marketLiquidityDisplayExpr}, 0) * 0.3 +
       case when e.start_date >= (${nowParam}::timestamptz - interval '7 days') then 1000 else 0 end * 0.2 +
       case when e.end_date > ${nowParam}::timestamptz and e.end_date <= (${nowParam}::timestamptz + interval '7 days') then 500 else 0 end * 0.1
      ) ${sortDir} nulls last, m.venue_market_id
    `;
  } else marketOrder = "e.start_date desc nulls last, m.venue_market_id";

  const preselectedMarketIdsParam = preselectedMarketIds
    ? add(preselectedMarketIds)
    : null;
  const limitParam = add(inputs.limit);
  const offsetParam = add(inputs.offset);
  const change24hCandidateJoin =
    inputs.sort === "change24h"
      ? "left join observed_market_change_24h mc on mc.market_id = m.id"
      : "";
  const tradeJoin =
    inputs.sort === "trending_v2"
      ? "left join unified_market_trade_24h trade_24h on trade_24h.market_id = m.id"
      : "";
  const change24hCandidateExpr =
    inputs.sort === "change24h" ? "mc.change_24h" : "null";

  const buildMarketCandidatesInnerSql = (extraWhere: string[] = []) => `
      select
        m.id,
        m.event_id
        ${inputs.sort === "change24h" ? `, (${change24hCandidateExpr}) as change_24h` : ""}
      from ${marketContext.orderableMarketCandidateSource} omc
      join unified_markets m on m.id = omc.market_id
      join unified_events e on e.id = omc.event_id
      ${marketContext.searchEventJoin}
      ${directMarketJoin}
      ${change24hCandidateJoin}
      ${tradeJoin}
      where ${[...where, ...extraWhere].join(" and ")}
      ${directMarketFilter}
      ${marketOrder ? `order by ${marketOrder}` : ""}
      limit ${limitParam} offset ${offsetParam}
    `;
  const buildExactMarketCandidatesSql = (extraWhere: string[] = []) => `
    select
      page.*,
      row_number() over () as ord
    from (${buildMarketCandidatesInnerSql(extraWhere)}) page
  `;
  const marketCandidatesSql = buildExactMarketCandidatesSql();

  const metricFirstTargetParam =
    !preselectedMarketIdsParam &&
    sortDir === "desc" &&
    inputs.sort === "trending_v2"
      ? add(inputs.limit + inputs.offset)
      : null;
  let metricFirstMarketCandidateCtes: string[] | null = null;
  if (metricFirstTargetParam && inputs.sort === "trending_v2") {
    const metricStateCountExpr =
      "(select candidate_count from metric_market_candidate_state)";
    const limitlessTrendExpr = `(coalesce(${marketLiquidityDisplayExpr}, 0) + 0.5 * coalesce(${marketVolumeDisplayExpr}, 0))`;
    metricFirstMarketCandidateCtes = [
      `
        metric_market_candidate_pool as materialized (
          select
            candidate.id,
            candidate.event_id,
            row_number() over (
              order by candidate.trend_score ${sortDir} nulls last, candidate.venue_market_id
            ) as full_ord
          from (
            select
              m.id,
              m.event_id,
              m.venue_market_id,
              trade_24h.volume_24h as trend_score
            from unified_market_trade_24h trade_24h
            join ${marketContext.orderableMarketCandidateSource} omc on omc.market_id = trade_24h.market_id
            join unified_markets m on m.id = omc.market_id
            join unified_events e on e.id = omc.event_id
            ${marketContext.searchEventJoin}
            ${directMarketJoin}
            where ${where.join(" and ")}
              ${directMarketFilter}
              and m.venue <> 'limitless'
              and trade_24h.volume_24h > 0
            union all
            select
              m.id,
              m.event_id,
              m.venue_market_id,
              ${limitlessTrendExpr} as trend_score
            from ${marketContext.orderableMarketCandidateSource} omc
            join unified_markets m on m.id = omc.market_id
            join unified_events e on e.id = omc.event_id
            ${marketContext.searchEventJoin}
            ${directMarketJoin}
            where ${where.join(" and ")}
              ${directMarketFilter}
              and m.venue = 'limitless'
              and ${limitlessTrendExpr} > 0
          ) candidate
          order by candidate.trend_score ${sortDir} nulls last, candidate.venue_market_id
          limit ${metricFirstTargetParam}
        )
      `,
      `
        metric_market_candidate_state as materialized (
          select count(*)::int as candidate_count
          from metric_market_candidate_pool
        )
      `,
      `
        metric_market_candidate_page as materialized (
          select
            page.id,
            page.event_id,
            row_number() over (order by page.full_ord) as ord
          from metric_market_candidate_pool page
          where ${metricStateCountExpr} >= ${metricFirstTargetParam}
            and page.full_ord > ${offsetParam}
          order by page.full_ord
          limit ${limitParam}
        )
      `,
      `
        exact_market_candidate_page as materialized (${buildExactMarketCandidatesSql(
          [`${metricStateCountExpr} < ${metricFirstTargetParam}`],
        )})
      `,
      `
        market_candidates as (
          select * from metric_market_candidate_page
          union all
          select * from exact_market_candidate_page
        )
      `,
    ];
  }

  const preselectedChange24hJoin =
    inputs.sort === "change24h"
      ? useCachedChange24h
        ? `
          left join unified_market_change_24h cached_change
            on cached_change.market_id = m.id
           and cached_change.calculation_version = 2
        `
        : "left join observed_market_change_24h observed_change on observed_change.market_id = m.id"
      : "";
  const preselectedChange24hExpr = useCachedChange24h
    ? "cached_change.change_24h"
    : "observed_change.change_24h";
  const preselectedMarketCandidatesSql = preselectedMarketIdsParam
    ? `
      select
        m.id,
        m.event_id
        ${inputs.sort === "change24h" ? `, ${preselectedChange24hExpr} as change_24h` : ""},
        selected.ord::bigint as ord
      from unnest(${preselectedMarketIdsParam}::text[])
        with ordinality selected(id, ord)
      join unified_markets m on m.id = selected.id
      ${preselectedChange24hJoin}
      where ${limitParam}::integer >= 0
        and ${offsetParam}::integer >= 0
        and ${nowParam}::timestamptz is not null
        and ${nowCloseParam}::timestamptz is not null
      order by selected.ord
    `
    : null;

  const marketBaseSql = `
    select
      m.*,
      mc.ord as ord
      ${inputs.sort === "change24h" ? ", mc.change_24h as change_24h" : ""}
      , ${canonicalMarketTokenIdSql("m", "YES")} as resolved_token_yes,
      ${canonicalMarketTokenIdSql("m", "NO")} as resolved_token_no
    from unified_markets m
    join market_candidates mc on mc.id = m.id
  `;
  const currentYesMidExpr = buildObservedCanonicalProbabilityFromTopSql({
    yesAlias: "yes_top",
    noAlias: "no_top",
  });
  const historicalYesMidExpr = buildObservedCanonicalProbabilityFromTopSql({
    yesAlias: "yes_24h",
    noAlias: "no_24h",
  });
  const change24hExpr = `
    case
      when ${currentYesMidExpr} is null
        or ${historicalYesMidExpr} is null
        or ${historicalYesMidExpr} = 0
        then null
      else
        (${currentYesMidExpr} - ${historicalYesMidExpr})
        / ${historicalYesMidExpr}
    end
  `;
  const bookSnapshot = buildFeedBookSnapshotCtes({
    nowParam,
    include24h: true,
  });
  const limitlessAmmFallbackAllowedExpr = buildLimitlessAmmFallbackAllowedExpr(
    nowParam,
    "yes_top",
    "no_top",
  );
  const marketBestBidExpr = `case when ${limitlessAmmFallbackAllowedExpr} then m.best_bid else null end`;
  const marketBestAskExpr = `case when ${limitlessAmmFallbackAllowedExpr} then m.best_ask else null end`;
  const marketLastPriceExpr = `case when ${limitlessAmmFallbackAllowedExpr} then m.last_price else null end`;
  const withParts: string[] = [];
  if (preselectedMarketCandidatesSql) {
    if (
      inputs.sort === "change24h" &&
      preselectedMarketIdsParam &&
      !useCachedChange24h
    ) {
      withParts.push(
        buildObservedCanonicalMarketChange24hCte({
          cteName: "observed_market_change_24h",
          sourceSql: `select id as market_id from unnest(${preselectedMarketIdsParam}::text[]) as selected(id)`,
          nowParam,
        }),
      );
    }
    withParts.push(
      `market_candidates as materialized (${preselectedMarketCandidatesSql})`,
    );
  } else {
    if (marketContext.searchCte) withParts.push(marketContext.searchCte);
    withParts.push(marketContext.orderableMarketCandidatesCte);
    if (marketContext.scopedOrderableMarketCandidatesCte) {
      withParts.push(marketContext.scopedOrderableMarketCandidatesCte);
    }
    if (directMarketSearchCtes.length)
      withParts.push(...directMarketSearchCtes);
    if (inputs.sort === "change24h") {
      withParts.push(
        buildObservedCanonicalMarketChange24hCte({
          cteName: "observed_market_change_24h",
          sourceSql: `select market_id from ${marketContext.orderableMarketCandidateSource}`,
          nowParam,
        }),
      );
    }
    if (metricFirstMarketCandidateCtes) {
      withParts.push(...metricFirstMarketCandidateCtes);
    } else {
      withParts.push(`market_candidates as (${marketCandidatesSql})`);
    }
  }
  withParts.push(`market_base as (${marketBaseSql})`);
  withParts.push(...bookSnapshot.ctes);
  const withClause = `with ${withParts.join(",\n")}`;

  const marketSql = `
    ${withClause}
    select
      e.id as event_id,
      e.title as event_title,
      e.duration_minutes as event_duration_minutes,
      e.category,
      e.start_date,
      e.end_date,
      (${safeEventLiquidityExpr}) as event_liquidity,
      (${eventLiquidityWindowExpr}) as event_liquidity_display,
      e.volume_total as event_volume,
      e.volume_24h as event_volume_24h,
      (${eventVolumeWindowExpr}) as event_volume_display,
      e.open_interest as event_open_interest,
      e.slug as event_slug,
      e.image as event_image,
      e.icon as event_icon,
      m.id as market_uuid,
      m.venue,
      m.venue_market_id,
      m.title as market_title,
      m.market_type as market_type,
      m.duration_minutes as market_duration_minutes,
      m.status as market_status,
      pm.accepting_orders as pm_accepting_orders,
      m.open_time as market_open_time,
      m.close_time as market_close_time,
      m.expiration_time as market_expiration_time,
      m.volume_24h,
      m.volume_total,
      (${marketVolumeDisplayExpr}) as volume_display,
      m.open_interest,
      m.liquidity,
      (${marketLiquidityDisplayExpr}) as liquidity_display,
      ${marketBestBidExpr} as best_bid,
      ${marketBestAskExpr} as best_ask,
      yes_top.best_bid as best_bid_yes,
      yes_top.best_ask as best_ask_yes,
      yes_top.ts as top_ts_yes,
      no_top.best_bid as best_bid_no,
      no_top.best_ask as best_ask_no,
      no_top.ts as top_ts_no,
      ${marketLastPriceExpr} as last_price,
      m.resolved_outcome,
      m.resolved_outcome_pct,
      ${useCachedChange24h ? "m.change_24h" : `(${change24hExpr})`} as change_24h,
      m.outcomes,
      m.resolved_token_yes as token_yes,
      m.resolved_token_no as token_no,
      m.clob_token_ids,
      m.condition_id,
      m.slug as market_slug,
      m.category as market_category,
      m.image as market_image,
      m.icon as market_icon,
      m.metadata as market_metadata,
      coalesce(m.metadata->>'venueExchange', e.metadata->>'venueExchange') as venue_exchange,
      coalesce(m.metadata->>'venueAdapter', e.metadata->>'venueAdapter') as venue_adapter,
      m.metadata->>'address' as market_address,
      m.metadata->>'tradeType' as trade_type,
      m.updated_at as last_update,
      m.created_at as market_created_at
    from unified_events e
    join market_base m on m.event_id = e.id
    left join polymarket_markets pm
      on pm.id = m.venue_market_id and m.venue = 'polymarket'
    ${bookSnapshot.yesTopJoin}
    ${bookSnapshot.yes24hJoin}
    ${bookSnapshot.noTopJoin}
    ${bookSnapshot.no24hJoin}
    order by m.ord, m.venue_market_id
  `;

  return await queryRowsWithLocalSettings<FeedMarketRow>(
    pool,
    marketSql,
    params,
    {
      useSearchHint: marketContext.hasSearch,
      workMem: marketContext.hasSearch
        ? feedSearchWorkMem()
        : FEED_HEAVY_QUERY_WORK_MEM,
      statementTimeoutMs: marketContext.hasSearch
        ? feedSearchStatementTimeoutMs()
        : feedFilterStatementTimeoutMs(),
      jitOff: true,
    },
  );
}

export async function fetchFeedMarketSearchCandidateIds(
  pool: Pool,
  input: {
    limit: number;
    now: string;
    query: string;
    venues: string[];
  },
): Promise<string[]> {
  if (input.limit <= 0 || input.venues.length === 0) return [];
  const query = input.query.trim();
  if (!query) return [];
  const { params, add } = createParamBuilder();
  const queryParam = add(query);
  const venuesParam = add(input.venues);
  const nowParam = add(input.now);
  const limitParam = add(input.limit);
  const eventDocument = buildFeedSearchDocumentExpr("e", "primary");
  const marketDocument = buildFeedSearchDocumentExpr("m", "primary");
  const orderable = buildOrderableMarketSql({
    eventAlias: "e",
    marketAlias: "m",
    nowCloseParam: nowParam,
    nowParam,
    pmAlias: "pm_filter",
  });
  const renderable = buildRenderableMarketSql({ alias: "m" });
  const rows = await queryRowsWithLocalSettings<{ id: string }>(
    pool,
    `
      with search_query as materialized (
        select websearch_to_tsquery('english', ${queryParam}::text) as value
      ),
      candidate_hits as materialized (
        select
          m.id,
          0 as source_priority,
          ts_rank_cd((${marketDocument}), search_query.value) as search_rank
        from unified_markets m
        join unified_events e on e.id = m.event_id
        left join polymarket_markets pm_filter
          on pm_filter.id = m.venue_market_id
         and m.venue = 'polymarket'
        cross join search_query
        where m.status = 'ACTIVE'
          and e.status = 'ACTIVE'
          and m.venue = any(${venuesParam}::text[])
          and (${marketDocument}) @@ search_query.value
          and ${orderable}
          and ${renderable}
        union all
        select
          m.id,
          1 as source_priority,
          ts_rank_cd((${eventDocument}), search_query.value) as search_rank
        from unified_events e
        join unified_markets m on m.event_id = e.id
        left join polymarket_markets pm_filter
          on pm_filter.id = m.venue_market_id
         and m.venue = 'polymarket'
        cross join search_query
        where m.status = 'ACTIVE'
          and e.status = 'ACTIVE'
          and m.venue = any(${venuesParam}::text[])
          and (${eventDocument}) @@ search_query.value
          and ${orderable}
          and ${renderable}
      ),
      ranked as (
        select
          id,
          min(source_priority) as source_priority,
          max(search_rank) as search_rank
        from candidate_hits
        group by id
      )
      select id
      from ranked
      order by source_priority, search_rank desc nulls last, id
      limit ${limitParam}
    `,
    params,
    {
      jitOff: true,
      statementTimeoutMs: 4_000,
      useSearchHint: true,
      workMem: feedSearchWorkMem(),
    },
  );
  return rows.map((row) => row.id);
}

export async function fetchFavoriteFeedEventPage(
  pool: Pool,
  inputs: FeedInputs,
): Promise<FavoriteFeedEventPage> {
  if (!inputs.marketIds?.length) {
    return { eventIds: [], totalEvents: 0, totalMarkets: 0 };
  }

  const { params, add } = createParamBuilder();
  const supportedLimitlessMarketExpr = "true";
  const renderableMarketExpr = buildRenderableMarketSql({ alias: "m" });
  const sortDir = inputs.sortDir === "asc" ? "asc" : "desc";
  const marketIdsParam = add(inputs.marketIds);
  const nowParam = add(inputs.nowParam);
  const nowCloseParam = add(inputs.nowParam);
  const search = buildFeedSearchContext({
    add,
    q: inputs.q,
    nowParam,
    renderableMarketExpr,
    earlyFilterInputs: inputs,
    venueFilterTarget: "market",
  });
  const favoriteDurationSql = buildMarketDurationSql(inputs, add);
  const marketCountCte = `
    market_count as (
      select m.event_id, count(*) as market_count
      from unified_markets m
      join unified_events e on e.id = m.event_id
      left join polymarket_markets pm_filter
        on pm_filter.id = m.venue_market_id and m.venue = 'polymarket'
      ${search.searchMarketJoin}
      where ${buildOrderableMarketSql({
        marketAlias: "m",
        eventAlias: "e",
        nowParam,
        nowCloseParam,
        pmAlias: "pm_filter",
      })}
        and m.id = ANY(${marketIdsParam}::text[])
        ${search.hasSearch ? `and ${search.searchFilterExpr}` : ""}
        and ${supportedLimitlessMarketExpr}
        and ${renderableMarketExpr}
        ${favoriteDurationSql ? `and ${favoriteDurationSql}` : ""}
      group by m.event_id
    )
  `;
  const marketVolumeDisplayExpr = `
    case
      when m.volume_total is not null and m.volume_total > 0 then m.volume_total
      else null
    end
  `;
  const marketLiquidityDisplayExpr = `
    coalesce(nullif(m.liquidity, 0), nullif(m.open_interest, 0))
  `;
  const probabilityPredicate = addObservedCanonicalMarketProbabilityPredicate({
    add,
    inputs,
    marketAlias: "m",
  });
  const change24hCteParts: string[] = [];
  if (inputs.sort === "change24h") {
    change24hCteParts.push(
      buildObservedCanonicalMarketChange24hCte({
        cteName: "market_change",
        sourceSql: `select id as market_id from unnest(${marketIdsParam}::text[]) as selected(id)`,
        nowParam,
      }),
    );
  }
  const where: string[] = [
    buildOrderableMarketSql({
      marketAlias: "m",
      eventAlias: "e",
      nowParam,
      nowCloseParam,
      pmAlias: "pm_filter",
    }),
    `m.id = ANY(${marketIdsParam}::text[])`,
    supportedLimitlessMarketExpr,
    renderableMarketExpr,
  ];
  if (search.hasSearch) {
    where.push(search.searchFilterExpr);
  }
  if (favoriteDurationSql) {
    where.push(favoriteDurationSql);
  }

  if (inputs.venues) {
    where.push(
      inputs.venues.length
        ? `m.venue = ANY(${add(inputs.venues)}::text[])`
        : "false",
    );
  }
  if (inputs.categories?.length) {
    where.push(`lower(e.category) = ANY(${add(inputs.categories)}::text[])`);
  } else if (inputs.category) {
    where.push(`lower(e.category) = ${add(inputs.category.toLowerCase())}`);
  }
  if (inputs.filter === "newest") {
    where.push(`e.start_date >= ${add(inputs.sevenDaysAgo)}::timestamptz`);
  } else if (inputs.filter === "endingsoon") {
    where.push(
      `e.end_date is not null and e.end_date > ${nowParam}::timestamptz and e.end_date <= ${add(inputs.sevenDaysFromNow)}::timestamptz`,
    );
  }
  if (inputs.endWithin) {
    where.push(
      `e.end_date is not null and e.end_date > ${nowParam}::timestamptz and e.end_date <= ${add(inputs.endWithin)}::timestamptz`,
    );
  }
  if (inputs.ageSince) {
    where.push(
      `e.start_date is not null and e.start_date >= ${add(inputs.ageSince)}::timestamptz`,
    );
  }
  if (inputs.minLiquidity > 0) {
    where.push(`${marketLiquidityDisplayExpr} >= ${add(inputs.minLiquidity)}`);
  }
  if (inputs.minVol > 1e-9) {
    where.push(`${marketVolumeDisplayExpr} >= ${add(inputs.minVol)}`);
  }
  if (probabilityPredicate) where.push(probabilityPredicate);
  if (inputs.maxSpread != null) {
    where.push(
      `m.best_bid is not null and m.best_ask is not null and (m.best_ask - m.best_bid) <= ${add(inputs.maxSpread)}`,
    );
  }
  if (inputs.eventScope === "grouped") {
    where.push("emc.market_count > 1");
  } else if (inputs.eventScope === "single") {
    where.push("emc.market_count = 1");
  }

  let marketOrder = "";
  if (inputs.sort === "totalvol")
    marketOrder = `${marketVolumeDisplayExpr} ${sortDir} nulls last, m.venue_market_id`;
  else if (inputs.sort === "liquidity")
    marketOrder = `${marketLiquidityDisplayExpr} ${sortDir} nulls last, m.venue_market_id`;
  else if (inputs.sort === "openinterest")
    marketOrder = `m.open_interest ${sortDir} nulls last, m.venue_market_id`;
  else if (inputs.sort === "change24h")
    marketOrder = `change_24h ${sortDir} nulls last, m.venue_market_id`;
  else if (inputs.sort === "time")
    marketOrder = `${buildFutureMarketEndSortSql(nowParam)} ${sortDir} nulls last, m.venue_market_id`;
  else if (inputs.filter === "newest")
    marketOrder = "e.start_date desc nulls last, m.venue_market_id";
  else if (inputs.filter === "endingsoon")
    marketOrder = `${buildFutureEventEndSortSql("e", nowParam)} asc nulls last, m.venue_market_id`;
  else if (inputs.sort === "trending_v2") {
    const marketTrendExpr = `
      case
        when m.venue = 'limitless'
          then (coalesce(${marketLiquidityDisplayExpr}, 0) + 0.5 * coalesce(${marketVolumeDisplayExpr}, 0))
        else coalesce(trade_24h.volume_24h, 0)
      end
    `;
    marketOrder = `${marketTrendExpr} ${sortDir} nulls last, m.venue_market_id`;
  } else if (inputs.sort == null || inputs.sort === "trending") {
    const searchOrder = search.hasSearch
      ? `${search.joinedRankExpr} desc nulls last, `
      : "";
    marketOrder = `
      ${searchOrder}(coalesce(${marketVolumeDisplayExpr}, 0) * 0.4 +
       coalesce(${marketLiquidityDisplayExpr}, 0) * 0.3 +
       case when e.start_date >= (${nowParam}::timestamptz - interval '7 days') then 1000 else 0 end * 0.2 +
       case when e.end_date > ${nowParam}::timestamptz and e.end_date <= (${nowParam}::timestamptz + interval '7 days') then 500 else 0 end * 0.1
      ) ${sortDir} nulls last, m.venue_market_id
    `;
  } else marketOrder = "e.start_date desc nulls last, m.venue_market_id";

  const needsMarketCount =
    inputs.eventScope === "grouped" || inputs.eventScope === "single";
  const marketCountJoin = needsMarketCount
    ? "join market_count emc on emc.event_id = m.event_id"
    : "";
  const change24hCandidateJoin =
    inputs.sort === "change24h"
      ? "left join market_change mc on mc.market_id = m.id"
      : "";
  const tradeJoin =
    inputs.sort === "trending_v2"
      ? `left join lateral (
          select t.volume_24h
          from unified_market_trade_24h t
          where t.market_id = m.id
          limit 1
        ) trade_24h on true`
      : "";
  const change24hCandidateExpr =
    inputs.sort === "change24h" ? "mc.change_24h" : "null";
  const marketOrderExpr = marketOrder || "m.venue_market_id";
  const limitParam = add(inputs.limit);
  const offsetParam = add(inputs.offset);

  const marketCandidatesSql = `
    select
      m.id,
      m.event_id
      ${inputs.sort === "change24h" ? `, (${change24hCandidateExpr}) as change_24h` : ""}
      , row_number() over (order by ${marketOrderExpr}) as ord
    from unified_markets m
    join unified_events e on e.id = m.event_id
    left join polymarket_markets pm_filter
      on pm_filter.id = m.venue_market_id and m.venue = 'polymarket'
    ${search.searchEventJoin}
    ${marketCountJoin}
    ${change24hCandidateJoin}
    ${tradeJoin}
    where ${where.join(" and ")}
  `;

  const withParts: string[] = [];
  if (search.searchCte) withParts.push(search.searchCte);
  if (needsMarketCount) withParts.push(marketCountCte);
  if (change24hCteParts.length) withParts.push(...change24hCteParts);
  withParts.push(`market_candidates as (${marketCandidatesSql})`);
  const withClause = `with ${withParts.join(",\n")}`;

  const sql = `
    ${withClause}
    select
      coalesce((select count(*) from market_candidates), 0)::int as total_markets,
      coalesce((select count(*) from (select distinct event_id from market_candidates) t), 0)::int as total_events,
      coalesce(
        (
          select array_agg(page.event_id order by page.first_ord)
          from (
            select event_id, min(ord) as first_ord
            from market_candidates
            group by event_id
            order by first_ord
            limit ${limitParam} offset ${offsetParam}
          ) page
        ),
        '{}'::text[]
      ) as event_ids
  `;

  const rows = await queryRowsWithSearchHint<{
    total_markets: number;
    total_events: number;
    event_ids: string[] | null;
  }>(
    pool,
    sql,
    params,
    search.hasSearch,
    search.hasSearch ? feedSearchWorkMem() : null,
    search.hasSearch ? feedSearchStatementTimeoutMs() : null,
  );
  const row = rows[0];
  if (!row) return { eventIds: [], totalEvents: 0, totalMarkets: 0 };

  return {
    eventIds: Array.isArray(row.event_ids) ? row.event_ids : [],
    totalEvents: Number(row.total_events ?? 0),
    totalMarkets: Number(row.total_markets ?? 0),
  };
}

export type MarketDetailsRow = {
  event_id: string;
  venue_event_id: string | null;
  event_title: string | null;
  event_description: string | null;
  event_category: string | null;
  event_duration_minutes: number | null;
  start_date: unknown;
  end_date: unknown;
  event_liquidity: unknown;
  event_volume: unknown;
  event_slug: string | null;
  event_image: string | null;
  event_icon: string | null;
  event_metadata: unknown;
  market_id: string;
  venue: string;
  venue_market_id: string;
  market_title: string | null;
  market_description: string | null;
  market_type: string | null;
  market_duration_minutes: number | null;
  market_status: string | null;
  open_time: unknown;
  close_time: unknown;
  expiration_time: unknown;
  volume_24h: unknown;
  volume_total: unknown;
  open_interest: unknown;
  liquidity: unknown;
  best_bid: unknown;
  best_ask: unknown;
  best_bid_yes: unknown;
  best_ask_yes: unknown;
  top_ts_yes: unknown;
  best_bid_no: unknown;
  best_ask_no: unknown;
  top_ts_no: unknown;
  last_price: unknown;
  outcomes: string | null;
  token_yes: string | null;
  token_no: string | null;
  clob_token_ids: string | null;
  condition_id: string | null;
  market_ledger: string | null;
  settlement_mint: string | null;
  is_initialized: boolean | null;
  redemption_status: string | null;
  resolved_outcome: string | null;
  resolved_outcome_pct: unknown;
  pm_order_price_min_tick_size: unknown;
  pm_order_min_size: unknown;
  pm_accepting_orders: boolean | null;
  pm_neg_risk: boolean | null;
  pm_neg_risk_market_id: string | null;
  pm_neg_risk_parent_condition_id: string | null;
  pm_neg_risk_request_id: string | null;
  pm_question_id: string | null;
  pm_clob_token_ids: string | null;
  slug: string | null;
  market_category: string | null;
  market_image: string | null;
  market_icon: string | null;
  market_metadata: unknown;
  created_at: unknown;
  updated_at: unknown;
};

export async function fetchMarketDetails(
  pool: Pool,
  marketId: string,
): Promise<MarketDetailsRow[]> {
  // Query for market details with event information
  const marketSql = `
    SELECT
      e.id as event_id,
      e.venue_event_id,
      e.title as event_title,
      e.description as event_description,
      e.category as event_category,
      e.duration_minutes as event_duration_minutes,
      e.start_date,
      e.end_date,
      e.liquidity as event_liquidity,
      e.volume_total as event_volume,
      e.slug as event_slug,
      e.image as event_image,
      e.icon as event_icon,
      e.metadata as event_metadata,
      m.id as market_id,
      m.venue,
      m.venue_market_id,
      m.title as market_title,
      m.description as market_description,
      m.market_type,
      m.duration_minutes as market_duration_minutes,
      m.status as market_status,
      m.open_time,
      m.close_time,
      m.expiration_time,
      m.volume_24h,
      m.volume_total,
      m.open_interest,
      m.liquidity,
      m.best_bid,
      m.best_ask,
      yes_top.best_bid as best_bid_yes,
      yes_top.best_ask as best_ask_yes,
      yes_top.ts as top_ts_yes,
      no_top.best_bid as best_bid_no,
      no_top.best_ask as best_ask_no,
      no_top.ts as top_ts_no,
      m.last_price,
      m.outcomes,
      mt.token_yes,
      mt.token_no,
      m.clob_token_ids,
      m.condition_id,
      m.market_ledger,
      m.settlement_mint,
      m.is_initialized,
      m.redemption_status,
      m.resolved_outcome,
      m.resolved_outcome_pct,
      pm.order_price_min_tick_size as pm_order_price_min_tick_size,
      pm.order_min_size as pm_order_min_size,
      pm.accepting_orders as pm_accepting_orders,
      pm.neg_risk as pm_neg_risk,
      coalesce(pm.neg_risk_market_id, pm.raw->>'negRiskMarketID') as pm_neg_risk_market_id,
      pm_parent.condition_id as pm_neg_risk_parent_condition_id,
      pm.neg_risk_request_id as pm_neg_risk_request_id,
      pm.question_id as pm_question_id,
      pm.clob_token_ids as pm_clob_token_ids,
      m.slug,
      m.category as market_category,
      m.image as market_image,
      m.icon as market_icon,
      m.metadata as market_metadata,
      m.created_at,
      m.updated_at
    FROM unified_events e
    JOIN unified_markets m ON m.event_id = e.id
    cross join lateral (
      select
        ${canonicalMarketTokenIdSql("m", "YES")} as token_yes,
        ${canonicalMarketTokenIdSql("m", "NO")} as token_no
    ) mt
    left join lateral (
      select ts, best_bid, best_ask
      from unified_token_top_latest
      where token_id = mt.token_yes
        and ${visibleTopSql}
        and m.status = 'ACTIVE'
      limit 1
    ) yes_top on true
    left join lateral (
      select ts, best_bid, best_ask
      from unified_token_top_latest
      where token_id = mt.token_no
        and ${visibleTopSql}
        and m.status = 'ACTIVE'
      limit 1
    ) no_top on true
    LEFT JOIN polymarket_markets pm
      ON m.venue = 'polymarket' AND pm.id = m.venue_market_id
    LEFT JOIN polymarket_markets pm_parent
      ON pm_parent.question_id = coalesce(pm.neg_risk_market_id, pm.raw->>'negRiskMarketID')
    WHERE m.id = $1 OR (m.venue_market_id = $1 AND ${listedVenueSql("m")})
  `;

  const { rows } = await pool.query<MarketDetailsRow>(marketSql, [marketId]);
  return rows;
}

export type EventDetailsRow = {
  event_id: string;
  event_venue: string | null;
  venue_event_id: string | null;
  event_title: string | null;
  event_description: string | null;
  event_category: string | null;
  event_status: string | null;
  event_duration_minutes: number | null;
  start_date: unknown;
  end_date: unknown;
  event_volume_total: unknown;
  event_volume_24h: unknown;
  event_liquidity: unknown;
  event_open_interest: unknown;
  event_slug: string | null;
  event_image: string | null;
  event_icon: string | null;
  event_metadata: unknown;
  event_created_at: unknown;
  event_updated_at: unknown;
  market_id: string | null;
  market_venue: string | null;
  venue_market_id: string | null;
  market_title: string | null;
  market_description: string | null;
  market_type: string | null;
  market_duration_minutes: number | null;
  market_status: string | null;
  pm_accepting_orders: boolean | null;
  pm_neg_risk: boolean | null;
  pm_neg_risk_market_id: string | null;
  pm_neg_risk_parent_condition_id: string | null;
  pm_neg_risk_request_id: string | null;
  pm_question_id: string | null;
  open_time: unknown;
  close_time: unknown;
  expiration_time: unknown;
  volume_24h: unknown;
  volume_total: unknown;
  open_interest: unknown;
  liquidity: unknown;
  best_bid: unknown;
  best_ask: unknown;
  best_bid_yes: unknown;
  best_ask_yes: unknown;
  top_ts_yes: unknown;
  best_bid_no: unknown;
  best_ask_no: unknown;
  top_ts_no: unknown;
  last_price: unknown;
  outcomes: string | null;
  token_yes: unknown;
  token_no: unknown;
  clob_token_ids: unknown;
  condition_id: string | null;
  resolved_outcome: string | null;
  resolved_outcome_pct: unknown;
  market_slug: string | null;
  market_category: string | null;
  market_image: string | null;
  market_icon: string | null;
  market_metadata: unknown;
  market_created_at: unknown;
  market_updated_at: unknown;
};

export type MarketSignalPricingRow = {
  market_id: string;
  venue: string;
  market_status: string | null;
  pm_accepting_orders: boolean | null;
  close_time: unknown;
  expiration_time: unknown;
  event_end_time: unknown;
  best_bid: unknown;
  best_ask: unknown;
  token_yes: string | null;
  token_no: string | null;
  best_bid_yes: unknown;
  best_ask_yes: unknown;
  top_ts_yes: unknown;
  best_bid_no: unknown;
  best_ask_no: unknown;
  top_ts_no: unknown;
  last_price: unknown;
  market_metadata: unknown;
  resolved_outcome: string | null;
  resolved_outcome_pct: unknown;
};

export async function fetchEventDetails(
  pool: Pool,
  eventId: string,
  selectedMarketId?: string | null,
): Promise<EventDetailsRow[]> {
  // Query for event details with all associated markets
  const supportedLimitlessMarketExpr = "true";
  const eventSql = `
    SELECT
      e.id as event_id,
      e.venue as event_venue,
      e.venue_event_id,
      e.title as event_title,
      e.description as event_description,
      e.category as event_category,
      e.status as event_status,
      e.duration_minutes as event_duration_minutes,
      e.start_date,
      e.end_date,
      e.volume_total as event_volume_total,
      e.volume_24h as event_volume_24h,
      e.liquidity as event_liquidity,
      e.open_interest as event_open_interest,
      e.slug as event_slug,
      e.image as event_image,
      e.icon as event_icon,
      e.metadata as event_metadata,
      e.created_at as event_created_at,
      e.updated_at as event_updated_at,
      m.id as market_id,
      m.venue as market_venue,
      m.venue_market_id,
      m.title as market_title,
      m.description as market_description,
      m.market_type,
      m.duration_minutes as market_duration_minutes,
      m.status as market_status,
      pm.accepting_orders as pm_accepting_orders,
      pm.neg_risk as pm_neg_risk,
      coalesce(pm.neg_risk_market_id, pm.raw->>'negRiskMarketID') as pm_neg_risk_market_id,
      pm_parent.condition_id as pm_neg_risk_parent_condition_id,
      pm.neg_risk_request_id as pm_neg_risk_request_id,
      pm.question_id as pm_question_id,
      m.open_time,
      m.close_time,
      m.expiration_time,
      m.volume_24h,
      m.volume_total,
      m.open_interest,
      m.liquidity,
      m.best_bid,
      m.best_ask,
      yes_top.best_bid as best_bid_yes,
      yes_top.best_ask as best_ask_yes,
      yes_top.ts as top_ts_yes,
      no_top.best_bid as best_bid_no,
      no_top.best_ask as best_ask_no,
      no_top.ts as top_ts_no,
      m.last_price,
      m.outcomes,
      mt.token_yes,
      mt.token_no,
      m.clob_token_ids,
      m.condition_id,
      m.resolved_outcome,
      m.resolved_outcome_pct,
      m.slug as market_slug,
      m.category as market_category,
      m.image as market_image,
      m.icon as market_icon,
      m.metadata as market_metadata,
      m.created_at as market_created_at,
      m.updated_at as market_updated_at
    FROM unified_events e
    LEFT JOIN unified_markets m ON m.event_id = e.id
      AND (
        e.status <> 'ACTIVE'
        OR m.status = 'ACTIVE'
        OR (
          $2::text is not null
          AND (
            m.id = $2::text
            OR m.slug = $2::text
            OR m.venue_market_id = $2::text
          )
        )
      )
      AND ${supportedLimitlessMarketExpr}
    LEFT JOIN LATERAL (
      select
        ${canonicalMarketTokenIdSql("m", "YES")} as token_yes,
        ${canonicalMarketTokenIdSql("m", "NO")} as token_no
    ) mt on true
    LEFT JOIN LATERAL (
      select ts, best_bid, best_ask
      from unified_token_top_latest
      where token_id = mt.token_yes
        and ${visibleTopSql}
      limit 1
    ) yes_top on true
    LEFT JOIN LATERAL (
      select ts, best_bid, best_ask
      from unified_token_top_latest
      where token_id = mt.token_no
        and ${visibleTopSql}
      limit 1
    ) no_top on true
    LEFT JOIN polymarket_markets pm
      ON m.venue = 'polymarket' AND pm.id = m.venue_market_id
    LEFT JOIN polymarket_markets pm_parent
      ON pm_parent.question_id = coalesce(pm.neg_risk_market_id, pm.raw->>'negRiskMarketID')
    WHERE e.id = $1 OR (e.venue_event_id = $1 AND ${listedVenueSql("e")})
    ORDER BY m.volume_24h DESC NULLS LAST, m.liquidity DESC NULLS LAST, m.venue_market_id
  `;

  const { rows } = await pool.query<EventDetailsRow>(eventSql, [
    eventId,
    selectedMarketId?.trim() || null,
  ]);
  return rows;
}

export async function fetchMarketSignalPricingByIds(
  pool: Pool,
  marketIds: string[],
): Promise<MarketSignalPricingRow[]> {
  const uniqueIds = Array.from(
    new Set(marketIds.map((marketId) => marketId.trim()).filter(Boolean)),
  );
  if (uniqueIds.length === 0) return [];

  const sql = `
    SELECT
      m.id as market_id,
      m.venue,
      m.status as market_status,
      pm.accepting_orders as pm_accepting_orders,
      m.close_time,
      m.expiration_time,
      e.end_date as event_end_time,
      m.best_bid,
      m.best_ask,
      mt.token_yes,
      mt.token_no,
      yes_top.best_bid as best_bid_yes,
      yes_top.best_ask as best_ask_yes,
      yes_top.ts as top_ts_yes,
      no_top.best_bid as best_bid_no,
      no_top.best_ask as best_ask_no,
      no_top.ts as top_ts_no,
      m.last_price,
      m.metadata as market_metadata,
      m.resolved_outcome,
      m.resolved_outcome_pct
    FROM unified_markets m
    LEFT JOIN LATERAL (
      select
        ${canonicalMarketTokenIdSql("m", "YES")} as token_yes,
        ${canonicalMarketTokenIdSql("m", "NO")} as token_no
    ) mt on true
    LEFT JOIN LATERAL (
      select ts, best_bid, best_ask
      from unified_token_top_latest
      where token_id = mt.token_yes
        and ${visibleTopSql}
      limit 1
    ) yes_top on true
    LEFT JOIN LATERAL (
      select ts, best_bid, best_ask
      from unified_token_top_latest
      where token_id = mt.token_no
        and ${visibleTopSql}
      limit 1
    ) no_top on true
    LEFT JOIN polymarket_markets pm
      ON m.venue = 'polymarket' AND pm.id = m.venue_market_id
    LEFT JOIN unified_events e
      ON e.id = m.event_id
    WHERE m.id = any($1::text[])
  `;

  const { rows } = await pool.query<MarketSignalPricingRow>(sql, [uniqueIds]);
  return rows;
}

export type MarketByTokenRow = {
  token_id: string;
  asset_context?: PolymarketAssetContext | null;
  side: string | null;
  market_id: string;
  venue: string;
  venue_market_id: string;
  market_title: string | null;
  market_description: string | null;
  market_type: string | null;
  market_duration_minutes: number | null;
  market_status: string | null;
  pm_accepting_orders: boolean | null;
  pm_neg_risk: boolean | null;
  pm_neg_risk_market_id: string | null;
  pm_neg_risk_parent_condition_id: string | null;
  pm_neg_risk_request_id: string | null;
  pm_question_id: string | null;
  open_time: unknown;
  close_time: unknown;
  expiration_time: unknown;
  volume_24h: unknown;
  volume_total: unknown;
  open_interest: unknown;
  liquidity: unknown;
  best_bid: unknown;
  best_ask: unknown;
  best_bid_yes: unknown;
  best_ask_yes: unknown;
  top_ts_yes: unknown;
  best_bid_no: unknown;
  best_ask_no: unknown;
  top_ts_no: unknown;
  last_price: unknown;
  outcomes: string | null;
  token_yes: string | null;
  token_no: string | null;
  clob_token_ids: string | null;
  condition_id: string | null;
  market_ledger: string | null;
  settlement_mint: string | null;
  is_initialized: boolean | null;
  redemption_status: string | null;
  resolved_outcome: string | null;
  resolved_outcome_pct: unknown;
  slug: string | null;
  market_category: string | null;
  market_image: string | null;
  market_icon: string | null;
  market_metadata: unknown;
  created_at: unknown;
  updated_at: unknown;
  event_id: string | null;
  event_venue: string | null;
  venue_event_id: string | null;
  event_title: string | null;
  event_description: string | null;
  event_category: string | null;
  event_status: string | null;
  event_duration_minutes: number | null;
  start_date: unknown;
  end_date: unknown;
  event_volume_total: unknown;
  event_volume_24h: unknown;
  event_liquidity: unknown;
  event_open_interest: unknown;
  event_slug: string | null;
  event_image: string | null;
  event_icon: string | null;
  event_metadata: unknown;
};

export async function fetchMarketsByTokenIds(
  pool: Pool,
  inputs: {
    tokenIds: string[];
    venue?: string;
    includeTop?: boolean;
    /** Only an already verified durable holding context may supply this. */
    marketAssetBinding?: { marketId: string; side: "YES" | "NO" };
    /** Server-resolved durable position contexts, never raw client metadata. */
    marketAssetContexts?: readonly PolymarketAssetContext[];
  },
): Promise<MarketByTokenRow[]> {
  if (inputs.tokenIds.length === 0) return [];

  const params: PgParams = [inputs.tokenIds];
  const rawLimitlessLookupSql =
    inputs.venue === "limitless"
      ? `
        union all
        select
          t.token_id,
          'limitless:' || t.token_id as lookup_token_id,
          t.ordinality,
          1 as lookup_rank
        from input_tokens t
        where t.token_id not like '%:%'
      `
      : "";
  let venueClause = "";
  if (inputs.venue) {
    params.push(inputs.venue);
    venueClause = `and m.venue = $${params.length}`;
  }
  const venueRankSql = (alias: string) =>
    inputs.venue ? `case when ${alias}.venue = $2 then 0 else 1 end` : "0";
  const frozenBindingSql = inputs.marketAssetContexts
    ? (() => {
        params.push(JSON.stringify(inputs.marketAssetContexts));
        return `select frozen_row.asset_context->>'assetId' as token_id,
          case frozen_row.asset_context->>'outcomeIndex' when '0' then 'YES' else 'NO' end as side,
          market_row.id as market_id, frozen_row.ordinality,
          0 as lookup_rank, 0 as venue_rank, market_row.updated_at, 0 as source_rank,
          frozen_row.asset_context,
          frozen_row.asset_context->>'positionContract' as position_contract
          from jsonb_array_elements($${params.length}::jsonb) with ordinality
            as frozen_row(asset_context, ordinality)
          join unified_markets market_row on market_row.id = frozen_row.asset_context->>'marketId'
          where market_row.venue = 'polymarket'
            and frozen_row.asset_context->>'assetId' = any($1::text[])`;
      })()
    : inputs.marketAssetBinding
      ? (() => {
          params.push(
            inputs.marketAssetBinding.marketId,
            inputs.marketAssetBinding.side,
          );
          return `select input_row.token_id, $${params.length}::text as side,
          market_row.id as market_id, input_row.ordinality,
          0 as lookup_rank, 0 as venue_rank, market_row.updated_at, 0 as source_rank
          from input_tokens input_row join unified_markets market_row
            on market_row.id = $${params.length - 1}`;
        })()
      : null;

  const includeTop = inputs.includeTop ?? true;
  const topSelect = includeTop
    ? `yes_top.best_bid as best_bid_yes,
      yes_top.best_ask as best_ask_yes,
      yes_top.ts as top_ts_yes,
      no_top.best_bid as best_bid_no,
      no_top.best_ask as best_ask_no,
      no_top.ts as top_ts_no,`
    : `null::numeric as best_bid_yes,
      null::numeric as best_ask_yes,
      null::timestamptz as top_ts_yes,
      null::numeric as best_bid_no,
      null::numeric as best_ask_no,
      null::timestamptz as top_ts_no,`;
  const topJoins = includeTop
    ? `left join lateral (
      select ts, best_bid, best_ask
      from unified_token_top_latest
      where token_id = token_yes.token_id
        and ${visibleTopSql}
      limit 1
    ) yes_top on true
    left join lateral (
      select ts, best_bid, best_ask
      from unified_token_top_latest
      where token_id = token_no.token_id
        and ${visibleTopSql}
      limit 1
    ) no_top on true`
    : "";

  const negRiskParentSelect = `pm_parent.condition_id as pm_neg_risk_parent_condition_id,`;
  const negRiskParentJoin = `left join polymarket_markets pm_parent
      on pm_parent.question_id = coalesce(pm.neg_risk_market_id, pm.raw->>'negRiskMarketID')`;

  const sql = `
    with input_tokens as (
      select token_id, min(ordinality) as ordinality
      from unnest($1::text[]) with ordinality as t(token_id, ordinality)
      where token_id is not null and token_id <> ''
      group by token_id
    ),
    lookup_tokens as (
      select
        t.token_id,
        t.token_id as lookup_token_id,
        t.ordinality,
        0 as lookup_rank
      from input_tokens t

      union all

      select
        t.token_id,
        substring(t.token_id from 11) as lookup_token_id,
        t.ordinality,
        1 as lookup_rank
      from input_tokens t
      where t.token_id like 'limitless:%'

      ${rawLimitlessLookupSql}
    ),
    token_matches as (
      ${
        frozenBindingSql ??
        `
      select
        lt.token_id,
        upper(umt.outcome_side) as side,
        umt.market_id,
        lt.ordinality,
        lt.lookup_rank,
        ${venueRankSql("umt")} as venue_rank,
        umt.updated_at,
        0 as source_rank
      from lookup_tokens lt
      join unified_market_tokens umt
        on umt.token_id = lt.lookup_token_id
      where umt.outcome_side is not null

      union all

      select
        lt.token_id,
        upper(ut.side) as side,
        ut.market_id,
        lt.ordinality,
        lt.lookup_rank,
        ${venueRankSql("ut")} as venue_rank,
        ut.updated_at,
        1 as source_rank
      from lookup_tokens lt
      join unified_tokens ut
        on ut.token_id = lt.lookup_token_id
      where ut.side is not null

      union all

      select
        lt.token_id,
        'YES' as side,
        m_yes.id as market_id,
        lt.ordinality,
        lt.lookup_rank,
        ${venueRankSql("m_yes")} as venue_rank,
        m_yes.updated_at,
        2 as source_rank
      from lookup_tokens lt
      join unified_markets m_yes
        on m_yes.token_yes = lt.lookup_token_id

      union all

      select
        lt.token_id,
        'NO' as side,
        m_no.id as market_id,
        lt.ordinality,
        lt.lookup_rank,
        ${venueRankSql("m_no")} as venue_rank,
        m_no.updated_at,
        2 as source_rank
      from lookup_tokens lt
      join unified_markets m_no
        on m_no.token_no = lt.lookup_token_id
      `
      }
    ),
    ranked_token_matches as (
      select *
      from (
        select
          token_matches.*,
          row_number() over (
            partition by token_matches.token_id${inputs.marketAssetContexts ? ", token_matches.position_contract" : ""}
            order by
              token_matches.lookup_rank asc,
              token_matches.venue_rank asc,
              token_matches.updated_at desc nulls last,
              token_matches.source_rank asc,
              token_matches.market_id asc
          ) as match_rank
        from token_matches
        where token_matches.side in ('YES', 'NO')
      ) ranked
      where ranked.match_rank = 1
    )
    select
      tm.token_id,
      tm.side,
      ${inputs.marketAssetContexts ? "tm.asset_context" : "null::jsonb"} as asset_context,
      m.id as market_id,
      m.venue,
      m.venue_market_id,
      m.title as market_title,
      m.description as market_description,
      m.market_type,
      m.duration_minutes as market_duration_minutes,
      m.status as market_status,
      pm.accepting_orders as pm_accepting_orders,
      pm.neg_risk as pm_neg_risk,
      coalesce(pm.neg_risk_market_id, pm.raw->>'negRiskMarketID') as pm_neg_risk_market_id,
      ${negRiskParentSelect}
      pm.neg_risk_request_id as pm_neg_risk_request_id,
      pm.question_id as pm_question_id,
      m.open_time,
      m.close_time,
      m.expiration_time,
      m.volume_24h,
      m.volume_total,
      m.open_interest,
      m.liquidity,
      m.best_bid,
      m.best_ask,
      ${topSelect}
      m.last_price,
      m.outcomes,
      token_yes.token_id as token_yes,
      token_no.token_id as token_no,
      ${
        inputs.marketAssetContexts
          ? `jsonb_build_array(
        coalesce(frozen_yes.asset_id, case when tm.side = 'YES' then tm.token_id end),
        coalesce(frozen_no.asset_id, case when tm.side = 'NO' then tm.token_id end)
      )::text`
          : "m.clob_token_ids"
      } as clob_token_ids,
      coalesce(m.condition_id, pm.condition_id) as condition_id,
      m.market_ledger,
      m.settlement_mint,
      m.is_initialized,
      m.redemption_status,
      m.resolved_outcome,
      m.resolved_outcome_pct,
      m.slug,
      m.category as market_category,
      m.image as market_image,
      m.icon as market_icon,
      m.metadata as market_metadata,
      m.created_at,
      m.updated_at,
      e.id as event_id,
      e.venue as event_venue,
      e.venue_event_id,
      e.title as event_title,
      e.description as event_description,
      e.category as event_category,
      e.status as event_status,
      e.duration_minutes as event_duration_minutes,
      e.start_date,
      e.end_date,
      e.volume_total as event_volume_total,
      e.volume_24h as event_volume_24h,
      e.liquidity as event_liquidity,
      e.open_interest as event_open_interest,
      e.slug as event_slug,
      e.image as event_image,
      e.icon as event_icon,
      e.metadata as event_metadata
    from ranked_token_matches tm
    join unified_markets m on m.id = tm.market_id
    ${
      inputs.marketAssetContexts
        ? `left join lateral (
      select binding_row.asset_id from polymarket_asset_bindings binding_row
      where binding_row.chain_id = 137 and binding_row.market_id = m.id
        and binding_row.position_contract = lower(tm.position_contract)
        and binding_row.condition_id = lower(tm.asset_context->>'conditionId')
        and binding_row.outcome_index = 0
      limit 1
    ) frozen_yes on true
    left join lateral (
      select binding_row.asset_id from polymarket_asset_bindings binding_row
      where binding_row.chain_id = 137 and binding_row.market_id = m.id
        and binding_row.position_contract = lower(tm.position_contract)
        and binding_row.condition_id = lower(tm.asset_context->>'conditionId')
        and binding_row.outcome_index = 1
      limit 1
    ) frozen_no on true`
        : ""
    }
    left join lateral (
      select umt.token_id
      from unified_market_tokens umt
      where umt.market_id = m.id
        and umt.outcome_side = 'YES'
      order by umt.updated_at desc nulls last, umt.token_id asc
      limit 1
    ) token_yes on true
    left join lateral (
      select umt.token_id
      from unified_market_tokens umt
      where umt.market_id = m.id
        and umt.outcome_side = 'NO'
      order by umt.updated_at desc nulls last, umt.token_id asc
      limit 1
    ) token_no on true
    ${topJoins}
    left join polymarket_markets pm
      on pm.id = m.venue_market_id and m.venue = 'polymarket'
    ${negRiskParentJoin}
    left join unified_events e on e.id = m.event_id
    where true
    ${venueClause}
    order by tm.ordinality
  `;

  const { rows } = await pool.query<MarketByTokenRow>(sql, params);
  return rows;
}
