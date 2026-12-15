import type { DbQuery } from "../db.js";

export async function worldCatalogHealth(db: DbQuery) {
  const result = await db.query(`
    select last_mode as "lastMode", last_success as "lastSuccess",
      floor(extract(epoch from (now()-synced_through)))::int as "lagSeconds",
      stats
    from venue_catalog_progress where venue='world' and last_success is not null`);
  return result.rows[0] ?? null;
}
