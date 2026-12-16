import type { Pool } from "pg";
import { z } from "zod";
import { writeUnifiedBookTops } from "@hunch/db";
import type { RedisClientType } from "@hunch/infra";
import { CASH, worldId, worldPrice, type WorldMarket } from "./catalog.js";

import { activeBookSql } from "./book-sql.js";

export type Binding = {
  ticker: string;
  yes: string;
  no: string;
  eventId?: string;
  closeMs?: number | null;
};
export const subscriptionsSql = `
 with requested_tokens as materialized (
   select jsonb_object_agg(token_ref,demand_position) as priority_map
   from unnest($1::text[]) with ordinality as demand_rows(token_ref,demand_position)
 )
 select m.venue_market_id as ticker, m.token_yes as "yes", m.token_no as "no",
 m.event_id as "eventId", floor(extract(epoch from m.close_time)*1000)::float8 as "closeMs"
 from unified_markets m
 cross join requested_tokens
 where ${activeBookSql}
 order by least((priority_map->>m.token_yes)::int,(priority_map->>m.token_no)::int) nulls last,
 m.volume_24h desc nulls last, m.id
 limit $2`;

const tickSchema = z.object({
  type: z.literal("ticker"),
  channel: z.literal("world_prices"),
  market_ticker: z.string(),
  timestamp: z.int().nonnegative(),
  slot: z.int().nonnegative(),
  yes_bid: worldPrice,
  yes_ask: worldPrice,
  no_bid: worldPrice,
  no_ask: worldPrice,
});
export type Tick = {
  token_id: string;
  best_bid: number | null;
  best_ask: number | null;
  ts: number;
};
const crossed = (bid: number | null, ask: number | null) =>
  bid != null && ask != null && bid > ask;

// One pending image per outcome, never an unbounded async job per WS frame.
export class WorldBooks {
  private books = new Map<string, Binding>();
  private latest = new Map<string, { ts: number; slot: number }>();
  private pending = new Map<string, Tick>();

  // Recover the lower bound across process restarts and hot-set churn.
  seed(row: Binding, ts: number) {
    if (ts > 0 && Number.isFinite(ts) && !this.latest.has(row.ticker))
      this.latest.set(row.ticker, { ts: ts + 1, slot: -1 });
  }

  select(next: Binding[]) {
    const selected = new Map(next.map((row) => [row.ticker, row]));
    const removed: string[] = [],
      cleared: string[] = [];
    for (const [ticker, old] of this.books) {
      const row = selected.get(ticker);
      if (row?.yes === old.yes && row.no === old.no) continue;
      removed.push(ticker);
      cleared.push(old.yes, old.no);
      this.latest.delete(ticker);
      this.pending.delete(old.yes);
      this.pending.delete(old.no);
      this.books.delete(ticker);
    }
    const added = next.filter((row) => !this.books.has(row.ticker));
    this.books = selected;
    return { added, removed, cleared };
  }

  ingest(frame: unknown, now = Date.now()) {
    const parsed = tickSchema.safeParse(frame);
    if (!parsed.success) return false;
    const t = parsed.data;
    const ts = t.timestamp * 1000;
    if (ts < now - 60000 || ts > now + 5000) return false;
    return this.update(
      t.market_ticker,
      ts,
      t.slot,
      t.yes_bid,
      t.yes_ask,
      t.no_bid,
      t.no_ask,
    );
  }

  snapshot(m: WorldMarket, started: number) {
    const row = this.books.get(m.ticker);
    const account = m.accounts[CASH];
    if (
      !row ||
      row.yes !== worldId(account.yesMint) ||
      row.no !== worldId(account.noMint)
    )
      return false;
    const active = m.status === "active";
    return this.update(
      m.ticker,
      Math.floor(started / 1000) * 1000,
      null,
      active ? (m.yesBid ?? null) : null,
      active ? (m.yesAsk ?? null) : null,
      active ? (m.noBid ?? null) : null,
      active ? (m.noAsk ?? null) : null,
    );
  }

  private update(
    ticker: string,
    ts: number,
    slot: number | null,
    yb: number | null,
    ya: number | null,
    nb: number | null,
    na: number | null,
  ) {
    const row = this.books.get(ticker);
    if (!row || crossed(yb, ya) || crossed(nb, na)) return false;
    const last = this.latest.get(ticker);
    if (
      last &&
      (ts < last.ts ||
        (slot != null && slot < last.slot) ||
        (slot === null && Math.floor(last.ts / 1000) >= Math.floor(ts / 1000)))
    )
      return false;
    this.latest.set(ticker, { ts, slot: slot ?? last?.slot ?? -1 });
    this.pending.set(row.yes, {
      token_id: row.yes,
      best_bid: yb,
      best_ask: ya,
      ts,
    });
    this.pending.set(row.no, {
      token_id: row.no,
      best_bid: nb,
      best_ask: na,
      ts,
    });
    return true;
  }

  drain() {
    const ticks = Array.from(this.pending.values());
    this.pending.clear();
    return ticks;
  }
}

export async function clearWorldTops(redis: RedisClientType, tokens: string[]) {
  if (!tokens.length) return;
  const batch = redis.multi();
  for (const id of tokens) {
    batch.del("top:" + id);
    batch.publish(
      "prices:" + id,
      JSON.stringify({
        token_id: id,
        best_bid: null,
        best_ask: null,
        ts: Date.now(),
      }),
    );
  }
  await batch.exec();
}

export async function publishWorldBooks(
  pool: Pool,
  redis: RedisClientType,
  ticks: Tick[],
  signal?: AbortSignal,
) {
  if (!ticks.length) return;
  await writeUnifiedBookTops(
    pool,
    ticks.map((t) => ({
      tokenId: t.token_id,
      ts: new Date(t.ts),
      bestBid: t.best_bid,
      bestAsk: t.best_ask,
      touchLatestWhenUnchanged: true,
    })),
  );
  signal?.throwIfAborted();
  if (!redis.isReady) throw new Error("World Redis session interrupted");
  const batch = redis.multi();
  const now = Date.now();
  for (const t of ticks) {
    const ttl = Math.min(60000, t.ts + 60000 - now);
    if (ttl <= 0) continue;
    const payload = JSON.stringify(t);
    batch.set("top:" + t.token_id, payload, { PX: ttl });
    batch.set("watermark:" + t.token_id, String(t.ts), { EX: 90 });
    batch.publish("prices:" + t.token_id, payload);
  }
  await batch.exec();
}
