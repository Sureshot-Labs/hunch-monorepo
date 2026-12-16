import { setTimeout as sleep } from "node:timers/promises";
import type { Pool } from "pg";
import WebSocket from "ws";
import { flushUnifiedBookTopLatestTouches } from "@hunch/db";
import {
  createRedisClient,
  selectRecentHotTokenIds,
  type RedisClientType,
} from "@hunch/infra";
import { worldClient, worldRequest, type WorldReader } from "./client.js";
import { WorldDepthSampler, bookSchema, publishDepth } from "./depth.js";
import {
  WorldBooks,
  subscriptionsSql,
  publishWorldBooks,
  clearWorldTops,
  type Binding,
} from "./prices.js";

type ModeReader = () => Promise<string>;
export async function selectBooks(
  pool: Pool,
  redis: RedisClientType,
  limit: number,
) {
  const tokens = await selectRecentHotTokenIds(redis, {
    venue: "world",
    hotStreamTokensMax: 400,
    hotTokensMax: 400,
    hotStreamTokensTtlSec: 90,
    hotTokensTtlSec: 90,
    limit: limit * 2,
  });
  return (await pool.query<Binding>(subscriptionsSql, [tokens, limit])).rows;
}

export function changeSubscription(
  ws: WebSocket,
  type: "subscribe" | "unsubscribe",
  tickers: string[],
) {
  if (tickers.length)
    ws.send(JSON.stringify({ type, channel: "world_prices", tickers }));
}

export async function streamSession(
  pool: Pool,
  redis: RedisClientType,
  mode: ModeReader,
  signal: AbortSignal,
  reader: Pick<WorldReader, "repair">,
  connect: () => WebSocket,
  sampler?: WorldDepthSampler,
) {
  const lease = await pool.connect();
  const session = new AbortController();
  let selected: Binding[] = [];
  const books = new WorldBooks();
  let ws: WebSocket | undefined;
  let shutdown: NodeJS.Timeout | undefined;
  const disconnect = () => {
    if (redis.isOpen) redis.destroy();
  };
  const abort = () => {
    session.abort();
    ws?.terminate();
    // Give the final invalidations a bounded opportunity to reach SSE.
    shutdown = setTimeout(disconnect, 2000);
  };
  let lost = false;
  lease.on("error", () => {
    lost = true;
    session.abort();
    ws?.terminate();
    disconnect();
  });
  signal.addEventListener("abort", abort, { once: true });
  try {
    if (
      !(
        await lease.query(
          "select pg_try_advisory_lock(hashtextextended('hunch:world:prices',0)) as owned",
        )
      ).rows[0].owned
    )
      return;
    let nextSelect = 0,
      nextSnapshot = 0,
      nextFlush = Date.now() + 15000,
      nextPing = 0,
      pong = true;
    const cap = Math.min(
      200,
      Math.max(
        1,
        Number.parseInt(process.env.WORLD_HOT_LIMIT ?? "", 10) || 100,
      ),
    );
    let snapshot: Promise<void> | undefined;
    while (!lost && !signal.aborted && redis.isReady) {
      if (ws && ws.readyState >= WebSocket.CLOSING)
        throw new Error("socket closed");
      if (Date.now() >= nextSelect) {
        const rows =
          (await mode()) === "full" ? await selectBooks(pool, redis, cap) : [];
        if (lost || signal.aborted) return;
        const { removed, added, cleared } = books.select(rows);
        selected = rows;
        await clearWorldTops(redis, cleared);
        if (!rows.length) return;
        if (!ws) {
          const socket = connect();
          ws = socket;
          socket.on("pong", () => {
            pong = true;
          });
          socket.on("error", () => socket.terminate());
          socket.on("message", (raw) => {
            try {
              const frame = JSON.parse(raw.toString());
              if (frame?.type === "error") socket.terminate();
              else books.ingest(frame);
            } catch {
              /* Ignore invalid frames; periodic snapshots repair gaps. */
            }
          });
          await new Promise<void>((resolve, reject) => {
            socket.once("open", resolve);
            socket.once("close", () => reject(new Error("socket closed")));
          });
        }
        if (added.length) {
          const cached = await redis.mGet(
            added.map((row) => "watermark:" + row.yes),
          );
          cached.forEach((value, index) => {
            if (value) books.seed(added[index], Number(value));
          });
        }
        changeSubscription(ws, "unsubscribe", removed);
        changeSubscription(
          ws,
          "subscribe",
          added.map((r) => r.ticker),
        );
        nextSelect = Date.now() + 5000;
        if (added.length) nextSnapshot = 0;
        if (!snapshot && Date.now() >= nextSnapshot) {
          const started = Date.now();
          nextSnapshot = started + 30000;
          snapshot = reader
            .repair(rows.map((r) => r.yes.slice("world:".length)))
            .then((markets) => {
              for (const market of markets) books.snapshot(market, started);
            })
            .catch(() => console.warn("World snapshot unavailable"))
            .finally(() => {
              snapshot = undefined;
            });
        }
      }
      if (ws && Date.now() >= nextPing) {
        if (!pong) throw new Error("heartbeat timeout");
        nextPing = Date.now() + 15000;
        pong = false;
        ws.ping();
      }
      if (lost || signal.aborted) return;
      void sampler
        ?.refresh(
          selected,
          (key, body, ttl, changes) =>
            publishDepth(redis, key, body, ttl, changes),
          session.signal,
        )
        .catch(() => console.warn("World depth snapshot unavailable"));
      await publishWorldBooks(pool, redis, books.drain(), signal);
      // This dedicated worker is the pool's only top writer. Keep quiet
      // books fresh without writing unchanged ticks to the history table.
      if (Date.now() >= nextFlush) {
        await flushUnifiedBookTopLatestTouches(pool);
        nextFlush = Date.now() + 15000;
      }
      await sleep(1000, undefined, { signal });
    }
  } finally {
    session.abort();
    ws?.terminate();
    try {
      if (!lost && redis.isReady)
        await clearWorldTops(redis, books.select([]).cleared);
    } finally {
      signal.removeEventListener("abort", abort);
      clearTimeout(shutdown);
      lease.release(true);
    }
  }
}

export async function runWorldStream(
  pool: Pool,
  mode: ModeReader,
  signal: AbortSignal,
) {
  let failures = 0;
  while (!signal.aborted) {
    const started = Date.now();
    let redis: RedisClientType | undefined;
    try {
      if ((await mode()) === "full") {
        const key = process.env.WORLD_API_KEY ?? "";
        const reader = worldClient(key);
        const read = worldRequest(key);
        if (!process.env.REDIS_URL) throw new Error("Missing Redis");
        redis = createRedisClient({
          url: process.env.REDIS_URL,
          sessionTimeoutMs: 15000,
        });
        redis.on("error", () => {});
        const client = redis;
        const timeout = setTimeout(() => client.destroy(), 8000);
        try {
          await redis.connect();
        } finally {
          clearTimeout(timeout);
        }
        await streamSession(
          pool,
          redis,
          mode,
          signal,
          reader,
          () =>
            new WebSocket("wss://api.world.xyz/api/v1/ws", {
              headers: { "x-api-key": key },
              handshakeTimeout: 8000,
              maxPayload: 65536,
              perMessageDeflate: false,
            }),
          new WorldDepthSampler((ticker) =>
            read(
              "market/" + encodeURIComponent(ticker) + "/orderbook",
              bookSchema,
            ),
          ),
        );
      }
      failures = 0;
    } catch {
      if (signal.aborted) return;
      failures = Date.now() - started > 30000 ? 1 : Math.min(failures + 1, 5);
      console.warn("World price stream interrupted; retrying");
    } finally {
      if (redis?.isOpen) redis.destroy();
    }
    await sleep(failures ? 1000 * 2 ** failures : 5000, undefined, {
      signal,
    }).catch(() => {});
  }
}
