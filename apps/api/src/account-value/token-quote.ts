import { z } from "zod";
import { multiplyRawByUnitPrice } from "./decimal.js";
import { isEvmAddress } from "../funding/domain/asset-identity.js";
import { SOLANA_NATIVE_ASSET } from "../funding/domain/network-fees.js";

export const tokenQuoteSchema = z
  .object({
    unitUsd: z.string().regex(/^\d+(?:\.\d+)?$/),
    valueUsd: z.string().regex(/^\d+(?:\.\d+)?$/),
    change24hPct: z
      .string()
      .regex(/^-?\d+(?:\.\d+)?$/)
      .nullable(),
    source: z.enum(["coingecko", "geckoterminal"]),
    asOf: z.string().datetime(),
    freshness: z.enum(["fresh", "stale"]),
  })
  .strict();

export type TokenQuote = z.infer<typeof tokenQuoteSchema>;
export type TokenPrice = Omit<TokenQuote, "freshness" | "valueUsd">;
export const MAX_AGE_MS = 15 * 60_000;
export const SOLANA_CHAIN = "7565164";
export const WRAPPED_SOL = "So11111111111111111111111111111111111111112";

// CoinGecko asset platform, GeckoTerminal network, native coin ID.
export const platforms = new Map([
  ["1", ["ethereum", "eth", "ethereum"]],
  ["10", ["optimistic-ethereum", "optimism", "ethereum"]],
  ["56", ["binance-smart-chain", "bsc", "binancecoin"]],
  ["137", ["polygon-pos", "polygon_pos", "polygon-ecosystem-token"]],
  ["8453", ["base", "base", "ethereum"]],
  ["42161", ["arbitrum-one", "arbitrum", "ethereum"]],
  ["43114", ["avalanche", "avax", "avalanche-2"]],
  ["59144", ["linea", "linea", "ethereum"]],
  [SOLANA_CHAIN, ["solana", "solana", "solana"]],
]);

// Provider identities must bind to actual deployments, never a configurable symbol.
const contracts = new Map([
  ["1:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", "usd-coin"],
  ["137:0x3c499c542cef5e3811e1192ce70d8cc03d5c3359", "usd-coin"],
  [
    "137:0x2791bca1f2de4661ed88a30c99a7a9449aa84174",
    "bridged-usdc-polygon-pos-bridge",
  ],
  ["137:0xc011a7e12a19f7b1f670d46f03b03f3342e82dfb", "polymarket-usd"],
  ["8453:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", "usd-coin"],
  ["42161:0xaf88d065e77c8cc2239327c5edb3a432268e5831", "usd-coin"],
  [SOLANA_CHAIN + ":EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "usd-coin"],
  [SOLANA_CHAIN + ":" + WRAPPED_SOL, "wrapped-solana"],
]);
export const coinIds = [
  ...new Set([
    ...contracts.values(),
    ...Array.from(platforms.values(), (p) => p[2]),
  ]),
];

export type TokenBalance = {
  chainId: string;
  address: string;
  decimals: number | null;
  balanceRaw: string;
};

export function priceKey(balance: TokenBalance): string | null {
  const { address, decimals } = balance;
  const chain =
    balance.chainId === "solana:mainnet"
      ? SOLANA_CHAIN
      : balance.chainId.replace(/^(evm|eip155):/, "");
  const network = platforms.get(chain);
  if (
    !network ||
    decimals === null ||
    !Number.isInteger(decimals) ||
    decimals < 0 ||
    decimals > 30 ||
    !/^(0|[1-9]\d{0,77})$/.test(balance.balanceRaw)
  )
    return null;
  const solana = chain === SOLANA_CHAIN;
  if (
    solana
      ? !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)
      : !isEvmAddress(address)
  )
    return null;
  if (
    solana
      ? address === SOLANA_NATIVE_ASSET.assetId
      : /^0x(?:0{40}|e{40})$/i.test(address)
  )
    return decimals === (solana ? 9 : 18) ? network[2] : null;
  const key = chain + ":" + (solana ? address : address.toLowerCase());
  const id = contracts.get(key);
  if (id) return decimals === (id === "wrapped-solana" ? 9 : 6) ? id : null;
  // Do not turn arbitrary zero-balance requests into a third-party price proxy.
  return balance.balanceRaw !== "0" ? key : null;
}

export function displayQuote(
  price: TokenPrice,
  balance: TokenBalance,
  now: number,
): TokenQuote | null {
  const age = now - Date.parse(price.asOf);
  if (
    !Number.isFinite(age) ||
    age < 0 ||
    age > MAX_AGE_MS ||
    balance.decimals === null
  )
    return null;
  try {
    const valueUsd = multiplyRawByUnitPrice({
      raw: balance.balanceRaw,
      decimals: balance.decimals,
      unitPriceUsd: price.unitUsd,
    });
    return {
      ...price,
      valueUsd,
      freshness: age <= 120_000 ? "fresh" : "stale",
    };
  } catch {
    return null;
  }
}
