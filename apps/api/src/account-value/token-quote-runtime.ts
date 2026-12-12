import { logger } from "@hunch/shared";
import { discardDedicatedRedis, getDedicatedRedis } from "../redis.js";
import { env } from "../env.js";
import { CoinGecko } from "./coingecko.js";
import { TokenQuoteCache, type QuoteStore } from "./token-quote-cache.js";
import type { TokenBalance } from "./token-quote.js";
import type { ValuedAssetComponent } from "../funding/domain/types.js";

let active: TokenQuoteCache | undefined;

export function marketQuote(balance: TokenBalance) {
  return active?.quote(balance) ?? null;
}

export function quotedBalance<T extends TokenBalance>(balance: T) {
  return { ...balance, marketQuote: marketQuote(balance) };
}

export function quotedComponent(component: ValuedAssetComponent) {
  const { asset, raw } = component.amount;
  const quote =
    component.category === "in_transit" ||
    component.observationError ||
    component.observationFreshness === "unknown" ||
    component.valuationEligibility === "excluded"
      ? null
      : marketQuote({
          chainId: asset.networkId,
          address: asset.assetId,
          decimals: asset.decimals,
          balanceRaw: raw,
        });
  return { ...component, marketQuote: quote };
}

const resource = "wallet-display-quotes";
async function quoteStore(): Promise<QuoteStore> {
  const client = await getDedicatedRedis(resource, { connectDeadlineMs: 1000 });
  if (!client) throw new Error("Quote cache offline");
  const bounded = async <T>(work: Promise<T>) => {
    const timeout = setTimeout(
      () => discardDedicatedRedis(resource, client),
      1000,
    );
    try {
      return await work;
    } finally {
      clearTimeout(timeout);
    }
  };
  return {
    read: (keys) => bounded(client.mGet(keys)),
    claim: async (key, ms) =>
      (await bounded(client.set(key, "1", { NX: true, PX: ms }))) === "OK",
    write: (key, value, ms) => bounded(client.set(key, value, { PX: ms })),
  };
}

export function startTokenQuotes() {
  if (!env.coingeckoApiKey) return async () => {};
  const cache = new TokenQuoteCache(
    new CoinGecko(env.coingeckoApiKey),
    Date.now,
    (lane, status, found, requested) => {
      if (status !== 200 || (lane === "core" && found < requested))
        logger.warn(
          { lane, status, found, requested },
          "Wallet display quotes degraded",
        );
      else if (lane === "core")
        logger.info({ found, requested }, "Wallet display quotes refreshed");
    },
  );
  active = cache;
  let pending: Promise<void> | undefined;
  let offline = false;
  const tick = async () => {
    try {
      const store = env.redisUrl ? await quoteStore() : undefined;
      if (active === cache) await cache.tick(store);
      offline = false;
    } catch {
      if (!offline) logger.warn("Wallet display quote cache unavailable");
      offline = true;
    }
  };
  const run = () => {
    if (!pending)
      pending = tick().finally(() => {
        pending = undefined;
      });
  };
  run();
  const timer = setInterval(run, 5000);
  timer.unref();
  return async () => {
    clearInterval(timer);
    active = undefined;
    await pending;
  };
}
