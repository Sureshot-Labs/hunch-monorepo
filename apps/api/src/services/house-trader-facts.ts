import type { DbQuery } from "../db.js";
import type { Action } from "./house-trader-store.js";
import { HOLDER_RESEARCH_PUBLICATION_DECISION_V1_METRICS_JSON } from "./signal-publication-contract.js";

const row = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
const cut = (v: unknown, n: number) =>
  typeof v === "string" ? v.slice(0, n) : null;
const number = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) ? v : null;

export function exactNews(v: unknown, sources: unknown, asOf = Date.now()) {
  const f = row(v);
  const source = (Array.isArray(sources) ? sources : [])
    .map(row)
    .find(
      (c) =>
        typeof c.url === "string" &&
        /^https?:\/\//i.test(c.url) &&
        c.url === f.sourceUrl &&
        typeof c.publishedAt === "string" &&
        Date.parse(c.publishedAt) <= asOf,
    );
  if (
    f.matchesExactContract !== true ||
    f.trackerUpdateOnly !== false ||
    typeof f.fact !== "string" ||
    !source ||
    (typeof f.eventAt === "string" &&
      !(Date.parse(f.eventAt) <= Date.parse(String(source.publishedAt))))
  )
    return null;
  return {
    fact: cut(f.fact, 260),
    supportsSourceSide:
      typeof f.supportsSelectedSide === "boolean"
        ? f.supportsSelectedSide
        : null,
    eventAt: cut(f.eventAt, 40),
    publishedAt: cut(source.publishedAt, 40),
    sourceUrl: cut(f.sourceUrl, 200),
  };
}
export function signalFactSheet(v: unknown) {
  const r = row(v);
  const values = Array.isArray(r.measurements) ? r.measurements : [];
  const types = [
    "pricing_edge",
    "track_record",
    "capital",
    "conviction",
    "outside_odds",
    "volume",
  ];
  const measurements = types.flatMap((kind) => {
    const m = values.map(row).find((x) => x.kind === kind);
    if (!m) return [];
    const x = row(m.measurement);
    if (
      x.kind === "range"
        ? number(x.min) === null || number(x.max) === null
        : x.kind !== "scalar" || number(x.value) === null
    )
      return [];
    return [
      {
        kind,
        scope: cut(m.scope, 32),
        unit: cut(x.unit, 20),
        ...(x.kind === "range"
          ? { min: x.min, max: x.max }
          : { value: x.value }),
        sample: number(m.sampleSize),
        days: number(m.horizonDays),
        asOf: cut(m.asOf, 40),
        quality: cut(m.quality, 16),
      },
    ];
  });
  const publishedAt =
    r.published_at instanceof Date
      ? r.published_at.toISOString()
      : cut(r.published_at, 40);
  const at = Date.parse(publishedAt ?? "");
  const identity = row(r.frozen_identity);
  const exactIdentity =
    identity.version === 1 &&
    identity.venue === "polymarket" &&
    identity.marketId === r.bound_market &&
    identity.selectedSide === r.side &&
    typeof identity.asOf === "string" &&
    Date.parse(identity.asOf) <= at;
  const citations = (Array.isArray(r.citations) ? r.citations : [])
    .map(row)
    .filter(
      (c) =>
        typeof c.publishedAt === "string" &&
        Date.parse(c.publishedAt) <= at &&
        typeof c.url === "string" &&
        /^https?:\/\//i.test(c.url),
    )
    .slice(0, 3)
    .map((c) => ({
      title: cut(c.title, 100),
      url: cut(c.url, 200),
      publishedAt: cut(c.publishedAt, 40),
    }));
  return {
    headline: cut(r.headline, 180),
    thesis: cut(r.thesis, 420),
    marketTitle: cut(r.market_title, 180),
    contractAtPublication: exactIdentity
      ? {
          event: cut(identity.eventTitle, 180),
          question: cut(identity.marketQuestion, 180),
          subject: cut(identity.subject, 100),
          selectedSideLabel: cut(identity.selectedSideLabel, 100),
        }
      : null,
    publishedAt,
    side: cut(r.side, 3),
    riskTags: Array.isArray(r.risks)
      ? r.risks
          .filter((x) => typeof x === "string")
          .slice(0, 5)
          .map((x) => x.slice(0, 48))
      : [],
    measurements: measurements.filter(
      (m) => m.asOf !== null && Date.parse(m.asOf) <= at,
    ),
    news: exactNews(r.news, r.citations, at),
    publicSources: citations,
  };
}
// Exact originating publication, not whichever note currently ranks first for the event.
export const originalSignalSql = `select note_row.title as headline,note_row.description as thesis,note_row.metrics#>>'{telegramMarketIdentityV1,predicate}' as market_title,left(market_row.description,550) as rules_excerpt,market_row.updated_at as catalog_at,
  note_row.source_id as bound_market,note_row.metrics->'telegramMarketIdentityV1' as frozen_identity,
  note_row.created_at as published_at,note_row.metrics#>>'{socialInstrumentV1,outcome}' as side,
  note_row.metrics->'signalEvidence' as measurements,note_row.metrics#>'{quality,riskTags}' as risks,
  note_row.model_meta#>'{external_research,freshFact}' as news,note_row.model_meta#>'{external_research,citations}' as citations,
  opposite_note.published_at as opposite_at, opposite_note.outcome as opposite_side,
  opposite_note.headline as opposite_headline
  from ai_notes note_row join unified_markets market_row on market_row.id=note_row.source_id
  left join lateral (
    select prior_note.created_at as published_at, prior_note.metrics#>>'{socialInstrumentV1,outcome}' as outcome,
           left(prior_note.title,150) as headline
    from ai_notes prior_note
    where prior_note.source_id=note_row.source_id and prior_note.source_kind='market'
      and prior_note.created_at < note_row.created_at
      and prior_note.created_at >= note_row.created_at - interval '24 hours'
      and prior_note.note_type='signal' and prior_note.status='active'
      and prior_note.producer_type='holder_research' and prior_note.lineage->>'revision_kind'='initial'
      and prior_note.metrics @> $7::jsonb
      and prior_note.metrics#>>'{socialInstrumentV1,marketId}'=$2
      and prior_note.metrics#>>'{socialInstrumentV1,venue}'='polymarket'
      and prior_note.metrics#>>'{socialInstrumentV1,generation}'=$5
      and prior_note.metrics#>>'{socialInstrumentV1,outcome}'=case $3 when 'YES' then 'NO' when 'NO' then 'YES' end
      and prior_note.direction=case $3 when 'YES' then 'down' when 'NO' then 'up' end
      and exists(select 1 from ai_note_targets target_row where target_row.note_id=prior_note.id
        and target_row.target_kind='market' and target_row.target_id=$2 and target_row.is_primary)
      and prior_note.metrics#>>'{socialInstrumentV1,tokenId}'<>$4
      and prior_note.metrics#>>'{socialInstrumentV1,tokenId}'=(
        select min(token_row.token_id) from unified_market_tokens token_row
        where token_row.market_id=$2 and token_row.outcome_side=case $3 when 'YES' then 'NO' when 'NO' then 'YES' end
        having count(distinct token_row.token_id)=1)
    order by prior_note.created_at desc,prior_note.id desc limit 1
  ) opposite_note on true
  where note_row.id=$1 and note_row.source_kind='market' and note_row.note_type='signal'
    and note_row.producer_type='holder_research' and note_row.lineage->>'revision_kind'='initial'
    and note_row.source_id=$2 and market_row.event_id=$6 and market_row.venue='polymarket'
    and note_row.metrics#>>'{socialInstrumentV1,marketId}'=$2
    and note_row.metrics#>>'{socialInstrumentV1,venue}'='polymarket'
    and note_row.metrics#>>'{socialInstrumentV1,outcome}'=$3 and note_row.direction=case $3 when 'YES' then 'up' when 'NO' then 'down' end
    and note_row.metrics#>>'{socialInstrumentV1,tokenId}'=$4
    and note_row.metrics#>>'{socialInstrumentV1,generation}'=$5`;
export const recentHouseEvidenceSql = `with target_candidates as materialized (
        select note_id from ai_note_targets where target_id=$1 and target_kind='market'
        union
        select note_id from ai_note_targets where target_id=$2 and target_kind='event'
      )
      select note_row.id,note_row.created_at,note_row.updated_at as at,case when note_row.source_kind='market' then note_row.source_id end as market,note_row.direction,left(note_row.title || ': ' || note_row.description,440) as text,
        note_row.model_meta->'public_source_citations' as urls,
        note_row.model_meta #> '{external_research,freshFact}' as fact,note_row.model_meta#>'{external_research,citations}' as fact_sources
      from target_candidates join ai_notes note_row on note_row.id=target_candidates.note_id
      where note_row.status='active' and note_row.created_at>=now()-interval '2 days'
        and note_row.producer_type in ('holder_research','map_signals','agent_theses')
      order by note_row.created_at desc,note_row.id desc limit 6`;

export async function originalHouseSignal(db: DbQuery, entry: Action | null) {
  if (
    !entry ||
    typeof entry.request.noteId !== "string" ||
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(
      entry.request.noteId,
    ) ||
    typeof entry.request.generation !== "string"
  )
    return null;
  const result = await db.query(originalSignalSql, [
    entry.request.noteId,
    entry.market_id,
    entry.outcome,
    entry.token_id,
    entry.request.generation,
    entry.event_id,
    HOLDER_RESEARCH_PUBLICATION_DECISION_V1_METRICS_JSON,
  ]);
  const observed = result.rows[0];
  return observed
    ? {
        originalSignal: signalFactSheet(observed),
        previousOppositeSignal:
          observed.opposite_at instanceof Date
            ? {
                publishedAt: observed.opposite_at.toISOString(),
                side: observed.opposite_side,
                headline: cut(observed.opposite_headline, 150),
              }
            : null,
        currentContractRules: {
          excerpt: cut(observed.rules_excerpt, 550),
          catalogUpdatedAt:
            observed.catalog_at instanceof Date
              ? observed.catalog_at.toISOString()
              : null,
        },
      }
    : null;
}
