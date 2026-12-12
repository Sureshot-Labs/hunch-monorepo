import { z } from "zod";
import { QuoteRequestError, type CoinGecko } from "./coingecko.js";
import {
  coinIds,
  displayQuote,
  MAX_AGE_MS,
  priceKey,
  tokenQuoteSchema,
  type TokenBalance,
  type TokenPrice,
  type TokenQuote,
} from "./token-quote.js";

const prefix = "wallet:quotes:v1:";
const recordSchema = z.object({
  price: tokenQuoteSchema.omit({ valueUsd: true, freshness: true }).nullable(),
  retryAt: z.number().int(),
});
type CacheEntry = z.infer<typeof recordSchema>;
export type QuoteStore = {
  read(keys: string[]): Promise<(string | null)[]>;
  claim(key: string, ms: number): Promise<boolean>;
  write(key: string, value: string, ms: number): Promise<unknown>;
};
type Lane = "core" | "contracts";

function cached(raw: string | null, now: number) {
  if (!raw) return;
  try {
    const entry = recordSchema.parse(JSON.parse(raw));
    if (entry.retryAt > now + MAX_AGE_MS) return;
    if (
      entry.price &&
      (Date.parse(entry.price.asOf) > now ||
        !(Number(entry.price.unitUsd) > 0) ||
        entry.price.unitUsd.length > 64)
    )
      return;
    return entry;
  } catch {
    return;
  }
}

export class TokenQuoteCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly pending = new Set<string>();
  private readonly next = { core: 0, contracts: 0 };
  private readonly failures = { core: 0, contracts: 0 };
  private pausedUntil = 0;

  constructor(
    private readonly provider: Pick<CoinGecko, "load">,
    private readonly now = Date.now,
    private readonly report: (
      lane: Lane,
      status: number,
      found: number,
      requested: number,
    ) => void = () => {},
  ) {}

  // Synchronous and display-only. The response never waits for Redis or HTTP.
  quote(balance: TokenBalance): TokenQuote | null {
    const key = priceKey(balance);
    if (!key) return null;
    const now = this.now(),
      entry = this.entries.get(key);
    if (
      key.includes(":") &&
      (!entry || entry.retryAt <= now) &&
      this.pending.size < 512
    )
      this.pending.add(key);
    return entry?.price ? displayQuote(entry.price, balance, now) : null;
  }

  async tick(store?: QuoteStore) {
    const now = this.now();
    for (const [k, v] of this.entries)
      if (
        v.retryAt <= now &&
        (!v.price || Date.parse(v.price.asOf) + MAX_AGE_MS < now)
      )
        this.entries.delete(k);
    if (now < this.pausedUntil) return;
    if (now >= this.next.core) await this.refresh("core", coinIds, store);
    if (
      this.now() < this.pausedUntil ||
      now < this.next.contracts ||
      !this.pending.size
    )
      return;
    const first = this.pending.values().next().value;
    if (!first) return;
    const chain = first.slice(0, first.indexOf(":") + 1);
    const keys = [...this.pending]
      .filter((k) => k.startsWith(chain))
      .slice(0, 40);
    await this.refresh("contracts", keys, store);
  }

  private async refresh(lane: Lane, keys: string[], store?: QuoteStore) {
    const now = this.now();
    // Global quota: 1 core request/min + at most 3 * (simple + DEX)/min.
    const interval = lane === "core" ? 60_000 : 20_000;
    const pauseKey = prefix + "pause";
    if (store) {
      const [pause, ...rows] = await store.read([
        pauseKey,
        ...keys.map((k) => prefix + k),
      ]);
      for (const [i, key] of keys.entries()) {
        const entry = cached(rows[i], now);
        if (!entry) continue;
        this.entries.set(key, entry);
        if (entry.retryAt > now) this.pending.delete(key);
      }
      if (pause) return;
      keys = keys.filter((k) => (this.entries.get(k)?.retryAt ?? 0) <= now);
      if (
        !keys.length ||
        !(await store.claim(prefix + "gate:" + lane, interval))
      )
        return;
    }
    this.next[lane] = now + interval;
    const updates = new Map<string, TokenPrice>();
    let status = 200;
    try {
      await this.provider.load(keys, updates);
      if (!updates.size && lane === "core") throw new QuoteRequestError(0);
      this.failures[lane] = 0;
    } catch (error) {
      const failure =
        error instanceof QuoteRequestError ? error : new QuoteRequestError(0);
      status = failure.status;
      const auth = status === 401 || status === 403;
      const delay = auth
        ? MAX_AGE_MS
        : Math.max(
            failure.retryMs,
            Math.min(300_000, interval * 2 ** ++this.failures[lane]),
          );
      this.next[lane] = now + delay;
      // Entitlement for an optional provider route can be narrower than
      // /simple/price. Only core auth failures or shared quotas pause both.
      if ((auth && lane === "core") || status === 429) {
        this.pausedUntil = now + delay;
        await store?.write(pauseKey, "1", delay);
      }
    }
    this.report(lane, status, updates.size, keys.length);
    await Promise.all(
      keys.map(async (key) => {
        const price = updates.get(key);
        if (!price && status !== 200) {
          // A failing network/bad address must not monopolize the contract lane.
          // A new balance read can enqueue it again behind other networks.
          this.pending.delete(key);
          return;
        }
        const old = this.entries.get(key)?.price;
        const entry = {
          price:
            old && (!price || old.asOf > price.asOf) ? old : (price ?? null),
          retryAt: now + (price || lane === "core" ? 60_000 : 600_000),
        };
        this.pending.delete(key);
        this.entries.set(key, entry);
        await store?.write(prefix + key, JSON.stringify(entry), MAX_AGE_MS);
      }),
    );
  }
}
