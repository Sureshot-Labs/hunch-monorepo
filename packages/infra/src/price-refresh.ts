import { catalogTokenVenue } from "@hunch/shared";

export type PriceRefreshVenue = "polymarket" | "dflow" | "limitless";
export type PriceRefreshQueueClaimSide = "oldest" | "newest";
export type PriceRefreshPriority = "high" | "normal";

export type PriceRefreshRedis = {
  zAdd: (
    key: string,
    members: Array<{ score: number; value: string }>,
  ) => Promise<unknown>;
  zCard: (key: string) => Promise<number>;
  zRangeByScore: (
    key: string,
    min: number,
    max: number,
    options?: { LIMIT: { offset: number; count: number } },
  ) => Promise<string[]>;
  zRem: (key: string, members: string[]) => Promise<unknown>;
  zRemRangeByRank: (
    key: string,
    start: number,
    stop: number,
  ) => Promise<unknown>;
  eval: (
    script: string,
    options: { keys: string[]; arguments: string[] },
  ) => Promise<unknown>;
};

export type EnqueuePriceRefreshInputs = {
  tokenIds: Array<string | null | undefined>;
  venue?: PriceRefreshVenue;
  nowMs?: number;
  delayMs?: number;
  maxQueueSize?: number;
  maxTokens?: number;
  priority?: PriceRefreshPriority;
  urgentPreference?: { key: string; ttlSeconds: number };
};

export type EnqueuePriceRefreshResult = {
  enqueued: number;
  ignored: number;
  byVenue: Record<PriceRefreshVenue, number>;
};

export type ClaimPriceRefreshInputs = {
  venue: PriceRefreshVenue;
  nowMs?: number;
  limit: number;
  side?: PriceRefreshQueueClaimSide;
  priority?: PriceRefreshPriority;
};

export type RequeuePriceRefreshInputs = {
  venue: PriceRefreshVenue;
  tokenIds: string[];
  nowMs?: number;
  delayMs: number;
  maxQueueSize?: number;
};

export type PriceRefreshFreshnessDb = {
  query<T = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<{ rows: T[] }>;
};

export type FilterStalePriceRefreshTokensInputs = {
  maxAgeMs: number;
  now?: Date;
};

export type FilterStalePriceRefreshTokensResult = {
  freshTokenIds: string[];
  staleTokenIds: string[];
};

export type EnqueueSortedSetQueueItemsInputs = {
  key: string;
  items: Array<string | null | undefined>;
  nowMs?: number;
  delayMs?: number;
  maxQueueSize?: number;
  maxItems?: number;
  priority?: PriceRefreshPriority;
};

export type EnqueueSortedSetQueueItemsResult = {
  enqueued: number;
  ignored: number;
};

export type ClaimSortedSetQueueItemsInputs = {
  key: string;
  nowMs?: number;
  limit: number;
  side?: PriceRefreshQueueClaimSide;
  minScore?: number;
};

export type RequeueSortedSetQueueItemsInputs = {
  key: string;
  items: string[];
  nowMs?: number;
  delayMs: number;
  maxQueueSize?: number;
};

export const PRICE_REFRESH_QUEUE_KEYS: Record<PriceRefreshVenue, string> = {
  polymarket: "price-refresh:tokens:polymarket",
  dflow: "price-refresh:tokens:dflow",
  limitless: "price-refresh:tokens:limitless",
};
export const LIMITLESS_PRICE_REFRESH_HTTP_FALLBACK_QUEUE_KEY =
  "price-refresh:http-fallback:limitless";

const CLAIM_DUE_PRICE_REFRESH_TOKENS_SCRIPT = `
local side = ARGV[3]
local minScore = ARGV[4] or '-inf'
local tokens
if side == 'newest' then
  tokens = redis.call('ZREVRANGEBYSCORE', KEYS[1], ARGV[1], minScore, 'LIMIT', 0, tonumber(ARGV[2]))
else
  tokens = redis.call('ZRANGEBYSCORE', KEYS[1], minScore, ARGV[1], 'LIMIT', 0, tonumber(ARGV[2]))
end
if #tokens > 0 then
  redis.call('ZREM', KEYS[1], unpack(tokens))
end
return tokens
`;

// Hints are not jobs. Only claim entries present and due in the primary ZSET.
// Keep a hint for a moment if the underlying work is temporarily in flight.
const CLAIM_URGENT_WITH_PREFERENCE = `
local cutoff = ARGV[1]
local limit = tonumber(ARGV[2])
local preferredLimit = tonumber(ARGV[3])
local now = ARGV[4]
local hasHints = redis.call('TYPE', KEYS[2]).ok == 'zset'
local claimed = {}
local preferred = 0
if hasHints and preferredLimit > 0 then
  redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', ARGV[5])
  for _,token in ipairs(redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', now, 'LIMIT', 0, 32)) do
    local score = redis.call('ZSCORE', KEYS[1], token)
    if score and tonumber(score) <= tonumber(cutoff) then
      redis.call('ZREM', KEYS[1], token)
      redis.call('ZREM', KEYS[2], token)
      table.insert(claimed, token)
      preferred = preferred + 1
      if preferred >= preferredLimit then break end
    end
  end
end
local regular = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', cutoff, 'LIMIT', 0, limit - preferred)
if #regular > 0 then
  redis.call('ZREM', KEYS[1], unpack(regular))
  if hasHints then redis.call('ZREM', KEYS[2], unpack(regular)) end
  for _,token in ipairs(regular) do table.insert(claimed, token) end
end
return {claimed, preferred}
`;

const ENQUEUE_PRICE_REFRESH_TOKENS_SCRIPT = `
local score = tonumber(ARGV[1])
local added = 0
local firstToken = #KEYS == 2 and 4 or 2
for i = firstToken, #ARGV do
  local token = ARGV[i]
  local existing = redis.call('ZSCORE', KEYS[1], token)
  if not existing then
    redis.call('ZADD', KEYS[1], score, token)
    added = added + 1
  elseif score < tonumber(existing) then
    redis.call('ZADD', KEYS[1], score, token)
  end
end
if #KEYS == 2 then
  local kind = redis.call('TYPE', KEYS[2]).ok
  if kind == 'none' or kind == 'zset' then
    local now = tonumber(ARGV[2])
    local ttl = tonumber(ARGV[3])
    redis.pcall('ZREMRANGEBYSCORE', KEYS[2], '-inf', now - ttl * 1000)
    for i = firstToken, #ARGV do redis.pcall('ZADD', KEYS[2], 'GT', now, ARGV[i]) end
    redis.pcall('EXPIRE', KEYS[2], ttl)
  end
end
return added
`;

const HIGH_PRIORITY_SCORE_BIAS_MS = 31 * 24 * 60 * 60 * 1_000;

function normalizeTokenId(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function normalizeQueueItem(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function parseTimestampMs(value: unknown): number | null {
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? time : null;
  }
  if (typeof value === "string" || typeof value === "number") {
    const time = new Date(value).getTime();
    return Number.isFinite(time) ? time : null;
  }
  return null;
}

function parseUnitTopPrice(value: unknown): number | null {
  if (value == null) return null;
  if (typeof value === "string" && value.trim() === "") return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : null;
}

export function hasUsableTopOfBook(
  bestBid: unknown,
  bestAsk: unknown,
): boolean {
  const bid = parseUnitTopPrice(bestBid);
  const ask = parseUnitTopPrice(bestAsk);
  if (bid == null && ask == null) return false;
  return bid == null || ask == null || bid <= ask;
}

export function inferPriceRefreshVenue(
  tokenId: string,
): PriceRefreshVenue | null {
  if (tokenId.startsWith("sol:")) return "dflow";
  const venue = catalogTokenVenue(tokenId);
  return venue === "polymarket" || venue === "limitless" ? venue : null;
}

export function getPriceRefreshQueueKey(venue: PriceRefreshVenue): string {
  return PRICE_REFRESH_QUEUE_KEYS[venue];
}

function emptyResult(): EnqueuePriceRefreshResult {
  return {
    enqueued: 0,
    ignored: 0,
    byVenue: { polymarket: 0, dflow: 0, limitless: 0 },
  };
}

async function trimQueue(
  redis: PriceRefreshRedis,
  key: string,
  maxQueueSize: number | undefined,
): Promise<void> {
  if (maxQueueSize == null || maxQueueSize <= 0) return;
  const size = await redis.zCard(key);
  if (size <= maxQueueSize) return;
  // Lower scores are more urgent, especially high-priority items with score
  // bias. Trim from the high-rank end so urgent work survives pressure.
  await redis.zRemRangeByRank(key, maxQueueSize, -1);
}

async function enqueueTokensPreservingEarliestScore(
  redis: PriceRefreshRedis,
  key: string,
  tokenIds: string[],
  score: number,
  preference?: { key: string; nowMs: number; ttlSeconds: number },
): Promise<number> {
  const result = await redis.eval(ENQUEUE_PRICE_REFRESH_TOKENS_SCRIPT, {
    keys: preference ? [key, preference.key] : [key],
    arguments: preference
      ? [
          String(score),
          String(preference.nowMs),
          String(preference.ttlSeconds),
          ...tokenIds,
        ]
      : [String(score), ...tokenIds],
  });
  return typeof result === "number" && Number.isFinite(result) ? result : 0;
}

export async function enqueueSortedSetQueueItems(
  redis: PriceRefreshRedis,
  inputs: EnqueueSortedSetQueueItemsInputs,
): Promise<EnqueueSortedSetQueueItemsResult> {
  const result: EnqueueSortedSetQueueItemsResult = {
    enqueued: 0,
    ignored: 0,
  };
  const maxItems =
    inputs.maxItems != null && inputs.maxItems > 0
      ? Math.trunc(inputs.maxItems)
      : Number.POSITIVE_INFINITY;
  if (maxItems <= 0) return result;

  const items: string[] = [];
  const seen = new Set<string>();
  for (const rawItem of inputs.items) {
    const item = normalizeQueueItem(rawItem);
    if (!item) {
      result.ignored += 1;
      continue;
    }
    if (items.length >= maxItems) {
      result.ignored += 1;
      continue;
    }
    if (seen.has(item)) continue;
    seen.add(item);
    items.push(item);
  }

  if (!items.length) return result;
  const priorityBiasMs =
    inputs.priority === "high" ? HIGH_PRIORITY_SCORE_BIAS_MS : 0;
  const dueAtMs = (inputs.nowMs ?? Date.now()) + (inputs.delayMs ?? 0);
  const queueScore = dueAtMs - priorityBiasMs;
  result.enqueued = await enqueueTokensPreservingEarliestScore(
    redis,
    inputs.key,
    items,
    queueScore,
  );
  await trimQueue(redis, inputs.key, inputs.maxQueueSize);
  return result;
}

export async function claimDueSortedSetQueueItems(
  redis: PriceRefreshRedis,
  inputs: ClaimSortedSetQueueItemsInputs,
): Promise<string[]> {
  const limit = Math.max(0, Math.trunc(inputs.limit));
  if (limit <= 0) return [];

  const side = inputs.side === "newest" ? "newest" : "oldest";
  const result = await redis.eval(CLAIM_DUE_PRICE_REFRESH_TOKENS_SCRIPT, {
    keys: [inputs.key],
    arguments: [
      String(inputs.nowMs ?? Date.now()),
      String(limit),
      side,
      inputs.minScore == null ? "-inf" : String(inputs.minScore),
    ],
  });
  if (!Array.isArray(result)) return [];
  return result.filter((value): value is string => typeof value === "string");
}

export async function requeueSortedSetQueueItems(
  redis: PriceRefreshRedis,
  inputs: RequeueSortedSetQueueItemsInputs,
): Promise<EnqueueSortedSetQueueItemsResult> {
  return enqueueSortedSetQueueItems(redis, {
    key: inputs.key,
    items: inputs.items,
    nowMs: inputs.nowMs,
    delayMs: inputs.delayMs,
    maxQueueSize: inputs.maxQueueSize,
  });
}

export async function getSortedSetQueueBacklog(
  redis: PriceRefreshRedis,
  key: string,
): Promise<number> {
  return redis.zCard(key);
}

export async function enqueuePriceRefreshTokens(
  redis: PriceRefreshRedis,
  inputs: EnqueuePriceRefreshInputs,
): Promise<EnqueuePriceRefreshResult> {
  const result = emptyResult();
  const maxTokens =
    inputs.maxTokens != null && inputs.maxTokens > 0
      ? Math.trunc(inputs.maxTokens)
      : Number.POSITIVE_INFINITY;
  if (maxTokens <= 0) return result;

  const byVenue = new Map<PriceRefreshVenue, Set<string>>();
  let accepted = 0;
  for (const rawTokenId of inputs.tokenIds) {
    const tokenId = normalizeTokenId(rawTokenId);
    if (!tokenId) {
      result.ignored += 1;
      continue;
    }
    const venue = inputs.venue ?? inferPriceRefreshVenue(tokenId);
    if (!venue) {
      result.ignored += 1;
      continue;
    }
    if (accepted >= maxTokens) {
      result.ignored += 1;
      continue;
    }
    const set = byVenue.get(venue) ?? new Set<string>();
    const before = set.size;
    set.add(tokenId);
    byVenue.set(venue, set);
    if (set.size > before) accepted += 1;
  }

  const priorityBiasMs =
    inputs.priority === "high" ? HIGH_PRIORITY_SCORE_BIAS_MS : 0;
  const nowMs = inputs.nowMs ?? Date.now();
  const dueAtMs = nowMs + (inputs.delayMs ?? 0);
  const queueScore = dueAtMs - priorityBiasMs;
  for (const [venue, tokenSet] of byVenue.entries()) {
    const tokens = Array.from(tokenSet);
    if (!tokens.length) continue;
    const key = getPriceRefreshQueueKey(venue);
    const added = await enqueueTokensPreservingEarliestScore(
      redis,
      key,
      tokens,
      queueScore,
      venue === "polymarket" &&
        inputs.priority === "high" &&
        inputs.urgentPreference
        ? { ...inputs.urgentPreference, nowMs }
        : undefined,
    );
    await trimQueue(redis, key, inputs.maxQueueSize);
    result.byVenue[venue] += added;
    result.enqueued += added;
  }

  return result;
}

export async function claimDuePriceRefreshTokens(
  redis: PriceRefreshRedis,
  inputs: ClaimPriceRefreshInputs,
): Promise<string[]> {
  const nowMs = inputs.nowMs ?? Date.now();
  const highPriorityCutoff = nowMs - HIGH_PRIORITY_SCORE_BIAS_MS;
  return claimDueSortedSetQueueItems(redis, {
    key: getPriceRefreshQueueKey(inputs.venue),
    nowMs: inputs.priority === "high" ? highPriorityCutoff : nowMs,
    minScore: inputs.priority === "normal" ? highPriorityCutoff + 1 : undefined,
    limit: inputs.limit,
    side: inputs.side,
  });
}

export async function claimDueUrgentPriceRefreshWithPreference(
  redis: PriceRefreshRedis,
  inputs: {
    venue: PriceRefreshVenue;
    limit: number;
    preferenceKey: string;
    preferenceLimit: number;
    preferenceMaxAgeMs: number;
    nowMs?: number;
  },
): Promise<{ tokenIds: string[]; preferredClaimed: number }> {
  const limit = Math.max(0, Math.trunc(inputs.limit));
  if (!limit) return { tokenIds: [], preferredClaimed: 0 };
  const nowMs = inputs.nowMs ?? Date.now();
  const preferredLimit = Math.min(
    Math.floor(limit / 2),
    Math.max(0, Math.trunc(inputs.preferenceLimit)),
  );
  const result = await redis.eval(CLAIM_URGENT_WITH_PREFERENCE, {
    keys: [getPriceRefreshQueueKey(inputs.venue), inputs.preferenceKey],
    arguments: [
      String(nowMs - HIGH_PRIORITY_SCORE_BIAS_MS),
      String(limit),
      String(preferredLimit),
      String(nowMs),
      String(nowMs - inputs.preferenceMaxAgeMs),
    ],
  });
  if (!Array.isArray(result) || !Array.isArray(result[0]))
    throw Error("unexpected price refresh claim result");
  return {
    tokenIds: result[0].filter(
      (value): value is string => typeof value === "string",
    ),
    preferredClaimed: Number(result[1]),
  };
}

export async function requeuePriceRefreshTokens(
  redis: PriceRefreshRedis,
  inputs: RequeuePriceRefreshInputs,
): Promise<EnqueuePriceRefreshResult> {
  return enqueuePriceRefreshTokens(redis, {
    tokenIds: inputs.tokenIds,
    venue: inputs.venue,
    nowMs: inputs.nowMs,
    delayMs: inputs.delayMs,
    maxQueueSize: inputs.maxQueueSize,
  });
}

export async function getPriceRefreshQueueBacklog(
  redis: PriceRefreshRedis,
  venue: PriceRefreshVenue,
): Promise<number> {
  return getSortedSetQueueBacklog(redis, getPriceRefreshQueueKey(venue));
}

export async function filterStalePriceRefreshTokens(
  db: PriceRefreshFreshnessDb,
  tokenIds: Array<string | null | undefined>,
  inputs: FilterStalePriceRefreshTokensInputs,
): Promise<FilterStalePriceRefreshTokensResult> {
  const orderedTokenIds: string[] = [];
  const seen = new Set<string>();
  for (const rawTokenId of tokenIds) {
    const tokenId = normalizeTokenId(rawTokenId);
    if (!tokenId || seen.has(tokenId)) continue;
    seen.add(tokenId);
    orderedTokenIds.push(tokenId);
  }

  if (!orderedTokenIds.length) {
    return { freshTokenIds: [], staleTokenIds: [] };
  }

  const maxAgeMs = Math.max(0, Math.trunc(inputs.maxAgeMs));
  const nowMs = (inputs.now ?? new Date()).getTime();
  const cutoffMs = nowMs - maxAgeMs;

  const { rows } = await db.query<{
    token_id: string;
    ts: Date | string | number | null;
    best_bid: number | string | null;
    best_ask: number | string | null;
  }>(
    `
      select token_id, ts, best_bid, best_ask
      from unified_token_top_latest
      where token_id = any($1::text[])
    `,
    [orderedTokenIds],
  );

  const byTokenId = new Map(rows.map((row) => [row.token_id, row]));
  const freshTokenIds: string[] = [];
  const staleTokenIds: string[] = [];
  for (const tokenId of orderedTokenIds) {
    const row = byTokenId.get(tokenId);
    const tsMs = parseTimestampMs(row?.ts ?? null);
    const hasTop = hasUsableTopOfBook(row?.best_bid, row?.best_ask);
    if (tsMs != null && tsMs >= cutoffMs && hasTop) {
      freshTokenIds.push(tokenId);
    } else {
      staleTokenIds.push(tokenId);
    }
  }

  return { freshTokenIds, staleTokenIds };
}
