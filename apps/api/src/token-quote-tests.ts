import assert from "node:assert/strict";
import { CoinGecko, QuoteRequestError } from "./account-value/coingecko.js";
import {
  TokenQuoteCache,
  type QuoteStore,
} from "./account-value/token-quote-cache.js";
import {
  coinIds,
  MAX_AGE_MS,
  priceKey,
  SOLANA_CHAIN,
  tokenQuoteSchema,
  WRAPPED_SOL,
} from "./account-value/token-quote.js";
import {
  walletBalancesBatchResponseSchema,
  walletBalancesResponseSchema,
} from "./schemas/wallets.js";
import { solanaBalanceResponseSchema } from "./schemas/solana.js";

const native = {
  chainId: SOLANA_CHAIN,
  address: "11111111111111111111111111111111",
  decimals: 9,
  balanceRaw: "500000000",
};
const pusd = {
  chainId: "evm:137",
  address: "0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB",
  decimals: 6,
  balanceRaw: "50000000",
};
const bonk = {
  ...native,
  address: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
  decimals: 5,
  balanceRaw: "1000000000000",
};
const jup = {
  ...native,
  address: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
  decimals: 6,
};
assert.equal(new Set(coinIds).size, 9);
assert.equal(priceKey(native), "solana");
assert.equal(
  priceKey({ ...native, chainId: "solana:mainnet", address: WRAPPED_SOL }),
  "wrapped-solana",
);
assert.equal(priceKey(pusd), "polymarket-usd");
assert.notEqual(priceKey({ ...pusd, chainId: "1" }), "polymarket-usd");
assert.equal(priceKey({ ...pusd, decimals: 18 }), null);
assert.equal(priceKey({ ...pusd, decimals: null }), null);
assert.equal(priceKey({ ...jup, address: "../../path" }), null);
assert.equal(priceKey({ ...jup, balanceRaw: "0" }), null);
assert.equal(
  priceKey({
    ...pusd,
    chainId: "eip155:137",
    address: "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
    decimals: 18,
  }),
  "polygon-ecosystem-token",
);

let time = Date.parse("2026-12-12T10:00:00.000Z");
const now = () => time;
const started = time / 1000;
const calls: URL[] = [];
let reserve = 12000;
let lastTrade = started;
const request: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  assert.equal(url.origin, "https://pro-api.coingecko.com");
  assert.equal(
    new Headers(init?.headers).get("x-cg-pro-api-key"),
    "test-secret",
  );
  assert.equal(init?.redirect, "error");
  assert.ok(!url.href.includes("test-secret"));
  calls.push(url);
  if (url.pathname.endsWith("/simple/price"))
    return Response.json({
      solana: {
        usd: 58.01568642,
        usd_24h_change: -2.3,
        last_updated_at: started,
      },
      "polymarket-usd": { usd: 0.999797386990577, last_updated_at: started },
      ethereum: { usd: 1200, last_updated_at: started + 86400 },
      "wrapped-solana": { usd: 1.5e-18, last_updated_at: started },
    });
  if (url.pathname.endsWith("/simple/token_price/solana"))
    return Response.json({
      [bonk.address]: { usd: 1.898637933817e-6, last_updated_at: started },
    });
  assert.equal(
    url.pathname,
    "/api/v3/onchain/simple/networks/solana/token_price/" + jup.address,
  );
  assert.equal(url.searchParams.get("include_inactive_source"), "true");
  const field = (value: number) => ({ [jup.address]: String(value) });
  return Response.json({
    data: {
      attributes: {
        token_prices: field(0.19),
        total_reserve_in_usd: field(reserve),
        h24_volume_usd: field(1001),
        last_trade_timestamp: field(lastTrade),
      },
    },
  });
};
const provider = new CoinGecko("test-secret", request, now);
const cache = new TokenQuoteCache(provider, now);
assert.equal(cache.quote(native), null);
await cache.tick();
assert.equal(calls.length, 1);
assert.deepEqual(cache.quote(native), {
  unitUsd: "58.01568642",
  valueUsd: "29.00784321",
  source: "coingecko",
  change24hPct: "-2.3",
  freshness: "fresh",
  asOf: "2026-12-12T10:00:00.000Z",
});
assert.equal(cache.quote(pusd)?.valueUsd, "49.98986934952885");
assert.equal(
  cache.quote({
    ...native,
    address: WRAPPED_SOL,
    balanceRaw: "1" + "0".repeat(30),
  }),
  null,
);
assert.equal(
  cache.quote({
    ...native,
    chainId: "1",
    address: "0x" + "0".repeat(40),
    decimals: 18,
  }),
  null,
);
for (let i = 0; i < 100; i++) {
  assert.equal(cache.quote(bonk), null);
  assert.equal(cache.quote(jup), null);
}
assert.equal(calls.length, 1);
await cache.tick();
assert.equal(calls.length, 3);
assert.equal(
  calls[1].searchParams.get("contract_addresses"),
  bonk.address + "," + jup.address,
);
assert.equal(cache.quote(bonk)?.valueUsd, "18.98637933817");
assert.equal(cache.quote(jup)?.source, "geckoterminal");
assert.equal(cache.quote(jup)?.valueUsd, "95");
const marketQuote = tokenQuoteSchema.parse(cache.quote(native));
const item = {
  ...native,
  marketQuote,
  observedAt: marketQuote.asOf,
  isNative: true,
  balance: "0.5",
  name: "Solana",
  symbol: "SOL",
};
const wallet = {
  walletAddress: "test",
  walletType: null,
  warnings: [],
  balances: [item],
};
walletBalancesResponseSchema.parse({ ok: true, ...wallet });
walletBalancesBatchResponseSchema.parse({
  ok: true,
  wallets: [wallet, { ...wallet, balances: [], error: "failed" }],
});
solanaBalanceResponseSchema.parse({
  ok: true,
  walletAddress: "test",
  mint: native.address,
  amount: native.balanceRaw,
  uiAmountString: "0.5",
  decimals: 9,
  marketQuote,
});
time += 121000;
assert.equal(cache.quote(native)?.freshness, "stale");
time += MAX_AGE_MS;
assert.equal(cache.quote(native), null);

for (const [liquidity, trade] of [
  [900, started],
  [12000, started - 901],
  [12000, NaN],
]) {
  reserve = liquidity;
  lastTrade = trade;
  time = started * 1000;
  const thin = new TokenQuoteCache(provider, now);
  thin.quote(jup);
  await thin.tick();
  assert.equal(thin.quote(jup), null);
  const before: number = calls.length;
  time += 30_000;
  thin.quote(jup);
  await thin.tick();
  assert.equal(calls.length, before);
}

for (const status of [401, 403, 429, 503]) {
  let attempts = 0;
  const failed = new TokenQuoteCache(
    {
      load: async (keys, prices) => {
        attempts++;
        if (attempts === 1) throw new QuoteRequestError(status, 90_000);
        assert.ok(keys.includes("solana"));
        prices.set("solana", {
          unitUsd: "10",
          change24hPct: null,
          asOf: new Date(time).toISOString(),
          source: "coingecko",
        });
      },
    },
    now,
  );
  await failed.tick();
  time += 65_000;
  await failed.tick();
  assert.equal(attempts, 1);
  assert.equal(failed.quote(native), null);
  time += MAX_AGE_MS;
  await failed.tick();
  assert.equal(failed.quote(native)?.valueUsd, "5");
}

time = started * 1000;
let dexAttempts = 0,
  coreAttempts = 0;
const restricted = new TokenQuoteCache(
  new CoinGecko(
    "test-secret",
    async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.includes("/onchain/")) {
        dexAttempts++;
        return new Response(null, { status: 403 });
      }
      if (url.pathname.endsWith("/simple/price")) coreAttempts++;
      return request(input, init);
    },
    now,
  ),
  now,
);
restricted.quote(jup);
await restricted.tick();
time += 61_000;
restricted.quote(bonk);
restricted.quote({
  ...jup,
  address: "So11111111111111111111111111111111111111113",
});
await restricted.tick();
assert.equal(dexAttempts, 1);
assert.equal(coreAttempts, 2);
assert.equal(restricted.quote(bonk)?.source, "coingecko");
assert.equal(restricted.quote(jup), null);
time = started * 1000;
const shared = new Map<string, string>();
const store: QuoteStore = {
  read: async (keys) => keys.map((k) => shared.get(k) ?? null),
  claim: async (key) => {
    if (shared.has(key)) return false;
    shared.set(key, "1");
    return true;
  },
  write: async (key, value) => {
    shared.set(key, value);
  },
};
const a = new TokenQuoteCache(provider, now),
  b = new TokenQuoteCache(provider, now);
const before = calls.length;
await Promise.all([a.tick(store), b.tick(store)]);
await b.tick(store);
assert.equal(calls.length, before + 1);
assert.equal(a.quote(native)?.valueUsd, b.quote(native)?.valueUsd);
assert.equal(b.quote(native)?.valueUsd, "29.00784321");
const chains: string[] = [];
const queued = new TokenQuoteCache(
  {
    load: async (keys, prices) => {
      if (keys.includes("solana")) return provider.load(keys, prices);
      chains.push(keys[0]);
      throw new QuoteRequestError(400);
    },
  },
  now,
);
queued.quote(jup);
const other = { ...pusd, chainId: "1" };
queued.quote(other);
await queued.tick();
queued.quote(jup);
time += 41_000;
await queued.tick();
assert.deepEqual(chains, [priceKey(jup), priceKey(other)]);
console.log(
  "ok - token price snapshots, shared limits, fallback, expiry and recovery",
);
