import { WORLD_SCALE } from "../world/metrics.js";
type TrackableMarketSqlOptions = {
  marketAlias?: string;
  eventAlias?: string | null;
  asOfSql?: string;
};

type SnapshotDeltaActivitySqlOptions = {
  activityAlias?: string;
  marketAlias?: string;
  eventAlias?: string | null;
};

export function buildWalletIntelAcceptingOrdersSql({
  marketAlias = "m",
  eventAlias = "e",
  asOfSql = "now()",
}: TrackableMarketSqlOptions = {}): string {
  const eventClause = eventAlias
    ? `
        and (
          ${eventAlias}.id is null
          or (
            ${eventAlias}.status = 'ACTIVE'
            and (${eventAlias}.end_date is null or ${eventAlias}.end_date > ${asOfSql})
          )
        )
      `
    : "";

  return `
    (
      ${marketAlias}.status = 'ACTIVE'
      and ${marketAlias}.resolved_outcome is null
      and (${marketAlias}.close_time is null or ${marketAlias}.close_time > ${asOfSql})
      and (${marketAlias}.expiration_time is null or ${marketAlias}.expiration_time > ${asOfSql})
      and (
        lower(coalesce(${marketAlias}.venue, '')) <> 'kalshi'
        or lower(coalesce(${marketAlias}.metadata->>'dflowNativeAcceptingOrders', 'false')) = 'true'
      )
      ${eventClause}
    )
  `;
}

// Snapshot selection only. World is queried separately and cannot crowd out existing venues.
export const WALLET_INTEL_TOP_MARKETS_SQL = `
        select m.id, m.venue, m.volume_24h
        from unified_markets m
        left join unified_events e on e.id = m.event_id
        where ${buildWalletIntelTrackableMarketSql({
          marketAlias: "m",
          eventAlias: "e",
          asOfSql: "$3::timestamptz",
        })}
          and m.venue = any($4::text[])
          and (m.venue != 'kalshi' or m.is_initialized is true)
          and (m.venue <> 'world' or m.open_time is null or m.open_time <= $3::timestamptz)
          and coalesce(m.volume_24h, 0) >= $1::numeric * (case when m.venue = 'world' then ${WORLD_SCALE} else 1 end)
        order by m.volume_24h desc nulls last
        limit $2
      `;

export function buildWalletIntelTrackableMarketSql({
  marketAlias = "m",
  eventAlias = "e",
  asOfSql = "now()",
}: TrackableMarketSqlOptions = {}): string {
  const eventClause = eventAlias
    ? `
        and (
          ${eventAlias}.id is null
          or (
            ${eventAlias}.status = 'ACTIVE'
            and (${eventAlias}.end_date is null or ${eventAlias}.end_date > ${asOfSql})
          )
        )
      `
    : "";

  return `
    ${marketAlias}.status = 'ACTIVE'
    and ${marketAlias}.resolved_outcome is null
    and (${marketAlias}.close_time is null or ${marketAlias}.close_time > ${asOfSql})
    and (${marketAlias}.expiration_time is null or ${marketAlias}.expiration_time > ${asOfSql})
    ${eventClause}
  `;
}

export function buildSnapshotDeltaTrackableActivitySql({
  activityAlias = "wa",
  marketAlias = "m",
  eventAlias = "e",
}: SnapshotDeltaActivitySqlOptions = {}): string {
  const eventClause = eventAlias
    ? `
        and (
          ${marketAlias}.close_time is not null
          or ${marketAlias}.expiration_time is not null
          or ${eventAlias}.end_date is null
          or ${activityAlias}.occurred_at < ${eventAlias}.end_date
        )
      `
    : "";

  return `
    (
      ${activityAlias}.source is distinct from 'snapshot_delta'
      or (
        ${marketAlias}.id is not null
        and (
          ${marketAlias}.close_time is null
          or ${activityAlias}.occurred_at < ${marketAlias}.close_time
        )
        and (
          ${marketAlias}.expiration_time is null
          or ${activityAlias}.occurred_at < ${marketAlias}.expiration_time
        )
        ${eventClause}
      )
    )
  `;
}
