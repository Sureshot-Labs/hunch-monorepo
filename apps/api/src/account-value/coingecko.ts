import { MAX_AGE_MS, platforms, type TokenPrice } from "./token-quote.js";

const usd = new Intl.NumberFormat("en-US", {
  useGrouping: false,
  maximumFractionDigits: 18,
});
const percent = new Intl.NumberFormat("en-US", {
  useGrouping: false,
  maximumFractionDigits: 6,
});
const simpleParams = {
  vs_currencies: "usd",
  include_last_updated_at: "true",
  include_24hr_change: "true",
  precision: "full",
};

export class QuoteRequestError extends Error {
  constructor(
    readonly status: number,
    readonly retryMs = 0,
  ) {
    super("CoinGecko request failed");
  }
}

function numeric(value: unknown): number {
  return typeof value === "number" ||
    (typeof value === "string" && /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(value))
    ? Number(value)
    : NaN;
}

function readPrice(
  price: unknown,
  timestamp: unknown,
  change: unknown,
  source: TokenPrice["source"],
  now: number,
): TokenPrice | null {
  const value = numeric(price),
    ms = numeric(timestamp) * 1000,
    pct = numeric(change);
  if (
    !Number.isSafeInteger(ms) ||
    ms > now ||
    now - ms > MAX_AGE_MS ||
    !(value > 0) ||
    !Number.isFinite(value)
  )
    return null;
  const unitUsd = usd.format(value);
  // Don't amplify formatting error across a very large token balance.
  // If the 18-decimal display rate is off by over one basis point, omit it.
  if (Math.abs(Number(unitUsd) - value) > value * 0.0001) return null;
  return {
    unitUsd,
    source,
    asOf: new Date(ms).toISOString(),
    change24hPct: Number.isFinite(pct) ? percent.format(pct) : null,
  };
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

// Only called by the background refresh. No user or wallet information goes upstream.
export class CoinGecko {
  private dexRetryAt = 0;

  constructor(
    private readonly apiKey: string,
    private readonly request = fetch,
    private readonly now = Date.now,
  ) {}

  private async get(path: string, params: Record<string, string>) {
    const url = new URL("https://pro-api.coingecko.com/api/v3/" + path);
    url.search = new URLSearchParams(params).toString();
    const response = await this.request(url, {
      headers: { "x-cg-pro-api-key": this.apiKey },
      signal: AbortSignal.timeout(4500),
      redirect: "error",
    });
    if (!response.ok) {
      const after = response.headers.get("retry-after");
      const delay = after
        ? Number(after) * 1000 || Date.parse(after) - this.now()
        : 0;
      throw new QuoteRequestError(
        response.status,
        Number.isFinite(delay) ? Math.min(delay, 3600000) : 0,
      );
    }
    const body = (await response.json()) as unknown;
    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      "error" in body
    )
      throw new QuoteRequestError(0);
    return object(body);
  }

  async load(keys: string[], prices: Map<string, TokenPrice>) {
    const chain = keys[0].includes(":") ? keys[0].split(":")[0] : null;
    const platform = chain ? platforms.get(chain) : null;
    const addresses = keys.map((k) => (chain ? k.slice(chain.length + 1) : k));
    const simple = platform
      ? await this.get("simple/token_price/" + platform[0], {
          ...simpleParams,
          contract_addresses: addresses.join(","),
        })
      : await this.get("simple/price", {
          ...simpleParams,
          ids: addresses.join(","),
        });
    const missing: string[] = [];
    for (const [i, address] of addresses.entries()) {
      const row = object(simple[address]);
      const price = readPrice(
        row.usd,
        row.last_updated_at,
        row.usd_24h_change,
        "coingecko",
        this.now(),
      );
      if (price) prices.set(keys[i], price);
      else if (!Object.hasOwn(simple, address)) missing.push(address);
    }
    if (!platform || !missing.length || this.now() < this.dexRetryAt) return;
    // include_inactive_source exposes the actual last trade time. Never use fetch
    // time as proof of freshness or accept inactive/illiquid pool marks.
    const response = await this.get(
      "onchain/simple/networks/" +
        platform[1] +
        "/token_price/" +
        missing.join(","),
      {
        include_inactive_source: "true",
        include_24hr_vol: "true",
        include_total_reserve_in_usd: "true",
        include_24hr_price_change: "true",
      },
    ).catch((error: unknown) => {
      // An optional DEX plan restriction must not disable listed SPL/ERC-20s.
      if (
        error instanceof QuoteRequestError &&
        [401, 403].includes(error.status)
      ) {
        this.dexRetryAt = this.now() + MAX_AGE_MS;
        return null;
      }
      throw error;
    });
    if (!response) return;
    const data = object(object(response.data).attributes);
    const field = (name: string, address: string) =>
      object(data[name])[address];
    for (const address of missing) {
      const reserve = numeric(field("total_reserve_in_usd", address));
      const volume = numeric(field("h24_volume_usd", address));
      if (
        !Number.isFinite(reserve) ||
        !Number.isFinite(volume) ||
        reserve < 10_000 ||
        volume < 1_000
      )
        continue;
      const price = readPrice(
        field("token_prices", address),
        field("last_trade_timestamp", address),
        field("h24_price_change_percentage", address),
        "geckoterminal",
        this.now(),
      );
      if (price) prices.set(chain + ":" + address, price);
    }
  }
}
