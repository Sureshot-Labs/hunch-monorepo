import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { createClient } from "redis";
import { Pool } from "pg";
import {
  DEFAULT_EMBEDDING_POLICY,
  LEGACY_EMBEDDING_GENERATION,
  generationForPolicy,
  loadEmbeddingSources,
  readEmbeddingSourcePage,
  countEmbeddingSources,
  embeddingKey,
  embeddingIndex,
  readActiveGeneration,
  buildEmbeddingText,
  embeddingTextHash,
  estimateEmbeddingCostUsd,
  EmbeddingProviderError,
  pinGeneration,
  acquireEmbeddingGenerationPin,
  type EmbeddingGeneration,
} from "@hunch/embeddings";
import { DEFAULT_VENUE_LIFECYCLE_POLICY } from "@hunch/shared";
import { enqueueEmbedItems, embeddingEnqueueStateKey } from "@hunch/infra";
import {
  EmbeddingEngine,
  EmbeddingBatchWindow,
  initializeEmbeddingWorker,
} from "./engine.js";
import { embeddingBytesPerItem } from "./memory.js";
import {
  CONTROL,
  STREAM,
  GROUP,
  DLQ,
  EmbeddingStore,
  compareStreamId,
} from "./store.js";

// Fixed dedicated disposable endpoints; never use DATABASE_URL / production .env.
// Every provider call in this suite is an in-memory fake, with no paid HTTP calls.
const db = new Pool({
  connectionString:
    "postgres://postgres:embedding_test_local@127.0.0.1:55439/embedding_test",
  max: 2,
  statement_timeout: 15000,
  connectionTimeoutMillis: 5000,
});
const redis = createClient({
  RESP: 2,
  url: "redis://127.0.0.1:56439/0",
  socket: { connectTimeout: 5000, reconnectStrategy: false },
});
redis.on("error", () => {});
let store = new EmbeddingStore(redis);
// Transition/rollback fixtures explicitly choose E5, independently of rollout defaults.
const generation = generationForPolicy({
  ...DEFAULT_EMBEDDING_POLICY,
  model: "intfloat/e5-large-v2",
});
const qwen = generationForPolicy({
  ...DEFAULT_EMBEDDING_POLICY,
  model: "qwen/qwen3-embedding-8b",
});
const legacy = LEGACY_EMBEDDING_GENERATION;
const vector = Array.from({ length: 1024 }, (_, index) =>
  index === 0 ? 1 : 0,
);
type Provider = NonNullable<
  ConstructorParameters<typeof EmbeddingEngine>[0]["provider"]
>;
let providerCalls: string[] = [];
const provider: Provider = async (options) => {
  await options.beforeAttempt?.({ attempt: 1, estimatedCostUsd: 0.00001 });
  // Only count HTTP-equivalent calls after budget admission, not vetoed attempts.
  providerCalls.push(options.generation.id);
  return {
    embeddings: options.texts.map(() => [...vector]),
    usage: { inputTokens: 10, costUsd: 0.00001 },
    attempts: 1,
  };
};
const engine = (replacement: Provider = provider) =>
  new EmbeddingEngine({
    store,
    db,
    apiKey: "fixture",
    provider: replacement,
    availableMemory: async () => 8 * 1024 ** 3,
  });
const checkpointKey = (selected: EmbeddingGeneration) =>
  `${CONTROL}state:${selected.id}`;
type Checkpoint = {
  phase: string;
  kind: string;
  after: string | null;
  eligibilityRevision: string;
  verifiedAt: string | null;
  [key: string]: unknown;
};
const sourceCursor = (kind: "event" | "market", id: string) =>
  JSON.stringify({
    version: 3,
    venue: "polymarket",
    keys: kind === "event" ? [null, id] : [null, null, id],
  });
function checkpoint(phase = "active", overrides: Record<string, unknown> = {}) {
  return {
    scanVersion: 3,
    countsReady: true,
    probes: { event: "event:a", market: "market:a" },
    phase,
    kind: "event",
    after: null,
    coverage: {
      events: { eligible: 1, verified: 1, missing: 0 },
      markets: { eligible: 1, verified: 1, missing: 0 },
    },
    watermark: "0-0",
    overflow: "0",
    startedAt: Date.now(),
    verifiedAt: new Date().toISOString(),
    pilotStartBytes: 0,
    pilotItems: 0,
    projectedBytes: 0,
    gcCursor: "0",
    gcKind: "event",
    gcDone: true,
    eligibilityRevision: "limitless,polymarket",
    ...overrides,
  };
}
async function setPolicy(key: string, payload: unknown) {
  await db.query("delete from runtime_policies where policy_key=$1", [key]);
  await db.query(
    // PostgreSQL now() retains microseconds; the production reader's JS asOf is
    // millisecond-precision. Fixtures must already be effective, not accidentally
    // scheduled a fraction of a millisecond after an immediate subsequent read.
    "insert into runtime_policies(policy_key,payload,effective_at) values ($1,$2::jsonb,now()-interval '1 second')",
    [key, JSON.stringify(payload)],
  );
}
async function seedGeneration(selected: EmbeddingGeneration) {
  for (const kind of ["event", "market"] as const) {
    await store.ensureIndex(selected, kind);
    const sources = await loadEmbeddingSources(
      db,
      kind,
      [`${kind}:a`],
      ["polymarket"],
    );
    for (const source of sources)
      await store.commit(
        selected,
        source,
        embeddingTextHash(buildEmbeddingText(source, selected)),
        vector,
      );
  }
  await store.put(`${CONTROL}generation:${selected.id}`, selected);
}
async function serve(selected: EmbeddingGeneration = generation) {
  await seedGeneration(selected);
  await store.put(`${CONTROL}active`, selected);
  await store.put(`${CONTROL}generations`, [selected]);
  await store.put(checkpointKey(selected), checkpoint());
  if (selected.id === qwen.id)
    await setPolicy("ai_embeddings", { model: qwen.model });
}
const enqueueMarket = () =>
  redis.xAdd(STREAM, "*", { entity_type: "market", entity_id: "market:a" });
const retryQueue = `${CONTROL}retry-due`;
async function releaseRetryCooldown() {
  await store.put(`${CONTROL}circuit`, 0);
  for (const member of await redis.zRange(retryQueue, 0, -1)) {
    const [g, kind, id] = JSON.parse(member) as string[];
    const key = `${CONTROL}failure:${g}:${kind}:${id}`;
    const failure = await store.get<Record<string, unknown>>(key);
    if (failure) await store.put(key, { ...failure, retryAt: 0 });
    await redis.zAdd(retryQueue, { score: 0, value: member });
  }
}
async function pendingCount() {
  return Number(
    ((await redis.sendCommand(["XPENDING", STREAM, GROUP])) as unknown[])[0],
  );
}

before(async () => {
  assert.equal(
    (await db.query("select current_database() as db")).rows[0].db,
    "embedding_test",
  );
  assert.equal(
    (
      await db.query("show server_version_num")
    ).rows[0].server_version_num.slice(0, 2),
    "16",
  );
  await db.query(`create table if not exists unified_events(id text primary key,venue text,status text,title text,description text,category text);
    create table if not exists unified_markets(id text primary key,event_id text,venue text,status text,title text,description text,category text,outcomes jsonb,market_type text);
    alter table unified_markets add column if not exists market_type text;
    alter table unified_events add column if not exists end_date timestamptz;
    alter table unified_markets add column if not exists expiration_time timestamptz;
    alter table unified_markets add column if not exists close_time timestamptz;
    create index if not exists idx_unified_events_active_venue_end_date on unified_events(venue,end_date) where status='ACTIVE';
    create index if not exists idx_unified_markets_active_venue_exp_close on unified_markets(venue,expiration_time,close_time) where status='ACTIVE';
    create index if not exists idx_unified_markets_active_event_id on unified_markets(event_id) where status='ACTIVE';
    create table if not exists runtime_policies(id text default 'test',policy_key text,effective_at timestamptz default now(),payload jsonb,created_by text,created_by_admin_id text,created_at timestamptz default now());`);
  await redis.connect();
});
beforeEach(async () => {
  // Only the dedicated fixtures above, not developer Redis :6380 / Postgres :5433.
  await db.query(`truncate unified_markets,unified_events,runtime_policies;
    insert into unified_events(id,venue,status,title,description,category) values
      ('event:a','polymarket','ACTIVE','Will Bitcoin exceed $100,000?','<p>Before December 31, 2026.</p>','crypto'),
      ('event:orphan','polymarket','ACTIVE','Orphan',null,null);
    insert into unified_markets(id,event_id,venue,status,title,description,category,outcomes,market_type) values
      ('market:a','event:a','polymarket','ACTIVE','Above $100,000','Not before December 31, 2026.','crypto','["Yes","No"]','binary'),
      ('market:closed','event:a','polymarket','CLOSED','Closed',null,null,null,'binary');`);
  await setPolicy("ai_embeddings", { model: generation.model });
  for (const index of (await redis.sendCommand(["FT._LIST"])) as string[])
    await redis.sendCommand(["FT.DROPINDEX", index]);
  await redis.flushDb();
  store = new EmbeddingStore(redis);
  providerCalls = [];
  assert.equal(await store.acquire(), true);
  await initializeEmbeddingWorker(store);
});
after(async () => {
  await store.release().catch(() => {});
  if (redis.isOpen) await redis.quit();
  await db.end();
});

test("producer atomically deduplicates identical states across concurrent refreshes and batches", async () => {
  const item = {
    entity_type: "market" as const,
    market_id: "market:a",
    status: "ACTIVE",
    market_title: "Above $100,000",
    description: "unchanged",
  };
  const results = await Promise.all(
    Array.from({ length: 12 }, () =>
      enqueueEmbedItems(redis, [item, { ...item, updated_at: Date.now() }]),
    ),
  );
  assert.equal(await redis.xLen(STREAM), 1);
  assert.equal(
    results.reduce((sum, result) => sum + result.enqueued, 0),
    1,
  );
  assert.equal(
    results.reduce((sum, result) => sum + result.deduplicated, 0),
    12,
  );
  assert.equal(
    await redis.hGet(`${STREAM}:enqueue:stats:v2`, "unchanged"),
    "11",
  );
  const state = embeddingEnqueueStateKey(STREAM, "market", "market:a");
  assert.match((await redis.get(state)) ?? "", /^[a-f0-9]{64}$/);
  assert.ok((await redis.ttl(state)) > 600000);
  const stateBytes = Number(
    await redis.sendCommand(["MEMORY", "USAGE", state]),
  );
  assert.ok(stateBytes > 0);
  console.info("[embedding-enqueue-state fixture]", {
    stateBytes,
    ttlSeconds: await redis.ttl(state),
  });
  await enqueueEmbedItems(redis, [{ ...item, status: "CLOSED" }]);
  await enqueueEmbedItems(redis, [
    { ...item, status: "CLOSED", market_title: "terminal price refresh" },
  ]);
  await enqueueEmbedItems(redis, [item]);
  assert.equal(
    await redis.xLen(STREAM),
    3,
    "ACTIVE -> CLOSED -> ACTIVE cannot be mistaken for unchanged ABA",
  );
  await redis.expire(state, 0);
  assert.equal(
    (await enqueueEmbedItems(redis, [item])).enqueued,
    1,
    "expired fingerprint has an immediate repair path",
  );
  assert.equal(
    (await enqueueEmbedItems(redis, [item], "fixture:separate-stream"))
      .enqueued,
    1,
  );
});
test("producer failure never records an accepted fingerprint without its notification", async () => {
  const stream = "fixture:wrong-type-stream";
  const item = {
    entity_type: "market" as const,
    market_id: "market:a",
    status: "CLOSED",
  };
  await redis.set(stream, "wrong type");
  await assert.rejects(() => enqueueEmbedItems(redis, [item], stream));
  assert.equal(
    await redis.get(embeddingEnqueueStateKey(stream, "market", "market:a")),
    null,
  );
  await redis.del(stream);
  assert.equal((await enqueueEmbedItems(redis, [item], stream)).enqueued, 1);
});
test("large catalog batches deduplicate without blocking real subsequent text changes", async () => {
  const items = Array.from({ length: 451 }, (_, i) => ({
    entity_type: "market" as const,
    market_id: `market:batch-${i}`,
    status: "ACTIVE",
    market_title: `Outcome ${i}`,
  }));
  assert.equal(
    (await enqueueEmbedItems(redis, [...items, ...items])).enqueued,
    451,
  );
  assert.equal((await enqueueEmbedItems(redis, items)).unchanged, 451);
  assert.equal(
    (
      await enqueueEmbedItems(redis, [
        { ...items[300], description: "new evidence" },
      ])
    ).enqueued,
    1,
  );
  assert.equal(await redis.xLen(STREAM), 452);
});
test("batched metadata and fenced cache commits use bounded round trips and preserve terminal TTLs", async () => {
  await store.ensureIndex(generation, "market");
  const source = (
    await loadEmbeddingSources(db, "market", ["market:a"], ["polymarket"])
  )[0];
  const sources = Array.from({ length: 205 }, (_, i) => ({
    ...source,
    id: `cache:${i}`,
  }));
  const hash = embeddingTextHash(buildEmbeddingText(source, generation));
  await Promise.all(
    sources.map((item) => store.commit(generation, item, hash, vector)),
  );
  await store.release();
  const commands: string[] = [];
  store = new EmbeddingStore({
    get: redis.get.bind(redis),
    sendCommand: async (args) => {
      commands.push(String(args[0]));
      return redis.sendCommand(args as string[]);
    },
  });
  assert.equal(await store.acquire(), true);
  commands.length = 0;
  const metadata = await store.metadataMany(generation, sources);
  assert.equal(metadata.length, 205);
  assert.ok(metadata.every((row) => row[0] === hash && row[3] === 4096));
  assert.equal(commands.filter((command) => command === "EVAL_RO").length, 3);
  await redis.expire(embeddingKey(generation, "market", sources[0].id), 60);
  const failure = `${CONTROL}failure:${generation.id}:market:${sources[0].id}`;
  await redis.set(failure, "{}");
  await redis.zAdd(retryQueue, {
    score: 0,
    value: JSON.stringify([generation.id, "market", sources[0].id]),
  });
  commands.length = 0;
  await store.commitCachedMany(
    generation,
    sources.map((item, i) => ({
      source: i === 204 ? { ...item, eligible: false, status: "CLOSED" } : item,
      hash,
    })),
  );
  assert.equal(commands.filter((command) => command === "EVAL").length, 3);
  assert.ok(
    (await redis.ttl(embeddingKey(generation, "market", sources[0].id))) >
      170000,
  );
  assert.equal(await redis.get(failure), null);
  assert.equal(await redis.zCard(retryQueue), 0);
  assert.equal(
    await redis.hGet(
      embeddingKey(generation, "market", sources[204].id),
      "status",
    ),
    "CLOSED",
  );
  assert.equal(providerCalls.length, 0);
});
test("cache replacement/expiry fails before any batch writes and recovers without weakening the hash guard", async () => {
  await seedGeneration(generation);
  const source = (
    await loadEmbeddingSources(db, "market", ["market:a"], ["polymarket"])
  )[0];
  const second = { ...source, id: "market:second" };
  const hash = embeddingTextHash(buildEmbeddingText(source, generation));
  await store.commit(generation, second, hash, vector);
  const firstKey = embeddingKey(generation, "market", source.id),
    secondKey = embeddingKey(generation, "market", second.id);
  await redis.expire(firstKey, 20);
  await store.metadataMany(generation, [source, second]);
  await redis.hDel(secondKey, "embedding");
  await assert.rejects(
    () =>
      store.commitCachedMany(generation, [
        { source, hash },
        { source: second, hash },
      ]),
    /embedding_cache_changed/,
  );
  assert.ok(
    (await redis.ttl(firstKey)) <= 20,
    "first item was not touched before validating the whole batch",
  );
  await store.commit(generation, second, hash, vector);
  await store.commitCachedMany(generation, [
    { source, hash },
    { source: second, hash },
  ]);
  assert.ok((await redis.ttl(firstKey)) > 170000);
  await store.release();
  const replacement = new EmbeddingStore(redis);
  assert.equal(await replacement.acquire(), true);
  await assert.rejects(
    () => store.commitCachedMany(generation, [{ source, hash }]),
    /lease_lost/,
  );
  store = replacement;
  await store.commitCachedMany(generation, [{ source, hash }]);
});
test("closure arriving during model work remains queued and is processed canonically", async () => {
  await serve();
  await db.query(
    "update unified_markets set title='Above $110,000' where id='market:a'",
  );
  const item = {
    entity_type: "market" as const,
    market_id: "market:a",
    status: "ACTIVE",
    market_title: "Above $110,000",
  };
  await enqueueEmbedItems(redis, [item]);
  let closed = false;
  const worker = engine(async (options) => {
    if (!closed) {
      closed = true;
      await db.query(
        "update unified_markets set status='CLOSED' where id='market:a'",
      );
      await enqueueEmbedItems(redis, [{ ...item, status: "CLOSED" }]);
    }
    return provider(options);
  });
  await worker.tick();
  assert.equal(closed, true);
  assert.equal(await redis.xLen(STREAM), 2);
  assert.equal(
    await redis.hGet(embeddingKey(generation, "market", "market:a"), "status"),
    "CLOSED",
  );
  await worker.tick();
  assert.equal(await pendingCount(), 0);
  const groups = (await redis.sendCommand([
    "XINFO",
    "GROUPS",
    STREAM,
  ])) as unknown[][];
  const group = Object.fromEntries(
    Array.from({ length: groups[0].length / 2 }, (_, i) => [
      String(groups[0][i * 2]),
      groups[0][i * 2 + 1],
    ]),
  );
  assert.equal(Number(group.lag), 0);
  assert.equal(
    providerCalls.length,
    1,
    "closing notification does not embed terminal text",
  );
});
test("legacy cache batching rejects a vector from another model even after an earlier metadata read", async () => {
  await seedGeneration(legacy);
  const source = (
    await loadEmbeddingSources(db, "market", ["market:a"], ["polymarket"])
  )[0];
  const hash = embeddingTextHash(buildEmbeddingText(source, legacy));
  const key = embeddingKey(legacy, "market", source.id);
  await store.metadataMany(legacy, [source]);
  await redis.hSet(key, "embedding_version", qwen.id);
  await assert.rejects(
    () => store.commitCachedMany(legacy, [{ source, hash }]),
    /embedding_cache_changed/,
  );
  await redis.hSet(
    key,
    "embedding_version",
    "intfloat/e5-large-v2@legacy-fixture",
  );
  await store.commitCachedMany(legacy, [{ source, hash }]);
  assert.equal(await redis.hGet(key, "embedding_version"), legacy.id);
});
for (const stage of ["metadata", "cached_commit"]) {
  test(`Redis ${stage} failure leaves the stream pending and recovers by normal reclaim`, async () => {
    await serve();
    const id = await enqueueMarket();
    const send = store.redis.sendCommand.bind(store.redis);
    store.redis.sendCommand = async (args) => {
      if (
        stage === "metadata"
          ? args[0] === "EVAL_RO"
          : args[0] === "EVAL" &&
            String(args[1]).includes("local items=cjson.decode")
      )
        throw new Error("fixture_redis_unavailable");
      return send(args);
    };
    try {
      await engine().tick();
      assert.equal(await pendingCount(), 1);
    } finally {
      store.redis.sendCommand = send;
    }
    await redis.sendCommand([
      "XCLAIM",
      STREAM,
      GROUP,
      store.token,
      "0",
      id,
      "IDLE",
      "61000",
    ]);
    await engine().tick();
    assert.equal(await pendingCount(), 0);
    assert.equal(providerCalls.length, 0);
    assert.equal(
      await redis.hGet(
        embeddingKey(generation, "market", "market:a"),
        "status",
      ),
      "ACTIVE",
    );
  });
}
test("canonical SQL eligibility, stable pages and terminal rows", async () => {
  assert.deepEqual(await countEmbeddingSources(db, ["polymarket"]), {
    event: 1,
    market: 1,
  });
  assert.deepEqual(
    await readEmbeddingSourcePage(db, "event", null, ["polymarket"]),
    {
      ids: ["event:a"],
      after: sourceCursor("event", "event:orphan"),
      done: true,
    },
  );
  assert.deepEqual(
    await readEmbeddingSourcePage(
      db,
      "market",
      sourceCursor("market", "market:a"),
      ["polymarket"],
    ),
    { ids: [], after: sourceCursor("market", "market:a"), done: true },
  );
  const sources = await loadEmbeddingSources(
    db,
    "market",
    ["market:a", "market:closed", "missing"],
    ["polymarket"],
  );
  assert.deepEqual(
    sources.map((source) => source.eligible),
    [true, false, false],
  );
  assert.equal(sources[0].eventTitle, "Will Bitcoin exceed $100,000?");
  assert.equal(sources[0].marketType, "binary");
});

test("429 reduces fanout then large batches, recovering only on healthy waves within policy", () => {
  const control = new EmbeddingBatchWindow();
  const settings = { batchSize: 128, concurrency: 3 };
  assert.deepEqual(control.current(settings), settings);
  control.observe(true, false, 128, 128);
  assert.deepEqual(control.current(settings), {
    batchSize: 128,
    concurrency: 1,
  });
  control.observe(true, false, 128, 128);
  assert.equal(control.current(settings).batchSize, 64);
  control.observe(true, false, 64, 128);
  assert.equal(control.current(settings).batchSize, 32);
  assert.equal(
    control.current({ batchSize: 12, concurrency: 1 }).batchSize,
    12,
  );
  for (let i = 0; i < 20; i++) control.observe(false, true, 1, 128);
  assert.equal(control.current(settings).batchSize, 32);
  for (let i = 0; i < 24; i++) control.observe(false, true, 32, 128);
  assert.deepEqual(control.current(settings), settings);
});

test("429 persists targeted retries without DLQ and recovers after restart with current content", async () => {
  await serve();
  await db.query(
    "update unified_markets set title='Updated before rate limit' where id='market:a'",
  );
  await enqueueMarket();
  const limited: Provider = async (options) => {
    await options.beforeAttempt?.({ attempt: 1, estimatedCostUsd: 0.00001 });
    throw new EmbeddingProviderError("http_error", 429, true, false, 120000, {
      provider: "DeepInfra",
    });
  };
  await engine(limited).tick();
  assert.equal(await redis.xLen(DLQ), 0);
  assert.equal(await redis.zCard(retryQueue), 1);
  assert.equal(
    await pendingCount(),
    0,
    "durable retry permits ACK without losing work",
  );
  const status = await store.get<{
    state: string;
    reason: string;
    deferred: number;
  }>(`${CONTROL}status`);
  assert.equal(status?.state, "paused");
  assert.equal(status.reason, "provider_circuit_open");
  assert.equal(status.deferred, 1);
  const failure = await store.get<{
    retryAt: number;
    at: number;
    status: number;
  }>(`${CONTROL}failure:${generation.id}:market:market:a`);
  assert.equal(failure?.status, 429);
  assert.ok(failure.retryAt - failure.at >= 119000);
  assert.ok(failure.retryAt - failure.at < 6 * 3600000);
  const oldCalls = providerCalls.length;
  await engine().tick();
  assert.equal(providerCalls.length, oldCalls, "cooldown forbids HTTP");
  await db.query(
    "update unified_markets set title='Changed while waiting' where id='market:a'",
  );
  await releaseRetryCooldown();
  await engine().tick();
  assert.equal(await redis.zCard(retryQueue), 0);
  assert.equal(await pendingCount(), 0);
  const source = (
    await loadEmbeddingSources(db, "market", ["market:a"], ["polymarket"])
  )[0];
  assert.equal(
    await redis.hGet(
      embeddingKey(generation, "market", "market:a"),
      "text_hash",
    ),
    embeddingTextHash(buildEmbeddingText(source, generation)),
  );
});

test("legacy unknown http_error is adopted without a six-hour hold; permanent input errors remain DLQ", async () => {
  await serve();
  await db.query(
    "update unified_markets set title='New legacy text' where id='market:a'",
  );
  const source = (
    await loadEmbeddingSources(db, "market", ["market:a"], ["polymarket"])
  )[0];
  await store.put(`${CONTROL}failure:${generation.id}:market:market:a`, {
    hash: embeddingTextHash(buildEmbeddingText(source, generation)),
    code: "http_error",
    retryAt: Date.now() + 6 * 3600000,
  });
  await engine().tick();
  await releaseRetryCooldown();
  await engine().tick();
  assert.equal(await redis.zCard(retryQueue), 0);
  assert.ok(providerCalls.length > 0);
  await db.query(
    "update unified_markets set title='Permanent rejected text' where id='market:a'",
  );
  await enqueueMarket();
  const invalid: Provider = async (options) => {
    await options.beforeAttempt?.({ attempt: 1, estimatedCostUsd: 0.00001 });
    throw new EmbeddingProviderError("http_error", 400, false, false);
  };
  await engine(invalid).tick();
  assert.equal(await redis.zCard(retryQueue), 0);
  assert.equal(await redis.xLen(DLQ), 1);
});

test("failed durable retry write cannot acknowledge the source message", async () => {
  await serve();
  await db.query(
    "update unified_markets set title='Redis failure text' where id='market:a'",
  );
  await enqueueMarket();
  const original = store.fenced.bind(store);
  store.fenced = async (script, keys = [], args) => {
    if (keys.some((k) => k.includes("failure:")) && script.includes("ZADD"))
      throw Error("fixture_retry_storage_unavailable");
    return original(script, keys, args);
  };
  const limited: Provider = async (options) => {
    await options.beforeAttempt?.({ attempt: 1, estimatedCostUsd: 0.00001 });
    throw new EmbeddingProviderError("http_error", 429, true, false);
  };
  await engine(limited).tick();
  assert.ok((await pendingCount()) > 0);
  assert.equal(await redis.zCard(retryQueue), 0);
  store.fenced = original;
});
test("memory sampling measures this generation, not unrelated Redis keys", async () => {
  await seedGeneration(generation);
  const before = await embeddingBytesPerItem(store, generation);
  await redis.set("fixture:unrelated-cache", "x".repeat(1000000));
  assert.equal(await embeddingBytesPerItem(store, generation), before);
  assert.ok(before >= 12288);
  await redis.hSet(
    embeddingKey(generation, "event", "event:a"),
    "fixture_large",
    "x".repeat(100000),
  );
  assert.ok((await embeddingBytesPerItem(store, generation)) > 100000);
});

test("mixed parallel transient and failed retry-storage siblings cannot ACK undurable work", async () => {
  await serve();
  await setPolicy("ai_embeddings", {
    model: generation.model,
    batchSize: 1,
    concurrency: 4,
  });
  await db.query(`update unified_markets set title='Parallel changed' where id='market:a';
    insert into unified_markets(id,event_id,venue,status,title,market_type)
    select 'market:'||letter,'event:a','polymarket','ACTIVE','Parallel '||letter,'binary' from unnest(array['b','c','d']) letter`);
  for (const id of ["a", "b", "c", "d"])
    await redis.xAdd(STREAM, "*", {
      entity_type: "market",
      entity_id: "market:" + id,
    });
  const original = store.fenced.bind(store);
  store.fenced = async (script, keys = [], args) => {
    if (
      keys.includes(`${CONTROL}failure:${generation.id}:market:market:b`) &&
      script.includes("ZADD")
    )
      throw Error("fixture_sibling_retry_storage_failure");
    return original(script, keys, args);
  };
  let calls = 0;
  let release!: () => void;
  const allStarted = new Promise<void>((resolve) => {
    release = resolve;
  });
  const limited: Provider = async (options) => {
    await options.beforeAttempt?.({ attempt: 1, estimatedCostUsd: 0.00001 });
    if (++calls === 4) release();
    await allStarted;
    throw new EmbeddingProviderError("http_error", 429, true, false);
  };
  await engine(limited).tick();
  store.fenced = original;
  assert.equal(calls, 4);
  assert.equal(await pendingCount(), 4);
  assert.equal(await redis.zCard(retryQueue), 3);
});

test("persisted cooldown recovery admits only one half-open batch at a time", async () => {
  await serve();
  await setPolicy("ai_embeddings", {
    model: generation.model,
    batchSize: 1,
    concurrency: 4,
  });
  await db.query(`update unified_markets set title='Half-open changed' where id='market:a';
    insert into unified_markets(id,event_id,venue,status,title,market_type)
    select 'market:'||letter,'event:a','polymarket','ACTIVE','Half-open '||letter,'binary' from unnest(array['b','c','d']) letter`);
  for (const source of await loadEmbeddingSources(
    db,
    "market",
    ["market:a", "market:b", "market:c", "market:d"],
    ["polymarket"],
  )) {
    await store.put(`${CONTROL}failure:${generation.id}:market:${source.id}`, {
      hash: embeddingTextHash(buildEmbeddingText(source, generation)),
      retryable: true,
      retryAt: 0,
      version: 2,
    });
    await redis.zAdd(retryQueue, {
      score: 0,
      value: JSON.stringify([generation.id, "market", source.id]),
    });
  }
  await store.put(`${CONTROL}provider-failures`, 2);
  await store.put(`${CONTROL}circuit`, 0);
  let active = 0,
    maxActive = 0;
  const recovering: Provider = async (options) => {
    active++;
    maxActive = Math.max(maxActive, active);
    try {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return await provider(options);
    } finally {
      active--;
    }
  };
  await engine(recovering).tick();
  assert.equal(maxActive, 1);
  assert.equal(await redis.zCard(retryQueue), 0);
});

test("due retries cannot build a third generation while an older generation is pinned", async () => {
  await serve();
  await seedGeneration(legacy);
  await store.put(`${CONTROL}generations`, [legacy, generation]);
  await pinGeneration(redis, legacy, "fixture:running-job", 300);
  await setPolicy("ai_embeddings", { model: qwen.model });
  await store.put(`${CONTROL}failure:${qwen.id}:market:market:a`, {
    hash: "old",
    retryable: true,
    retryAt: 0,
    version: 2,
  });
  await redis.zAdd(retryQueue, {
    score: 0,
    value: JSON.stringify([qwen.id, "market", "market:a"]),
  });
  await engine().tick();
  assert.equal(providerCalls.length, 0);
  assert.equal(await redis.exists(embeddingKey(qwen, "market", "market:a")), 0);
  assert.equal(await redis.zCard(retryQueue), 1);
});

for (const status of [408, 503])
  test(`background ${status} preserves targeted retry and reports paused`, async () => {
    await serve();
    await redis.del(embeddingKey(generation, "market", "market:a"));
    await store.put(
      checkpointKey(generation),
      checkpoint("active", { startedAt: Date.now() - 7 * 3600000 }),
    );
    const failing: Provider = async (options) => {
      await options.beforeAttempt?.({ attempt: 1, estimatedCostUsd: 0.00001 });
      throw new EmbeddingProviderError("http_error", status, true, false);
    };
    const worker = engine(failing);
    for (let i = 0; i < 12 && (await redis.zCard(retryQueue)) === 0; i++)
      await worker.tick();
    assert.equal(await redis.zCard(retryQueue), 1);
    assert.equal(await redis.xLen(DLQ), 0);
    const state = await store.get<{ state: string }>(`${CONTROL}status`);
    assert.equal(state?.state, "paused");
    await releaseRetryCooldown();
    await engine().tick();
    assert.equal(await redis.zCard(retryQueue), 0);
  });
test("old global-growth projection is discarded without restarting the pass or budget", async () => {
  await serve(generation);
  await store.reserve(generation, 0.4, 5);
  await store.put(
    checkpointKey(generation),
    checkpoint("building", {
      pilotItems: 1000,
      pilotStartBytes: 0,
      projectedBytes: 100 * 1024 ** 3,
      after: JSON.stringify({ version: 3, venue: "polymarket", keys: null }),
      coverage: {
        // This fixture has one indexed document per kind: HNSW's initial
        // allocation must not be extrapolated over thousands of fake documents.
        events: { eligible: 501, verified: 0, missing: 0 },
        markets: { eligible: 501, verified: 0, missing: 0 },
      },
    }),
  );
  await engine().tick();
  const pass = await store.get<Checkpoint>(checkpointKey(generation));
  assert.equal(pass?.kind, "market");
  assert.equal(pass?.pilotItems, 1001);
  assert.equal(await store.spent(generation), 0.4);
  assert.equal(providerCalls.length, 0);
});
test("serving reconciliation never projects a second full copy; real headroom still blocks inference", async () => {
  await serve(legacy);
  for (const kind of ["event", "market"] as const)
    await store.ensureIndex(generation, kind);
  await store.put(`${CONTROL}generations`, [legacy, generation]);
  await store.put(
    checkpointKey(legacy),
    checkpoint("building", {
      pilotItems: 1000,
      coverage: {
        events: { eligible: 1000000, verified: 0, missing: 0 },
        markets: { eligible: 1000000, verified: 0, missing: 0 },
      },
    }),
  );
  const start = checkpoint("building", {
    after: JSON.stringify({ version: 3, venue: "polymarket", keys: null }),
  });
  await store.put(checkpointKey(generation), start);
  await engine().tick();
  assert.deepEqual(providerCalls, [generation.id]);
  const status = await store.get<{
    state: string;
    reason: string;
    memory: {
      pauses: Array<{
        generation: string;
        blockedBy: string;
        projectedBytes: number;
      }>;
    };
  }>(`${CONTROL}status`);
  assert.equal(status?.state, "building");
  assert.equal(status?.reason, null);
  assert.deepEqual(status?.memory.pauses, []);
  await store.put(checkpointKey(generation), start);
  const worker = new EmbeddingEngine({
    store,
    db,
    apiKey: "fixture",
    provider,
    availableMemory: async () => 1024 ** 3,
  });
  await worker.tick();
  assert.deepEqual(
    providerCalls,
    [generation.id],
    "no new inference with real memory pressure",
  );
  const blocked = await store.get<{ state: string; reason: string }>(
    `${CONTROL}status`,
  );
  assert.equal(blocked?.state, "paused");
  assert.equal(
    blocked?.reason,
    `embedding_memory_headroom:${generation.id}:worker_available`,
  );
});
test("stream IDs compare numerically", () =>
  assert.equal(compareStreamId("10-0", "9-100"), 1));

test("September serving checkpoint resumes in place despite a full-copy projection above 6 GiB", async () => {
  await serve(qwen);
  await store.put(
    checkpointKey(qwen),
    checkpoint("building", {
      startedAt: Date.parse("2026-09-22T03:37:37Z"),
      pilotItems: 1141,
      projectedBytes: 7.2 * 1024 ** 3,
      after: JSON.stringify({ version: 3, venue: "polymarket", keys: null }),
      coverage: {
        events: { eligible: 27043, verified: 1141, missing: 0 },
        markets: { eligible: 236766, verified: 0, missing: 0 },
      },
    }),
  );
  await engine().tick();
  assert.equal(
    (await store.get<Checkpoint>(checkpointKey(qwen)))?.kind,
    "market",
  );
  assert.equal(providerCalls.length, 0);
  const status = await store.get<{
    state: string;
    reconciliation: { state: string };
    live: { completed: boolean };
    memory: { projectedBytes: number | null };
  }>(`${CONTROL}status`);
  assert.equal(status?.state, "active");
  assert.equal(status?.reconciliation.state, "building");
  assert.equal(status?.live.completed, true);
  assert.equal(status?.memory.projectedBytes, null);
});

test("real memory pressure blocks live allocations but cache hits ACK and renew TTL; recovery resumes", async () => {
  await serve();
  let available = 1024 ** 3;
  const worker = new EmbeddingEngine({
    store,
    db,
    apiKey: "fixture",
    provider,
    availableMemory: async () => available,
  });
  await redis.expire(embeddingKey(generation, "market", "market:a"), 60);
  await enqueueMarket();
  await worker.tick();
  assert.equal(await pendingCount(), 0);
  assert.ok(
    (await redis.ttl(embeddingKey(generation, "market", "market:a"))) > 86000,
  );
  await redis.del(embeddingKey(generation, "market", "market:a"));
  const id = await enqueueMarket();
  await worker.tick();
  assert.equal(providerCalls.length, 0);
  assert.equal(await pendingCount(), 1);
  available = 8 * 1024 ** 3;
  await redis.sendCommand([
    "XCLAIM",
    STREAM,
    GROUP,
    "dead-owner",
    "0",
    id,
    "IDLE",
    "61000",
  ]);
  await worker.tick();
  assert.equal(await pendingCount(), 0);
  assert.equal(providerCalls.length, 1);
});

test("memory pressure between retries stops paid attempts and preserves unknown cost; recovery resumes", async () => {
  await serve();
  await redis.del(embeddingKey(generation, "market", "market:a"));
  const id = await enqueueMarket();
  let available = 8 * 1024 ** 3;
  let calls = 0;
  const retrying: Provider = async (options) => {
    await options.beforeAttempt?.({ attempt: 1, estimatedCostUsd: 0.00001 });
    calls++;
    if (calls === 1) {
      available = 1024 ** 3;
      await options.beforeAttempt?.({ attempt: 2, estimatedCostUsd: 0.00001 });
      assert.fail("retry must not pass admission after memory pressure");
    }
    return {
      embeddings: options.texts.map(() => [...vector]),
      usage: { inputTokens: 10, costUsd: 0.00001 },
      attempts: 1,
    };
  };
  const worker = new EmbeddingEngine({
    store,
    db,
    apiKey: "fixture",
    provider: retrying,
    availableMemory: async () => available,
  });
  await worker.tick();
  assert.equal(calls, 1);
  assert.equal(await pendingCount(), 1);
  const costs = await store.costs.read(generation, true);
  assert.equal(costs.maintenance.unknownUsd, 0.00001);
  assert.equal(costs.maintenance.reservedUsd, 0);
  available = 8 * 1024 ** 3;
  await redis.sendCommand([
    "XCLAIM",
    STREAM,
    GROUP,
    "dead-owner",
    "0",
    id,
    "IDLE",
    "61000",
  ]);
  await worker.tick();
  assert.equal(calls, 2);
  assert.equal(await pendingCount(), 0);
  assert.equal(
    (await store.costs.read(generation, true)).maintenance.knownActualUsd,
    0.00001,
  );
});

test("cost settlement refunds known overestimates; live costs do not exhaust the build budget", async () => {
  const build = await store.reserve(generation, 0.8, 1);
  await store.costs.settle(generation, build, 0.1);
  await store.costs.settle(generation, build, 0.1); // idempotent
  const live = await store.reserve(generation, 30, null);
  await store.costs.settle(generation, live, 4);
  const second = await store.reserve(generation, 0.8, 1);
  await store.costs.settle(generation, second, null);
  const costs = await store.costs.read(generation, true);
  assert.equal(costs.build.spentUsd, 0.9);
  assert.equal(costs.build.knownActualUsd, 0.1);
  assert.equal(costs.build.unknownUsd, 0.8);
  assert.equal(costs.build.actualUsd, null);
  assert.equal(costs.maintenance.actualUsd, 4);
  assert.equal(costs.build.reservedUsd, 0);
  await assert.rejects(
    () => store.reserve(generation, 0.2, 1),
    /budget_exhausted/,
  );
});

test("concurrent reservations cannot overspend and successful zero-cost calls release their entire reserve", async () => {
  const reservations = await Promise.allSettled([
    store.reserve(generation, 0.6, 1),
    store.reserve(generation, 0.6, 1),
  ]);
  assert.equal(
    reservations.filter((item) => item.status === "fulfilled").length,
    1,
  );
  const success = reservations.find((item) => item.status === "fulfilled");
  assert.ok(success?.status === "fulfilled");
  await store.costs.settle(generation, success.value, 0);
  assert.equal(await store.spent(generation), 0);
  assert.equal((await store.costs.read(generation, false)).build.actualUsd, 0);
});

test("actual Redis limit protects live inference, not cache hits, and recovers without clearing the checkpoint", async () => {
  await serve();
  await store.release();
  let measured = 7 * 1024 ** 3;
  store = new EmbeddingStore({
    get: (key) => redis.get(key),
    sendCommand: (args) =>
      args[0] === "INFO" && args[1] === "memory"
        ? Promise.resolve(
            `used_memory:${measured}\r\nused_memory_rss:${measured}\r\n`,
          )
        : redis.sendCommand(args as string[]),
  });
  assert.equal(await store.acquire(), true);
  await enqueueMarket();
  await engine().tick();
  assert.equal(await pendingCount(), 0);
  assert.equal(providerCalls.length, 0);
  await redis.del(embeddingKey(generation, "market", "market:a"));
  const id = await enqueueMarket();
  await engine().tick();
  assert.equal(await pendingCount(), 1);
  assert.equal(providerCalls.length, 0);
  const paused = await store.get<{ reason: string }>(`${CONTROL}status`);
  assert.ok(paused);
  assert.match(paused.reason, /redis_used/);
  measured = 3.45 * 1024 ** 3;
  measured = Math.floor(measured);
  await redis.sendCommand([
    "XCLAIM",
    STREAM,
    GROUP,
    "dead-owner",
    "0",
    id,
    "IDLE",
    "61000",
  ]);
  await engine().tick();
  assert.equal(await pendingCount(), 0);
  assert.equal(providerCalls.length, 1);
});

test("legacy mixed counters are preserved; unfinished builds keep their conservative liability", async () => {
  for (const g of [generation, qwen]) {
    await redis.set(`${CONTROL}budget:${g.id}`, "29809651580");
    await redis.set(`${CONTROL}actual-cost:${g.id}`, "4.26888332");
    await redis.set(`${CONTROL}unknown-cost:${g.id}`, "true");
  }
  const serving = await store.costs.read(generation, true);
  assert.equal(serving.build.spentUsd, 0);
  assert.equal(serving.legacy.estimatedUsd, 29.80965158);
  assert.equal(serving.legacy.knownActualUsd, 4.26888332);
  assert.equal(serving.legacy.hasUnknown, true);
  assert.equal(
    await redis.get(`${CONTROL}budget:${generation.id}`),
    "29809651580",
  );
  await assert.rejects(() => store.reserve(qwen, 0.1, 10), /budget_exhausted/);
  assert.equal(
    (await store.costs.read(qwen, false)).legacy.attributedToBuildUsd,
    29.80965158,
  );
});

test("interrupted reservations become unknown once after lease handoff, not free retries", async () => {
  const reservation = await store.reserve(generation, 0.4, 0.5);
  const old = store;
  await store.release();
  store = new EmbeddingStore(redis);
  assert.equal(await store.acquire(), true);
  let costs = await store.costs.read(generation, false);
  assert.equal(costs.build.unknownUsd, 0.4);
  assert.equal(costs.build.reservedUsd, 0);
  await assert.rejects(
    () => old.costs.settle(generation, reservation, 0),
    /lease_lost/,
  );
  costs = await store.costs.read(generation, false);
  assert.equal(costs.build.unknownUsd, 0.4);
  assert.equal(
    await redis.hLen(`${CONTROL}cost-v2-pending:${generation.id}`),
    0,
  );
  await assert.rejects(
    () => store.reserve(generation, 0.2, 0.5),
    /budget_exhausted/,
  );
});
test("ACTIVE pages skip terminal history and disabled venues entirely", async () => {
  await db.query(`insert into unified_markets(id,venue,status,title)
    select 'a:' || lpad(fixture_no::text,6,'0'),
      case when fixture_no % 2 = 0 then 'kalshi' else 'polymarket' end,
      case when fixture_no % 2 = 0 then 'ACTIVE' else 'CLOSED' end,'Excluded'
    from generate_series(1,1000) as fixture_rows(fixture_no)`);
  const first = await readEmbeddingSourcePage(db, "market", null, [
    "polymarket",
  ]);
  assert.deepEqual(first, {
    ids: ["market:a"],
    after: sourceCursor("market", "market:a"),
    done: true,
  });
  assert.deepEqual(await countEmbeddingSources(db, ["polymarket"]), {
    event: 1,
    market: 1,
  });
  assert.deepEqual(
    await readEmbeddingSourcePage(db, "market", first.after, ["polymarket"]),
    { ids: [], after: sourceCursor("market", "market:a"), done: true },
  );
  assert.deepEqual(await readEmbeddingSourcePage(db, "market", null, []), {
    ids: [],
    after: null,
    done: true,
  });
});
test("venue branches merge stable exact pages without duplicate IDs or skipped tails", async () => {
  await db.query(`insert into unified_markets(id,venue,status,title)
    select 'b:' || lpad(fixture_no::text,6,'0'),
      case when fixture_no % 2 = 0 then 'limitless' else 'polymarket' end,
      'ACTIVE','Included' from generate_series(1,1000) as fixture_rows(fixture_no)`);
  const ids: string[] = [];
  let after: string | null = null;
  let pages = 0;
  for (;;) {
    const page = await readEmbeddingSourcePage(db, "market", after, [
      "polymarket",
      "limitless",
      "polymarket",
    ]);
    pages++;
    ids.push(...page.ids);
    after = page.after;
    if (page.done) break;
    assert.ok(pages < 5);
  }
  assert.equal(pages, 4);
  assert.equal(ids.length, 1001);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(ids.at(-1), "market:a");
});
test("time cursors preserve NULLs, tied dates and microseconds across small pages", async () => {
  await db.query(`insert into unified_events(id,venue,status,title,end_date)
    select 'date:' || fixture_no,
      case when fixture_no % 2=0 then 'polymarket' else 'limitless' end,
      'ACTIVE','Fixture',
      case when fixture_no % 3=0 then null else '2026-01-01'::timestamptz + (fixture_no % 5) * interval '1 microsecond' end
    from generate_series(1,80) as fixture_rows(fixture_no);
    insert into unified_markets(id,event_id,venue,status,title,expiration_time,close_time)
    select id,id,venue,status,title,end_date,
      case when substring(id from 6)::integer % 4=0 then null else end_date + interval '1 microsecond' end
    from unified_events where id like 'date:%'`);
  for (const kind of ["event", "market"] as const) {
    const expected = await db.query(
      kind === "market"
        ? `select id from unified_markets where status='ACTIVE' and venue in ('polymarket','limitless') order by venue,expiration_time nulls last,close_time nulls last,id`
        : `select entity.id from unified_events entity where status='ACTIVE' and venue in ('polymarket','limitless')
          and exists(select 1 from unified_markets child where child.event_id=entity.id and child.status='ACTIVE') order by venue,end_date nulls last,id`,
    );
    const ids: string[] = [];
    let after: string | null = null;
    for (let attempt = 0; attempt < 30; attempt++) {
      const page = await readEmbeddingSourcePage(
        db,
        kind,
        after,
        ["polymarket", "limitless"],
        7,
      );
      ids.push(...page.ids);
      after = page.after;
      if (page.done) break;
      assert.ok(attempt < 29, "pagination must terminate");
    }
    assert.deepEqual(
      ids,
      expected.rows.map((row) => row.id),
    );
    assert.equal(new Set(ids).size, ids.length);
  }
});
test("source census is bounded, shared, restartable and required before background inference", async () => {
  await serve(legacy);
  await seedGeneration(generation);
  await store.put(`${CONTROL}generations`, [legacy, generation]);
  await db.query(`insert into unified_events(id,venue,status,title)
    select 'a:' || lpad(fixture_no::text,6,'0'),'polymarket','ACTIVE','Orphan'
    from generate_series(1,1000) as fixture_rows(fixture_no)`);
  await store.put(
    checkpointKey(generation),
    checkpoint("building", {
      countsReady: false,
      gcDone: true,
      coverage: {
        events: { eligible: 0, verified: 0, missing: 0 },
        markets: { eligible: 0, verified: 0, missing: 0 },
      },
    }),
  );
  await engine().tick();
  const first = await store.get<{
    after: string;
    counts: { event: number };
    completedAt: number | null;
  }>(`${CONTROL}source-census`);
  assert.equal(
    first?.after,
    JSON.stringify({ version: 3, venue: "polymarket", keys: null }),
  );
  assert.equal(first?.counts.event, 0);
  assert.equal(first?.completedAt, null);
  assert.equal(
    (await store.get<Checkpoint>(checkpointKey(generation)))?.countsReady,
    false,
  );
  assert.equal(providerCalls.length, 0);
  await store.release();
  store = new EmbeddingStore(redis);
  assert.equal(await store.acquire(), true);
  await initializeEmbeddingWorker(store);
  const restarted = engine();
  await restarted.tick();
  assert.equal(
    (await store.get<{ after: string }>(`${CONTROL}source-census`))?.after,
    sourceCursor("event", "a:000500"),
  );
  await restarted.tick();
  await restarted.tick();
  await restarted.tick();
  await restarted.tick();
  const completed = await store.get<{ counts: unknown; completedAt: number }>(
    `${CONTROL}source-census`,
  );
  assert.deepEqual(completed?.counts, { event: 1, market: 1 });
  assert.ok(completed?.completedAt);
  assert.equal(
    (await store.get<Checkpoint>(checkpointKey(generation)))?.countsReady,
    true,
  );
  assert.equal(providerCalls.length, 0);
});
test("serving SQL timeout does not block live ACK, retry tightly or advance its cursor", async () => {
  await serve();
  let pageAttempts = 0;
  const worker = new EmbeddingEngine({
    store,
    apiKey: "fixture",
    provider,
    availableMemory: async () => 8 * 1024 ** 3,
    db: {
      async query(sql, values) {
        if (sql.includes("with embedding_page as materialized")) {
          pageAttempts++;
          throw Object.assign(
            new Error("canceling statement due to statement timeout"),
            { code: "57014" },
          );
        }
        return db.query(sql, values);
      },
    },
  });
  await enqueueMarket();
  await worker.tick();
  assert.equal(await pendingCount(), 0);
  assert.equal(pageAttempts, 1);
  assert.equal(await store.get(`${CONTROL}maintenance:${generation.id}`), null);
  await enqueueMarket();
  await worker.tick();
  assert.equal(await pendingCount(), 0);
  assert.equal(
    pageAttempts,
    1,
    "cooldown must not reissue the same failing page",
  );
  const status = await store.get<{ reason: string }>(`${CONTROL}status`);
  assert.match(
    status?.reason ?? "",
    /background_sql_retry:serving_metadata:57014/,
  );
});
test("empty verification pages do not skip later entities or weaken KNN admission", async () => {
  await seedGeneration(legacy);
  await seedGeneration(generation);
  await store.put(`${CONTROL}generations`, [legacy, generation]);
  await store.put(checkpointKey(legacy), checkpoint());
  await db.query(`insert into unified_events(id,venue,status,title)
    select 'a:' || lpad(fixture_no::text,6,'0'),'polymarket','ACTIVE','Orphan'
    from generate_series(1,500) as fixture_rows(fixture_no)`);
  await store.put(
    checkpointKey(generation),
    checkpoint("verifying", {
      probes: {},
      coverage: {
        events: { eligible: 1, verified: 0, missing: 0 },
        markets: { eligible: 1, verified: 0, missing: 0 },
      },
    }),
  );
  const worker = engine();
  await worker.tick();
  await worker.tick();
  const first = await store.get<Checkpoint>(checkpointKey(generation));
  assert.equal(first?.kind, "event");
  assert.equal(first?.after, sourceCursor("event", "a:000500"));
  assert.equal(first?.phase, "verifying");
  await worker.tick();
  await worker.tick();
  await worker.tick();
  const ready = await store.get<Checkpoint>(checkpointKey(generation));
  assert.equal(ready?.phase, "ready");
  assert.deepEqual(ready?.probes, { event: "event:a", market: "market:a" });
  // Force a failed real KNN admission after verified coverage; never activate.
  await redis.hDel(embeddingKey(generation, "event", "event:a"), "embedding");
  await worker.tick();
  assert.equal((await readActiveGeneration(redis)).id, legacy.id);
});
test("pre-fix ready checkpoints are reverified rather than skipping the new admission fields", async () => {
  await seedGeneration(legacy);
  await seedGeneration(generation);
  await store.put(`${CONTROL}generations`, [legacy, generation]);
  await store.put(checkpointKey(legacy), checkpoint());
  await store.put(
    checkpointKey(generation),
    checkpoint("ready", {
      scanVersion: 2,
      countsReady: undefined,
      probes: undefined,
    }),
  );
  await engine().tick();
  assert.equal((await readActiveGeneration(redis)).id, legacy.id);
  const restarted = await store.get<Checkpoint>(checkpointKey(generation));
  assert.equal(restarted?.scanVersion, 3);
  assert.equal(restarted?.phase, "building");
  assert.equal(providerCalls.length, 0);
});
test("fence excludes second owner and stale publication after actual lease handoff", async () => {
  const stale = store,
    next = new EmbeddingStore(redis);
  assert.equal(await next.acquire(), false);
  await assert.rejects(() => next.put(`${CONTROL}status`, {}), /lease_lost/);
  await stale.release();
  assert.equal(await next.acquire(), true);
  store = next;
  await assert.rejects(() => stale.put(`${CONTROL}status`, {}), /lease_lost/);
});
test("generation build maintains legacy, verifies real KNN and activates automatically", async () => {
  const worker = engine();
  for (let count = 0; count < 30; count++) {
    await worker.tick();
    if ((await readActiveGeneration(redis)).id === generation.id) break;
  }
  assert.equal((await readActiveGeneration(redis)).id, generation.id);
  // One event and one market request in each of serving legacy and replacement.
  assert.deepEqual(
    providerCalls.sort(),
    [legacy.id, legacy.id, generation.id, generation.id].sort(),
  );
  assert.equal(
    await redis.hGet(
      embeddingKey(generation, "market", "market:a"),
      "embedding_version",
    ),
    generation.id,
  );
});
test("absent policy builds the compiled default directly and retains legacy closed seeds", async () => {
  await db.query("delete from runtime_policies where policy_key=$1", [
    "ai_embeddings",
  ]);
  const desired = generationForPolicy(DEFAULT_EMBEDDING_POLICY);
  const unused = desired.id === qwen.id ? generation : qwen;
  assert.equal((await readActiveGeneration(redis)).id, legacy.id);
  const closedSource = (
    await loadEmbeddingSources(db, "market", ["market:closed"], ["polymarket"])
  )[0];
  await store.ensureIndex(legacy, "market");
  await store.commit(
    legacy,
    { ...closedSource, eligible: true, status: "ACTIVE" },
    embeddingTextHash(buildEmbeddingText(closedSource, legacy)),
    vector,
  );
  await store.commit(legacy, closedSource, "");
  const closedKey = embeddingKey(legacy, "market", "market:closed");
  await redis.expire(closedKey, 90);
  const worker = engine();
  for (let count = 0; count < 30; count++) {
    await worker.tick();
    const active = await readActiveGeneration(redis);
    assert.ok(active.id === legacy.id || active.id === desired.id);
    if (active.id === desired.id) break;
  }
  assert.equal((await readActiveGeneration(redis)).id, desired.id);
  assert.deepEqual(
    providerCalls.sort(),
    [legacy.id, legacy.id, desired.id, desired.id].sort(),
    "only legacy maintenance and the selected default may incur inference",
  );
  assert.equal(
    (await store.get<Checkpoint>(checkpointKey(desired)))?.phase,
    "active",
  );
  assert.deepEqual(
    (await store.get<EmbeddingGeneration[]>(`${CONTROL}generations`))?.map(
      (selected) => selected.id,
    ),
    [legacy.id, desired.id],
  );
  const indexes = (await redis.sendCommand(["FT._LIST"])) as string[];
  for (const kind of ["event", "market"] as const) {
    assert.ok(indexes.includes(embeddingIndex(desired, kind)));
    assert.ok(!indexes.includes(embeddingIndex(unused, kind)));
  }
  assert.equal(await redis.hGet(closedKey, "status"), "CLOSED");
  assert.ok(
    (await redis.ttl(closedKey)) > 0 && (await redis.ttl(closedKey)) <= 90,
  );
  assert.equal(await redis.get(`${CONTROL}deleting:${legacy.id}`), null);
});
test("cache hit extends TTL and restores canonical ACTIVE without provider call", async () => {
  await seedGeneration(generation);
  const key = embeddingKey(generation, "market", "market:a");
  await redis.expire(key, 10);
  await redis.hSet(key, "status", "CLOSED");
  const source = (
    await loadEmbeddingSources(db, "market", ["market:a"], ["polymarket"])
  )[0];
  await store.commit(
    generation,
    source,
    embeddingTextHash(buildEmbeddingText(source, generation)),
  );
  assert.equal(await redis.hGet(key, "status"), "ACTIVE");
  assert.ok((await redis.ttl(key)) > 170000);
  assert.equal(providerCalls.length, 0);
});
test("terminal status keeps closed seed only for remaining TTL", async () => {
  await seedGeneration(generation);
  const key = embeddingKey(generation, "market", "market:a");
  await redis.expire(key, 90);
  const source = (
    await loadEmbeddingSources(db, "market", ["market:a"], ["polymarket"])
  )[0];
  await store.commit(
    generation,
    { ...source, status: "CLOSED", eligible: false },
    "",
  );
  assert.ok((await redis.ttl(key)) <= 90);
  assert.equal(await redis.hGet(key, "status"), "CLOSED");
});
test("reservations and page checkpoint survive worker restart", async () => {
  await seedGeneration(legacy);
  await seedGeneration(generation);
  await store.put(`${CONTROL}generations`, [legacy, generation]);
  await store.put(checkpointKey(legacy), checkpoint());
  await store.put(
    checkpointKey(generation),
    checkpoint("building", { after: sourceCursor("event", "event:a") }),
  );
  await store.reserve(generation, 0.4, 1);
  await store.release();
  store = new EmbeddingStore(redis);
  assert.equal(await store.acquire(), true);
  await initializeEmbeddingWorker(store);
  await engine().tick();
  const resumed = await store.get<Checkpoint>(checkpointKey(generation));
  assert.equal(resumed?.kind, "market");
  assert.equal(resumed?.after, null);
  assert.equal(
    providerCalls.length,
    0,
    "completed page must not be billed twice",
  );
  assert.equal(await store.spent(generation), 0.4);
  await assert.rejects(
    () => store.reserve(generation, 0.7, 1),
    /budget_exhausted/,
  );
  assert.equal(await store.spent(generation), 0.4);
});
test("trim retains pending and unread stream entries", async () => {
  const first = await enqueueMarket();
  await redis.xReadGroup(
    GROUP,
    "dead-worker",
    { key: STREAM, id: ">" },
    { COUNT: 1 },
  );
  const last = await enqueueMarket();
  await store.prune();
  assert.equal((await redis.xRange(STREAM, first, first)).length, 1);
  assert.equal((await redis.xRange(STREAM, last, last)).length, 1);
  assert.equal(await pendingCount(), 1);
});
test("actual XAUTOCLAIM reclaims a dead consumer and records deleted PEL entry", async () => {
  await serve();
  const first = await enqueueMarket(),
    deleted = await enqueueMarket();
  await redis.xReadGroup(
    GROUP,
    "dead-worker",
    { key: STREAM, id: ">" },
    { COUNT: 2 },
  );
  await redis.sendCommand([
    "XCLAIM",
    STREAM,
    GROUP,
    "dead-worker",
    "0",
    first,
    deleted,
    "IDLE",
    "61000",
  ]);
  await redis.xDel(STREAM, deleted);
  await engine().tick();
  assert.equal(await pendingCount(), 0);
  assert.equal(await redis.get(`${CONTROL}lost-pending`), "1");
  assert.ok(Number(await redis.get(`${CONTROL}reconcile`)) >= 1);
  assert.equal(
    (await redis.xRange(STREAM, first, first)).length,
    1,
    "reclaim acknowledges without deleting payload",
  );
  assert.equal(providerCalls.length, 0);
});
test("in-flight canonical text changes never overwrite the previous vector hash", async () => {
  await serve();
  const key = embeddingKey(generation, "market", "market:a"),
    oldHash = await redis.hGet(key, "text_hash");
  await db.query("update unified_markets set title=$1 where id=$2", [
    "Above $110,000",
    "market:a",
  ]);
  await enqueueMarket();
  let changed = false;
  const changingProvider: Provider = async (options) => {
    if (!changed) {
      changed = true;
      await db.query("update unified_markets set title=$1 where id=$2", [
        "Above $120,000",
        "market:a",
      ]);
    }
    return provider(options);
  };
  await engine(changingProvider).tick();
  assert.equal(changed, true);
  assert.equal(await redis.hGet(key, "text_hash"), oldHash);
  assert.ok(Number(await redis.get(`${CONTROL}reconcile`)) > 0);
  assert.equal(
    await pendingCount(),
    0,
    "canonical reconciliation owns the skipped update",
  );
});
test("matching text hash without vector bytes is not a cache hit", async () => {
  await serve();
  const key = embeddingKey(generation, "market", "market:a");
  await redis.hDel(key, "embedding");
  await enqueueMarket();
  await engine().tick();
  assert.deepEqual(providerCalls, [generation.id]);
  assert.equal(
    Number(await redis.sendCommand(["HSTRLEN", key, "embedding"])),
    4096,
  );
  assert.equal(await pendingCount(), 0);
});
test("lifecycle change invalidates a ready generation before activation", async () => {
  await seedGeneration(legacy);
  await seedGeneration(generation);
  await store.put(`${CONTROL}generations`, [legacy, generation]);
  await store.put(checkpointKey(legacy), checkpoint());
  await store.put(
    checkpointKey(generation),
    checkpoint("ready", { eligibilityRevision: "polymarket" }),
  );
  await db.query(`insert into unified_events(id,venue,status,title) values ('event:limitless','limitless','ACTIVE','Newly eligible event');
    insert into unified_markets(id,event_id,venue,status,title) values ('market:limitless','event:limitless','limitless','ACTIVE','Newly eligible market');`);
  await setPolicy("venue_lifecycle", DEFAULT_VENUE_LIFECYCLE_POLICY);
  await engine().tick();
  assert.equal((await readActiveGeneration(redis)).id, legacy.id);
  const state = await store.get<Checkpoint>(checkpointKey(generation));
  assert.equal(state?.phase, "building");
  assert.equal(state?.eligibilityRevision, "limitless,polymarket");
  assert.equal(
    await redis.exists(embeddingKey(generation, "market", "market:limitless")),
    0,
  );
});
test("policy switch cannot activate old desired generation or create a third generation", async () => {
  await seedGeneration(legacy);
  await seedGeneration(generation);
  await store.put(`${CONTROL}generations`, [legacy, generation]);
  await store.put(checkpointKey(legacy), checkpoint());
  await store.put(checkpointKey(generation), checkpoint("ready"));
  await setPolicy("ai_embeddings", { model: qwen.model });
  await engine().tick();
  assert.equal((await readActiveGeneration(redis)).id, legacy.id);
  const registered = await store.get<EmbeddingGeneration[]>(
    `${CONTROL}generations`,
  );
  assert.deepEqual(
    registered?.map((selected) => selected.id),
    [legacy.id, generation.id],
  );
  assert.equal(await redis.exists(embeddingKey(qwen, "market", "market:a")), 0);
});
test("return to partially garbage-collected desired generation clears tombstone and stale checkpoint", async () => {
  await serve(qwen);
  await seedGeneration(generation);
  await setPolicy("ai_embeddings", { model: generation.model });
  await store.put(`${CONTROL}generations`, [qwen, generation]);
  await store.put(`${CONTROL}deleting:${generation.id}`, 1);
  await store.put(`${CONTROL}gc:${generation.id}`, {
    kind: "market",
    cursor: "0",
  });
  await store.put(checkpointKey(generation), checkpoint("ready"));
  await redis.sendCommand([
    "FT.DROPINDEX",
    embeddingIndex(generation, "event"),
  ]);
  await redis.del(embeddingKey(generation, "event", "event:a"));
  await engine().tick();
  assert.equal(await redis.get(`${CONTROL}deleting:${generation.id}`), null);
  assert.equal(await redis.get(`${CONTROL}gc:${generation.id}`), null);
  assert.equal((await readActiveGeneration(redis)).id, qwen.id);
  assert.equal(
    (await store.get<Checkpoint>(checkpointKey(generation)))?.phase,
    "building",
  );
  await pinGeneration(redis, generation, "fixture:gc-restarted", 60);
  assert.equal(await redis.zCard(`${CONTROL}pins:${generation.id}`), 1);
  assert.ok(
    await redis.sendCommand(["FT.INFO", embeddingIndex(generation, "event")]),
  );
});
test("serving legacy TTLs renew while provider circuit is open", async () => {
  await serve(legacy);
  await store.put(`${CONTROL}circuit`, Date.now() + 300000);
  for (const kind of ["event", "market"] as const)
    await redis.expire(embeddingKey(legacy, kind, `${kind}:a`), 10);
  const worker = engine();
  for (let count = 0; count < 4; count++) await worker.tick();
  for (const kind of ["event", "market"] as const)
    assert.ok(
      (await redis.ttl(embeddingKey(legacy, kind, `${kind}:a`))) > 170000,
    );
  assert.equal(providerCalls.length, 0);
  assert.equal((await readActiveGeneration(redis)).id, legacy.id);
});
test("serving TTLs renew while desired generation budget is exhausted", async () => {
  await serve(legacy);
  for (const kind of ["event", "market"] as const)
    await store.ensureIndex(generation, kind);
  await store.put(`${CONTROL}generations`, [legacy, generation]);
  await store.put(
    checkpointKey(generation),
    checkpoint("building", { kind: "market" }),
  );
  await store.reserve(generation, 5, 5);
  for (const kind of ["event", "market"] as const)
    await redis.expire(embeddingKey(legacy, kind, `${kind}:a`), 10);
  const worker = engine();
  for (let count = 0; count < 4; count++) await worker.tick();
  for (const kind of ["event", "market"] as const)
    assert.ok(
      (await redis.ttl(embeddingKey(legacy, kind, `${kind}:a`))) > 170000,
    );
  assert.equal(await store.spent(generation), 5);
  assert.equal(providerCalls.length, 0);
  assert.equal((await readActiveGeneration(redis)).id, legacy.id);
});
test("retired pins retain canonical ACTIVE vectors but never extend CLOSED seed allowance", async () => {
  await serve(qwen);
  await seedGeneration(generation);
  await store.put(`${CONTROL}generations`, [qwen, generation]);
  await store.put(
    `${CONTROL}retired:${generation.id}`,
    Date.now() - 60 * 3600000,
  );
  await pinGeneration(
    redis,
    generation,
    "fixture:seven-day-snapshot",
    7 * 86400,
  );
  const source = (
      await loadEmbeddingSources(db, "market", ["market:a"], ["polymarket"])
    )[0],
    closed = { ...source, id: "market:closed" };
  await store.commit(
    generation,
    closed,
    embeddingTextHash(buildEmbeddingText(closed, generation)),
    vector,
  );
  await store.commit(
    generation,
    { ...closed, status: "CLOSED", eligible: false },
    "",
  );
  const closedKey = embeddingKey(generation, "market", "market:closed");
  await redis.expire(closedKey, 90);
  for (const kind of ["event", "market"] as const)
    await redis.expire(embeddingKey(generation, kind, `${kind}:a`), 10);
  const worker = engine();
  for (let count = 0; count < 2; count++) await worker.tick();
  for (const kind of ["event", "market"] as const)
    assert.ok(
      (await redis.ttl(embeddingKey(generation, kind, `${kind}:a`))) >=
        7 * 86400,
    );
  assert.ok(
    (await redis.ttl(closedKey)) > 0 && (await redis.ttl(closedKey)) <= 90,
  );
  assert.equal(await redis.hGet(closedKey, "status"), "CLOSED");
  assert.equal(await redis.get(`${CONTROL}deleting:${generation.id}`), null);
});
test("in-flight legacy pin never blocks quiet periodic reconciliation of serving E5", async () => {
  await serve(generation);
  await seedGeneration(legacy);
  await store.put(`${CONTROL}generations`, [legacy, generation]);
  const activeKey = embeddingKey(generation, "market", "market:a");
  const legacyKey = embeddingKey(legacy, "market", "market:a");
  for (const protection of ["pin", "renewed-pin"] as const) {
    await store.put(`${CONTROL}retired:${legacy.id}`, Date.now());
    await pinGeneration(redis, legacy, "fixture:running-job", 300);
    await redis.del(activeKey);
    await store.put(
      checkpointKey(generation),
      checkpoint("active", { startedAt: Date.now() - 7 * 3600000 }),
    );
    assert.equal(await redis.xLen(STREAM), 0);
    const callsBefore = providerCalls.length;
    const worker = engine();
    for (let count = 0; count < 15; count++) {
      await worker.tick();
      if (await redis.exists(activeKey)) break;
    }
    assert.equal(
      await redis.exists(activeKey),
      1,
      `${protection}: quiet repair`,
    );
    assert.equal(providerCalls.length, callsBefore + 1);
    assert.equal(providerCalls.at(-1), generation.id);
    assert.equal((await readActiveGeneration(redis)).id, generation.id);
    assert.equal(await redis.exists(legacyKey), 1);
    assert.equal(await redis.get(`${CONTROL}deleting:${legacy.id}`), null);
    assert.equal(await redis.get(`${CONTROL}deleted:${legacy.id}`), null);
    assert.ok(
      await redis.sendCommand(["FT.INFO", embeddingIndex(legacy, "market")]),
    );
    assert.equal(
      (await store.get<EmbeddingGeneration[]>(`${CONTROL}generations`))?.length,
      2,
    );
    assert.equal(await pendingCount(), 0);
  }
});

test("retry reservations stop before overspend and persist across a real worker restart", async () => {
  await serve(legacy);
  for (const kind of ["event", "market"] as const)
    await store.ensureIndex(generation, kind);
  await store.put(`${CONTROL}generations`, [legacy, generation]);
  await store.put(checkpointKey(generation), checkpoint("building"));
  await setPolicy("ai_embeddings", {
    model: generation.model,
    generationBudgetUsd: 0.5,
  });
  let attempted = 0;
  let admitted = 0;
  const retryingProvider: Provider = async (options) => {
    for (let attempt = 1; attempt <= 4; attempt++) {
      attempted++;
      await options.beforeAttempt?.({ attempt, estimatedCostUsd: 0.2 });
      admitted++;
    }
    throw new Error("fixture expected budget to veto the third attempt");
  };
  const worker = engine(retryingProvider);
  await worker.tick();
  await worker.tick();
  assert.equal(attempted, 3);
  assert.equal(admitted, 2);
  assert.equal(await store.spent(generation), 0.4);
  assert.equal(
    (await store.get<Checkpoint>(checkpointKey(generation)))?.after,
    JSON.stringify({ version: 3, venue: "polymarket", keys: null }),
  );
  await store.release();
  store = new EmbeddingStore(redis);
  assert.equal(await store.acquire(), true);
  await initializeEmbeddingWorker(store);
  await engine(retryingProvider).tick();
  assert.equal(attempted, 4, "restart retries admission, not paid work");
  assert.equal(admitted, 2);
  assert.equal(await store.spent(generation), 0.4);
  assert.equal((await readActiveGeneration(redis)).id, legacy.id);
});
test("Qwen actual cost above its reservation persists a fail-stop before vector publication", async () => {
  await serve(legacy);
  for (const kind of ["event", "market"] as const)
    await store.ensureIndex(qwen, kind);
  await setPolicy("ai_embeddings", { model: qwen.model });
  await store.put(`${CONTROL}generations`, [legacy, qwen]);
  await store.put(checkpointKey(qwen), checkpoint("building"));
  let calls = 0;
  let estimated = 0;
  const overchargingProvider: Provider = async (options) => {
    assert.equal(options.generation.id, qwen.id);
    estimated = estimateEmbeddingCostUsd(options.texts, options.generation);
    await options.beforeAttempt?.({ attempt: 1, estimatedCostUsd: estimated });
    calls++;
    return {
      embeddings: options.texts.map(() => [...vector]),
      usage: { inputTokens: 10, costUsd: estimated * 2 },
      attempts: 1,
    };
  };
  const worker = engine(overchargingProvider);
  await worker.tick();
  await worker.tick();
  assert.equal(calls, 1);
  assert.ok(estimated > 0);
  const drift = await store.get<{ charged: number; reserved: number }>(
    `${CONTROL}cost-drift:${qwen.id}`,
  );
  assert.equal(drift?.reserved, estimated);
  assert.equal(drift?.charged, estimated * 2);
  assert.ok(Math.abs((await store.spent(qwen)) - estimated * 2) < 2e-9);
  assert.equal(
    await redis.hGet(embeddingKey(qwen, "event", "event:a"), "embedding"),
    null,
  );
  assert.equal((await readActiveGeneration(redis)).id, legacy.id);
  assert.equal(
    (await store.get<Checkpoint>(checkpointKey(qwen)))?.after,
    JSON.stringify({ version: 3, venue: "polymarket", keys: null }),
  );
  // A replacement process must also observe the durable breaker before inference.
  await engine(overchargingProvider).tick();
  assert.equal(calls, 1);
  assert.equal((await readActiveGeneration(redis)).id, legacy.id);
});

test("stale ready verification restarts before activating a generation with expired vectors", async () => {
  await seedGeneration(legacy);
  await seedGeneration(generation);
  await store.put(`${CONTROL}generations`, [legacy, generation]);
  await store.put(checkpointKey(legacy), checkpoint());
  await store.put(
    checkpointKey(generation),
    checkpoint("ready", {
      verifiedAt: new Date(Date.now() - 3 * 86400000).toISOString(),
    }),
  );
  await redis.del(embeddingKey(generation, "market", "market:a"));
  await engine().tick();
  assert.equal((await readActiveGeneration(redis)).id, legacy.id);
  assert.equal(
    (await store.get<Checkpoint>(checkpointKey(generation)))?.phase,
    "building",
  );
  assert.equal(
    providerCalls.length,
    0,
    "first resume step restarts verification without stale activation",
  );
});
test("actual producer Lua caps the queue and marks overflow without deleting unread entries", async () => {
  await enqueueEmbedItems(redis, [
    {
      entity_type: "market",
      market_id: "market:a",
      market_title: "Only the ID belongs in Redis",
      description: "Queued source text must not be retained",
    },
  ]);
  const compact = (await redis.xRange(STREAM, "-", "+", { COUNT: 1 }))[0];
  assert.deepEqual(
    { ...compact.message },
    { entity_type: "market", entity_id: "market:a" },
  );
  const length = await redis.sendCommand([
    "EVAL",
    "for i=1,tonumber(ARGV[1]) do redis.call('XADD',KEYS[1],'*','entity_type','market','entity_id','market:a') end return redis.call('XLEN',KEYS[1])",
    "1",
    STREAM,
    "199999",
  ]);
  assert.equal(Number(length), 200000);
  const first = (await redis.xRange(STREAM, "-", "+", { COUNT: 1 }))[0].id;
  const last = (await redis.xRevRange(STREAM, "+", "-", { COUNT: 1 }))[0].id;
  await enqueueEmbedItems(redis, [
    {
      entity_type: "market",
      market_id: "market:overflow-one",
      market_title: "Must not enter the queue",
    },
    {
      entity_type: "event",
      event_id: "event:overflow-two",
      description: "Must not enter the queue",
    },
  ]);
  await store.prune();
  assert.equal(await redis.xLen(STREAM), 200000);
  assert.equal(await redis.get(`${CONTROL}reconcile`), "2");
  assert.equal((await redis.xRange(STREAM, first, first)).length, 1);
  assert.equal(
    (await redis.xRevRange(STREAM, "+", "-", { COUNT: 1 }))[0].id,
    last,
  );
  assert.equal(await pendingCount(), 0);
  const rejectedKey = embeddingEnqueueStateKey(
    STREAM,
    "market",
    "market:overflow-one",
  );
  assert.equal(
    await redis.get(rejectedKey),
    null,
    "overflow never marks unqueued work accepted",
  );
  assert.equal(
    await redis.get(
      embeddingEnqueueStateKey(STREAM, "event", "event:overflow-two"),
    ),
    null,
  );
  await redis.xDel(STREAM, first);
  const recovered = await enqueueEmbedItems(redis, [
    {
      entity_type: "market",
      market_id: "market:overflow-one",
      market_title: "Must not enter the queue",
    },
  ]);
  assert.equal(
    recovered.enqueued,
    1,
    "the next normal attempt succeeds as soon as capacity recovers",
  );
  assert.notEqual(await redis.get(rejectedKey), null);
  assert.equal(await redis.xLen(STREAM), 200000);
});
test("trim respects both unread and pending floors of a second consumer group", async () => {
  await redis.sendCommand([
    "EVAL",
    "for i=1,300 do redis.call('XADD',KEYS[1],'*','entity_type','market','entity_id','market:a') end return 1",
    "1",
    STREAM,
  ]);
  await redis.xGroupCreate(STREAM, "fixture-slow-group", "0");
  const ids = (await redis.xRange(STREAM, "-", "+", { COUNT: 300 })).map(
    (message) => message.id,
  );
  await redis.xReadGroup(
    GROUP,
    "fixture-fast",
    { key: STREAM, id: ">" },
    { COUNT: 300 },
  );
  await store.ack(ids);
  await store.prune();
  assert.equal(
    await redis.xLen(STREAM),
    300,
    "the slow group's unread floor is zero",
  );
  await redis.xReadGroup(
    "fixture-slow-group",
    "fixture-slow",
    { key: STREAM, id: ">" },
    { COUNT: 1 },
  );
  await store.prune();
  assert.equal(
    await redis.xLen(STREAM),
    300,
    "the oldest pending entry belongs to the other group",
  );
  assert.equal((await redis.xRange(STREAM, ids[0], ids[0])).length, 1);
  const lastId = ids.at(-1);
  assert.ok(lastId);
  assert.equal((await redis.xRange(STREAM, lastId, lastId)).length, 1);
});
test("real pin Lua rejects both in-progress GC and completed deletion tombstones", async () => {
  await seedGeneration(generation);
  await store.put(`${CONTROL}deleting:${generation.id}`, 1);
  await assert.rejects(
    () => pinGeneration(redis, generation, "fixture:too-late", 60),
    /no longer available/,
  );
  assert.equal(await redis.zCard(`${CONTROL}pins:${generation.id}`), 0);
  await redis.del(`${CONTROL}deleting:${generation.id}`);
  await store.put(`${CONTROL}deleted:${generation.id}`, Date.now());
  await assert.rejects(
    () => pinGeneration(redis, generation, "fixture:deleted", 60),
    /no longer available/,
  );
  assert.equal(await redis.zCard(`${CONTROL}pins:${generation.id}`), 0);
});
test("retired generation is collected immediately despite published old map and snapshot pins", async () => {
  await serve(qwen);
  await seedGeneration(legacy);
  await setPolicy("ai_embeddings", { model: qwen.model });
  await store.put(`${CONTROL}generations`, [legacy, qwen]);
  await store.put(`${CONTROL}retired:${legacy.id}`, Date.now());
  await redis.set("ai:market_map:v1:active", "fixture-old-map");
  const metaKey = "ai:market_map:v1:run:fixture-old-map:meta";
  await redis.set(metaKey, JSON.stringify({ runId: "fixture-old-map" }), {
    EX: 86400,
  });
  await pinGeneration(redis, legacy, "map:fixture-old-map", 86400);
  await redis.set("fixture:unrelated", "keep");
  const worker = engine();
  for (let count = 0; count < 15; count++) {
    await worker.tick();
    if (await redis.get(`${CONTROL}deleted:${legacy.id}`)) break;
  }
  assert.ok(await redis.get(`${CONTROL}deleted:${legacy.id}`));
  assert.equal(
    await redis.exists(embeddingKey(legacy, "market", "market:a")),
    0,
  );
  assert.equal(await redis.exists(embeddingKey(qwen, "market", "market:a")), 1);
  assert.equal(await redis.zCard(`${CONTROL}pins:${legacy.id}`), 0);
  assert.ok(
    await redis.get(metaKey),
    "static map is not deleted with its vectors",
  );
  assert.equal(await redis.get("fixture:unrelated"), "keep");
  assert.equal((await readActiveGeneration(redis)).id, qwen.id);
});
test("atomic active admission, in-flight renewal and release protect jobs without snapshot retention", async () => {
  await serve(legacy);
  const pin = await acquireEmbeddingGenerationPin(
    redis,
    legacy,
    "map-search:fixture:unique",
    1,
  );
  assert.ok(pin);
  try {
    await seedGeneration(qwen);
    await store.put(`${CONTROL}active`, qwen);
    await store.put(`${CONTROL}generations`, [legacy, qwen]);
    await store.put(checkpointKey(qwen), checkpoint());
    await setPolicy("ai_embeddings", { model: qwen.model });
    await pinGeneration(redis, legacy, "map:old-static-snapshot", 86400);
    assert.equal(
      await acquireEmbeddingGenerationPin(
        redis,
        legacy,
        "map-search:new-stale-job",
      ),
      null,
    );
    const worker = engine();
    await worker.tick();
    assert.equal(
      await redis.zCard(`${CONTROL}pins:${legacy.id}`),
      1,
      "only the running job remains pinned",
    );
    await new Promise((resolve) => setTimeout(resolve, 1100));
    pin.assertHeld();
    assert.equal(await redis.get(`${CONTROL}deleting:${legacy.id}`), null);
    assert.equal(
      await redis.exists(embeddingKey(legacy, "market", "market:a")),
      1,
    );
    await pin.release();
    for (let count = 0; count < 15; count++) {
      await worker.tick();
      if (await redis.get(`${CONTROL}deleted:${legacy.id}`)) break;
    }
    assert.ok(await redis.get(`${CONTROL}deleted:${legacy.id}`));
    assert.equal(await redis.zCard(`${CONTROL}pins:${legacy.id}`), 0);
  } finally {
    await pin.release();
  }
});
test("expiry cleanup cannot erase a concurrently renewed shared request pin", async () => {
  await serve(qwen);
  await seedGeneration(legacy);
  await store.put(`${CONTROL}generations`, [legacy, qwen]);
  await setPolicy("ai_embeddings", { model: qwen.model });
  const pinsKey = `${CONTROL}pins:${legacy.id}`;
  const owner = "similar-market:market:a";
  await redis.zAdd(pinsKey, [
    { score: Date.now() - 1000, value: owner },
    { score: Date.now() - 1000, value: "fixture:expired-job" },
  ]);
  const fenced = store.fenced.bind(store);
  let renewed = false;
  store.fenced = async (script, keys = [], args = []) => {
    if (
      !renewed &&
      keys.includes(pinsKey) &&
      (script.includes("ZRANGEBYSCORE") ||
        (script.includes("ZREM") && args.includes(owner)))
    ) {
      renewed = true;
      await pinGeneration(redis, legacy, owner, 300);
    }
    return fenced(script, keys, args);
  };
  try {
    await engine().tick();
    assert.equal(renewed, true);
    assert.ok(Number(await redis.zScore(pinsKey, owner)) > Date.now());
    assert.equal(await redis.zScore(pinsKey, "fixture:expired-job"), null);
    assert.equal(await redis.get(`${CONTROL}deleting:${legacy.id}`), null);
    assert.equal(
      await redis.exists(embeddingKey(legacy, "market", "market:a")),
      1,
    );
  } finally {
    store.fenced = fenced;
  }
});
test("provider circuit does not postpone unused generation cleanup", async () => {
  await serve(qwen);
  await seedGeneration(legacy);
  await store.put(`${CONTROL}generations`, [legacy, qwen]);
  await store.put(`${CONTROL}circuit`, Date.now() + 300000);
  await setPolicy("ai_embeddings", { model: qwen.model });
  const worker = engine();
  for (let count = 0; count < 15; count++) {
    await worker.tick();
    if (await redis.get(`${CONTROL}deleted:${legacy.id}`)) break;
  }
  assert.ok(await redis.get(`${CONTROL}deleted:${legacy.id}`));
  assert.equal((await readActiveGeneration(redis)).id, qwen.id);
  assert.equal(providerCalls.length, 0);
});
test("real worker flows legacy to E5 to Qwen and safely rolls back to retained E5", async () => {
  await seedGeneration(legacy);
  const first = engine();
  for (let count = 0; count < 30; count++) {
    await first.tick();
    if ((await readActiveGeneration(redis)).id === generation.id) break;
  }
  assert.equal((await readActiveGeneration(redis)).id, generation.id);
  // A third vector space waits only for bounded GC, with no wall-clock grace.
  await setPolicy("ai_embeddings", { model: qwen.model });
  const second = engine();
  for (let count = 0; count < 35; count++) {
    await second.tick();
    if ((await readActiveGeneration(redis)).id === qwen.id) break;
  }
  assert.equal((await readActiveGeneration(redis)).id, qwen.id);
  assert.ok(await redis.get(`${CONTROL}deleted:${legacy.id}`));
  assert.equal(
    await redis.hGet(
      embeddingKey(qwen, "market", "market:a"),
      "embedding_version",
    ),
    qwen.id,
  );
  const callsBeforeRollback = providerCalls.length;
  await setPolicy("ai_embeddings", { model: generation.model });
  const rollback = engine();
  for (let count = 0; count < 20; count++) {
    await rollback.tick();
    if ((await readActiveGeneration(redis)).id === generation.id) break;
  }
  assert.equal((await readActiveGeneration(redis)).id, generation.id);
  assert.equal(
    providerCalls.length,
    callsBeforeRollback,
    "retained E5 must reverify without repayment",
  );
  assert.equal(
    (await store.get<EmbeddingGeneration[]>(`${CONTROL}generations`))?.length,
    2,
  );
  await pinGeneration(redis, generation, "fixture:rolled-back-map", 60);
});
test("DLQ uses compact diagnostics and keeps pre-retention report", async () => {
  await store.dead("market", "market:a", generation.id, "test_error", 4);
  await store.prune();
  const entries = await redis.xRevRange(DLQ, "+", "-", { COUNT: 1 });
  assert.equal(entries[0].message.error, "test_error");
  assert.equal(entries[0].message.payload, undefined);
  assert.ok(await redis.get(`${CONTROL}dlq-before-retention`));
});

test("new DLQ diagnostics trim at most 1000 historical entries and prune gradually", async () => {
  // Keep fixture creation bounded too: twenty calls of one thousand small rows.
  for (let batch = 0; batch < 20; batch++) {
    await redis.eval(
      "for i=1,1000 do redis.call('XADD',KEYS[1],'*','error','historical_test_error') end return redis.call('XLEN',KEYS[1])",
      { keys: [DLQ], arguments: [] },
    );
  }
  assert.equal(await redis.xLen(DLQ), 20000);
  const errorCode = "bounded_test_error_".repeat(30);
  await store.dead("market", "market:a", generation.id, errorCode, 4);
  let length = await redis.xLen(DLQ);
  assert.ok(length >= 19001, "XADD must not discard more than 1000 rows");
  assert.ok(length < 20001, "XADD should begin gradual retention");
  const latest = (await redis.xRevRange(DLQ, "+", "-", { COUNT: 1 }))[0];
  assert.deepEqual(
    { ...latest.message },
    {
      entity_type: "market",
      entity_id: "market:a",
      generation: generation.id,
      error: errorCode.slice(0, 200),
      attempts: "4",
    },
  );
  const beforePrune = length;
  for (let pass = 0; pass < 15 && length > 10100; pass++) {
    await store.prune();
    const next = await redis.xLen(DLQ);
    // All fixture entries are recent, so only the length retention can apply.
    assert.ok(next < length, "each bounded prune should make progress");
    assert.ok(length - next <= 1000, "prune must honor its per-command cap");
    length = next;
  }
  assert.ok(
    length <= 10100,
    "repeated bounded prunes reach the approximate cap",
  );
  assert.equal((await redis.xRange(DLQ, latest.id, latest.id)).length, 1);
  const snapshot = await store.get<{ length: number }>(
    `${CONTROL}dlq-before-retention`,
  );
  assert.equal(snapshot?.length, beforePrune);
});

for (const phase of ["building", "verifying"]) {
  test(`${phase} repairs in place and finishes without a second full scan`, async () => {
    await serve(generation);
    await redis.hDel(
      embeddingKey(generation, "market", "market:a"),
      "embedding",
    );
    await store.put(
      checkpointKey(generation),
      checkpoint(phase, {
        kind: "market",
        after: JSON.stringify({ version: 3, venue: "polymarket", keys: null }),
        probes: { event: "event:a" },
        coverage: {
          events: { eligible: 1, verified: 1, missing: 0 },
          markets: { eligible: 1, verified: 0, missing: 0 },
        },
      }),
    );
    const worker = engine();
    await worker.tick();
    const pass = await store.get<Checkpoint>(checkpointKey(generation));
    assert.equal(pass?.phase, "ready");
    assert.equal(pass?.kind, "market");
    assert.deepEqual((pass?.coverage as Record<string, unknown>).markets, {
      eligible: 1,
      verified: 1,
      missing: 0,
    });
    assert.deepEqual(pass?.probes, { event: "event:a", market: "market:a" });
    assert.deepEqual(providerCalls, [generation.id]);
    await worker.tick();
    assert.equal(
      (await store.get<Checkpoint>(checkpointKey(generation)))?.phase,
      "active",
    );
    assert.deepEqual(providerCalls, [generation.id]);
  });
}

test("coverage gaps remain visible but do not block generation activation", async () => {
  await serve(legacy);
  await seedGeneration(generation);
  await store.put(`${CONTROL}generations`, [legacy, generation]);
  await store.put(
    checkpointKey(generation),
    checkpoint("verifying", {
      kind: "market",
      after: JSON.stringify({
        version: 3,
        venue: "polymarket",
        keys: [null, null, "zzzz"],
      }),
      coverage: {
        events: { eligible: 2, verified: 1, missing: 1 },
        markets: { eligible: 1, verified: 1, missing: 0 },
      },
    }),
  );
  const worker = engine();
  for (let i = 0; i < 4; i++) await worker.tick();
  assert.equal((await readActiveGeneration(redis)).id, generation.id);
  const pass = await store.get<Checkpoint>(checkpointKey(generation));
  assert.equal(pass?.phase, "active");
  assert.equal(
    (pass?.coverage as { events: { missing: number } }).events.missing,
    1,
  );
  assert.equal(providerCalls.length, 0);
});

test("persisted six-hour coverage hold cannot block repair after upgrade", async () => {
  await serve(generation);
  await store.put(
    checkpointKey(generation),
    checkpoint("building", {
      notBefore: Date.now() + 6 * 3600000,
      after: JSON.stringify({ version: 3, venue: "polymarket", keys: null }),
    }),
  );
  await engine().tick();
  const pass = await store.get<Checkpoint>(checkpointKey(generation));
  assert.equal(pass?.notBefore, undefined);
  assert.equal(pass?.kind, "market");
  assert.equal(providerCalls.length, 0);
});

test("invalid canonical title is quarantined and reported without blocking healthy publication", async () => {
  await seedGeneration(legacy);
  await seedGeneration(generation);
  await store.put(`${CONTROL}generations`, [legacy, generation]);
  await store.put(checkpointKey(legacy), checkpoint());
  await store.put(
    checkpointKey(generation),
    checkpoint("verifying", {
      coverage: {
        events: { eligible: 1, verified: 0, missing: 0 },
        markets: { eligible: 1, verified: 0, missing: 0 },
      },
    }),
  );
  await db.query(
    "update unified_events set title=' <script>not meaningful</script> ' where id='event:a'",
  );
  await db.query(
    "update unified_markets set title='A revised valid market title' where id='market:a'",
  );
  await redis.xAdd(STREAM, "*", {
    entity_type: "event",
    entity_id: "event:a",
  });
  await enqueueMarket();
  const worker = engine();
  await worker.tick();
  await worker.tick();
  assert.deepEqual(providerCalls.sort(), [legacy.id, generation.id].sort());
  assert.equal(await pendingCount(), 0);
  const state = await store.get<Checkpoint>(checkpointKey(generation));
  assert.equal(state?.phase, "verifying");
  assert.equal(
    (state?.coverage as { events: { missing: number } }).events.missing,
    1,
  );
  for (const selected of [legacy, generation]) {
    const failure = await store.get<{ code: string }>(
      `${CONTROL}failure:${selected.id}:event:event:a`,
    );
    assert.equal(failure?.code, "invalid_source_title");
    const source = (
      await loadEmbeddingSources(db, "market", ["market:a"], ["polymarket"])
    )[0];
    assert.equal(
      await redis.hGet(
        embeddingKey(selected, "market", "market:a"),
        "text_hash",
      ),
      embeddingTextHash(buildEmbeddingText(source, selected)),
    );
  }
  const failures = await redis.xRange(DLQ, "-", "+");
  assert.equal(failures.length, 2);
  assert.ok(
    failures.every(
      (entry) =>
        entry.message.error === "invalid_source_title" &&
        entry.message.payload === undefined &&
        !JSON.stringify(entry.message).includes("not meaningful"),
    ),
  );
  assert.ok(await redis.get(`${CONTROL}maintenance:${legacy.id}`));
  for (let count = 0; count < 4; count++) await worker.tick();
  assert.equal((await readActiveGeneration(redis)).id, generation.id);
  assert.equal(await redis.xLen(DLQ), 2, "one diagnostic per content revision");
});

test("auto-activation disabled during KNN admission is honored before publication", async () => {
  await seedGeneration(legacy);
  await seedGeneration(generation);
  await store.put(`${CONTROL}generations`, [legacy, generation]);
  await store.put(checkpointKey(legacy), checkpoint());
  await store.put(checkpointKey(generation), checkpoint("ready"));
  const fenced = store.fenced.bind(store);
  let probes = 0;
  store.fenced = async (script, keys, args) => {
    const result = await fenced(script, keys, args);
    if (script.includes("FT.SEARCH")) {
      probes++;
      await setPolicy("ai_embeddings", {
        model: generation.model,
        autoActivate: false,
      });
    }
    return result;
  };
  try {
    await engine().tick();
  } finally {
    store.fenced = fenced;
  }
  assert.equal(probes, 2, "both real KNN probes completed");
  assert.equal((await readActiveGeneration(redis)).id, legacy.id);
  assert.equal(
    (await store.get<Checkpoint>(checkpointKey(generation)))?.phase,
    "ready",
  );
  assert.equal(await redis.get(`${CONTROL}retired:${legacy.id}`), null);
  await setPolicy("ai_embeddings", {
    model: generation.model,
    autoActivate: true,
  });
  await engine().tick();
  assert.equal((await readActiveGeneration(redis)).id, generation.id);
});

test("reconciliation change racing the final swap is atomically rejected", async () => {
  await seedGeneration(legacy);
  await seedGeneration(generation);
  await store.put(`${CONTROL}generations`, [legacy, generation]);
  await store.put(checkpointKey(legacy), checkpoint());
  await store.put(checkpointKey(generation), checkpoint("ready"));
  const activate = store.activate.bind(store);
  let attempted = false;
  store.activate = async (active, desired, expectedReconcile) => {
    attempted = true;
    assert.equal(expectedReconcile, "0");
    await redis.incr(`${CONTROL}reconcile`);
    return activate(active, desired, expectedReconcile);
  };
  try {
    await engine().tick();
  } finally {
    store.activate = activate;
  }
  assert.equal(attempted, true);
  assert.equal((await readActiveGeneration(redis)).id, legacy.id);
  assert.equal(await redis.get(`${CONTROL}retired:${legacy.id}`), null);
  assert.equal(
    (await store.get<Checkpoint>(checkpointKey(generation)))?.phase,
    "ready",
  );
  await engine().tick();
  assert.equal((await readActiveGeneration(redis)).id, legacy.id);
  assert.equal(
    (await store.get<Checkpoint>(checkpointKey(generation)))?.phase,
    "building",
  );
});
