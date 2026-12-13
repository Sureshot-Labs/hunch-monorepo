import type { PoolClient } from "pg";

export const WALLET_SWEEP_HEARTBEAT =
  "wallet-intel:retention:v1:positions-completed";

const columns = {
  wallet_position_snapshots: "snapshot_at",
  wallet_activity_events: "occurred_at",
  wallet_activity_hourly: "hour_bucket",
  wallet_metrics_snapshots: "as_of",
} as const;
export type RetentionTable = keyof typeof columns;
type Progress = {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<unknown>;
};

// These are ordinary heaps, not partitions. Never persist a row TID. Only a
// page boundary survives between sweeps; new rows behind it wait for the next
// sweep. The age test is repeated on the DELETE itself for concurrent updates.
export const relationPagesSql = `select ceil(pg_relation_size($1::regclass)::numeric /
  current_setting('block_size')::int)::int as page_count`;
export function retentionSql(table: RetentionTable) {
  const stamp = columns[table];
  return `delete from ${table} where ${stamp} < $3::timestamptz and ctid = any(array(
    select ctid from ${table}
    where ctid >= $1::tid and ctid < $2::tid and ${stamp} < $3::timestamptz
    limit $4
  ))`;
}

export async function sweepExpiredPages(
  client: Pick<PoolClient, "query">,
  table: RetentionTable,
  cutoff: Date,
  progress: Progress | null,
  stopAt: number,
) {
  const key = "wallet-intel:retention:v1:" + table;
  const pages = (
    await client.query<{ page_count: number }>(relationPagesSql, [table])
  ).rows[0]?.page_count;
  if (pages == null) throw Error("missing_retention_page_count");
  const saved = Number(await progress?.get(key));
  const start =
    Number.isSafeInteger(saved) && saved > 0 && saved < pages ? saved : 0;
  let page = start;
  let deleted = 0;
  // Half-day target at an hourly cadence, with time left for catch-up after
  // missed slots. Manual cleanup-only always starts at zero and sweeps once.
  const end = progress ? Math.min(pages, start + Math.ceil(pages / 12)) : pages;
  while (page < end && Date.now() < stopAt) {
    const next = Math.min(end, page + 2048);
    const batch = 4000;
    const result = await client.query(retentionSql(table), [
      `(${page},0)`,
      `(${next},0)`,
      cutoff,
      batch,
    ]);
    const count = result.rowCount ?? 0;
    deleted += count;
    if (count < batch) {
      page = next;
      await progress?.set(key, String(page === pages ? 0 : page));
    }
    if (progress && page < end)
      await new Promise((resolve) => setTimeout(resolve, 20));
  }
  if (progress && table === "wallet_position_snapshots" && page === pages)
    await progress
      .set(WALLET_SWEEP_HEARTBEAT, new Date().toISOString())
      .catch(() => {});
  console.log("[wallets:intel:refresh] retention progress", {
    table,
    start,
    page,
    pages,
    deleted,
    complete: page === pages,
  });
  return deleted;
}
