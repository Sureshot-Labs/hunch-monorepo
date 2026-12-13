import type { PoolClient } from "pg";

// Cascading FKs: lock parents, then recheck in a fresh READ COMMITTED
// snapshot, including siblings that were uncommitted when locking began.
export async function confirmOrphans(
  db: PoolClient,
  scope: "unified" | "polymarket" | "limitless",
) {
  const unified = scope === "unified";
  const candidates = unified
    ? "tmp_market_retention_orphan_events"
    : "tmp_market_source_retention_orphan_events";
  const key = unified ? "event_id" : "source_event_id";
  const venueFilter = unified ? "true" : `o.venue='${scope}'`;
  const { rows } = await db.query<{ id: string }>(`
    select parent.id from ${scope}_events parent
    join ${candidates} o on o.${key}=parent.id
    where ${venueFilter}
    order by parent.id for update of parent`);
  await db.query(
    `
    delete from ${candidates} o
    where ${venueFilter} and (
      not (o.${key}=any($1::text[]))
      or exists(select 1 from ${scope}_markets sibling where sibling.event_id=o.${key})
      ${unified ? "" : `or exists(select 1 from unified_events u where u.venue=o.venue and u.venue_event_id=o.source_event_id)`}
    )`,
    [rows.map((r) => r.id)],
  );
}
