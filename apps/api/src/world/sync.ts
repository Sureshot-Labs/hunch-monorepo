import { Pool, type PoolClient } from "pg";
import { chunkArray } from "@hunch/shared";
import {
  upsertUnifiedEvents,
  upsertUnifiedMarkets,
  type UnifiedEventRow,
} from "@hunch/db";
import {
  CASH,
  mapEvent,
  mapMarket,
  worldId,
  type WorldEvent,
  type WorldMarket,
} from "./catalog.js";
import type { WorldReader, Walk } from "./client.js";

export function catalogPool(connectionString: string) {
  return new Pool({
    connectionString,
    max: 5, // catalog and price leases plus mode, metadata and top writes
    connectionTimeoutMillis: 5000,
    statement_timeout: 15000,
  });
}

export const repairPageSql = `
  select id,venue_market_id,token_yes,token_no from unified_markets
  where venue='world' and venue_market_id > $1
  order by venue_market_id limit 200`;
export const marketVersionsSql = `
  select id, event_id, updated_at, status, token_yes,token_no
  from unified_markets where id=any($1::text[]) and venue='world'`;
export const eventVersionsSql = `
  select id, updated_at, status from unified_events where id=any($1::text[]) and venue='world'`;
export const rollupSql = `
  with event_state as (
    select event_id,
      case when bool_or(status='ACTIVE') then 'ACTIVE'
           when bool_and(status='SETTLED') then 'SETTLED'
           else 'CLOSED' end::unified_status as next_status
    from unified_markets where event_id=any($1::text[])
    group by event_id having bool_and(venue='world')
  )
  update unified_events as event_row set status=event_state.next_status,updated_at_db=now()
  from event_state where event_row.id=event_state.event_id and event_row.venue='world'
    and event_row.status is distinct from event_state.next_status`;

type Previous = {
  id: string;
  updated_at: Date | null;
  status: UnifiedEventRow["status"];
};
type Binding = { id: string; token_yes: string; token_no: string };
type PendingWalk = {
  start: number;
  snapshot: boolean;
  cursors: Record<string, number | null>;
};
type Checkpoint = {
  first_scan: Date;
  pending_walk: PendingWalk | null;
  synced_through: Date | null;
  last_snapshot: Date | null;
  repair_after: string;
};
const seconds = (date: Date) => Math.floor(date.getTime() / 1000);
function merge<T extends WorldEvent | WorldMarket>(
  into: Map<string, T>,
  rows: T[],
) {
  for (const row of rows) {
    const id = worldId(row.ticker);
    const prev = into.get(id);
    if (
      prev &&
      "accounts" in prev &&
      "accounts" in row &&
      (prev.eventTicker !== row.eventTicker ||
        prev.accounts[CASH].yesMint !== row.accounts[CASH].yesMint ||
        prev.accounts[CASH].noMint !== row.accounts[CASH].noMint)
    )
      throw new Error("Conflicting World market identity");
    if ((row.updatedAt ?? 0) >= (prev?.updatedAt ?? 0)) into.set(id, row);
  }
}

async function ingest(
  pool: PoolClient,
  reader: WorldReader,
  mode: "full" | "maintenance",
  start: Date,
  ensureMode: (() => Promise<void>) | undefined,
  checkLease: () => void,
) {
  // Persist the lower bound *before* any request, not a successful watermark.
  await pool.query(
    "insert into venue_catalog_progress(venue,first_scan) values ('world',$1) on conflict (venue) do nothing",
    [start],
  );
  const progress = (
    await pool.query<Checkpoint>(
      "select first_scan,pending_walk,synced_through,last_snapshot,repair_after from venue_catalog_progress where venue='world'",
    )
  ).rows[0];
  const events = new Map<string, WorldEvent>();
  const deferredParents = new Set<string>();
  const markets = new Map<string, WorldMarket>();
  const now = seconds(start);
  let pending = progress.pending_walk;
  let through = progress.synced_through;
  let lastSnapshot = progress.last_snapshot;
  if (mode === "full") {
    pending ??= {
      start: now,
      snapshot: !lastSnapshot || seconds(lastSnapshot) <= now - 3600,
      cursors: {},
    };
    const cursors = pending.cursors;
    const since = Math.max(0, seconds(through ?? progress.first_scan) - 60);
    const filters: Walk[] = pending.snapshot
      ? [
          { status: "active" },
          { status: "initialized" },
          { status: "determined" },
          { since },
        ]
      : [{ since }];
    for (const filter of filters) {
      const key = "status" in filter ? filter.status : "delta";
      const eventCursor = cursors[key + "Events"];
      const marketCursor = cursors[key + "Markets"];
      let eventRows: WorldEvent[] = [];
      if (eventCursor !== null) {
        const page = await reader.events({ ...filter, cursor: eventCursor });
        checkLease();
        eventRows = page.rows;
        merge(events, page.rows);
        cursors[key + "Events"] = page.next ?? null;
      }
      if (marketCursor !== null) {
        const page = await reader.markets({ ...filter, cursor: marketCursor });
        checkLease();
        merge(
          markets,
          page.rows.filter(
            (m) => m.status !== "initialized" || m.openTime <= now + 86400,
          ),
        );
        cursors[key + "Markets"] = page.next ?? null;
        // The two lists have independent order and length. Preserve already
        // received parents when a later chunk may contain their first child.
        if (page.next != null)
          for (const e of eventRows) deferredParents.add(worldId(e.ticker));
      }
    }
    if (Object.values(cursors).every((cursor) => cursor === null)) {
      through = new Date(pending.start * 1000);
      if (pending.snapshot) lastSnapshot = through;
      pending = null;
    }
  }

  // Bounded keyset sweep. A missing repair match never means resolved.
  const due = (
    await pool.query<Binding & { venue_market_id: string }>(repairPageSql, [
      progress?.repair_after ?? "",
    ])
  ).rows;
  const requested = new Map(
    due.filter((b) => !markets.has(b.id)).map((b) => [b.id, b]),
  );
  let matches: WorldMarket[] = [];
  let repairFailed = false;
  if (requested.size) {
    try {
      matches = await reader.repair(
        [...requested.values()].map((b) => b.token_yes.slice("world:".length)),
      );
    } catch (error) {
      if (mode === "maintenance") throw error;
      repairFailed = true;
    }
  }
  checkLease();
  const valid = matches.filter((m) => {
    const row = requested.get(worldId(m.ticker));
    return (
      row &&
      row.token_yes === worldId(m.accounts[CASH].yesMint) &&
      row.token_no === worldId(m.accounts[CASH].noMint)
    );
  });
  merge(markets, valid);

  const stats = {
    repairErrors: Number(repairFailed),
    unfinishedWalks: Number(pending != null),
    marketsRead: markets.size,
    eventsRead: events.size,
    marketsChanged: 0,
    eventsChanged: 0,
    unresolvedLookups:
      requested.size - new Set(valid.map((m) => m.ticker)).size,
    stale: 0,
    missingParents: 0,
  };
  const parents = new Set<string>();
  const upserts: ReturnType<typeof mapMarket>[] = [];
  for (const entries of chunkArray([...markets], 500)) {
    const old = await pool.query<Previous & Binding & { event_id: string }>(
      marketVersionsSql,
      [entries.map(([id]) => id)],
    );
    const existing = new Map(old.rows.map((row) => [row.id, row]));
    for (const [id, source] of entries) {
      const m = mapMarket(source);
      const prev = existing.get(id);
      if (
        prev &&
        (prev.event_id !== m.event_id ||
          prev.token_yes !== m.token_yes ||
          prev.token_no !== m.token_no)
      )
        throw new Error("Conflicting World market identity");
      if (
        prev &&
        ((prev.updated_at && seconds(prev.updated_at) > source.updatedAt) ||
          (prev.status === "SETTLED" && m.status !== "SETTLED") ||
          (prev.status === "CLOSED" && m.status === "ACTIVE"))
      ) {
        stats.stale++;
        continue;
      }
      parents.add(m.event_id);
      upserts.push(m);
    }
  }

  if (mode === "full") {
    // Drop unrelated events only after the paired market stream is complete.
    for (const ids of chunkArray(
      [...new Set([...parents, ...events.keys()])],
      500,
    )) {
      const old = await pool.query<Previous>(eventVersionsSql, [ids]);
      const existing = new Map(old.rows.map((row) => [row.id, row]));
      const updates: UnifiedEventRow[] = [];
      for (const id of ids) {
        const prev = existing.get(id);
        if (!prev && !parents.has(id) && !deferredParents.has(id)) continue;
        const event = events.get(id);
        if (event) {
          if (
            prev?.updated_at &&
            seconds(prev.updated_at) > (event.updatedAt ?? 0)
          )
            continue;
          updates.push({
            ...mapEvent(event),
            status: prev?.status ?? "ACTIVE",
          });
        } else if (!prev) {
          // An event may appear on the next page walk. Do not lose its market.
          stats.missingParents++;
          const ticker = id.slice("world:".length);
          updates.push({
            id,
            venue: "world",
            venue_event_id: ticker,
            title: ticker,
            status: "ACTIVE",
            metadata: { incomplete: true },
          });
        }
      }
      if (updates.length) await ensureMode?.();
      stats.eventsChanged += (
        await upsertUnifiedEvents(pool, updates)
      ).upsertedRows;
    }
  }

  for (const rows of chunkArray(upserts, 500)) {
    await ensureMode?.();
    stats.marketsChanged += (
      await upsertUnifiedMarkets(pool, rows, { filterUnchanged: true })
    ).upsertedRows;
  }
  await ensureMode?.();
  for (const ids of chunkArray([...parents], 500))
    await pool.query(rollupSql, [ids]);
  await pool.query(
    `
    update venue_catalog_progress set synced_through=$1,last_snapshot=$2,repair_after=$3,
      last_success=now(),last_mode=$4,stats=$5,pending_walk=$6 where venue='world'`,
    [
      through,
      lastSnapshot,
      repairFailed
        ? progress.repair_after
        : due.length === 200
          ? due[due.length - 1].venue_market_id
          : "",
      mode,
      stats,
      pending,
    ],
  );
  return stats;
}

export async function syncWorld(
  pool: Pool,
  reader: WorldReader,
  mode: "full" | "maintenance",
  start = new Date(),
  ensureMode?: () => Promise<void>,
) {
  const lease = await pool.connect();
  // Checked-out pg clients do not forward disconnects to the pool. The
  // session owning the lock is also the only session allowed to write.
  let lost = false;
  const disconnect = () => {
    lost = true;
  };
  lease.on("error", disconnect);
  lease.once("end", disconnect);
  const checkLease = () => {
    if (lost) throw new Error("World catalog lease lost");
  };
  try {
    const { rows } = await lease.query<{ owned: boolean }>(
      "select pg_try_advisory_lock(hashtextextended('hunch:world:catalog',0)) as owned",
    );
    if (!rows[0].owned) throw new Error("World sync already running");
    return await ingest(lease, reader, mode, start, ensureMode, checkLease);
  } finally {
    // Drop this session to release even if a statement/connection failed.
    lease.release(true);
  }
}
