import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { ethers } from "ethers";
import { quotedBalance } from "../account-value/token-quote-runtime.js";

import { AuthService, createAuthMiddleware } from "../auth.js";
import { pool } from "../db.js";
import { env } from "../env.js";
import { verifyProofAddress } from "../services/proof-client.js";
import {
  fetchSolanaBalanceLamports,
  fetchSolanaMintDecimals,
  fetchSolanaTokenBalanceByOwnerAndMint,
  formatUiAmount,
} from "../services/solana-rpc.js";
import {
  fetchErc20BalanceOf,
  fetchEvmBalance,
  fetchEvmCode,
} from "../services/polygon-rpc.js";
import {
  derivePolymarketFunders,
  type PolymarketFunderCandidate,
} from "../services/polymarket-funder.js";
import {
  isLimitlessAuthUnavailable,
  resolveLimitlessAuthContext,
  verifyLimitlessAuthContext,
} from "../services/limitless-auth.js";
import { isLimitlessPartnerHmacConfigured } from "../services/limitless-client.js";
import { fetchLimitlessOnchainSnapshot } from "../services/limitless-onchain.js";
import {
  fetchPolymarketOnchainSnapshot,
  POLYGON_NATIVE_USDC_ADDRESS,
} from "../services/polymarket-onchain.js";
import { fetchOpenOrderCollateralLocks } from "../services/open-order-collateral.js";
import { rpcReadCoordinator } from "../services/rpc-read-coordinator.js";
import {
  readCachedWalletBalanceObservation,
  WALLET_BALANCES_RESULT_TTL_MS,
} from "../services/wallet-balance-observation.js";
import {
  walletBalancesBatchQuerySchema,
  walletBalancesBatchResponseSchema,
  walletBalanceErrorSchema,
  walletBalancesQuerySchema,
  walletBalancesResponseSchema,
  walletVenueStatusQuerySchema,
} from "../schemas/wallets.js";

export type WalletBalanceItem = {
  chainId: string;
  address: string;
  symbol: string | null;
  name: string | null;
  decimals: number | null;
  balance: string;
  balanceRaw: string;
  isNative: boolean;
  observedAt: string;
};

type TokenMeta = {
  address: string;
  symbol: string | null;
  name: string | null;
  decimals: number | null;
  logoURI?: string | null;
  tags?: unknown;
};

type WalletVenueStatus = Record<string, unknown>;
export type BalanceWalletResolution = {
  walletAddress: string;
  walletType: string | null | undefined;
  linkedWalletAddress: string;
  source: "linked" | "derived_funder";
  polymarketFunderKind?: "safe" | "magic" | "deposit_wallet" | null;
};

const SOLANA_CHAIN_ID = "7565164";
const ETHEREUM_CHAIN_ID = "1";
const OPTIMISM_CHAIN_ID = "10";
const BSC_CHAIN_ID = "56";
const POLYGON_CHAIN_ID = "137";
const ARBITRUM_CHAIN_ID = "42161";
const AVALANCHE_CHAIN_ID = "43114";
const LINEA_CHAIN_ID = "59144";
const BASE_CHAIN_ID = "8453";
const SOLANA_NATIVE_ADDRESS = "11111111111111111111111111111111";
const EVM_NATIVE_ADDRESS = "0x0000000000000000000000000000000000000000";
const EVM_NATIVE_ALT = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const VENUE_STATUS_TTL_MS = 15_000;
const BALANCE_WALLET_LOOKUP_TTL_MS = 10_000;
const KALSHI_LOW_SOL_BUFFER_LAMPORTS = 2_000_000n;

const DEBRIDGE_CHAIN_ID_ALIASES: Record<string, string> = {
  "100000001": "245022934", // Neon
  "100000002": "100", // Gnosis
  "100000008": "32769", // Zilliqa
  "100000009": "747", // Flow
  "100000013": "1514", // Story
  "100000014": "146", // Sonic
  "100000017": "2741", // Abstract
  "100000019": "25", // Cronos
  "100000020": "80094", // Berachain
  "100000021": "60808", // Bob
  "100000022": "999", // HyperEVM
  "100000023": "5000", // Mantle
  "100000025": "50104", // Sophon
  "100000026": "728126428", // Tron
  "100000027": "1329", // Sei
  "100000028": "9745", // Plasma
  "100000029": "1776", // Injective
  "100000030": "143", // Monad
  "100000031": "4326", // MegaETH
};

type VenueStatusCacheEntry = {
  value: WalletVenueStatus;
  expiresAt: number;
};

const venueStatusCache = new Map<string, VenueStatusCacheEntry>();
const venueStatusInflight = new Map<string, Promise<WalletVenueStatus>>();
const balanceWalletLookupCache = new Map<
  string,
  { lookup: Map<string, BalanceWalletResolution>; expiresAt: number }
>();
const BALANCE_WALLET_LOOKUP_SWEEP_INTERVAL_MS = 60_000;
let lastBalanceWalletLookupSweepAt = 0;

function isSafeFunderCandidateForBalanceLookup(
  candidate: PolymarketFunderCandidate,
  signerWalletAddress: string,
): boolean {
  if (!candidate.funder) return false;
  if (candidate.deployed !== true) return false;
  if (candidate.contractKind !== "SAFE_LIKE") return false;
  if (candidate.safeThreshold != null && candidate.safeThreshold > 1) {
    return false;
  }
  if (!candidate.safeOwners?.length) return true;
  return candidate.safeOwners.some(
    (owner) => owner.toLowerCase() === signerWalletAddress.toLowerCase(),
  );
}

function resolvePolymarketFunderExecutionKind(
  candidate: PolymarketFunderCandidate | null | undefined,
): "safe" | "magic" | "deposit_wallet" | null {
  if (!candidate) return null;
  if (candidate.source === "magic_proxy") return "magic";
  if (candidate.source === "safe_proxy") return "safe";
  if (candidate.source === "stored") {
    if (candidate.signatureType === 3) return "deposit_wallet";
    if (
      candidate.signatureType === 2 &&
      candidate.contractKind === "SAFE_LIKE"
    ) {
      return "safe";
    }
    if (candidate.signatureType === 1) return "magic";
  }
  return null;
}

function getVenueStatusCacheKey(inputs: {
  userId: string;
  walletAddress: string;
  walletType: string;
  funder?: string | null;
  funderUpdatedAt?: string | null;
  limitlessUpdatedAt?: string | null;
  relayerEnabled: boolean;
}) {
  const funderKey = inputs.funder?.toLowerCase() ?? "none";
  const funderUpdatedAt = inputs.funderUpdatedAt ?? "none";
  const limitlessUpdatedAt = inputs.limitlessUpdatedAt ?? "none";
  return [
    inputs.userId,
    inputs.walletAddress.toLowerCase(),
    inputs.walletType,
    funderKey,
    funderUpdatedAt,
    limitlessUpdatedAt,
    inputs.relayerEnabled ? "relayer:1" : "relayer:0",
  ].join("|");
}

function readVenueStatusCache(key: string): WalletVenueStatus | null {
  if (VENUE_STATUS_TTL_MS <= 0) return null;
  const entry = venueStatusCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    venueStatusCache.delete(key);
    return null;
  }
  return entry.value;
}

function writeVenueStatusCache(key: string, value: WalletVenueStatus) {
  if (VENUE_STATUS_TTL_MS <= 0) return;
  venueStatusCache.set(key, {
    value,
    expiresAt: Date.now() + VENUE_STATUS_TTL_MS,
  });
}

function parseOptionalBigInt(value: unknown): bigint | null {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    return BigInt(Math.trunc(value));
  }
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!/^-?\d+$/.test(trimmed)) return null;
  return BigInt(trimmed);
}

function addLockedCollateralFields<T extends Record<string, unknown>>(
  tokenStatus: T,
  lockedRaw: bigint,
): T & {
  lockedRaw: string;
  locked: string;
  availableAfterLockedRaw: string;
  availableAfterLocked: string;
} {
  const decimals =
    typeof tokenStatus.decimals === "number" ? tokenStatus.decimals : 6;
  const balanceRaw = parseOptionalBigInt(tokenStatus.balanceRaw) ?? 0n;
  const normalizedLockedRaw = lockedRaw > 0n ? lockedRaw : 0n;
  const availableAfterLockedRaw =
    balanceRaw > normalizedLockedRaw ? balanceRaw - normalizedLockedRaw : 0n;

  return {
    ...tokenStatus,
    lockedRaw: normalizedLockedRaw.toString(),
    locked: ethers.formatUnits(normalizedLockedRaw, decimals),
    availableAfterLockedRaw: availableAfterLockedRaw.toString(),
    availableAfterLocked: ethers.formatUnits(availableAfterLockedRaw, decimals),
  };
}

const FALLBACK_TOKEN_META: Record<string, Record<string, TokenMeta>> = {
  [ETHEREUM_CHAIN_ID]: {
    "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48": {
      address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
      symbol: "USDC",
      decimals: 6,
      name: "USD Coin",
    },
    [EVM_NATIVE_ADDRESS]: {
      address: EVM_NATIVE_ADDRESS,
      symbol: "ETH",
      decimals: 18,
      name: "Ethereum",
    },
  },
  [OPTIMISM_CHAIN_ID]: {
    [EVM_NATIVE_ADDRESS]: {
      address: EVM_NATIVE_ADDRESS,
      symbol: "ETH",
      decimals: 18,
      name: "Ethereum",
    },
  },
  [BSC_CHAIN_ID]: {
    [EVM_NATIVE_ADDRESS]: {
      address: EVM_NATIVE_ADDRESS,
      symbol: "BNB",
      decimals: 18,
      name: "BNB",
    },
  },
  [POLYGON_CHAIN_ID]: {
    [env.polymarketUsdcAddress.toLowerCase()]: {
      address: env.polymarketUsdcAddress,
      symbol:
        env.polymarketUsdcAddress.toLowerCase() ===
        env.polymarketPusdAddress.toLowerCase()
          ? "pUSD"
          : "USDC.e",
      decimals: 6,
      name:
        env.polymarketUsdcAddress.toLowerCase() ===
        env.polymarketPusdAddress.toLowerCase()
          ? "Polymarket USD"
          : "USD Coin (PoS)",
    },
    [env.polymarketUsdceAddress.toLowerCase()]: {
      address: env.polymarketUsdceAddress,
      symbol: "USDC.e",
      decimals: 6,
      name: "USD Coin (PoS)",
    },
    "0x3c499c542cef5e3811e1192ce70d8cc03d5c3359": {
      address: "0x3c499c542cef5e3811e1192ce70d8cc03d5c3359",
      symbol: "USDC",
      decimals: 6,
      name: "USD Coin",
    },
    [EVM_NATIVE_ADDRESS]: {
      address: EVM_NATIVE_ADDRESS,
      symbol: "POL",
      decimals: 18,
      name: "Polygon",
    },
  },
  [BASE_CHAIN_ID]: {
    [env.limitlessUsdcAddress.toLowerCase()]: {
      address: env.limitlessUsdcAddress,
      symbol: "USDC",
      decimals: 6,
      name: "USD Coin",
    },
    [EVM_NATIVE_ADDRESS]: {
      address: EVM_NATIVE_ADDRESS,
      symbol: "ETH",
      decimals: 18,
      name: "Ethereum",
    },
  },
  [ARBITRUM_CHAIN_ID]: {
    "0xaf88d065e77c8cc2239327c5edb3a432268e5831": {
      address: "0xaf88d065e77c8cc2239327c5edb3a432268e5831",
      symbol: "USDC",
      decimals: 6,
      name: "USD Coin",
    },
    [EVM_NATIVE_ADDRESS]: {
      address: EVM_NATIVE_ADDRESS,
      symbol: "ETH",
      decimals: 18,
      name: "Ethereum",
    },
  },
  [AVALANCHE_CHAIN_ID]: {
    [EVM_NATIVE_ADDRESS]: {
      address: EVM_NATIVE_ADDRESS,
      symbol: "AVAX",
      decimals: 18,
      name: "Avalanche",
    },
  },
  [LINEA_CHAIN_ID]: {
    [EVM_NATIVE_ADDRESS]: {
      address: EVM_NATIVE_ADDRESS,
      symbol: "ETH",
      decimals: 18,
      name: "Ethereum",
    },
  },
  [SOLANA_CHAIN_ID]: {
    [env.solanaUsdcMint]: {
      address: env.solanaUsdcMint,
      symbol: "USDC",
      decimals: 6,
      name: "USD Coin",
    },
    [SOLANA_NATIVE_ADDRESS]: {
      address: SOLANA_NATIVE_ADDRESS,
      symbol: "SOL",
      decimals: 9,
      name: "Solana",
    },
    So11111111111111111111111111111111111111112: {
      address: "So11111111111111111111111111111111111111112",
      symbol: "SOL",
      decimals: 9,
      name: "Wrapped SOL",
    },
  },
};

function normalizeTokenAddress(address: string) {
  if (address.startsWith("0x")) return address.toLowerCase();
  return address;
}

function normalizeTokenKey(chainId: string, address: string) {
  return `${chainId}:${normalizeTokenAddress(address)}`;
}

function getFallbackTokenMeta(
  chainId: string,
  address: string,
): TokenMeta | null {
  const chainMeta = FALLBACK_TOKEN_META[chainId];
  if (!chainMeta) return null;
  const normalized = normalizeTokenAddress(address);
  const hit =
    chainMeta[normalized] ??
    chainMeta[normalized.toLowerCase()] ??
    chainMeta[address];
  return hit ?? null;
}

async function loadTokenMetaMap(
  chainId: string,
  addresses: string[],
): Promise<Map<string, TokenMeta>> {
  const normalizedAddresses = addresses.map(normalizeTokenAddress);
  const output = new Map<string, TokenMeta>();
  if (normalizedAddresses.length === 0) return output;

  const result = await pool.query<{
    chain_id: string;
    address: string;
    symbol: string | null;
    name: string | null;
    decimals: number | null;
    logo_uri: string | null;
    tags: unknown;
  }>(
    `
      select chain_id, address, symbol, name, decimals, logo_uri, tags
      from bridge_token_cache
      where provider = 'debridge'
        and chain_id = $1
        and address = any($2::text[])
    `,
    [chainId, normalizedAddresses],
  );

  for (const row of result.rows) {
    output.set(normalizeTokenKey(chainId, row.address), {
      address: row.address,
      symbol: row.symbol,
      name: row.name,
      decimals: row.decimals,
      logoURI: row.logo_uri,
      tags: row.tags,
    });
  }

  return output;
}

function parseTokenRef(
  raw: string,
): { chainId: string; address: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const [chainId, address] = trimmed.split(":");
  if (!chainId || !address) return null;
  return { chainId: chainId.trim(), address: address.trim() };
}

function isEvmWalletAddress(address: string) {
  return /^0x[a-fA-F0-9]{40}$/.test(address);
}

function normalizeWalletLookupKey(address: string) {
  const trimmed = address.trim();
  if (!trimmed) return "";
  return trimmed.startsWith("0x") ? trimmed.toLowerCase() : trimmed;
}

function maybeSweepBalanceWalletLookupCache(now = Date.now()) {
  if (
    now - lastBalanceWalletLookupSweepAt <
    BALANCE_WALLET_LOOKUP_SWEEP_INTERVAL_MS
  ) {
    return;
  }
  lastBalanceWalletLookupSweepAt = now;
  for (const [userId, entry] of balanceWalletLookupCache.entries()) {
    if (entry.expiresAt <= now) {
      balanceWalletLookupCache.delete(userId);
    }
  }
}

function readBalanceWalletLookupCache(
  userId: string,
): Map<string, BalanceWalletResolution> | null {
  maybeSweepBalanceWalletLookupCache();
  const entry = balanceWalletLookupCache.get(userId);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    balanceWalletLookupCache.delete(userId);
    return null;
  }
  return entry.lookup;
}

function writeBalanceWalletLookupCache(
  userId: string,
  lookup: Map<string, BalanceWalletResolution>,
) {
  maybeSweepBalanceWalletLookupCache();
  balanceWalletLookupCache.set(userId, {
    lookup,
    expiresAt: Date.now() + BALANCE_WALLET_LOOKUP_TTL_MS,
  });
}

export async function loadBalanceWalletLookup(
  userId: string,
): Promise<Map<string, BalanceWalletResolution>> {
  const cached = readBalanceWalletLookupCache(userId);
  if (cached) return cached;

  const linkedWallets = await AuthService.getUserWallets(userId);
  const lookup = new Map<string, BalanceWalletResolution>();

  for (const wallet of linkedWallets) {
    const key = normalizeWalletLookupKey(wallet.walletAddress);
    if (!key) continue;
    const walletType =
      wallet.walletType ??
      (isEvmWalletAddress(wallet.walletAddress) ? "ethereum" : "solana");
    lookup.set(key, {
      walletAddress: wallet.walletAddress,
      walletType,
      linkedWalletAddress: wallet.walletAddress,
      source: "linked",
    });
  }

  const evmWallets = linkedWallets.filter(
    (wallet) =>
      wallet.walletType === "ethereum" ||
      isEvmWalletAddress(wallet.walletAddress),
  );

  if (evmWallets.length > 0) {
    const configuredConcurrency = Number(env.walletBalancesBatchConcurrency);
    const concurrency = Math.max(
      1,
      Math.min(
        Number.isFinite(configuredConcurrency) ? configuredConcurrency : 4,
        8,
      ),
    );
    const derived = await mapWithConcurrency(
      evmWallets,
      concurrency,
      async (wallet) => {
        try {
          const creds = await AuthService.getVenueCredentialsInfo(
            userId,
            "polymarket",
            wallet.walletAddress,
          );
          const funderDerive = await derivePolymarketFunders({
            signer: wallet.walletAddress,
            storedFunder: creds?.funderAddress ?? null,
            includeMagicProxy: false,
          });
          const safeFunders = funderDerive.candidates
            .filter((candidate) =>
              isSafeFunderCandidateForBalanceLookup(
                candidate,
                wallet.walletAddress,
              ),
            )
            .map((candidate) => ({
              address: candidate.funder,
              kind: resolvePolymarketFunderExecutionKind(candidate),
            }));
          const storedCandidate =
            funderDerive.candidates.find(
              (candidate) =>
                candidate.funder.toLowerCase() ===
                creds?.funderAddress?.toLowerCase(),
            ) ?? null;
          return {
            signerWalletAddress: wallet.walletAddress,
            funderAddress: creds?.funderAddress ?? null,
            funderKind: resolvePolymarketFunderExecutionKind(storedCandidate),
            safeFunders,
          };
        } catch {
          return {
            signerWalletAddress: wallet.walletAddress,
            funderAddress: null,
            funderKind: null,
            safeFunders: [] as ReadonlyArray<{
              address: string;
              kind: "safe" | "magic" | "deposit_wallet" | null;
            }>,
          };
        }
      },
    );

    for (const candidate of derived) {
      const funderAddress = candidate.funderAddress?.trim();
      if (!funderAddress || !isEvmWalletAddress(funderAddress)) continue;
      const key = normalizeWalletLookupKey(funderAddress);
      if (!key || lookup.has(key)) continue;
      lookup.set(key, {
        walletAddress: funderAddress,
        walletType: "ethereum",
        linkedWalletAddress: candidate.signerWalletAddress,
        source: "derived_funder",
        polymarketFunderKind: candidate.funderKind,
      });

      for (const safeFunder of candidate.safeFunders) {
        const safeFunderAddress = safeFunder.address;
        const safeKey = normalizeWalletLookupKey(safeFunderAddress);
        if (!safeKey || lookup.has(safeKey)) continue;
        lookup.set(safeKey, {
          walletAddress: safeFunderAddress,
          walletType: "ethereum",
          linkedWalletAddress: candidate.signerWalletAddress,
          source: "derived_funder",
          polymarketFunderKind: safeFunder.kind,
        });
      }
    }
  }

  writeBalanceWalletLookupCache(userId, lookup);
  return lookup;
}

async function resolveVenueStatusLinkedWallets(
  userId: string,
  walletAddresses: string[],
): Promise<Awaited<ReturnType<typeof AuthService.getUserWallets>> | null> {
  const walletLookup = await loadBalanceWalletLookup(userId);
  const linkedWallets = await AuthService.getUserWallets(userId);
  const linkedWalletsByKey = new Map<string, (typeof linkedWallets)[number]>();

  for (const wallet of linkedWallets) {
    const key = normalizeWalletLookupKey(wallet.walletAddress);
    if (!key) continue;
    linkedWalletsByKey.set(key, wallet);
  }

  const resolvedByLinkedKey = new Map<string, (typeof linkedWallets)[number]>();

  for (const walletAddress of walletAddresses) {
    const resolution =
      walletLookup.get(normalizeWalletLookupKey(walletAddress)) ?? null;
    if (!resolution) return null;

    const linkedKey = normalizeWalletLookupKey(resolution.linkedWalletAddress);
    if (!linkedKey) return null;

    const linkedWallet = linkedWalletsByKey.get(linkedKey) ?? null;
    if (!linkedWallet) return null;

    if (!resolvedByLinkedKey.has(linkedKey)) {
      resolvedByLinkedKey.set(linkedKey, linkedWallet);
    }
  }

  return Array.from(resolvedByLinkedKey.values());
}

function isEvmNativeAddress(address: string) {
  const lower = address.toLowerCase();
  return lower === EVM_NATIVE_ADDRESS || lower === EVM_NATIVE_ALT;
}

function getEvmRpcConfig(chainId: string) {
  const resolvedChainId = DEBRIDGE_CHAIN_ID_ALIASES[chainId] ?? chainId;

  const overrideRpcUrl =
    env.evmRpcUrlsByChain[chainId] ?? env.evmRpcUrlsByChain[resolvedChainId];
  if (overrideRpcUrl) {
    return {
      rpcUrl: overrideRpcUrl,
      timeoutMs: env.evmRpcTimeoutMs,
    };
  }

  if (resolvedChainId === ETHEREUM_CHAIN_ID) {
    return {
      rpcUrl: env.ethereumRpcUrl,
      timeoutMs: env.ethereumRpcTimeoutMs,
    };
  }
  if (resolvedChainId === OPTIMISM_CHAIN_ID) {
    return {
      rpcUrl: env.optimismRpcUrl,
      timeoutMs: env.evmRpcTimeoutMs,
    };
  }
  if (resolvedChainId === BSC_CHAIN_ID) {
    return {
      rpcUrl: env.bscRpcUrl,
      timeoutMs: env.evmRpcTimeoutMs,
    };
  }
  if (resolvedChainId === POLYGON_CHAIN_ID) {
    return {
      rpcUrl: env.polygonRpcUrl,
      timeoutMs: env.polygonRpcTimeoutMs,
    };
  }
  if (resolvedChainId === ARBITRUM_CHAIN_ID) {
    return {
      rpcUrl: env.arbitrumRpcUrl,
      timeoutMs: env.arbitrumRpcTimeoutMs,
    };
  }
  if (resolvedChainId === AVALANCHE_CHAIN_ID) {
    return {
      rpcUrl: env.avalancheRpcUrl,
      timeoutMs: env.evmRpcTimeoutMs,
    };
  }
  if (resolvedChainId === LINEA_CHAIN_ID) {
    return {
      rpcUrl: env.lineaRpcUrl,
      timeoutMs: env.evmRpcTimeoutMs,
    };
  }
  if (resolvedChainId === BASE_CHAIN_ID) {
    return {
      rpcUrl: env.baseRpcUrl,
      timeoutMs: env.baseRpcTimeoutMs,
    };
  }
  return null;
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  mapper: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const width = Math.max(1, Math.min(concurrency, items.length));
  const output = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: width }, async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      output[index] = await mapper(items[index] as T);
    }
  });
  await Promise.all(workers);
  return output;
}

function normalizeWalletBalanceCacheAddress(inputs: {
  walletAddress: string;
  walletType: string | null | undefined;
}) {
  return inputs.walletType === "ethereum" ||
    isEvmWalletAddress(inputs.walletAddress)
    ? inputs.walletAddress.toLowerCase()
    : inputs.walletAddress;
}

function buildWalletBalanceEntryCacheKey(
  inputs: {
    walletAddress: string;
    walletType: string | null | undefined;
  },
  entry: { chainId: string; address: string },
) {
  return JSON.stringify({
    walletAddress: normalizeWalletBalanceCacheAddress(inputs),
    token: normalizeTokenKey(entry.chainId, entry.address),
  });
}

async function resolveWalletBalancesForWallet(inputs: {
  walletAddress: string;
  walletType: string | null | undefined;
  tokens: string[];
  chains: string[];
}): Promise<{ balances: WalletBalanceItem[]; warnings: string[] }> {
  const tokens = inputs.tokens;
  const chains = inputs.chains;
  const warnings: string[] = [];

  const entries = new Map<
    string,
    { chainId: string; address: string; isNative: boolean }
  >();

  for (const chainId of chains) {
    const nativeAddress =
      chainId === SOLANA_CHAIN_ID ? SOLANA_NATIVE_ADDRESS : EVM_NATIVE_ADDRESS;
    const key = normalizeTokenKey(chainId, nativeAddress);
    entries.set(key, { chainId, address: nativeAddress, isNative: true });
  }

  for (const token of tokens) {
    const parsed = parseTokenRef(token);
    if (!parsed) {
      warnings.push(`Invalid token reference: ${token}`);
      continue;
    }
    const key = normalizeTokenKey(parsed.chainId, parsed.address);
    entries.set(key, {
      chainId: parsed.chainId,
      address: parsed.address,
      isNative:
        parsed.chainId !== SOLANA_CHAIN_ID &&
        isEvmNativeAddress(parsed.address),
    });
  }

  const isEvmWallet =
    inputs.walletType === "ethereum" ||
    isEvmWalletAddress(inputs.walletAddress);
  const isSolanaWallet = !isEvmWallet;
  const balances: WalletBalanceItem[] = [];

  const addressesByChain = new Map<string, string[]>();
  for (const entry of entries.values()) {
    if (!addressesByChain.has(entry.chainId)) {
      addressesByChain.set(entry.chainId, []);
    }
    addressesByChain.get(entry.chainId)?.push(entry.address);
  }

  const tokenMetaMapByChain = new Map<string, Map<string, TokenMeta>>();
  for (const [chainId, addresses] of addressesByChain.entries()) {
    tokenMetaMapByChain.set(
      chainId,
      await loadTokenMetaMap(chainId, addresses),
    );
  }

  const resolveEntryBalance = async (entry: {
    chainId: string;
    address: string;
    isNative: boolean;
  }) => {
    if (entry.chainId === SOLANA_CHAIN_ID) {
      if (!isSolanaWallet) {
        warnings.push(
          `Solana balances require a Solana wallet (${entry.address})`,
        );
        return;
      }

      if (entry.address === SOLANA_NATIVE_ADDRESS) {
        const observation = await readCachedWalletBalanceObservation(
          buildWalletBalanceEntryCacheKey(inputs, entry),
          () =>
            fetchSolanaBalanceLamports({
              rpcUrls: env.solanaRpcUrls,
              owner: inputs.walletAddress,
              timeoutMs: env.solanaRpcTimeoutMs,
            }),
        );
        const lamports = observation.value;
        const decimals = 9;
        balances.push({
          chainId: entry.chainId,
          address: entry.address,
          symbol: "SOL",
          name: "Solana",
          decimals,
          balanceRaw: lamports.toString(),
          balance: formatUiAmount(lamports, decimals),
          isNative: true,
          observedAt: observation.observedAt,
        });
        return;
      }

      const observation = await readCachedWalletBalanceObservation(
        buildWalletBalanceEntryCacheKey(inputs, entry),
        async () => {
          const resolved = await fetchSolanaTokenBalanceByOwnerAndMint({
            rpcUrls: env.solanaRpcUrls,
            owner: inputs.walletAddress,
            mint: entry.address,
            timeoutMs: env.solanaRpcTimeoutMs,
          });
          let decimals = resolved?.decimals ?? null;
          if (decimals == null) {
            try {
              decimals = await fetchSolanaMintDecimals({
                rpcUrls: env.solanaRpcUrls,
                mint: entry.address,
                timeoutMs: env.solanaRpcTimeoutMs,
              });
            } catch {
              decimals = null;
            }
          }
          return { amount: resolved?.amount ?? 0n, decimals };
        },
      );

      const { amount, decimals } = observation.value;

      const metaMap = tokenMetaMapByChain.get(entry.chainId);
      const meta =
        metaMap?.get(normalizeTokenKey(entry.chainId, entry.address)) ??
        getFallbackTokenMeta(entry.chainId, entry.address);

      balances.push({
        chainId: entry.chainId,
        address: entry.address,
        symbol: meta?.symbol ?? null,
        name: meta?.name ?? null,
        decimals,
        balanceRaw: amount.toString(),
        balance:
          decimals == null
            ? amount.toString()
            : formatUiAmount(amount, decimals),
        isNative: false,
        observedAt: observation.observedAt,
      });
      return;
    }

    if (!isEvmWallet) {
      warnings.push(`EVM balances require an EVM wallet (${entry.address})`);
      return;
    }

    const rpcConfig = getEvmRpcConfig(entry.chainId);
    if (!rpcConfig) {
      warnings.push(`Unsupported EVM chain: ${entry.chainId}`);
      return;
    }

    const metaMap = tokenMetaMapByChain.get(entry.chainId);
    const meta =
      metaMap?.get(normalizeTokenKey(entry.chainId, entry.address)) ??
      getFallbackTokenMeta(entry.chainId, entry.address);

    if (isEvmNativeAddress(entry.address)) {
      const observation = await readCachedWalletBalanceObservation(
        buildWalletBalanceEntryCacheKey(inputs, entry),
        () =>
          fetchEvmBalance({
            rpcUrl: rpcConfig.rpcUrl,
            timeoutMs: rpcConfig.timeoutMs,
            address: inputs.walletAddress,
          }),
      );
      const balanceRaw = observation.value;
      const decimals = meta?.decimals ?? 18;
      balances.push({
        chainId: entry.chainId,
        address: entry.address,
        symbol: meta?.symbol ?? null,
        name: meta?.name ?? null,
        decimals,
        balanceRaw: balanceRaw.toString(),
        balance: ethers.formatUnits(balanceRaw, decimals),
        isNative: true,
        observedAt: observation.observedAt,
      });
      return;
    }

    const observation = await readCachedWalletBalanceObservation(
      buildWalletBalanceEntryCacheKey(inputs, entry),
      () =>
        fetchErc20BalanceOf({
          rpcUrl: rpcConfig.rpcUrl,
          timeoutMs: rpcConfig.timeoutMs,
          tokenAddress: entry.address,
          owner: inputs.walletAddress,
        }),
    );
    const balanceRaw = observation.value;
    const decimals = meta?.decimals ?? null;
    balances.push({
      chainId: entry.chainId,
      address: entry.address,
      symbol: meta?.symbol ?? null,
      name: meta?.name ?? null,
      decimals,
      balanceRaw: balanceRaw.toString(),
      balance:
        decimals == null
          ? balanceRaw.toString()
          : ethers.formatUnits(balanceRaw, decimals),
      isNative: false,
      observedAt: observation.observedAt,
    });
  };

  const tokenConcurrency = Math.max(
    1,
    Math.min(env.walletBalancesTokenConcurrency, entries.size || 1),
  );

  await mapWithConcurrency(
    Array.from(entries.values()),
    tokenConcurrency,
    async (entry) => {
      try {
        // Direct RPC helpers already own bounded provider retries. Retrying
        // the whole token read here multiplies those physical attempts.
        await resolveEntryBalance(entry);
      } catch (error) {
        const reason =
          error instanceof Error && error.message.trim().length > 0
            ? error.message
            : "unknown error";
        warnings.push(
          `Failed to fetch balance for ${entry.chainId}:${entry.address} (${reason})`,
        );
      }
    },
  );
  return { balances, warnings };
}

function buildWalletBalancesInflightKey(inputs: {
  walletAddress: string;
  walletType: string | null | undefined;
  tokens: string[];
  chains: string[];
}) {
  const tokens = [...new Set(inputs.tokens)].sort((left, right) =>
    left.localeCompare(right),
  );
  const chains = [...new Set(inputs.chains)].sort((left, right) =>
    left.localeCompare(right),
  );
  return JSON.stringify({
    walletAddress: normalizeWalletBalanceCacheAddress(inputs),
    walletType: inputs.walletType ?? null,
    tokens,
    chains,
  });
}

export async function resolveWalletBalancesForWalletWithInflight(inputs: {
  walletAddress: string;
  walletType: string | null | undefined;
  tokens: string[];
  chains: string[];
}): Promise<{ balances: WalletBalanceItem[]; warnings: string[] }> {
  const key = buildWalletBalancesInflightKey(inputs);
  return rpcReadCoordinator.memo(
    `wallet-balances:${key}`,
    {
      ttlMs: WALLET_BALANCES_RESULT_TTL_MS,
      cacheIf: (result) => result.warnings.length === 0,
    },
    () => resolveWalletBalancesForWallet(inputs),
  );
}

export const walletsRoutes: FastifyPluginAsync = async (app) => {
  const z = app.withTypeProvider<ZodTypeProvider>();

  /**
   * GET /wallets/balances
   * Returns wallet balances for selected tokens.
   */
  z.get(
    "/wallets/balances",
    {
      preHandler: createAuthMiddleware(),
      schema: {
        querystring: walletBalancesQuerySchema,
        response: {
          200: walletBalancesResponseSchema,
          400: walletBalanceErrorSchema,
          401: walletBalanceErrorSchema,
          403: walletBalanceErrorSchema,
          502: walletBalanceErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const user = request.user;
      const sessionWallet = request.walletAddress;
      if (!user || !sessionWallet) {
        reply.code(401);
        return reply.send({ error: "Unauthorized" });
      }

      const query = request.query;
      const requestedWallet = query.walletAddress?.trim();
      const walletAddress = requestedWallet || sessionWallet;
      const walletLookup = await loadBalanceWalletLookup(user.id);
      const wallet = walletLookup.get(normalizeWalletLookupKey(walletAddress));

      if (!wallet) {
        reply.code(403);
        return reply.send({
          error: "Wallet is not linked to the authenticated user",
        });
      }

      const tokens = query.tokens ?? [];
      const chains = query.chains ?? [];

      if (tokens.length === 0 && chains.length === 0) {
        reply.code(400);
        return reply.send({ error: "tokens or chains must be provided" });
      }

      try {
        const { balances, warnings } =
          await resolveWalletBalancesForWalletWithInflight({
            walletAddress: wallet.walletAddress,
            walletType: wallet.walletType,
            tokens,
            chains,
          });
        reply.header("Content-Type", "application/json; charset=utf-8");
        return reply.send({
          ok: true,
          walletAddress: wallet.walletAddress,
          walletType: wallet.walletType,
          balances: balances.map(quotedBalance),
          warnings,
        });
      } catch (error) {
        app.log.error(
          { error, walletAddress: wallet.walletAddress },
          "Wallet balance lookup failed",
        );
        reply.code(502);
        return reply.send({
          error: "Wallet balance lookup failed",
        });
      }
    },
  );

  /**
   * GET /wallets/balances/batch
   * Returns wallet balances for selected tokens across multiple linked wallets.
   */
  z.get(
    "/wallets/balances/batch",
    {
      preHandler: createAuthMiddleware(),
      schema: {
        querystring: walletBalancesBatchQuerySchema,
        response: {
          200: walletBalancesBatchResponseSchema,
          400: walletBalanceErrorSchema,
          401: walletBalanceErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const user = request.user;
      const sessionWallet = request.walletAddress;
      if (!user || !sessionWallet) {
        reply.code(401);
        return reply.send({ error: "Unauthorized" });
      }

      const query = request.query;
      const walletsRequested = Array.from(
        new Set(query.wallets.map((wallet) => wallet.trim()).filter(Boolean)),
      );

      if (walletsRequested.length === 0) {
        reply.code(400);
        return reply.send({ error: "wallets is required" });
      }

      if (walletsRequested.length > env.walletBalancesBatchMaxWallets) {
        reply.code(400);
        return reply.send({
          error: `wallets exceeds max size (${env.walletBalancesBatchMaxWallets})`,
        });
      }

      const tokens = query.tokens ?? [];
      const chains = query.chains ?? [];

      if (tokens.length === 0 && chains.length === 0) {
        reply.code(400);
        return reply.send({ error: "tokens or chains must be provided" });
      }

      const walletLookup = await loadBalanceWalletLookup(user.id);
      const resolvedWallets = walletsRequested.map((walletAddress) => {
        const wallet =
          walletLookup.get(normalizeWalletLookupKey(walletAddress)) ?? null;
        return {
          requestedWalletAddress: walletAddress,
          wallet,
        };
      });

      const walletsToQuery = resolvedWallets
        .map((entry) => entry.wallet)
        .filter((wallet): wallet is BalanceWalletResolution => wallet != null);

      const results = await mapWithConcurrency(
        walletsToQuery,
        env.walletBalancesBatchConcurrency,
        async (wallet) => {
          try {
            const resolved = await resolveWalletBalancesForWalletWithInflight({
              walletAddress: wallet.walletAddress,
              walletType: wallet.walletType,
              tokens,
              chains,
            });
            return {
              walletAddress: wallet.walletAddress,
              walletType: wallet.walletType,
              balances: resolved.balances.map(quotedBalance),
              warnings: resolved.warnings,
            };
          } catch (error) {
            app.log.error(
              { error, walletAddress: wallet.walletAddress },
              "Wallet balance lookup failed in batch",
            );
            return {
              walletAddress: wallet.walletAddress,
              walletType: wallet.walletType,
              balances: [] as WalletBalanceItem[],
              warnings: [] as string[],
              error: "Balance lookup failed",
            };
          }
        },
      );

      const resultByWalletAddress = new Map(
        results.map((result) => [
          normalizeWalletLookupKey(result.walletAddress),
          result,
        ]),
      );

      const orderedResults = resolvedWallets.map((entry) => {
        if (!entry.wallet) {
          return {
            walletAddress: entry.requestedWalletAddress,
            walletType: null,
            balances: [] as WalletBalanceItem[],
            warnings: [] as string[],
            error: "Wallet is not linked to the authenticated user",
          };
        }

        return (
          resultByWalletAddress.get(
            normalizeWalletLookupKey(entry.wallet.walletAddress),
          ) ?? {
            walletAddress: entry.wallet.walletAddress,
            walletType: entry.wallet.walletType,
            balances: [] as WalletBalanceItem[],
            warnings: [] as string[],
            error: "Balance lookup failed",
          }
        );
      });

      reply.header("Content-Type", "application/json; charset=utf-8");
      return reply.send({
        ok: true,
        wallets: orderedResults,
      });
    },
  );

  /**
   * GET /wallets/venue-status
   * Returns venue readiness + on-chain status per wallet.
   */
  z.get(
    "/wallets/venue-status",
    {
      preHandler: createAuthMiddleware(),
      schema: { querystring: walletVenueStatusQuerySchema },
    },
    async (request, reply) => {
      const user = request.user;
      const sessionWallet = request.walletAddress;
      if (!user || !sessionWallet) {
        reply.code(401);
        return reply.send({ error: "Unauthorized" });
      }

      const query = request.query;
      const includeAll = Boolean(query.includeAllWallets);
      const refresh = Boolean(query.refresh);

      let walletList = [] as Awaited<
        ReturnType<typeof AuthService.getUserWallets>
      >;

      if (query.wallets && query.wallets.length > 0) {
        const resolved = await resolveVenueStatusLinkedWallets(
          user.id,
          query.wallets,
        );
        if (!resolved) {
          reply.code(403);
          return reply.send({
            error: "Wallet is not linked to the authenticated user",
          });
        }
        walletList = resolved;
      } else if (query.walletAddress) {
        const resolved = await resolveVenueStatusLinkedWallets(user.id, [
          query.walletAddress,
        ]);
        if (!resolved || resolved.length === 0) {
          reply.code(403);
          return reply.send({
            error: "Wallet is not linked to the authenticated user",
          });
        }
        walletList = resolved;
      } else if (includeAll) {
        walletList = await AuthService.getUserWallets(user.id);
      } else {
        const resolved = await resolveVenueStatusLinkedWallets(user.id, [
          sessionWallet,
        ]);
        if (resolved && resolved.length > 0) {
          walletList = resolved;
        }
      }

      const relayerEnabled = Boolean(
        env.polymarketBuilderApiKey &&
        env.polymarketBuilderApiSecret &&
        env.polymarketBuilderApiPassphrase,
      );

      type VenueCredentialInfo = Awaited<
        ReturnType<typeof AuthService.getVenueCredentialsInfo>
      >;
      const venueCredentialsByWallet = new Map<
        string,
        {
          polymarketCreds: VenueCredentialInfo | null;
          limitlessCreds: VenueCredentialInfo | null;
          error?: unknown;
        }
      >();
      const evmVenueWallets = walletList.filter((wallet) => {
        const walletType =
          wallet.walletType ||
          (isEvmWalletAddress(wallet.walletAddress) ? "ethereum" : "solana");
        return (
          walletType === "ethereum" || isEvmWalletAddress(wallet.walletAddress)
        );
      });

      await Promise.all(
        evmVenueWallets.map(async (wallet) => {
          const key = normalizeWalletLookupKey(wallet.walletAddress);
          try {
            const [polymarketCreds, limitlessCreds] = await Promise.all([
              AuthService.getVenueCredentialsInfo(
                user.id,
                "polymarket",
                wallet.walletAddress,
              ),
              AuthService.getVenueCredentialsInfo(
                user.id,
                "limitless",
                wallet.walletAddress,
              ),
            ]);
            venueCredentialsByWallet.set(key, {
              polymarketCreds,
              limitlessCreds,
            });
          } catch (error) {
            venueCredentialsByWallet.set(key, {
              polymarketCreds: null,
              limitlessCreds: null,
              error,
            });
          }
        }),
      );

      let collateralLocks = {
        polymarket: new Map<string, bigint>(),
        limitless: new Map<string, bigint>(),
      };
      try {
        collateralLocks = await fetchOpenOrderCollateralLocks(pool, {
          userId: user.id,
          polymarketWallets: evmVenueWallets.map((wallet) => {
            const creds = venueCredentialsByWallet.get(
              normalizeWalletLookupKey(wallet.walletAddress),
            );
            return (
              creds?.polymarketCreds?.funderAddress ?? wallet.walletAddress
            );
          }),
          limitlessWallets: evmVenueWallets.map(
            (wallet) => wallet.walletAddress,
          ),
        });
      } catch (error) {
        app.log.warn(
          { error, userId: user.id },
          "Open order collateral lock lookup failed",
        );
      }

      const results = await Promise.all(
        walletList.map(async (wallet) => {
          const walletAddress = wallet.walletAddress;
          const walletType =
            wallet.walletType ||
            (isEvmWalletAddress(walletAddress) ? "ethereum" : "solana");

          const response: Record<string, unknown> = {
            walletAddress,
            walletType,
            isPrimary: wallet.isPrimary,
          };

          if (walletType === "ethereum" || isEvmWalletAddress(walletAddress)) {
            try {
              const venueCredentials = venueCredentialsByWallet.get(
                normalizeWalletLookupKey(walletAddress),
              );
              if (venueCredentials?.error) {
                throw venueCredentials.error;
              }
              const polymarketCreds = venueCredentials?.polymarketCreds ?? null;
              const limitlessCreds = venueCredentials?.limitlessCreds ?? null;
              const funder = polymarketCreds?.funderAddress ?? walletAddress;
              const funderSource = polymarketCreds?.funderAddress
                ? "credentials"
                : "signer";
              const funderUpdatedAtValue =
                polymarketCreds?.funderUpdatedAt instanceof Date
                  ? polymarketCreds.funderUpdatedAt.toISOString()
                  : (polymarketCreds?.funderUpdatedAt ?? null);
              const limitlessUpdatedAtValue =
                limitlessCreds?.updatedAt instanceof Date
                  ? limitlessCreds.updatedAt.toISOString()
                  : (limitlessCreds?.updatedAt ?? null);
              const signerNormalized = walletAddress.toLowerCase();
              const funderNormalized = funder.toLowerCase();
              const signerMatchesFunder = signerNormalized === funderNormalized;
              const shouldFetchSignerUsdc =
                signerNormalized !== funderNormalized;

              const negRiskAdapterAddress =
                env.polymarketNegRiskAdapterAddress?.trim() || "";

              const cacheKey = getVenueStatusCacheKey({
                userId: user.id,
                walletAddress,
                walletType,
                funder,
                funderUpdatedAt: funderUpdatedAtValue,
                limitlessUpdatedAt: limitlessUpdatedAtValue,
                relayerEnabled,
              });

              const inflight = venueStatusInflight.get(cacheKey);
              if (inflight) {
                return await inflight;
              }

              if (!refresh) {
                const cached = readVenueStatusCache(cacheKey);
                if (cached) {
                  return cached;
                }
              }

              const computePromise = (async () => {
                const [polymarketStatus, limitlessStatus] =
                  await Promise.allSettled([
                    (async () => {
                      const signerCodePromise = fetchEvmCode({
                        rpcUrl: env.polygonRpcUrl,
                        timeoutMs: env.polygonRpcTimeoutMs,
                        address: walletAddress,
                      });
                      const funderCandidatePromise =
                        polymarketCreds?.funderAddress && !signerMatchesFunder
                          ? derivePolymarketFunders({
                              signer: walletAddress,
                              storedFunder: funder,
                              includeMagicProxy: true,
                              bypassCodeCache: false,
                            })
                              .then((result) => {
                                const normalizedFunder = funder.toLowerCase();
                                return (
                                  result.candidates.find(
                                    (candidate) =>
                                      candidate.funder.toLowerCase() ===
                                      normalizedFunder,
                                  ) ?? null
                                );
                              })
                              .catch((error) => {
                                app.log.warn(
                                  { error, walletAddress, funder },
                                  "Polymarket funder execution kind lookup failed",
                                );
                                return null;
                              })
                          : Promise.resolve<PolymarketFunderCandidate | null>(
                              null,
                            );
                      const funderCodePromise = signerMatchesFunder
                        ? signerCodePromise
                        : fetchEvmCode({
                            rpcUrl: env.polygonRpcUrl,
                            timeoutMs: env.polygonRpcTimeoutMs,
                            address: funder,
                          });

                      const [
                        signerCode,
                        funderCode,
                        snapshot,
                        funderNativeBalance,
                        signerNativeBalance,
                        funderCandidate,
                      ] = await Promise.all([
                        signerCodePromise,
                        funderCodePromise,
                        fetchPolymarketOnchainSnapshot({
                          rpcUrl: env.polygonRpcUrl,
                          timeoutMs: env.polygonRpcTimeoutMs,
                          signer: walletAddress,
                          funder,
                          includeSignerUsdc: shouldFetchSignerUsdc,
                          negRiskAdapterAddress,
                          feeCollectorAddress: null,
                        }),
                        fetchEvmBalance({
                          rpcUrl: env.polygonRpcUrl,
                          timeoutMs: env.polygonRpcTimeoutMs,
                          address: funder,
                        }),
                        shouldFetchSignerUsdc
                          ? fetchEvmBalance({
                              rpcUrl: env.polygonRpcUrl,
                              timeoutMs: env.polygonRpcTimeoutMs,
                              address: walletAddress,
                            })
                          : Promise.resolve<bigint | null>(null),
                        funderCandidatePromise,
                      ]);

                      const pusdBalance = snapshot.pusdBalance;
                      const usdceBalance = snapshot.usdceBalance;
                      const nativeUsdcBalance = snapshot.nativeUsdcBalance;
                      const signerPusdBalance = snapshot.signerPusdBalance;
                      const signerUsdceBalance = snapshot.signerUsdceBalance;
                      const signerNativeUsdcBalance =
                        snapshot.signerNativeUsdcBalance;
                      const allowanceExchange = snapshot.allowanceExchange;
                      const allowanceNegRisk = snapshot.allowanceNegRisk;
                      const okExchange = snapshot.okExchange;
                      const okNegRisk = snapshot.okNegRisk;
                      const okNegRiskAdapter = snapshot.okNegRiskAdapter;
                      const allowanceNegRiskAdapter =
                        snapshot.allowanceNegRiskAdapter;

                      const signerIsContract =
                        typeof signerCode === "string" && signerCode.length > 2;
                      const funderIsContract =
                        typeof funderCode === "string" && funderCode.length > 2;
                      const signerPusdBalanceResolved =
                        shouldFetchSignerUsdc && signerPusdBalance != null
                          ? signerPusdBalance
                          : pusdBalance;
                      const signerUsdceBalanceResolved =
                        shouldFetchSignerUsdc && signerUsdceBalance != null
                          ? signerUsdceBalance
                          : usdceBalance;
                      const signerNativeUsdcBalanceResolved =
                        shouldFetchSignerUsdc && signerNativeUsdcBalance != null
                          ? signerNativeUsdcBalance
                          : nativeUsdcBalance;

                      const reasons: string[] = [];
                      if (!polymarketCreds) reasons.push("missing_credentials");
                      if (funderIsContract && !relayerEnabled) {
                        reasons.push("relayer_disabled");
                      }
                      if (pusdBalance <= 0n) reasons.push("insufficient_usdc");
                      if (allowanceExchange <= 0n) {
                        reasons.push("allowance_exchange");
                      }
                      if (!okExchange) reasons.push("approval_exchange");

                      const negRiskReasons: string[] = [];
                      if (!polymarketCreds) {
                        negRiskReasons.push("missing_credentials");
                      }
                      if (funderIsContract && !relayerEnabled) {
                        negRiskReasons.push("relayer_disabled");
                      }
                      if (allowanceNegRisk <= 0n) {
                        negRiskReasons.push("allowance_neg_risk");
                      }
                      if (!okNegRisk) {
                        negRiskReasons.push("approval_neg_risk");
                      }
                      if (negRiskAdapterAddress && !okNegRiskAdapter) {
                        negRiskReasons.push("approval_neg_risk_adapter");
                      }
                      if (
                        negRiskAdapterAddress &&
                        (allowanceNegRiskAdapter ?? 0n) <= 0n
                      ) {
                        negRiskReasons.push("allowance_neg_risk_adapter");
                      }

                      const pusdStatus = {
                        tokenAddress: env.polymarketUsdcAddress,
                        decimals: 6,
                        balance: ethers.formatUnits(pusdBalance, 6),
                        balanceRaw: pusdBalance.toString(),
                        allowance: {
                          exchange: {
                            spender: env.polymarketExchangeAddress,
                            allowance: ethers.formatUnits(allowanceExchange, 6),
                            allowanceRaw: allowanceExchange.toString(),
                          },
                          negRiskExchange: {
                            spender: env.polymarketNegRiskExchangeAddress,
                            allowance: ethers.formatUnits(allowanceNegRisk, 6),
                            allowanceRaw: allowanceNegRisk.toString(),
                          },
                          ...(negRiskAdapterAddress
                            ? {
                                negRiskAdapter: {
                                  spender: negRiskAdapterAddress,
                                  allowance: ethers.formatUnits(
                                    allowanceNegRiskAdapter ?? 0n,
                                    6,
                                  ),
                                  allowanceRaw: (
                                    allowanceNegRiskAdapter ?? 0n
                                  ).toString(),
                                },
                              }
                            : {}),
                        },
                      };
                      const pusdStatusWithLocks = addLockedCollateralFields(
                        pusdStatus,
                        collateralLocks.polymarket.get(funderNormalized) ?? 0n,
                      );

                      const signerPusdStatus = {
                        tokenAddress: env.polymarketUsdcAddress,
                        decimals: 6,
                        balance: ethers.formatUnits(
                          signerPusdBalanceResolved ?? 0n,
                          6,
                        ),
                        balanceRaw: (
                          signerPusdBalanceResolved ?? 0n
                        ).toString(),
                      };

                      return {
                        supported: true,
                        ready: reasons.length === 0,
                        readyNegRisk: negRiskReasons.length === 0,
                        reasons,
                        negRiskReasons,
                        hasCredentials: Boolean(polymarketCreds),
                        signerIsContract,
                        funder,
                        funderSource,
                        funderSignatureType:
                          funderCandidate?.signatureType ?? null,
                        funderContractKind:
                          funderCandidate?.contractKind ?? null,
                        funderExecutionKind:
                          resolvePolymarketFunderExecutionKind(funderCandidate),
                        funderIsContract,
                        relayerEnabled,
                        pusd: pusdStatusWithLocks,
                        usdc: pusdStatusWithLocks,
                        usdce: {
                          tokenAddress: env.polymarketUsdceAddress,
                          decimals: 6,
                          balance: ethers.formatUnits(usdceBalance, 6),
                          balanceRaw: usdceBalance.toString(),
                        },
                        nativeUsdc: {
                          tokenAddress: POLYGON_NATIVE_USDC_ADDRESS,
                          decimals: 6,
                          balance: ethers.formatUnits(nativeUsdcBalance, 6),
                          balanceRaw: nativeUsdcBalance.toString(),
                        },
                        native: {
                          symbol: "POL",
                          decimals: 18,
                          balance: ethers.formatUnits(funderNativeBalance, 18),
                          balanceRaw: funderNativeBalance.toString(),
                        },
                        ...(funderIsContract
                          ? {
                              signerPusd: signerPusdStatus,
                              signerUsdc: signerPusdStatus,
                              signerUsdce: {
                                tokenAddress: env.polymarketUsdceAddress,
                                decimals: 6,
                                balance: ethers.formatUnits(
                                  signerUsdceBalanceResolved ?? 0n,
                                  6,
                                ),
                                balanceRaw: (
                                  signerUsdceBalanceResolved ?? 0n
                                ).toString(),
                              },
                              signerNativeUsdc: {
                                tokenAddress: POLYGON_NATIVE_USDC_ADDRESS,
                                decimals: 6,
                                balance: ethers.formatUnits(
                                  signerNativeUsdcBalanceResolved ?? 0n,
                                  6,
                                ),
                                balanceRaw: (
                                  signerNativeUsdcBalanceResolved ?? 0n
                                ).toString(),
                              },
                              signerNative: {
                                symbol: "POL",
                                decimals: 18,
                                balance: ethers.formatUnits(
                                  signerNativeBalance ?? 0n,
                                  18,
                                ),
                                balanceRaw: (
                                  signerNativeBalance ?? 0n
                                ).toString(),
                              },
                            }
                          : {}),
                        conditionalTokens: {
                          contractAddress:
                            env.polymarketConditionalTokensAddress,
                          isApprovedForAll: {
                            exchange: okExchange,
                            negRiskExchange: okNegRisk,
                            ...(negRiskAdapterAddress
                              ? { negRiskAdapter: okNegRiskAdapter }
                              : {}),
                          },
                        },
                      };
                    })(),
                    (async () => {
                      const snapshot = await fetchLimitlessOnchainSnapshot({
                        rpcUrl: env.baseRpcUrl,
                        timeoutMs: env.baseRpcTimeoutMs,
                        owner: walletAddress,
                      });
                      const limitlessUsdcStatus = addLockedCollateralFields(
                        {
                          tokenAddress: env.limitlessUsdcAddress,
                          decimals: 6,
                          balance: ethers.formatUnits(snapshot.usdcBalance, 6),
                          balanceRaw: snapshot.usdcBalance.toString(),
                        },
                        collateralLocks.limitless.get(signerNormalized) ?? 0n,
                      );
                      if (!isLimitlessPartnerHmacConfigured()) {
                        return {
                          supported: false,
                          ready: false,
                          reasons: ["service_unavailable"],
                          hasCredentials: false,
                          error: "Limitless is temporarily unavailable.",
                          chainId: 8453,
                          usdc: limitlessUsdcStatus,
                        };
                      }

                      const authContext = limitlessCreds
                        ? await resolveLimitlessAuthContext(
                            user.id,
                            walletAddress,
                          )
                        : null;
                      const reasons: string[] = [];
                      let hasCredentials = false;
                      if (!limitlessCreds || !authContext) {
                        reasons.push("missing_credentials");
                      } else {
                        const verification = await verifyLimitlessAuthContext({
                          authContext,
                          walletAddress,
                        });
                        const authUnavailable =
                          isLimitlessAuthUnavailable(verification);
                        // Keep existing credentials during an outage, but never
                        // advertise readiness without a verified connection.
                        hasCredentials = verification.ok || authUnavailable;
                        if (!verification.ok) {
                          reasons.push(
                            authUnavailable
                              ? "service_unavailable"
                              : "invalid_credentials",
                          );
                        }
                      }
                      if (snapshot.usdcBalance <= 0n) {
                        reasons.push("insufficient_usdc");
                      }

                      return {
                        supported: true,
                        ready: reasons.length === 0,
                        reasons,
                        hasCredentials,
                        chainId: 8453,
                        usdc: limitlessUsdcStatus,
                      };
                    })(),
                  ]);

                if (polymarketStatus.status === "fulfilled") {
                  response.polymarket = polymarketStatus.value;
                } else {
                  app.log.warn(
                    { err: polymarketStatus.reason, walletAddress },
                    "Polymarket venue status lookup failed",
                  );
                  response.polymarket = {
                    supported: true,
                    ready: false,
                    error: "Polymarket status lookup failed",
                  };
                }

                if (limitlessStatus.status === "fulfilled") {
                  response.limitless = limitlessStatus.value;
                } else {
                  app.log.warn(
                    { error: limitlessStatus.reason, walletAddress },
                    "Limitless venue status lookup failed",
                  );
                  response.limitless = {
                    supported: true,
                    ready: false,
                    error: "Limitless status lookup failed",
                  };
                }

                response.kalshi = {
                  supported: false,
                  ready: false,
                  reasons: ["wallet_type_mismatch"],
                };

                return response as WalletVenueStatus;
              })();

              venueStatusInflight.set(cacheKey, computePromise);

              try {
                const computed = await computePromise;
                writeVenueStatusCache(cacheKey, computed);
                return computed;
              } finally {
                if (venueStatusInflight.get(cacheKey) === computePromise) {
                  venueStatusInflight.delete(cacheKey);
                }
              }
            } catch (error) {
              app.log.warn(
                { error, walletAddress },
                "EVM venue status lookup failed",
              );
              response.polymarket = {
                supported: true,
                ready: false,
                error: "Polymarket status lookup failed",
              };
              response.limitless = {
                supported: true,
                ready: false,
                error: "Limitless status lookup failed",
              };
              response.kalshi = {
                supported: false,
                ready: false,
                reasons: ["wallet_type_mismatch"],
              };
            }

            return response;
          }

          if (walletType === "solana") {
            try {
              const creds = await AuthService.getVenueCredentialsInfo(
                user.id,
                "kalshi",
                walletAddress,
              );
              const [solBalance, usdcBalance] = await Promise.all([
                fetchSolanaBalanceLamports({
                  rpcUrls: env.solanaRpcUrls,
                  owner: walletAddress,
                  timeoutMs: env.solanaRpcTimeoutMs,
                }),
                fetchSolanaTokenBalanceByOwnerAndMint({
                  rpcUrls: env.solanaRpcUrls,
                  owner: walletAddress,
                  mint: env.solanaUsdcMint,
                  timeoutMs: env.solanaRpcTimeoutMs,
                }),
              ]);

              const usdcAmount = usdcBalance?.amount ?? 0n;
              const usdcDecimals = usdcBalance?.decimals ?? 6;
              const reasons: string[] = [];
              if (solBalance < KALSHI_LOW_SOL_BUFFER_LAMPORTS) {
                reasons.push("low_sol_balance");
              }
              if (usdcAmount <= 0n) reasons.push("insufficient_usdc");

              const proofBypass = user.kalshiProofBypass ? "user" : "none";
              let proofVerified = false;
              let proofRequiredForBuy = false;
              let proofReason:
                | "required"
                | "unavailable"
                | "disabled"
                | "bypassed"
                | undefined;

              if (!env.kalshiProofEnabled) {
                proofReason = "disabled";
              } else if (proofBypass !== "none") {
                proofReason = "bypassed";
              } else {
                const proofCheck = await verifyProofAddress({
                  address: walletAddress,
                  forceRefresh: refresh,
                });
                if (proofCheck.ok) {
                  proofVerified = proofCheck.verified;
                  if (!proofCheck.verified) {
                    proofRequiredForBuy = true;
                    proofReason = "required";
                  }
                } else {
                  proofRequiredForBuy = true;
                  proofReason = "unavailable";
                }
              }

              response.kalshi = {
                supported: true,
                ready: reasons.length === 0,
                reasons,
                hasCredentials: Boolean(creds),
                proofVerified,
                proofRequiredForBuy,
                proofBypass,
                ...(proofReason ? { proofReason } : {}),
                sol: {
                  balance: formatUiAmount(solBalance, 9),
                  balanceRaw: solBalance.toString(),
                  decimals: 9,
                  symbol: "SOL",
                },
                usdc: {
                  mint: env.solanaUsdcMint,
                  balance: formatUiAmount(usdcAmount, usdcDecimals),
                  balanceRaw: usdcAmount.toString(),
                  decimals: usdcDecimals,
                  symbol: "USDC",
                },
              };
            } catch (error) {
              app.log.warn(
                { error, walletAddress },
                "Kalshi venue status lookup failed",
              );
              response.kalshi = {
                supported: true,
                ready: false,
                error: "Kalshi status lookup failed",
              };
            }

            response.polymarket = {
              supported: false,
              ready: false,
              reasons: ["wallet_type_mismatch"],
            };
            response.limitless = {
              supported: false,
              ready: false,
              reasons: ["wallet_type_mismatch"],
            };

            return response;
          }

          response.polymarket = {
            supported: false,
            ready: false,
            reasons: ["wallet_type_mismatch"],
          };
          response.limitless = {
            supported: false,
            ready: false,
            reasons: ["wallet_type_mismatch"],
          };
          response.kalshi = {
            supported: false,
            ready: false,
            reasons: ["wallet_type_mismatch"],
          };

          return response;
        }),
      );

      reply.header("Content-Type", "application/json; charset=utf-8");
      return reply.send({ ok: true, wallets: results });
    },
  );
};
