import type { PoolClient } from "pg";

type Db = Pick<PoolClient, "query">;
export type SweepCursor = { block: number; after: string };
export const START: SweepCursor = { block: 0, after: "" };
const blocksPerRead = 2048; // 16 MiB per read on PG16
export const transactionCandidates = 5_000;
export const dailyCandidates = 50_000;
export const readBudget = 128; // bound sparse tails independently of matches

// CTIDs are only scan boundaries. Never persist one or use it as identity.
// Moving rows behind the cursor are eligible again after the next wrap.
export const SCAN_SQL = `SELECT m.id, ((m.ctid::text::point)[0])::int AS heap_page
FROM public.unified_markets m
WHERE m.ctid >= $1::tid AND m.ctid < $2::tid
  AND m.status IN ('SETTLED','CLOSED','ARCHIVED')
  AND coalesce(m.close_time,m.expiration_time,
      (SELECT e.end_date FROM public.unified_events e WHERE e.id=m.event_id))
    < now()-make_interval(days => $3::int)
  AND (m.ctid >= $4::tid OR m.id > $5::text)
ORDER BY heap_page, m.id LIMIT $6::int`;

export async function readCursor(db: Db): Promise<SweepCursor> {
  const { rows } = await db.query(
    "SELECT heap_block::int AS block_number, after_key FROM public.market_retention_progress WHERE singleton",
  );
  return rows.length
    ? { block: rows[0].block_number, after: rows[0].after_key }
    : START;
}

// Read under the same advisory lock and UTC transaction clock as saveCursor.
export async function remainingToday(db: Db) {
  const { rows } =
    await db.query(`SELECT candidates_today FROM public.market_retention_progress
    WHERE singleton AND updated_at >= date_trunc('day',now(),'UTC')`);
  return Math.max(0, dailyCandidates - (rows[0]?.candidates_today ?? 0));
}

export async function collectPage(
  db: Db,
  start: SweepCursor,
  cutoffDays: number,
  limit: number,
  maxReads: number,
) {
  const { rows } =
    await db.query(`SELECT ceil(pg_relation_size('public.unified_markets')::numeric /
    current_setting('block_size')::int)::int AS block_count`);
  const blocks = rows[0].block_count as number;
  let cursor = start.block >= blocks ? START : start;
  const first = cursor.block;
  const ids = new Set<string>();
  let reads = 0;
  while (cursor.block < blocks && reads < maxReads && ids.size < limit) {
    const end = Math.min(blocks, cursor.block + blocksPerRead);
    const available = limit - ids.size;
    const { rows: hits } = await db.query<{ id: string; heap_page: number }>(
      SCAN_SQL,
      [
        `(${cursor.block},0)`,
        `(${end},0)`,
        cutoffDays,
        `(${cursor.block + 1},0)`,
        cursor.after,
        available + 1,
      ],
    );
    reads++;
    for (const hit of hits.slice(0, available)) ids.add(hit.id);
    const tail = hits[available - 1];
    cursor =
      hits.length > available
        ? { block: tail.heap_page, after: tail.id }
        : { block: end, after: "" };
  }
  const wrapped = cursor.block >= blocks;
  return {
    ids: Array.from(ids),
    next: wrapped ? START : cursor,
    wrapped,
    reads,
    scanned: cursor.block - first,
    blocks,
  };
}

export async function saveCursor(
  db: Db,
  page: Awaited<ReturnType<typeof collectPage>>,
  removed: number,
) {
  await db.query(
    `INSERT INTO public.market_retention_progress AS p
 (singleton, heap_block, after_key, last_wrap_at, scanned_blocks, candidates, removed,candidates_today)
 VALUES (true,$1,$2,CASE WHEN $3::boolean THEN now() END,$4,$5,$6,$7)
 ON CONFLICT (singleton) DO UPDATE SET
 heap_block=excluded.heap_block,after_key=excluded.after_key,updated_at=now(),
 last_wrap_at=coalesce(excluded.last_wrap_at,p.last_wrap_at),
 scanned_blocks=p.scanned_blocks+excluded.scanned_blocks,
 candidates_today=excluded.candidates_today+CASE WHEN p.updated_at>=date_trunc('day',now(),'UTC') THEN p.candidates_today ELSE 0 END,
 candidates=p.candidates+excluded.candidates,removed=p.removed+excluded.removed`,
    [
      page.next.block,
      page.next.after,
      page.wrapped,
      page.scanned,
      page.ids.length,
      removed,
      page.ids.length,
    ],
  );
}
