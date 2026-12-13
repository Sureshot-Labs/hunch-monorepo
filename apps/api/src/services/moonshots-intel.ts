import { MOON_MAX_ASK, MOON_MIN_ASK } from "@hunch/shared";
import type { DiscoveryRepository } from "../repos/discovery.js";
import { publicSourcesSql } from "../repos/trader-collections.js";
import { IDEAS_MS, MOON_MIN_HORIZON_DAYS } from "./moonshots-domain.js";

// One pass over the last day's changes. Do not pre-filter by delta price:
// a later reduction at another price must cancel the earlier increase.
// The creation clock matters for replay: a 12:00 snapshot can arrive at 12:40.
export function moonFlowCtes(at: "$1::timestamptz" | "statement_timestamp()") {
  return `wallet_changes AS MATERIALIZED (
 SELECT d.market_id,d.outcome_side,d.wallet_id,
 sum(CASE WHEN d.action='BUY' THEN abs(d.delta_shares) WHEN d.action='SELL' THEN -abs(d.delta_shares) END) AS net_shares
 FROM wallet_activity_events d
 WHERE d.venue='polymarket' AND d.activity_type='delta' AND d.source='snapshot_delta'
 ${at === "$1::timestamptz" ? "AND d.market_id IN (SELECT market_id FROM base_cases)" : ""}
 AND d.metadata->>'snapshotSource' IN ${publicSourcesSql}
 AND d.delta_shares > '-Infinity'::numeric AND d.delta_shares < 'Infinity'::numeric
 AND d.occurred_at >= ${at}-interval '24 hours' AND d.occurred_at < ${at} AND d.created_at<=${at}
 AND d.outcome_side IN ('YES','NO')
 GROUP BY d.wallet_id,d.market_id,d.outcome_side
), rising AS MATERIALIZED (
 SELECT market_id,outcome_side,count(*) FILTER (WHERE net_shares>0)::int AS increases,count(*) FILTER (WHERE net_shares<0)::int AS decreases
 FROM wallet_changes GROUP BY market_id,outcome_side
 HAVING count(*) FILTER (WHERE net_shares>0)>=2 AND count(*) FILTER (WHERE net_shares>0)>count(*) FILTER (WHERE net_shares<0)
)`;
}

// A wallet is a lead, not evidence. The normal hydrator still validates rules,
// acceptance, token generation, side, and fresh depth before publication.
// A clock expression lets even a generic plan estimate the live time range;
// an opaque timestamp parameter led PG16 to walk the venue/market index.
export const MOON_FLOW_SQL = `WITH ${moonFlowCtes("statement_timestamp()")}, flow_candidates AS (
SELECT r.market_id,r.outcome_side,m.event_id,r.increases,r.decreases,
 r.outcome_side='YES' AS cheap_yes,r.outcome_side='NO' AS cheap_no
FROM rising r JOIN unified_markets m ON m.id=r.market_id
JOIN unified_events e ON e.id=m.event_id
JOIN polymarket_markets pm ON pm.id=m.venue_market_id
JOIN LATERAL (SELECT umt.token_id FROM unified_market_tokens umt
 WHERE umt.market_id=m.id AND umt.outcome_side=r.outcome_side
 ORDER BY umt.updated_at DESC NULLS LAST,umt.token_id LIMIT 1) tok ON true
JOIN unified_token_top_latest q ON q.token_id=tok.token_id
WHERE m.status='ACTIVE' AND m.venue='polymarket' AND e.status='ACTIVE' AND m.resolved_outcome IS NULL AND m.resolved_outcome_pct IS NULL
 AND pm.accepting_orders IS TRUE AND pm.closed IS NOT TRUE AND pm.archived IS NOT TRUE AND pm.active IS NOT FALSE
 AND concat_ws(' ',m.category,e.title) !~* '\\m(sports?|esports?|Oscars?|Grammys?|Emmys?|awards? (show|ceremony))\\M'
 AND m.expiration_time IS NOT NULL AND least(m.expiration_time,m.close_time,e.end_date)>=statement_timestamp()+interval '${MOON_MIN_HORIZON_DAYS} days'
 AND q.best_ask BETWEEN ${MOON_MIN_ASK} AND ${MOON_MAX_ASK} AND q.best_bid>0 AND q.best_bid<q.best_ask AND (q.best_ask-q.best_bid)*8<=q.best_bid+q.best_ask
)
SELECT json_agg(f ORDER BY f.increases DESC,f.decreases,f.market_id,f.outcome_side) AS siblings
FROM flow_candidates f GROUP BY f.event_id ORDER BY max(f.increases) DESC,f.event_id LIMIT 80`;

export async function readMoonFlow(repo: Pick<DiscoveryRepository, "query">) {
  try {
    const families = await repo.query(
      MOON_FLOW_SQL,
      [],
      undefined,
      "moon_flow",
    );
    const rows: Record<string, unknown>[] = families.flatMap(
      (f) => f.siblings as Record<string, unknown>[],
    );
    return { rows, failed: false };
  } catch {
    return { rows: [], failed: true };
  }
}

// Reserve only part of the existing priority page. Keep two leaders and
// rotate other families so one multi-outcome event cannot consume every slot.
export function moonFlowPage(
  rows: readonly Record<string, unknown>[],
  now: number,
) {
  const grouped = new Map<unknown, Record<string, unknown>[]>();
  for (const row of rows) {
    const siblings = grouped.get(row.event_id) ?? [];
    siblings.push(row);
    grouped.set(row.event_id, siblings);
  }
  const families = [...grouped.values()];
  const tick = Math.floor(now / IDEAS_MS);
  const page = families.slice(0, 2).map((group) => group[tick % group.length]);
  const rotating = families.slice(2);
  const width = Math.min(4, rotating.length);
  for (let n = 0; n < width; n++) {
    const slot = tick * width + n;
    const group = rotating[slot % rotating.length];
    // Advance a sibling once per visit, not per global tick: using
    // tick % 2 would starve one sibling of a family seen every other tick.
    page.push(group[Math.floor(slot / rotating.length) % group.length]);
  }
  return page;
}
