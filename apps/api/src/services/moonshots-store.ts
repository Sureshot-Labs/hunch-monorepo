import { traderRedisCommand } from "./trader-collection-service.js";
import { RESERVE_MICROS } from "./moonshots-policy.js";
import {
  moonDemandKey,
  moonTopDemandKey,
  moonUrgentDemandKey,
  MOON_URGENT_DEPTH_HINTS_KEY,
  MOON_URGENT_DEPTH_SEC,
} from "@hunch/shared";
import { RESP_TYPES } from "redis";
import {
  embeddingIndex,
  embeddingKey,
  embeddingVectorBuffer,
  type EmbeddingGeneration,
} from "@hunch/embeddings";
import {
  enqueuePriceRefreshTokens,
  type PriceRefreshRedis,
} from "@hunch/infra";
export const PREFIX = "discovery:moonshots:v1:";
// Compute both windows against one ZSET revision. No claims, writes or keys
// outside the existing evidence index; the exact command works in EVAL_RO.
export const READ_MOON_NEWS_PAGE = `
local hot=redis.call('ZREVRANGEBYSCORE',KEYS[1],ARGV[1],'-inf','LIMIT','0',ARGV[2]);
local archive={};
if #hot==tonumber(ARGV[2]) then
  local edge=redis.call('ZREVRANK',KEYS[1],hot[#hot]);
  local resume=nil;
  if ARGV[4]~='' then resume=redis.call('ZREVRANK',KEYS[1],ARGV[4]); end;
  local start=math.max(edge,resume or edge)+1;
  archive=redis.call('ZREVRANGE',KEYS[1],start,start+tonumber(ARGV[3])-1);
end;
return {hot,archive};`;
export const ADMIT = `if redis.call('GET',KEYS[1])~=ARGV[1] or redis.call('EXISTS',KEYS[3])==1 then return 0 end
if redis.call('GET',KEYS[4])~=ARGV[4] or redis.call('GET',KEYS[5])~=ARGV[5] then return 0 end
-- budget is enforced in PostgreSQL; this is only an observability counter
redis.call('HINCRBY',KEYS[2],'micros',ARGV[3]); redis.call('HINCRBY',KEYS[2],'calls',1)
redis.call('EXPIRE',KEYS[2],172800); redis.call('SET',KEYS[3],ARGV[2],'EX',900);return 1`;
export const SETTLE = `if redis.call('GET',KEYS[3])~=ARGV[2] then return 0 end
if redis.call('EXISTS',KEYS[2])==1 then redis.call('HINCRBY',KEYS[2],'micros',ARGV[3]) end
if ARGV[5]=='0' then redis.call('DEL',KEYS[3]);return 1 end
if redis.call('GET',KEYS[1])~=ARGV[1] then redis.call('SET',KEYS[3],'{"error":"lease_lost"}','EX',900);return 0 end
redis.call('SET',KEYS[3],ARGV[4],'EX',ARGV[5]);return 1`;
// A new owner (or process restart) may never publish an older snapshot or pool.
export const PUT = `if redis.call('GET',KEYS[1])~=ARGV[1] then return 0 end
redis.call('SET',KEYS[2],ARGV[2],'PX',ARGV[3]);return 1`;
export const FACTUAL_LINK_PUT = `if redis.call('GET',KEYS[1])~=ARGV[1] then return 0 end
redis.call('SET',KEYS[2],ARGV[2],'PX',ARGV[3]);
redis.call('RPUSH',KEYS[3],ARGV[4]);redis.call('LTRIM',KEYS[3],-32,-1);redis.call('EXPIRE',KEYS[3],86400);return 1`;
export const POOL_PUT = `if redis.call('GET',KEYS[1])~=ARGV[1] then return 0 end
redis.call('SET',KEYS[2],ARGV[2],'PX',ARGV[3]);redis.call('SET',KEYS[3],ARGV[4],'PX',ARGV[3]);
for i=5,#ARGV do redis.call('LREM',KEYS[4],1,ARGV[i]) end;return 1`;
export const SNAP_PUT = `if redis.call('GET',KEYS[1])~=ARGV[1] or redis.call('GET',KEYS[3])~=ARGV[4] then return 0 end
redis.call('SET',KEYS[2],ARGV[2],'PX',ARGV[3]);return 1`;
export const ACQUIRE = `if redis.call('EXISTS',KEYS[1])==1 or redis.call('EXISTS',KEYS[2])==1 then return 0 end
redis.call('SET',KEYS[1],ARGV[1],'PX',ARGV[2]);redis.call('SET',KEYS[2],ARGV[1],'PX',ARGV[3]);return 1`;
export const RELEASE = `if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) end;return 0`;
// Keep a compact, bounded audit of first publication; no order-book history or user data.
export const PICK_LOG = `if redis.call('GET',KEYS[1])~=ARGV[1] then return 0 end
for i=3,#KEYS do if redis.call('SET',KEYS[i],'1','NX','EX',1209600) then
redis.call('LPUSH',KEYS[2],ARGV[i-1]) end end
redis.call('LTRIM',KEYS[2],0,511);redis.call('EXPIRE',KEYS[2],7776000);return 1`;
export async function moonStore(lane: string) {
  const { getDedicatedRedis, discardDedicatedRedis } =
    await import("../redis.js");
  const name = "moonshots-" + lane,
    r = await getDedicatedRedis(name, { connectDeadlineMs: 1200 });
  if (!r) throw Error("redis_unavailable");
  const op = <T>(fn: () => Promise<T>) =>
    traderRedisCommand(fn, () => discardDedicatedRedis(name, r));
  const script = (s: string, keys: string[], args: string[]) =>
    op(() => r.eval(s, { keys, arguments: args })).then((n) => n === 1);
  const related = async (
    g: EmbeddingGeneration,
    v: number[],
    kind: "market" | "event",
    take: 8 | 32,
  ) => {
    // Drop a timed-out search connection without affecting the other index
    // or the Redis client that checkpoints this scan.
    const searchName = `moonshots-reverse-${kind}`;
    const search = await getDedicatedRedis(searchName, {
      connectDeadlineMs: 1200,
    });
    if (!search) throw Error("redis_unavailable");
    const raw = await traderRedisCommand(
      () =>
        search.sendCommand([
          "FT.SEARCH",
          embeddingIndex(g, kind),
          `(@status:{ACTIVE} @venue:{polymarket})=>[KNN ${take} @embedding $vec AS score]`,
          "PARAMS",
          "2",
          "vec",
          embeddingVectorBuffer(v, g),
          "SORTBY",
          "score",
          "RETURN",
          "1",
          "score",
          "LIMIT",
          "0",
          String(take),
          "TIMEOUT",
          "250",
          "DIALECT",
          "2",
        ]),
      () => discardDedicatedRedis(searchName, search),
    );
    const prefix = embeddingKey(g, kind, "");
    return Array.isArray(raw)
      ? raw
          .filter((_, idx) => idx % 2 === 1)
          .map(String)
          .filter((k) => k.startsWith(prefix + "polymarket:"))
          .map((k) => k.slice(prefix.length))
          .slice(0, take)
      : [];
  };
  return {
    get: (k: string) => op(() => r.get(k)),
    mGet: (k: string[]) =>
      k.length ? op(() => r.mGet(k)) : Promise.resolve([]),
    newsPage: (
      key: string,
      asOf: number,
      hot: number,
      archive: number,
      after?: string,
    ) =>
      op(() =>
        r.sendCommand<[string[], string[]]>([
          "EVAL_RO",
          READ_MOON_NEWS_PAGE,
          "1",
          key,
          String(asOf),
          String(hot),
          String(archive),
          after ?? "",
        ]),
      ),
    marketVectors: (keys: string[]) => {
      const binary = r.withTypeMapping({ [RESP_TYPES.BLOB_STRING]: Buffer });
      return op(() =>
        Promise.all(keys.map((key) => binary.hGet(key, "embedding"))),
      );
    },
    relatedPolymarket: (g: EmbeddingGeneration, v: number[]) =>
      related(g, v, "market", 8),
    relatedPolymarketEvents: (g: EmbeddingGeneration, v: number[]) =>
      related(g, v, "event", 32),
    requestPrice: async (
      ids: string[],
      cap: number,
      maxQueueSize: number,
      priority: "normal" | "high" = "normal",
    ) => {
      const tokens = [...new Set(ids)]
        .filter((id) => /^\d+$/.test(id))
        .slice(0, cap);
      if (!tokens.length) return;
      const tx = r.multi(),
        now = String(Date.now());
      // The generic consumer considers a fresh one-sided top usable. Mark the
      // bounded Moonshots request without accidentally requesting depth.
      for (const token of tokens)
        tx.set(moonTopDemandKey(token), now, { EX: 60 });
      await op(() => tx.exec());
      await op(() =>
        enqueuePriceRefreshTokens(r as unknown as PriceRefreshRedis, {
          tokenIds: tokens,
          venue: "polymarket",
          priority,
          maxQueueSize,
          maxTokens: cap,
        }),
      );
    },
    requestDepth: async (
      ids: string[],
      cap: number,
      maxQueueSize: number,
      priority: "normal" | "high" = "normal",
    ) => {
      const tokens = [...new Set(ids)]
        .filter((id) => /^\d+$/.test(id))
        .slice(0, cap);
      if (!tokens.length) return;
      // Register demand before enqueuing. Both expire/retry safely if the other
      // process dies in between. The existing sorted set deduplicates all producers.
      const tx = r.multi(),
        now = Date.now();
      for (const token of tokens) {
        tx.set(moonDemandKey(token), String(now), { EX: 180 });
        if (priority === "high")
          tx.set(moonUrgentDemandKey(token), "1", {
            EX: MOON_URGENT_DEPTH_SEC,
          });
      }
      await op(() => tx.exec());
      await op(() =>
        enqueuePriceRefreshTokens(r as unknown as PriceRefreshRedis, {
          tokenIds: tokens,
          venue: "polymarket",
          priority,
          nowMs: now,
          urgentPreference:
            priority === "high"
              ? {
                  key: MOON_URGENT_DEPTH_HINTS_KEY,
                  ttlSeconds: MOON_URGENT_DEPTH_SEC,
                }
              : undefined,
          maxQueueSize,
          maxTokens: cap,
        }),
      );
    },
    claim: (token: string, ttl: number, period: number) =>
      script(
        ACQUIRE,
        [PREFIX + lane + ":lock", PREFIX + lane + ":tick"],
        [token, String(ttl), String(period)],
      ),
    release: (owner: string) =>
      script(RELEASE, [PREFIX + lane + ":lock"], [owner]),
    put: (token: string, key: string, value: string, ttl: number) =>
      script(
        PUT,
        [PREFIX + lane + ":lock", PREFIX + key],
        [token, value, String(ttl)],
      ),
    factualLink: (
      token: string,
      key: string,
      value: string,
      ttl: number,
      hint: string,
    ) =>
      script(
        FACTUAL_LINK_PUT,
        [PREFIX + lane + ":lock", PREFIX + key, PREFIX + "factual-links"],
        [token, value, String(ttl), hint],
      ),
    factualHints: () => op(() => r.lRange(PREFIX + "factual-links", 0, 31)),
    pool: (
      token: string,
      id: string,
      value: string,
      ttl: number,
      hints: string[] = [],
    ) =>
      script(
        POOL_PUT,
        [
          PREFIX + lane + ":lock",
          PREFIX + "pool",
          PREFIX + "pool-id",
          PREFIX + "factual-links",
        ],
        [token, value, String(ttl), id, ...hints],
      ),
    snapshot: (token: string, id: string, value: string, ttl: number) =>
      script(
        SNAP_PUT,
        [PREFIX + lane + ":lock", PREFIX + "snap", PREFIX + "pool-id"],
        [token, value, String(ttl), id],
      ),
    picks: (token: string, rows: { digest: string; value: string }[]) =>
      script(
        PICK_LOG,
        [
          PREFIX + lane + ":lock",
          PREFIX + "published",
          ...rows.map((r) => PREFIX + "seen:" + r.digest),
        ],
        [token, ...rows.map((r) => r.value)],
      ),
    admit: (
      token: string,
      day: string,
      digest: string,
      marker: string,
      poolId: string,
      sweepOwner: string,
      reserve = RESERVE_MICROS,
    ) =>
      script(
        ADMIT,
        [
          PREFIX + lane + ":lock",
          PREFIX + "usd:" + day,
          PREFIX + "d:" + digest,
          PREFIX + "pool-id",
          PREFIX + "ideas:tick",
        ],
        [token, marker, String(reserve), poolId, sweepOwner],
      ),
    settle: (
      token: string,
      day: string,
      digest: string,
      marker: string,
      cost: number,
      value: string,
      ttl: number,
      reserve = RESERVE_MICROS,
    ) =>
      script(
        SETTLE,
        [
          PREFIX + lane + ":lock",
          PREFIX + "usd:" + day,
          PREFIX + "d:" + digest,
        ],
        [token, marker, String(cost - reserve), value, String(ttl)],
      ),
  };
}
