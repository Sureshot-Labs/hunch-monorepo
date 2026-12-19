import type { Pool } from "@hunch/infra";
import { formatUnits, parseUnits } from "ethers";
import { buildAccountValueReadModel } from "../../account-value/runtime-service.js";
import { RELAY_ROUTE_SPECS } from "../../funding-providers/relay/mappings.js";
import { USDC, ensure } from "../../world/trade-contract.js";
import type { Scope } from "../../world/trade-store.js";
import { FundingPlanningRuntime } from "./runtime-service.js";
import {
  quoteWorldSources,
  verifiedQuotes,
  type WorldProbe,
} from "./world-capacity.js";

// One authoritative inventory per preview. Never create an executable quote or
// a durable liquidity projection for a probe. Every step is requoted on review.
export async function planWorldSources(
  db: Pool,
  s: Scope,
  connectedExternalWalletRefs: string[],
  missing?: bigint,
  maximum?: bigint,
) {
  const account = await buildAccountValueReadModel({
    pool: db,
    userId: s.userId,
  });
  if (account.policy.creationMode !== "on" || !account.runtimePolicy) return [];
  const controller = account.ownership?.wallets.find(
    (w) =>
      w.networkId === "solana:mainnet" &&
      w.address === s.wallet &&
      w.controllerWalletRef,
  );
  ensure(controller?.controllerWalletRef, "world_destination_unavailable");
  const controllerWalletRef = controller.controllerWalletRef;
  const candidates = account.cashAvailability.components
    .filter((c) => {
      const a = c.amount.asset;
      return (
        c.freshness === "fresh" &&
        BigInt(c.availableRaw) > 0n &&
        account.assetPreferences[c.componentId]?.preference !==
          "never_suggest" &&
        Object.values(RELAY_ROUTE_SPECS).some(
          (route) =>
            route.destination.assetId === USDC &&
            route.source.networkId === a.networkId &&
            route.source.assetId.toLowerCase() === a.assetId.toLowerCase() &&
            route.source.decimals === a.decimals &&
            route.sourceVm === "evm",
        )
      );
    })
    .sort((a, b) =>
      BigInt(a.availableRaw) > BigInt(b.availableRaw)
        ? -1
        : BigInt(a.availableRaw) < BigInt(b.availableRaw)
          ? 1
          : a.componentId.localeCompare(b.componentId),
    );
  if (!candidates.length) return [];
  const runtime = new FundingPlanningRuntime(db);
  const options = await runtime.destinations(s.userId, {
    purpose: "fund",
    controllerWalletRef,
  });
  const targets = options.filter(
    (o) =>
      o.selectable &&
      o.venueId === "world" &&
      o.requiredAsset.assetId === USDC &&
      o.requiredAsset.networkId === "solana:mainnet" &&
      o.requiredAsset.decimals === 6,
  );
  const target = targets[0];
  ensure(
    targets.length === 1 && target && target.venueBindingOptionId,
    "world_destination_unavailable",
  );

  const minimumDestination = parseUnits(
    account.runtimePolicy.placement.minimumDestinationUsd,
    6,
  );
  async function quote(
    c: (typeof candidates)[number],
    amount: bigint,
  ): Promise<WorldProbe | null> {
    const source = account.projection.components.find(
      (v) => v.componentId === c.componentId,
    );
    if (!source || amount <= 0n || amount > BigInt(c.availableRaw)) return null;
    const { projection } = await runtime.previewLiquidity(
      s.userId,
      {
        purpose: "convert_asset",
        serverSourceComponentId: c.componentId,
        connectedExternalWalletRefs,
        marketContextId: null,
        controllerWalletRef,
        confirmedSourceAmount: {
          asset: c.amount.asset,
          raw: amount.toString(),
        },
        requestedDestinationAmount: { asset: target.requiredAsset, raw: "1" },
        destinationOptionId: target.destinationOptionId,
        venueBindingOptionId: target.venueBindingOptionId,
        withdrawalRecipientId: null,
        maxFeeUsd: null,
        maxSlippageBps: null,
        deadline: null,
      },
      account,
    );
    if (
      projection.freshness !== "fresh" ||
      !(Date.parse(projection.expiresAt) > Date.now())
    )
      return null;
    const matches = projection.sourceOptions.filter((o) => {
      if (
        o.amountMode !== "exact_input" ||
        !o.expectedDestination ||
        o.source.kind !== "owned_location"
      )
        return false;
      const location = o.source.location;
      return (
        location.locationId === source.location.locationId ||
        location.details.balanceLocationId === source.location.locationId
      );
    });
    const candidate = matches.length === 1 ? matches[0] : undefined;
    if (!candidate) return null;
    const minimum = candidate.minimumDestination;
    if (
      !candidate.selectable &&
      (!minimum ||
        missing === undefined ||
        !candidate.reasonCodes.includes("minimum_output_not_met") ||
        candidate.reasonCodes.some(
          (code) =>
            code !== "minimum_output_not_met" &&
            code !== "funding_cost_warning",
        ) ||
        BigInt(minimum.raw) >= minimumDestination)
    )
      return null;
    if (
      !minimum ||
      minimum.asset.assetId !== USDC ||
      minimum.asset.networkId !== "solana:mainnet" ||
      minimum.asset.decimals !== 6 ||
      BigInt(minimum.raw) <= 0n
    )
      return null;
    return {
      ...(!candidate.selectable ? { belowFloor: true as const } : {}),
      componentId: c.componentId,
      amountUi: formatUnits(amount, 6).replace(/\.0$/, ""),
      minimum: BigInt(minimum.raw),
    };
  }
  return missing === undefined
    ? verifiedQuotes(candidates, (c) => quote(c, BigInt(c.availableRaw)))
    : quoteWorldSources(
        maximum !== undefined &&
          maximum >= minimumDestination &&
          missing < minimumDestination
          ? minimumDestination
          : missing,
        candidates,
        quote,
        minimumDestination,
      );
}
