import type { Pool } from "@hunch/infra";
import { inPositionStatementBudget } from "./pg-statement-budget.js";

// Take the slot only for owned work. Waiting on another wallet's shared
// token promise with a slot held can deadlock the entire collection.
export function createPageSlots(width: number) {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async <T>(read: () => Promise<T>) => {
    if (active < width) active++;
    else await new Promise<void>((resume) => waiting.push(resume));
    try {
      return await read();
    } finally {
      const resume = waiting.shift();
      if (resume) resume();
      else active--;
    }
  };
}

export function scheduledIntelPages(pool?: Pool) {
  if (!pool || (pool.options.max ?? 0) < 4) return undefined;
  const width = Math.min(4, pool.options.max! - 1);
  const slot = createPageSlots(width);
  return {
    width,
    run: <T>(read: (db: Pick<Pool, "query">) => Promise<T>) =>
      slot(() => inPositionStatementBudget(pool, () => 300_000, read)),
  };
}
export type ScheduledIntelPages = ReturnType<typeof scheduledIntelPages>;

// Stop scheduling on error, but don't leave live statements behind a failed
// stage (in particular, readers borrowing an exported PostgreSQL snapshot).
export async function boundedPages<T>(
  pages: number,
  width: number,
  run: (index: number) => Promise<T>,
): Promise<T[]> {
  const results: T[] = [];
  let next = 0;
  let failure: { error: unknown } | undefined;
  const lane = async () => {
    while (!failure && next < pages) {
      const index = next++;
      try {
        results[index] = await run(index);
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(width, pages) }, lane));
  if (failure) throw failure.error;
  return results;
}

// Only the scheduled job opts in to independent connections. Interactive
// callers and transaction-bound reads stay on their original connection.
export async function readIntelPages<T>(
  pages: number,
  client: Pick<Pool, "query">,
  pool: Pool | undefined,
  read: (db: Pick<Pool, "query">, index: number) => Promise<T>,
) {
  if (!pool || pages <= 1 || (pool.options.max ?? 0) < 4)
    return boundedPages(pages, 1, (index) => read(client, index));
  // Match the collector's 300s statement cap, respecting stricter PG settings.
  return boundedPages(pages, Math.min(4, pool.options.max! - 1), (index) =>
    inPositionStatementBudget(
      pool,
      () => 300_000,
      (reader) => read(reader, index),
    ),
  );
}
