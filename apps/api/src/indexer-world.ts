import { setTimeout as wait } from "node:timers/promises";
import { parseVenueLifecyclePolicy } from "@hunch/shared";
import { fetchActiveRuntimePolicy } from "@hunch/db";
import { catalogPool, syncWorld } from "./world/sync.js";
import { worldClient } from "./world/client.js";
import { runWorldStream } from "./world/stream.js";

async function run() {
  if (!process.env.DATABASE_URL) throw new Error("Missing database");
  const pool = catalogPool(process.env.DATABASE_URL);
  pool.on("error", () => console.warn("World database connection interrupted"));
  const stopped = new AbortController();
  const stop = () => stopped.abort();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  const once = process.argv.includes("--once");
  const readMode = async () => {
    const row = await fetchActiveRuntimePolicy(pool, "venue_lifecycle");
    return (
      parseVenueLifecyclePolicy(row?.payload)?.venues.world.indexerMode ?? "off"
    );
  };
  let failures = 0;
  const prices = once
    ? undefined
    : runWorldStream(pool, readMode, stopped.signal);
  try {
    while (!stopped.signal.aborted) {
      let mode = "off";
      try {
        mode = await readMode();
        if (mode === "full" || mode === "maintenance") {
          const ensureMode = async () => {
            stopped.signal.throwIfAborted();
            if ((await readMode()) !== mode)
              throw new Error("World mode changed");
          };
          let nextCheck = Date.now() + 5000;
          const reader = worldClient(
            process.env.WORLD_API_KEY ?? "",
            async (input, params) => {
              if (Date.now() >= nextCheck) {
                await ensureMode();
                nextCheck = Date.now() + 5000;
              }
              const signals = params?.signal
                ? [stopped.signal, params.signal]
                : [stopped.signal];
              return fetch(input, {
                ...params,
                signal: AbortSignal.any(signals),
              });
            },
          );
          const stats = await syncWorld(
            pool,
            reader,
            mode,
            new Date(),
            ensureMode,
          );
          console.log(JSON.stringify({ venue: "world", mode, ...stats }));
        } else if (once) console.log(JSON.stringify({ venue: "world", mode }));
        failures = 0;
      } catch (error) {
        // Never log upstream bodies, request options, credentials or DSNs.
        const message = error instanceof Error ? error.message : "";
        const status = /^World metadata HTTP (\d{3})$/.exec(message)?.[1];
        console.error(
          JSON.stringify({
            venue: "world",
            mode,
            error:
              message === "Missing WORLD_API_KEY"
                ? "world_key_missing"
                : "catalog_sync_failed",
            http: status,
            stage: message.startsWith("Invalid World page:")
              ? "decode"
              : undefined,
          }),
        );
        if (once) {
          process.exitCode = 1;
          return;
        }
        failures++;
      }
      if (once) return;
      await wait(Math.min(300000, 30000 * 2 ** failures), undefined, {
        signal: stopped.signal,
      }).catch(() => {});
    }
  } finally {
    stop();
    await prices;
    await pool.end();
  }
}
run().catch(() => {
  console.error(
    "World indexer startup failed: check mode, database and API key",
  );
  process.exitCode = 1;
});
