import { tx, type Pool, type PoolClient } from "@hunch/infra";
import { boundedPages } from "../lib/pg-bounded-pages.js";
import { limitPositionStatement } from "../lib/pg-statement-budget.js";

type CatalogRow = { token_id: string };
type CatalogObserver = {
  stage: (name: string) => void;
  remainingMs: () => number;
  failed?: { cause: unknown };
};
type ReadCatalog = (
  ids: string[],
  progress: () => void,
  remainingMs: () => number,
  seal: () => void,
) => Promise<CatalogRow[]>;

/** Binding-only lookup is index-only eligible. Probe the larger projection
 * table only for the remaining IDs. Same union as the interactive path. */
export const FOLLOWED_POSITION_CATALOG_SQL = `
  with bindings_found as materialized (
    select distinct asset_id from polymarket_asset_bindings where asset_id=any($1::text[])
  ), remaining_tokens as materialized (
    select held.token_id from unnest($1::text[]) as held(token_id)
    where not exists (select 1 from bindings_found bf where bf.asset_id=held.token_id)
  )
  select asset_id as token_id from bindings_found
  union all
  select projected.token_id from remaining_tokens r
  join lateral (
    select ut.token_id from unified_tokens ut
    where ut.token_id=r.token_id and ut.venue='polymarket' offset 0
  ) projected on true`;

export async function readFollowedCatalog(
  db: Pool,
  ids: string[],
  checkpoint: () => void | Promise<void> = () => {},
  remainingMs?: () => number,
  seal: () => void = () => {},
) {
  const pageSize = 1000;
  await checkpoint();
  if (ids.length <= pageSize && !remainingMs) {
    seal();
    return (await db.query<CatalogRow>(FOLLOWED_POSITION_CATALOG_SQL, [ids]))
      .rows;
  }
  // Keep the entire verification on one generation, even when the indexer
  // replaces a projection between pages. No partially read set can escape.
  const ordered = [...ids].sort();
  return tx(db, async (client) => {
    await client.query(
      "set transaction isolation level repeatable read, read only",
    );
    // Close admission before even the first SELECT (including pg_settings)
    // pins this transaction's repeatable-read snapshot.
    seal();
    const pages = Math.ceil(ordered.length / pageSize);
    const width =
      remainingMs && pages >= 3 && (db.options?.max ?? 0) >= 8
        ? Math.min(4, pages)
        : 1;
    const found: CatalogRow[][] = [];
    let next = 0;
    let stopped = false;
    const read = async (reader: PoolClient) => {
      while (!stopped && next < pages) {
        const index = next++;
        const i = index * pageSize;
        await checkpoint();
        if (remainingMs) await limitPositionStatement(reader, remainingMs);
        const { rows } = await reader.query<CatalogRow>(
          FOLLOWED_POSITION_CATALOG_SQL,
          [ordered.slice(i, i + pageSize)],
        );
        found[index] = rows;
      }
    };
    if (width === 1) await read(client);
    else {
      if (remainingMs) await limitPositionStatement(client, remainingMs);
      const snapshot: string = (
        await client.query("select pg_export_snapshot() as snapshot_id")
      ).rows[0].snapshot_id;
      if (!/^[0-9a-f]{8}-[0-9a-f]{8}-[0-9]+$/i.test(snapshot))
        throw Error("Invalid catalog snapshot");
      await boundedPages(width, width, async (lane) => {
        try {
          if (!lane) return await read(client);
          await tx(db, async (reader) => {
            await reader.query(
              "set transaction isolation level repeatable read, read only",
            );
            await reader.query(`set transaction snapshot '${snapshot}'`);
            await read(reader);
          });
        } catch (error) {
          stopped = true;
          throw error;
        }
      });
    }
    await checkpoint();
    return found.flat();
  });
}

/** Only coalesce concurrent reads of an identical public token set. Never
 * cache a completed permission to persist: retention may replace a projection. */
export function createFollowedPositionCatalog() {
  const projected = new Set<string>();
  const repairs = new Map<string, Promise<void>>();
  const completed = new Set<string>();
  const verifying = new Map<
    string,
    { observers: CatalogObserver[]; query: Promise<CatalogRow[]> }
  >();
  let sharedChecks = 0;
  return {
    projected,
    get sharedChecks() {
      return sharedChecks;
    },
    async known(
      ids: ReadonlySet<string>,
      read: ReadCatalog,
      repair: (ids: string[]) => Promise<void>,
      stage: (name: string) => void = () => {},
      remainingMs: () => number = () => 2147483647,
    ) {
      if (!ids.size) return new Set<string>();
      const ensure = async (wanted: string[]) => {
        let waited = false;
        await boundedPages(Math.ceil(wanted.length / 512), 3, async (index) => {
          const i = index * 512;
          stage("catalog_repair");
          const page = wanted.slice(i, i + 512);
          const pending = new Set<Promise<void>>();
          const fresh: string[] = [];
          for (const id of page) {
            if (completed.has(id)) continue;
            const previous = repairs.get(id);
            if (previous) pending.add(previous);
            else fresh.push(id);
          }
          if (fresh.length) {
            const work = repair(fresh)
              .then(() => {
                for (const id of fresh) completed.add(id);
              })
              .finally(() => {
                for (const id of fresh) repairs.delete(id);
              });
            for (const id of fresh) repairs.set(id, work);
            pending.add(work);
          }
          if (pending.size) {
            waited = true;
            const results = await Promise.allSettled(pending);
            for (const result of results)
              if (result.status === "rejected") throw result.reason;
          }
        });
        return waited;
      };
      const full = [...ids];
      await ensure(full.filter((id) => !projected.has(id)));
      const verify = async () => {
        stage("catalog_verify");
        const key = JSON.stringify([...full].sort());
        const observer: CatalogObserver = { stage, remainingMs };
        let current = verifying.get(key);
        if (!current) {
          const observers = [observer];
          const seal = () => {
            if (verifying.get(key)?.observers === observers)
              verifying.delete(key);
          };
          // A subscriber may time out independently. Keep the public read
          // alive only while at least one observer has time left.
          const available = (progress: boolean) => {
            let longest = 0;
            for (const active of observers) {
              if (active.failed) continue;
              try {
                if (progress) active.stage("catalog_verify");
                longest = Math.max(longest, active.remainingMs());
              } catch (cause) {
                active.failed = { cause };
              }
            }
            if (!longest)
              throw (
                observer.failed?.cause ?? new Error("No active catalog readers")
              );
            return longest;
          };
          const query = Promise.resolve()
            .then(() =>
              read(
                full,
                () => available(true),
                () => available(false),
                seal,
              ),
            )
            .finally(seal);
          current = { observers, query };
          verifying.set(key, current);
        } else {
          current.observers.push(observer);
          sharedChecks++;
        }
        const rows = await current.query;
        if (observer.failed) throw observer.failed.cause;
        stage("catalog_verify");
        return new Set(rows.map((row) => row.token_id));
      };
      const known = await verify();
      // If a formerly projected token disappeared, give its current legacy
      // rules the same chance to repair. Never carry pre-repair membership
      // across that I/O: another token may have changed generation meanwhile.
      if (
        await ensure(
          full.filter(
            (id) => projected.has(id) && !known.has(id) && !completed.has(id),
          ),
        )
      )
        return verify();
      return known;
    },
  };
}
export type FollowedPositionWork = {
  catalog: ReturnType<typeof createFollowedPositionCatalog>;
  stage: (name: string) => void;
  remainingMs: () => number;
};
