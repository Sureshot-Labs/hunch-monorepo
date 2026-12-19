import { startInbox } from "./services/fortuna-collector.js";
import { buildApp } from "./app.js";
import { startEditorialFlows } from "./services/editorial-flows-runtime.js";
import { startQuoteCompressionMonitor } from "./services/quote-compression-monitor.js";
import { startTokenQuotes } from "./account-value/token-quote-runtime.js";
import { startKalshiPositionChecks } from "./services/kalshi-position-check.js";
import { pool, waitForDatabaseReady } from "./db.js";
import { env } from "./env.js";
import { getRedis } from "./redis.js";
import { discoveryService } from "./services/discovery-runtime.js";
import { startMoonshots, stopMoonshots } from "./services/moonshots-runtime.js";
import {
  startTraderCollections,
  stopTraderCollections,
} from "./services/trader-collection-runtime.js";

export async function start() {
  // HTTP traffic needs headroom; workers importing db.ts keep their existing cap.
  pool.options.max = 30;
  pool.options.application_name = "hunch-api";
  await getRedis().catch(() => {}); // optional
  await waitForDatabaseReady();

  let world;
  if (process.env.WORLD_TRADING_ENABLED === "true") {
    const { configuredWorld } = await import("./world/trade-host.js");
    world = configuredWorld({
      pool,
      apiKey: process.env.WORLD_API_KEY ?? "",
      rpcUrls: [...env.solanaRpcUrls],
      timeoutMs: env.solanaRpcTimeoutMs,
      pins: process.env.WORLD_TRADING_PINS,
    });
    if (!world)
      console.warn("World trading disabled: missing or invalid runtime pins");
  }
  const app = await buildApp(world, { runRecovery: true });
  app.addHook("onClose", async () => discoveryService.stop());
  app.addHook("onClose", stopTraderCollections);
  app.addHook("onClose", async () => stopMoonshots());
  app.addHook("onClose", startKalshiPositionChecks());
  app.addHook("onClose", startTokenQuotes());
  app.addHook("onClose", startQuoteCompressionMonitor(pool, app.log, getRedis));
  app.addHook(
    "onClose",
    startEditorialFlows(env.polymarketDataApiBase, app.log),
  );
  if (env.contentEnabled && env.fortunaApiKey)
    app.addHook(
      "onClose",
      startInbox(
        pool,
        { apiKey: env.fortunaApiKey, aiKey: env.openRouterKey },
        (reason) => app.log.warn({ reason }, "Fortuna inbox partial"),
      ),
    );
  const addr = await app.listen({ port: env.port, host: env.host });
  discoveryService.start();
  startTraderCollections();
  startMoonshots();
  app.log.info(`api listening on ${addr}`);
  return app;
}

start().catch((error) => {
  console.error(error);
  process.exit(1);
});
