import type { PgParam, PgParams } from "../server-types.js";
import type { FeedInputs } from "../repos/unified-read.js";
import { activeBookSql } from "./book-sql.js";
import { WORLD_SCALE } from "./metrics.js";

// Trending features up to ten catalog picks among the first fifty results.
// The dedicated World tab remains unbounded. Never compare venue-specific
// liquidity or volume units with executable venues' USD rankings.
export const catalogHighlights = 10;

export function trendingWindow(offset: number, limit: number, count: number) {
  // One bounded look-behind handles either list ending even mid-page.
  const start = Math.max(0, offset - count);
  return {
    offset: start,
    limit: limit + offset - start,
    merge<T>(ranked: T[], catalog: T[]) {
      const page = ranked.slice();
      catalog.forEach((card, index) => {
        const position = 2 + 5 * index;
        // Include picks before the window in its coordinate system.
        page.splice(Math.max(0, position - start), 0, card);
      });
      return page.slice(offset - start, offset - start + limit);
    },
  };
}

// World keys are adjacent in the token_id B-tree. A closed, single-key range
// avoids random hash-index reads for the many markets without a live book.
// token_id is the primary key, so checking venue and freshness after LIMIT
// cannot hide another qualifying row.
function worldTop(side: "yes" | "no") {
  const alias = side === "yes" ? "y" : "n";
  const token = `m.token_${side}`;
  return `
    left join lateral (
      select venue, ts, best_bid, best_ask
      from unified_token_top_latest
      where token_id between ${token} and ${token}
      order by token_id
      limit 1
    ) ${alias} on ${alias}.venue='world' and ${alias}.ts>=now()-interval '75 seconds'`;
}

const yesTop = worldTop("yes");
const tops = yesTop + worldTop("no");

// Discovery is not an orderability filter. Keep its narrow active-only
// candidate set separate from the trading ranker, but share the feed DTO,
// observed book, pagination, cache, demand signals and event grouping.
export function worldDiscoveryQuery(i: FeedInputs) {
  const values: PgParams = [];
  const param = (v: PgParam) => "$" + values.push(v);
  const filters = [activeBookSql, "e.venue='world'"];
  if (i.minVol > 0)
    filters.push(
      "m.volume_total>=" + param(i.minVol) + "::numeric * " + WORLD_SCALE,
    );
  if (i.minLiquidity > 0)
    filters.push("m.id=any(" + param(i.marketIds ?? []) + "::text[])");
  const terms = [
    ...new Set(i.q?.trim().toLowerCase().split(/\s+/).filter(Boolean)),
  ];
  if (terms.length)
    filters.push(`not exists(
    select 1 from unnest(${param(terms)}::text[]) as search_terms(term_value)
    where strpos(lower(concat_ws(' ',m.title,e.title,m.venue_market_id)),term_value)=0)`);
  const categories = i.categories?.length
    ? i.categories
    : i.category
      ? [i.category]
      : [];
  if (categories.length)
    filters.push(
      "lower(e.category)=any(" +
        param(categories.map((c) => c.toLowerCase())) +
        "::text[])",
    );
  if (i.durationMinutes?.length)
    filters.push(
      "m.duration_minutes=any(" + param(i.durationMinutes) + "::int[])",
    );
  if (i.filter === "newest")
    filters.push("m.open_time>=" + param(i.sevenDaysAgo) + "::timestamptz");
  if (i.filter === "endingsoon")
    filters.push(
      "m.close_time<=" + param(i.sevenDaysFromNow) + "::timestamptz",
    );
  if (i.endWithin) filters.push("m.close_time<=" + param(i.endWithin));
  if (i.ageSince) filters.push("m.open_time>=" + param(i.ageSince));
  const needsProbability = i.minProb != null || i.maxProb != null;
  const candidateTops = needsProbability
    ? tops
    : i.maxSpread != null
      ? yesTop
      : "";
  if (needsProbability) {
    const yes = "(y.best_bid+y.best_ask)/2";
    const no = "1-(n.best_bid+n.best_ask)/2";
    filters.push(
      `coalesce(abs((${yes})-(${no})),0)<=0.02 and coalesce(${yes},${no}) between ${param(i.minProb ?? 0)} and ${param(i.maxProb ?? 1)}`,
    );
  }
  if (i.maxSpread != null)
    filters.push("y.best_ask-y.best_bid<=" + param(i.maxSpread));
  const ascending =
    i.filter === "endingsoon" || (!i.filter && i.sortDir === "asc");
  const sort = ascending ? "asc" : "desc";
  const metric =
    i.filter === "newest"
      ? "extract(epoch from m.open_time)"
      : i.filter === "endingsoon" || i.sort === "time"
        ? "extract(epoch from m.close_time)"
        : i.sort === "totalvol"
          ? "m.volume_total"
          : i.sort === "openinterest"
            ? "m.open_interest"
            : i.sort === "liquidity"
              ? "m.liquidity"
              : "m.volume_24h";
  const scope =
    i.eventScope === "grouped"
      ? "sibling_count>1"
      : i.eventScope === "single"
        ? "sibling_count=1"
        : "true";
  const sql = `
  with world_candidates as materialized (
    select m.id as market_key,m.event_id,${metric} as ranking_value,
      count(*) over (partition by m.event_id) as sibling_count
    from unified_markets m
    -- Keep the parent lookup keyed by id. Before ANALYZE sees a new venue,
    -- flattening this join can rescan every World event for each market.
    join lateral (
      select parent.venue, parent.title, parent.category
      from unified_events parent
      where parent.id = m.event_id
      offset 0
    ) e on true
    ${candidateTops}
    where ${filters.join(" and ")}
  ), world_page as materialized (
    select ${i.view === "markets" ? "market_key" : "event_id"} as page_key,
      ${ascending ? "min" : "max"}(ranking_value) as page_score
    from world_candidates where ${scope}
    group by 1 order by page_score ${sort} nulls last,page_key
    limit ${param(i.limit)} offset ${param(i.offset)}
  )
  select e.id as event_id,e.title as event_title,e.duration_minutes as event_duration_minutes,
    e.category,min(m.open_time) over (partition by p.page_key) as start_date,
    max(m.close_time) over (partition by p.page_key) as end_date,
    e.liquidity as event_liquidity,e.liquidity as event_liquidity_display,
    e.volume_total as event_volume,e.volume_24h as event_volume_24h,e.volume_total as event_volume_display,
    e.open_interest as event_open_interest,e.slug as event_slug,e.image as event_image,e.icon as event_icon,
    m.id as market_uuid,m.venue,m.venue_market_id,m.title as market_title,m.market_type,m.duration_minutes as market_duration_minutes,
    m.status as market_status,m.open_time as market_open_time,m.close_time as market_close_time,
    m.expiration_time as market_expiration_time,m.volume_24h,m.volume_total,m.volume_total as volume_display,
    m.open_interest,m.liquidity,m.liquidity as liquidity_display,
    market_change.change_24h,
    y.best_bid as best_bid_yes,y.best_ask as best_ask_yes,y.ts as top_ts_yes,
    n.best_bid as best_bid_no,n.best_ask as best_ask_no,n.ts as top_ts_no,
    m.outcomes,m.token_yes,m.token_no,m.slug as market_slug,m.category as market_category,
    m.image as market_image,m.icon as market_icon,m.updated_at as last_update,m.created_at as market_created_at
  from world_page p join world_candidates c on c.${i.view === "markets" ? "market_key" : "event_id"}=p.page_key
  join unified_markets m on m.id=c.market_key
  join unified_events e on e.id=c.event_id
  left join unified_market_change_24h market_change
    on market_change.market_id=m.id and market_change.calculation_version=2
  ${tops}
  order by p.page_score ${sort} nulls last,p.page_key,c.ranking_value ${sort} nulls last,c.market_key`;
  return { sql, values };
}
