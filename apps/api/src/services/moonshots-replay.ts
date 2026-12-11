import { moonFlowCtes } from "./moonshots-intel.js";
import { z } from "zod";
import { reviewKey } from "./moonshots-review.js";
import { IDEAS_MS } from "./moonshots-domain.js";

// Offline only. Historical hourly tops are a proxy, not fills. Never backfill
// a missing book with current liquidity, or use a later article for the anchor.
export const MOON_REPLAY_SQL = `WITH
quote_sample AS MATERIALIZED (
 SELECT b.bucket+interval '1 hour' AS seen_at,b.token_id,
 b.avg_best_bid AS bid_px,b.avg_best_ask AS ask_px
 FROM unified_book_top_1h b
 WHERE b.venue='polymarket' AND b.bucket=$1::timestamptz-interval '1 hour'
 AND b.avg_best_ask BETWEEN 0.005 AND 0.1 AND b.avg_best_bid>0 AND b.avg_best_bid<b.avg_best_ask
 AND (b.avg_best_ask-b.avg_best_bid)*8<=b.avg_best_bid+b.avg_best_ask
), base_cases AS MATERIALIZED (
 SELECT q.*,m.id AS market_id,ut.side,m.event_id,least(m.expiration_time,m.close_time,e.end_date) AS deadline_at,
 concat_ws(' ',m.category,e.title) ~* '\\m(sports?|esports?|Oscars?|Grammys?|Emmys?|awards? (show|ceremony))\\M' AS excluded_topic,
 left(concat_ws(' / ',e.title,m.title),180) AS market_title
 FROM quote_sample q LEFT JOIN unified_tokens ut ON ut.token_id=q.token_id
 AND ut.created_at<=q.seen_at AND ut.venue='polymarket' AND ut.side IN ('YES','NO')
 LEFT JOIN unified_markets m ON m.id=ut.market_id AND m.venue='polymarket' AND m.created_at_db<=q.seen_at
 LEFT JOIN unified_events e ON e.id=m.event_id
 ORDER BY q.token_id LIMIT 501
), ${moonFlowCtes("$1::timestamptz")}, recent_reports AS MATERIALIZED (
 SELECT t.target_id AS event_key,
 count(DISTINCT nullif(lower(src.fact->>'source_domain'),'')) AS publishers,
 count(DISTINCT nullif(lower(src.fact->>'headline'),'')) AS headlines
 FROM ai_notes n JOIN ai_note_targets t ON t.note_id=n.id AND t.target_kind='event'
 CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(n.model_meta->'evidence_refs')='array'
 THEN n.model_meta->'evidence_refs' ELSE '[]'::jsonb END) AS src(fact)
 WHERE n.producer_type='map_signals' AND n.created_at>=$1::timestamptz-interval '72 hours'
 AND n.created_at<=$1::timestamptz AND t.created_at BETWEEN $1::timestamptz-interval '72 hours' AND $1::timestamptz
 AND src.fact->>'confirmation'='confirmed'
 AND t.target_id IN (SELECT event_id FROM base_cases)
 GROUP BY t.target_id
)
SELECT json_build_object('anchor',a.seen_at,'market',a.market_id,'event',a.event_id,'side',a.side,
 'token',a.token_id::text,'title',a.market_title,'ask',a.ask_px,'bid',a.bid_px,
 'catalogHours',extract(epoch FROM (a.deadline_at-a.seen_at))/3600,'catalogExcludedTopic',a.excluded_topic,
 'flow',coalesce(r.increases,0),'publishers',coalesce(n.publishers,0),'headlines',coalesce(n.headlines,0),
 'observed',h.bid_hours,'peak24',h.peak24,'peak72',h.peak72,
 'capped',(SELECT count(*) FROM base_cases)>500) AS audit_row
FROM base_cases a LEFT JOIN rising r ON r.market_id=a.market_id AND r.outcome_side=a.side
LEFT JOIN recent_reports n ON n.event_key=a.event_id
CROSS JOIN LATERAL (
 SELECT count(b.avg_best_bid) AS bid_hours,
 max(b.avg_best_bid) FILTER(WHERE b.bucket<$1::timestamptz+interval '24 hours') AS peak24,
 max(b.avg_best_bid) AS peak72
 FROM unified_book_top_1h b WHERE b.token_id=a.token_id AND b.venue='polymarket'
 AND b.bucket>=$1::timestamptz AND b.bucket<$1::timestamptz+interval '72 hours'
 AND b.bucket+interval '1 hour'<=statement_timestamp()
) h ORDER BY a.token_id LIMIT 500`;

export function replaySql(at: string) {
  if (
    !/^\d{4}-\d\d-\d\dT\d\d:00:00Z$/.test(at) ||
    !Number.isFinite(Date.parse(at)) ||
    new Date(at).toISOString() !== at.replace("Z", ".000Z") ||
    Date.parse(at) > Date.now() - 72 * 3600000
  )
    throw Error(
      "Use a full UTC hour at least 72 hours ago: YYYY-MM-DDTHH:00:00Z",
    );
  return `BEGIN READ ONLY;
SET LOCAL statement_timeout='15s';
SET LOCAL lock_timeout='800ms';
SET LOCAL max_parallel_workers_per_gather=0;
${MOON_REPLAY_SQL.replaceAll("$1::timestamptz", "'" + at + "'::timestamptz")};
ROLLBACK;`;
}

const rowSchema = z.object({
  anchor: z.string().datetime({ offset: true }),
  market: z.string().nullable(),
  side: z.enum(["YES", "NO"]).nullable(),
  event: z.string().nullable(),
  token: z.string(),
  title: z.string(),
  ask: z.number().positive(),
  bid: z.number().positive(),
  catalogHours: z.number().nullable(),
  catalogExcludedTopic: z.boolean(),
  flow: z.number().nullable(),
  publishers: z.number().nullable(),
  headlines: z.number().nullable(),
  observed: z.number(),
  peak24: z.number().nullable(),
  peak72: z.number().nullable(),
  capped: z.boolean(),
});
const traceSchema = z.object({
  at: z.number(),
  omitted: z.boolean(),
  stages: z.record(z.string(), z.array(z.string())),
});
const pickSchema = z.object({ at: z.string().datetime(), id: z.string() });
export function replayReport(lines: string[]) {
  const traces: z.infer<typeof traceSchema>[] = [];
  const picks = new Map<string, number>();
  const rows = new Map<string, z.infer<typeof rowSchema>>();
  for (const line of lines) {
    if (!line.trim()) continue;
    const raw = JSON.parse(line.replace(/^[^{}]*\[moonshots:review\] /, ""));
    if (raw.stages) traces.push(traceSchema.parse(raw));
    else if (raw.id) {
      const { id, at } = pickSchema.parse(raw);
      const [market, side, generation, token] = id.split("/");
      if (!market || !side || !generation || !token)
        throw Error("Invalid publication identity");
      const key = reviewKey(market, side, token);
      picks.set(key, Math.min(picks.get(key) ?? Infinity, Date.parse(at)));
    } else {
      const r = rowSchema.parse(raw);
      const key = [Date.parse(r.anchor), r.token].join("/");
      if (r.market || !rows.get(key)?.market) rows.set(key, r);
    }
  }
  traces.sort((a, b) => b.at - a.at);
  return [...rows.values()].map((r) => {
    const at = Date.parse(r.anchor),
      key = r.market && r.side ? reviewKey(r.market, r.side, r.token) : "";
    const recent = traces.filter(
      (t) => t.at <= at && at - t.at <= 2 * IDEAS_MS,
    );
    const trace = recent.find((t) => t.stages[key]?.length);
    const published = picks.get(key);
    return {
      ...r,
      band: r.ask <= 0.05 ? "0.5-5" : r.ask <= 0.08 ? "5-8" : "8-10",
      metadataBasis: "current_catalog_not_as_of",
      signalBasis: "retained_observations_not_immutable",
      flow: r.market ? r.flow : null,
      publishers: r.event ? r.publishers : null,
      headlines: r.event ? r.headlines : null,
      catalogHorizon:
        r.catalogHours === null
          ? "unknown"
          : r.catalogHours < 48
            ? "<48h"
            : r.catalogHours < 168
              ? "48h-7d"
              : "7d+",
      classification:
        r.peak72 === null
          ? "unknown"
          : r.peak72 >= 2 * r.ask
            ? "spike"
            : r.observed !== 72
              ? "partial"
              : r.peak72 < (1.1 - Number.EPSILON) * r.ask
                ? "cold"
                : "other",
      full72: r.observed === 72,
      traceCoverage: !key
        ? "unmapped"
        : trace
          ? "observed"
          : !recent.length
            ? "no_checkpoint"
            : recent.some((t) => t.omitted)
              ? "truncated"
              : "not_in_sample",
      publicationSeenAt:
        published !== undefined && published <= at
          ? new Date(published).toISOString()
          : null,
      reviewedAt: trace ? new Date(trace.at).toISOString() : null,
      observedStages: trace?.stages[key] ?? [],
    };
  });
}
