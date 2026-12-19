import {
  filterVenuesByIndexerMode,
  venueHasIndexerMode,
  filterVenuesByLifecycleCapability,
  getVenuesWithLifecycleCapability,
  isCatalogVenue,
  venueHasLifecycleCapability,
  worldBuyAllowed,
  type HunchVenue,
  type VenueLifecycleCapability,
} from "@hunch/shared";

import type { DbQuery } from "../db.js";
import {
  resolveIntelPolicy,
  resolveVenueLifecyclePolicy,
} from "./runtime-policies.js";

export async function canBuyWorld(db: DbQuery, userId: string) {
  const policy = await resolveIntelPolicy(db, "venue_lifecycle");
  return !policy.invalidOverride && worldBuyAllowed(policy.effective, userId);
}

export const LIVE_INTEL_VENUES = [
  "polymarket",
  "limitless",
  "kalshi",
] as const satisfies readonly HunchVenue[];

export type LiveIntelVenue = (typeof LIVE_INTEL_VENUES)[number];

export type LiveIntelVenueScope = {
  invalidOverride: boolean;
  revision: string;
  source: "db" | "default";
  venues: LiveIntelVenue[];
};

// Public on-demand holders and the background trader index have separate
// data sources. Do not send World mints to the legacy refresh adapters.
export async function worldHolderScope(db: DbQuery) {
  const cfg = await resolveVenueLifecyclePolicy(db);
  return {
    revision: cfg.revision,
    enabled:
      !cfg.invalidOverride &&
      venueHasIndexerMode(cfg.effective, "world", "full") &&
      venueHasLifecycleCapability(cfg.effective, "world", "discovery"),
  };
}

export async function resolveLiveIntelVenueScope(
  db: DbQuery,
): Promise<LiveIntelVenueScope> {
  const resolved = await resolveVenueLifecyclePolicy(db);
  return {
    invalidOverride: resolved.invalidOverride,
    revision: resolved.revision,
    source: resolved.source,
    venues: filterVenuesByIndexerMode(
      resolved.effective,
      LIVE_INTEL_VENUES,
      "full",
    ) as LiveIntelVenue[],
  };
}

export async function filterVenuesForLifecycleCapability(
  db: DbQuery,
  venues: readonly unknown[] | null | undefined,
  capability: VenueLifecycleCapability,
  options?: { includeCatalog?: boolean },
): Promise<{ revision: string; venues: HunchVenue[] }> {
  const resolved = await resolveVenueLifecyclePolicy(db);
  const requested =
    venues == null
      ? getVenuesWithLifecycleCapability(resolved.effective, capability)
      : filterVenuesByLifecycleCapability(
          resolved.effective,
          venues,
          capability,
        );
  // Only an explicitly scoped browse request may mix catalog results.
  return {
    revision: resolved.revision,
    venues: requested.filter(
      (venue) =>
        (capability === "discovery"
          ? !isCatalogVenue(venue)
          : resolved.effective.venues[venue].lifecycle !== "read-only") ||
        venues?.length === 1 ||
        (capability === "discovery" &&
          !!venues &&
          options?.includeCatalog === true),
    ),
  };
}

export async function venueLifecycleAllows(
  db: DbQuery,
  venue: unknown,
  capability: VenueLifecycleCapability,
): Promise<boolean> {
  const resolved = await resolveVenueLifecyclePolicy(db);
  return venueHasLifecycleCapability(resolved.effective, venue, capability);
}

export type VenueLifecycleTradingAction = "BUY" | "CANCEL" | "REDEEM" | "SELL";

export function resolveCollateralPairTradingAction(input: {
  collateralAsset: string;
  inputAsset: string | null | undefined;
  outputAsset: string | null | undefined;
}): "BUY" | "SELL" | null {
  const inputAsset = input.inputAsset?.trim();
  const outputAsset = input.outputAsset?.trim();
  if (!inputAsset || !outputAsset || inputAsset === outputAsset) return null;
  if (inputAsset === input.collateralAsset) return "BUY";
  if (outputAsset === input.collateralAsset) return "SELL";
  return null;
}

export function lifecycleCapabilityForTradingAction(
  action: VenueLifecycleTradingAction,
): VenueLifecycleCapability {
  switch (action) {
    case "BUY":
      return "increaseExposure";
    case "SELL":
      return "reduceExposure";
    case "REDEEM":
      return "redeem";
    case "CANCEL":
      return "cancel";
  }
}

export async function venueLifecycleAllowsTradingAction(
  db: DbQuery,
  venue: unknown,
  action: VenueLifecycleTradingAction,
  options: { automation?: boolean } = {},
): Promise<boolean> {
  const resolved = await resolveVenueLifecyclePolicy(db);
  return (
    venueHasLifecycleCapability(
      resolved.effective,
      venue,
      lifecycleCapabilityForTradingAction(action),
    ) &&
    (!options.automation ||
      venueHasLifecycleCapability(resolved.effective, venue, "automation"))
  );
}
