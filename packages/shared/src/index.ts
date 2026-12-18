import pino from "pino";

// Decisions accepts family IDs but reports the exact deployed revision.
export const JEV_FAMILY = "typesafe/jev-1.16";
export const JEV_REVISION = "typesafe/jev-1.16-20261216";

export { chunkArray } from "./array.js";
export { catalogTokenVenue } from "./catalog-token.js";
export { sleep } from "./async.js";
export * from "./polymarket-protocol.js";
export {
  isAbortError,
  isRetryableHttpStatus,
  isRpcRateLimit,
  parseRetryAfterMs,
} from "./errors.js";
export {
  buildMarketPriceState,
  clampProbability,
  getMarketPriceSideState,
  normalizePriceValue,
} from "./price-state.js";
export type {
  MarketPriceBlocker,
  MarketPriceSide,
  MarketPriceState,
  MarketPriceStateInput,
  MarketSidePriceState,
  PriceTopInput,
} from "./price-state.js";
export {
  buildCanonicalMarketTop,
  buildObservedCanonicalMarketTop,
  DEFAULT_CANONICAL_MARKET_TOP_MAX_AGE_MS,
} from "./canonical-market-top.js";
export type {
  CanonicalMarketSide,
  CanonicalMarketTop,
  CanonicalMarketTopBlocker,
  CanonicalMarketTopInput,
  CanonicalSideTopInput,
} from "./canonical-market-top.js";
export {
  buildVenueLifecyclePolicyRevision,
  DEFAULT_VENUE_LIFECYCLE_POLICY,
  filterVenuesByIndexerMode,
  filterVenuesByLifecycleCapability,
  getVenueLifecycleCapabilities,
  getVenuesWithLifecycleCapability,
  HUNCH_VENUES,
  CATALOG_ONLY_VENUES,
  categoryVenueScope,
  isCatalogVenue,
  TRADE_ADAPTER_VENUES,
  normalizeHunchVenue,
  parseVenueLifecyclePolicy,
  venueHasIndexerMode,
  venueHasLifecycleCapability,
  worldBuyAllowed,
  publicVenueLifecycle,
  venueLifecyclePolicySchema,
  venueLifecycleSnapshot,
} from "./venue-lifecycle.js";
export type {
  HunchVenue,
  VenueIndexerMode,
  VenueLifecycleCapabilities,
  VenueLifecycleCapability,
  VenueLifecycleMode,
  VenueLifecyclePolicy,
  VenueLifecyclePolicyEntry,
} from "./venue-lifecycle.js";

export type EventEnvelope<T> = {
  type: string;
  ts: number;
  key?: string;
  source: "polymarket" | "system";
  payload: T;
};

type LogLevel = "fatal" | "error" | "warn" | "info" | "debug" | "trace";
export const logger = pino({
  level: (process.env.LOG_LEVEL as LogLevel) ?? "info",
  timestamp: pino.stdTimeFunctions.isoTime,
});

export * from "./moon-depth.js";
export * from "./market-matching-policy.js";
export * from "./polymarket-gamma.js";
