import { z } from "zod";
import { buildMarketUpdatePayload, type RedisClientType } from "@hunch/infra";
import type { Binding } from "./prices.js";
import { worldId } from "./catalog.js";

// /orderbook quantities are already shares, unlike catalog counters.
// Measure displayed BUY depth at the two best asks, not total pool liquidity.
// Never count the same exposure again via the complementary bid.
const side = z
  .object({
    ts: z.int().positive(),
    bid: z.number().min(0).max(1).nullable(),
    ask: z.number().min(0).max(1).nullable(),
    askQty: z.number().nonnegative().nullable(),
  })
  .nullable();
export const bookSchema = z.object({
  status: z.string(),
  yesMint: z.string(),
  noMint: z.string(),
  yes: side,
  no: side,
});
type Book = z.infer<typeof bookSchema>;
const maxAgeMs = 75_000;
const depthKey = "world:ask-depth:v1";
const depthRow = z.object({
  eventId: z.string().optional(),
  closeMs: z.number().nullable().optional(),
  id: z.string(),
  yes: z.string(),
  no: z.string(),
  asOf: z.int().positive(),
  amount: z.number().positive(),
});
type Depth = z.infer<typeof depthRow>;
export class WorldDepth extends Map<string, Depth> {
  readonly byEvent = new Map<string, number>();
}
const snapshotSchema = z.array(depthRow).max(200);
function fresh(asOf: number, now: number) {
  return asOf <= now && now - asOf < maxAgeMs;
}

export function measureDepth(
  row: Binding,
  book: Book,
  now = Date.now(),
): Depth | null {
  if (
    book.status !== "active" ||
    worldId(book.yesMint) !== row.yes ||
    worldId(book.noMint) !== row.no
  )
    return null;
  let amount = 0,
    asOf = now;
  for (const quote of [book.yes, book.no]) {
    if (
      !quote ||
      quote.ask == null ||
      !quote.askQty ||
      quote.ask <= 0 ||
      (quote.bid != null && quote.bid > quote.ask) ||
      !fresh(quote.ts * 1000, now)
    )
      continue;
    amount += quote.ask * quote.askQty;
    asOf = Math.min(asOf, quote.ts * 1000);
  }
  amount = Number(amount.toFixed(12));
  return amount > 0 && Number.isFinite(amount)
    ? {
        id: worldId(row.ticker),
        yes: row.yes,
        no: row.no,
        amount,
        asOf,
        eventId: row.eventId,
        closeMs: row.closeMs,
      }
    : null;
}

// A single, bounded Redis snapshot for both display and pre-pagination filters.
// Catalog/quotes must stay available if the optional book sampler is down.
export async function readWorldDepth(
  redis: { get: (key: string) => Promise<string | null> } | null | undefined,
  now = Date.now(),
): Promise<WorldDepth> {
  const rows = new WorldDepth();
  try {
    const raw = await redis?.get(depthKey);
    if (raw) {
      for (const row of snapshotSchema.parse(JSON.parse(raw))) {
        // Reserve ten seconds for the World API response cache.
        if (
          !fresh(row.asOf, now) ||
          now - row.asOf >= maxAgeMs - 10000 ||
          (row.closeMs != null && row.closeMs <= now)
        )
          continue;
        rows.set(row.id, row);
        if (row.eventId)
          rows.byEvent.set(
            row.eventId,
            (rows.byEvent.get(row.eventId) ?? 0) + row.amount,
          );
      }
    }
  } catch {
    /* Missing depth is not a zero-dollar book. */
  }
  return rows;
}

type ReadBook = (ticker: string) => Promise<Book>;
type Update = { binding: Binding; depth: Depth | null };
export function publishDepth(
  redis: RedisClientType,
  key: string,
  body: string,
  ttl: number,
  changes: Update[],
) {
  const batch = redis.multi().set(key, body, { PX: ttl });
  for (const { binding, depth } of changes) {
    const now = Date.now();
    const tsMs = depth?.asOf ?? now;
    const expires = Math.min(tsMs + ttl, binding.closeMs ?? Infinity);
    if (expires <= now) continue;
    for (const tokenId of [binding.yes, binding.no]) {
      const payload = JSON.stringify(
        buildMarketUpdatePayload({
          tokenId,
          venue: "world",
          marketId: worldId(binding.ticker),
          eventId: binding.eventId,
          liquidity: depth?.amount ?? 0,
          tsMs,
        }),
      );
      const channel = "market_update:" + tokenId;
      batch.set(channel, payload, {
        PX: expires - now,
      });
      batch.publish(channel, payload);
    }
  }
  return batch.exec();
}
export class WorldDepthSampler {
  private latest = new Map<string, Depth>();
  private sampled = new Map<string, number>();
  private retryAt = 0;
  private busy = false;

  constructor(private read: ReadBook) {}

  // Called from the leased price loop once per second. No per-viewer calls,
  // overlapping batches or per-tick Redis writes.
  async refresh(
    rows: Binding[],
    publish: (
      key: string,
      body: string,
      ttl: number,
      changes: Update[],
    ) => Promise<unknown>,
    signal: AbortSignal,
  ) {
    const now = Date.now();
    if (this.busy || signal.aborted || now < this.retryAt) return;
    const active = new Set(rows.map((r) => r.ticker));
    for (const ticker of this.sampled.keys())
      if (!active.has(ticker)) {
        this.sampled.delete(ticker);
        this.latest.delete(worldId(ticker));
      }
    const last = (row: Binding) => this.sampled.get(row.ticker) ?? 0;
    const next = rows
      .filter((r) => now - last(r) >= 30_000)
      .sort((a, b) => last(a) - last(b))
      .slice(0, 2);
    if (!next.length) return;
    this.busy = true;
    const changes: Update[] = [];
    try {
      await Promise.all(
        next.map(async (row) => {
          this.sampled.set(row.ticker, now);
          try {
            const measured = measureDepth(row, await this.read(row.ticker));
            changes.push({ binding: row, depth: measured });
            if (measured) this.latest.set(measured.id, measured);
            else this.latest.delete(worldId(row.ticker));
          } catch (error) {
            if (
              error instanceof Error &&
              error.message === "World metadata HTTP 429"
            )
              this.retryAt = Date.now() + 60_000;
          }
        }),
      );
      if (!signal.aborted)
        await publish(
          depthKey,
          JSON.stringify(
            [...this.latest.values()].filter((r) => fresh(r.asOf, Date.now())),
          ),
          maxAgeMs,
          changes,
        );
    } finally {
      this.busy = false;
    }
  }
}
