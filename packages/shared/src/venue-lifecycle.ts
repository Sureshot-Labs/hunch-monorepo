import { z } from "zod";

export const TRADE_ADAPTER_VENUES = [
  "polymarket",
  "kalshi",
  "limitless",
] as const;

export const CATALOG_ONLY_VENUES = ["world"] as const;
export const HUNCH_VENUES = [
  "polymarket",
  "limitless",
  "kalshi",
  "hyperliquid",
  ...CATALOG_ONLY_VENUES,
] as const;

export type HunchVenue = (typeof HUNCH_VENUES)[number];
export type VenueLifecycleMode =
  | "active"
  | "exit-only"
  | "unreleased"
  | "read-only";
export type VenueIndexerMode = "full" | "maintenance" | "off";

export type VenueLifecycleCapability =
  | "accountRead"
  | "automation"
  | "cancel"
  | "discovery"
  | "increaseExposure"
  | "reconciliation"
  | "redeem"
  | "reduceExposure"
  | "signalDelivery"
  | "signalSource";

export type VenueLifecycleCapabilities = Record<
  VenueLifecycleCapability,
  boolean
>;

export type VenueLifecyclePolicyEntry = {
  lifecycle: VenueLifecycleMode;
  indexerMode: VenueIndexerMode;
};

export type VenueLifecyclePolicy = {
  version: 1;
  venues: Record<HunchVenue, VenueLifecyclePolicyEntry> & {
    world: VenueLifecyclePolicyEntry & { buyAccess?: "all" | string[] };
  };
};

const venueLifecycleModeSchema = z.enum(["active", "exit-only", "unreleased"]);
const venueIndexerModeSchema = z.enum(["full", "maintenance", "off"]);
const venueLifecycleEntrySchema = z
  .object({
    lifecycle: venueLifecycleModeSchema,
    indexerMode: venueIndexerModeSchema,
  })
  .strict();

export const venueLifecyclePolicySchema = z
  .object({
    version: z.literal(1),
    venues: z
      .object({
        polymarket: venueLifecycleEntrySchema,
        limitless: venueLifecycleEntrySchema,
        kalshi: venueLifecycleEntrySchema,
        hyperliquid: venueLifecycleEntrySchema,
        // Existing policy payloads predate the World indexer.
        world: venueLifecycleEntrySchema
          .extend({
            buyAccess: z
              .union([z.literal("all"), z.array(z.string().uuid()).max(500)])
              .optional(),
            lifecycle: z.enum([
              "unreleased",
              "read-only",
              "active",
              "exit-only",
            ]),
          })
          .default({ lifecycle: "unreleased", indexerMode: "off" }),
      })
      .strict(),
  })
  .strict();

export const DEFAULT_VENUE_LIFECYCLE_POLICY: VenueLifecyclePolicy = {
  version: 1,
  venues: {
    polymarket: { lifecycle: "active", indexerMode: "full" },
    limitless: { lifecycle: "active", indexerMode: "full" },
    kalshi: { lifecycle: "exit-only", indexerMode: "off" },
    hyperliquid: { lifecycle: "unreleased", indexerMode: "off" },
    world: { lifecycle: "unreleased", indexerMode: "off" },
  },
};

const CAPABILITIES_BY_LIFECYCLE: Record<
  VenueLifecycleMode,
  VenueLifecycleCapabilities
> = {
  active: {
    accountRead: true,
    automation: true,
    cancel: true,
    discovery: true,
    increaseExposure: true,
    reconciliation: true,
    redeem: true,
    reduceExposure: true,
    signalDelivery: true,
    signalSource: true,
  },
  "exit-only": {
    accountRead: true,
    automation: false,
    cancel: true,
    discovery: false,
    increaseExposure: false,
    reconciliation: true,
    redeem: true,
    reduceExposure: true,
    signalDelivery: false,
    signalSource: false,
  },
  "read-only": {
    accountRead: false,
    automation: false,
    cancel: false,
    discovery: true,
    increaseExposure: false,
    reconciliation: false,
    redeem: false,
    reduceExposure: false,
    signalDelivery: false,
    signalSource: false,
  },
  unreleased: {
    accountRead: false,
    automation: false,
    cancel: false,
    discovery: false,
    increaseExposure: false,
    reconciliation: false,
    redeem: false,
    reduceExposure: false,
    signalDelivery: false,
    signalSource: false,
  },
};

export function normalizeHunchVenue(value: unknown): HunchVenue | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === "dflow") return "kalshi";
  return HUNCH_VENUES.includes(normalized as HunchVenue)
    ? (normalized as HunchVenue)
    : null;
}

// Old strict V1 readers reject unknown keys. Saving an unrelated venue edit
// (or switching World fully off before rollback) must stay readable by them.
export function venueLifecycleSnapshot(policy: VenueLifecyclePolicy) {
  const { world, ...venues } = policy.venues;
  return world.buyAccess === undefined &&
    world.lifecycle === "unreleased" &&
    world.indexerMode === "off"
    ? { version: policy.version, venues }
    : policy;
}

export function parseVenueLifecyclePolicy(
  payload: unknown,
): VenueLifecyclePolicy | null {
  const parsed = venueLifecyclePolicySchema.safeParse(payload);
  return parsed.success ? parsed.data : null;
}

export function getVenueLifecycleCapabilities(
  policy: VenueLifecyclePolicy,
  venue: unknown,
): VenueLifecycleCapabilities | null {
  const normalized = normalizeHunchVenue(venue);
  if (!normalized) return null;
  const { lifecycle, indexerMode } = policy.venues[normalized];
  if (lifecycle === "read-only" && indexerMode !== "full")
    return CAPABILITIES_BY_LIFECYCLE.unreleased;
  if (
    normalized === "world" &&
    (lifecycle === "active" || lifecycle === "exit-only")
  ) {
    // Wallet trading only. Never route World to bots, signal execution or legacy DFlow.
    const buying = lifecycle === "active" && indexerMode === "full";
    return {
      ...CAPABILITIES_BY_LIFECYCLE["exit-only"],
      cancel: false,
      discovery: buying,
      increaseExposure: buying,
    };
  }
  return CAPABILITIES_BY_LIFECYCLE[lifecycle];
}

// Catalog is a client opt-in feed, not a trading permission. World keeps
// its dedicated feed even when trading is active for some or all accounts.
export function isCatalogVenue(venue: HunchVenue) {
  return CATALOG_ONLY_VENUES.some((catalog) => catalog === venue);
}

export function categoryVenueScope(policy: VenueLifecyclePolicy) {
  const visible = getVenuesWithLifecycleCapability(policy, "discovery");
  return {
    catalogs: visible.filter(isCatalogVenue),
    venues: visible.filter((venue) => !isCatalogVenue(venue)),
  };
}

export function publicVenueLifecycle(
  policy: VenueLifecyclePolicy,
  venue: HunchVenue,
) {
  const { lifecycle, indexerMode } = policy.venues[venue];
  // Public clients cannot establish membership. Keep the existing catalog contract.
  if (
    venue === "world" &&
    policy.venues.world.buyAccess !== "all" &&
    lifecycle === "active" &&
    indexerMode === "full"
  ) {
    return {
      lifecycle: "read-only" as const,
      indexerMode,
      capabilities: CAPABILITIES_BY_LIFECYCLE["read-only"],
    };
  }
  return {
    lifecycle,
    indexerMode,
    capabilities: getVenueLifecycleCapabilities(policy, venue),
  };
}

export function worldBuyAllowed(
  policy: VenueLifecyclePolicy,
  userId: string,
): boolean {
  const access = policy.venues.world.buyAccess;
  return (
    !!userId &&
    venueHasLifecycleCapability(policy, "world", "increaseExposure") &&
    (access === "all" ||
      (Array.isArray(access) &&
        access.some((id) => id.toLowerCase() === userId.toLowerCase())))
  );
}

export function venueHasLifecycleCapability(
  policy: VenueLifecyclePolicy,
  venue: unknown,
  capability: VenueLifecycleCapability,
): boolean {
  return getVenueLifecycleCapabilities(policy, venue)?.[capability] === true;
}

export function venueHasIndexerMode(
  policy: VenueLifecyclePolicy,
  venue: unknown,
  mode: VenueIndexerMode,
): boolean {
  const normalized = normalizeHunchVenue(venue);
  return normalized != null && policy.venues[normalized].indexerMode === mode;
}

export function filterVenuesByIndexerMode(
  policy: VenueLifecyclePolicy,
  venues: readonly unknown[],
  mode: VenueIndexerMode,
): HunchVenue[] {
  const seen = new Set<HunchVenue>();
  const filtered: HunchVenue[] = [];
  for (const value of venues) {
    const venue = normalizeHunchVenue(value);
    if (
      !venue ||
      seen.has(venue) ||
      !venueHasIndexerMode(policy, venue, mode)
    ) {
      continue;
    }
    seen.add(venue);
    filtered.push(venue);
  }
  return filtered;
}

export function filterVenuesByLifecycleCapability(
  policy: VenueLifecyclePolicy,
  venues: readonly unknown[],
  capability: VenueLifecycleCapability,
): HunchVenue[] {
  const seen = new Set<HunchVenue>();
  const filtered: HunchVenue[] = [];
  for (const value of venues) {
    const venue = normalizeHunchVenue(value);
    if (
      !venue ||
      seen.has(venue) ||
      !venueHasLifecycleCapability(policy, venue, capability)
    ) {
      continue;
    }
    seen.add(venue);
    filtered.push(venue);
  }
  return filtered;
}

export function getVenuesWithLifecycleCapability(
  policy: VenueLifecyclePolicy,
  capability: VenueLifecycleCapability,
): HunchVenue[] {
  return filterVenuesByLifecycleCapability(policy, HUNCH_VENUES, capability);
}

export function buildVenueLifecyclePolicyRevision(
  effectiveAt: Date | string | null | undefined,
): string {
  if (!effectiveAt) return "defaults-v1";
  const date =
    effectiveAt instanceof Date ? effectiveAt : new Date(effectiveAt);
  return Number.isNaN(date.getTime())
    ? "defaults-v1"
    : `db-${date.toISOString()}`;
}
