import type { Pool } from "@hunch/infra";
import { multiplyRawByUnitPrice } from "../../account-value/decimal.js";
import type { AccountValueReadModel } from "../../account-value/runtime-service.js";
import { findMaxPolymarketMarketBuyUsdForFunds } from "../../services/polymarket-trading-service.js";
import type {
  FundingDiscoveryRequest,
  IntentLiquidityProjection,
} from "../domain/types.js";
import { sameAsset } from "../domain/asset-identity.js";
import type { FundingRuntimePolicy } from "../policies/funding-policy.js";
import type { FundingPlanningSnapshot } from "./planning-types.js";
import { maximumInternalFundingCapacityRaw } from "./composite-source-options.js";
import { unavailableSessionSourceLocationIds } from "./session-source-account.js";
import {
  effectiveFundingEconomicsLimits,
  minimumDestinationUsdForFundingRequest,
} from "./source-options.js";
import { checkLimitlessBuyBudget } from "./limitless-buy-budget.js";

/** Advisory only. A reduced routed Limitless BUY needs its own ordinary, read-only route preview.
 * Undefined means no applicable smaller Buy; null means the check was unavailable.
 */
export async function suggestSmallerMarketBuy(
  pool: Pool,
  snapshot: FundingPlanningSnapshot,
  account: AccountValueReadModel,
  policy: FundingRuntimePolicy,
  findMax = findMaxPolymarketMarketBuyUsdForFunds,
  checkExactInput = checkLimitlessBuyBudget,
  previewExact?: (
    request: FundingDiscoveryRequest,
  ) => Promise<IntentLiquidityProjection>,
): Promise<IntentLiquidityProjection["suggestedMarketBuy"] | null> {
  const { request, projection, destination } = snapshot;
  const original = request.marketBuyAmountUsdCents;
  if (
    !Number.isSafeInteger(original) ||
    !original ||
    original <= (request.consumerIntent?.venueId === "polymarket" ? 100 : 1) ||
    !Number.isInteger(request.marketBuySlippageBps) ||
    request.marketBuySlippageBps == null ||
    request.marketBuySlippageBps < 0 ||
    request.marketBuySlippageBps > 10_000 ||
    request.purpose !== "trade_shortfall" ||
    !request.consumerIntent ||
    !["polymarket", "limitless"].includes(request.consumerIntent.venueId) ||
    request.consumerIntent.side !== "BUY" ||
    projection.venueId !== request.consumerIntent.venueId ||
    projection.completeness !== "complete" ||
    projection.freshness !== "fresh" ||
    projection.errors.length !== 0 ||
    !projection.reasonCodes.includes("insufficient_liquidity") ||
    projection.reasonCodes.some(
      (reason) =>
        reason !== "insufficient_liquidity" &&
        // A refused optional source contributes no capacity. Verified routes
        // may still support a smaller Buy; this advice never authorizes funding.
        reason !== "provider_quote_rejected" &&
        reason !== "destination_setup_required",
    ) ||
    projection.sourceOptions.some((source) => source.selectable) ||
    destination?.target.kind !== "owned_location" ||
    !request.marketContextId ||
    projection.collateralAsset.decimals !== 6
  )
    return undefined;

  const consumerIntent = request.consumerIntent;
  const exactInput = consumerIntent.venueId === "limitless";
  // Do not infer exact-input economics from a venue name alone: the bound
  // consumer debit must equal the original Limitless market BUY input.
  if (
    exactInput &&
    request.consumerIntent.spend.raw !== (BigInt(original) * 10_000n).toString()
  )
    return undefined;

  // A quote can expire earlier than the discovery envelope. Do not offer a hint
  // past any contributing quote, or reinterpret an expired source as capacity.
  const expiresAtMs = Math.min(
    Date.parse(projection.expiresAt),
    ...(exactInput
      ? [Date.parse(destination.spendability.expiresAt)]
      : snapshot.sources.map((source) => Date.parse(source.option.expiresAt))),
  );
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) return null;
  const destinationLocationId = destination.target.location.locationId;
  const economics = effectiveFundingEconomicsLimits(policy, {
    maximumFeeUsd: request.maxFeeUsd,
    maximumSlippageBps: request.maxSlippageBps,
  });
  const capacityFor = (feeReferenceRaw: string) =>
    maximumInternalFundingCapacityRaw({
      candidates: exactInput
        ? snapshot.sources.filter(
            (s) => Date.parse(s.option.expiresAt) > Date.now(),
          )
        : snapshot.sources,
      destinationAsset: projection.collateralAsset,
      destinationUnitPriceUsd: "1",
      feeReferenceUsd: multiplyRawByUnitPrice({
        raw: feeReferenceRaw,
        decimals: projection.collateralAsset.decimals,
        unitPriceUsd: "1",
      }),
      ...economics,
      ...(exactInput
        ? {
            minimumDestinationUsd: minimumDestinationUsdForFundingRequest(
              request,
              economics.minimumDestinationUsd,
            ),
          }
        : {}),
      excludedSourceLocationIds: [
        destinationLocationId,
        ...unavailableSessionSourceLocationIds(
          account,
          request.connectedExternalWalletRefs,
        ),
      ],
    });
  const available = BigInt(projection.availableNowRaw);
  const tokenId = request.marketContextId;
  const timeoutMs = exactInput ? 3_500 : 1_000;
  const deadlineMs = Math.min(expiresAtMs, Date.now() + timeoutMs);
  // Market-data requests are singleflight/shared with real quotes: do not cancel
  // those consumers, but never delay the funding response for optional advice.
  let timer: ReturnType<typeof setTimeout> | undefined;
  let directHint: IntentLiquidityProjection["suggestedMarketBuy"];
  const freshDirect = () =>
    directHint && Date.parse(directHint.expiresAt) > Date.now()
      ? directHint
      : null;
  try {
    return await Promise.race([
      (async () => {
        let capacity = capacityFor(projection.requestedCollateralRaw);
        if (exactInput) {
          let smallerRoutedBudget: bigint | null = null;
          const hintFor = async (budget: bigint, directOnly: boolean) => {
            if (Date.now() >= deadlineMs) return null;
            const checked = await checkExactInput(pool, {
              marketId: consumerIntent.marketId,
              tokenId,
              budgetRaw: budget,
              maxPrincipalRaw: BigInt(original - 1) * 10_000n,
            });
            if (!checked) return checked;
            if (
              checked.amountRaw <= 0n ||
              checked.amountRaw >= BigInt(original) * 10_000n ||
              checked.amountRaw % 10_000n !== 0n ||
              checked.requiredRaw < checked.amountRaw ||
              checked.requiredRaw > budget
            )
              return null;
            let expiry = Math.min(expiresAtMs, checked.expiresAtMs);
            if (!directOnly) {
              if (
                !previewExact ||
                !request.requestedDestinationAmount ||
                Date.now() >= deadlineMs
              )
                return null;
              const exact = await previewExact({
                ...request,
                marketBuyAmountUsdCents: Number(checked.amountRaw / 10_000n),
                requestedDestinationAmount: {
                  ...request.requestedDestinationAmount,
                  raw: checked.requiredRaw.toString(),
                },
                consumerIntent: {
                  ...consumerIntent,
                  spend: {
                    ...consumerIntent.spend,
                    raw: checked.amountRaw.toString(),
                  },
                },
              });
              if (
                exact.venueId !== projection.venueId ||
                exact.destinationOptionId !== projection.destinationOptionId ||
                exact.venueBindingOptionId !==
                  projection.venueBindingOptionId ||
                exact.marketContextId !== tokenId ||
                !sameAsset(exact.collateralAsset, projection.collateralAsset) ||
                exact.freshness !== "fresh" ||
                exact.completeness !== "complete" ||
                exact.errors.length ||
                exact.requestedCollateralRaw !== checked.requiredRaw.toString()
              )
                return null;
              const exactDirect = BigInt(exact.availableNowRaw);
              if (
                directHint?.requiredCollateralRaw &&
                BigInt(directHint.requiredCollateralRaw) > exactDirect
              )
                directHint = undefined;
              const missing = checked.requiredRaw - exactDirect;
              expiry = Math.min(expiry, Date.parse(exact.expiresAt));
              if (missing > 0n || exact.mode === "unavailable") {
                const candidates = exact.sourceOptions.filter(
                  (s) =>
                    s.source.kind !== "external_ingress" &&
                    Date.parse(s.expiresAt) > Date.now() &&
                    s.minimumDestination &&
                    sameAsset(
                      s.minimumDestination.asset,
                      exact.collateralAsset,
                    ),
                );
                const routes = candidates.filter(
                  (s) =>
                    s.selectable &&
                    BigInt(s.minimumDestination!.raw) >= missing,
                );
                if (!routes.length || exact.mode === "unavailable") {
                  // A short quote is a bound for one smaller probe, never proof.
                  // Do not add independent options: they may share a source wallet.
                  smallerRoutedBudget =
                    exactDirect +
                    candidates.reduce((max, s) => {
                      if (
                        !s.selectable &&
                        !(
                          s.reasonCodes.length &&
                          s.reasonCodes.every(
                            (r) => r === "minimum_output_not_met",
                          )
                        )
                      )
                        return max;
                      const raw = BigInt(s.minimumDestination!.raw);
                      return raw > max ? raw : max;
                    }, 0n);
                  return null;
                }
                expiry = Math.min(
                  expiry,
                  Math.max(...routes.map((s) => Date.parse(s.expiresAt))),
                );
              }
            }
            if (
              !Number.isFinite(expiry) ||
              expiry <= Date.now() ||
              Date.now() >= deadlineMs
            )
              return null;
            return {
              originalAmountUsdCents: original,
              amountUsdCents: Number(checked.amountRaw / 10_000n),
              requiredCollateralRaw: checked.requiredRaw.toString(),
              expiresAt: new Date(expiry).toISOString(),
            };
          };
          const direct =
            available > 0n ? await hintFor(available, true) : undefined;
          if (direct) directHint = direct;
          if (!capacity || Date.now() >= deadlineMs)
            return (
              freshDirect() ??
              (direct === null || capacity == null || Date.now() >= deadlineMs
                ? null
                : undefined)
            );
          const budget = available + capacity;
          let withRoute = await hintFor(budget, false);
          if (
            !withRoute &&
            smallerRoutedBudget !== null &&
            smallerRoutedBudget > 0n &&
            smallerRoutedBudget < budget &&
            (!directHint?.requiredCollateralRaw ||
              smallerRoutedBudget > BigInt(directHint.requiredCollateralRaw))
          )
            withRoute = await hintFor(smallerRoutedBudget, false);
          return (
            withRoute ??
            freshDirect() ??
            (withRoute === null || direct === null || directHint
              ? null
              : undefined)
          );
        }
        // Reducing the Buy also reduces its percentage fee budget. Revalidate
        // against the smaller quote's total required collateral,
        // never keep the original larger order's allowance.
        for (let pass = 0; pass < 3; pass++) {
          if (Date.now() >= deadlineMs) return null;
          if (capacity == null) return null;
          const budget = available + capacity;
          if (budget <= 0n) return undefined;
          const result = await findMax(pool, {
            tokenId,
            executableFundsRaw: budget,
            slippageBps: request.marketBuySlippageBps,
          });
          if (Date.now() >= deadlineMs) return null;
          if (!result.ok)
            return result.reason === "below_min_order" ? undefined : null;
          const cents = BigInt(result.maxAmountUsdRaw) / 10_000n;
          if (cents < 100n || cents >= BigInt(original)) return undefined;
          const required = result.quote.totalRequiredUsdcRaw;
          if (required == null) return null;
          const verifiedCapacity = capacityFor(required);
          if (verifiedCapacity == null || Date.now() >= deadlineMs) return null;
          if (available + verifiedCapacity >= BigInt(required)) {
            return {
              originalAmountUsdCents: original,
              amountUsdCents: Number(cents),
              expiresAt: new Date(expiresAtMs).toISOString(),
            };
          }
          if (verifiedCapacity >= capacity) return null;
          capacity = verifiedCapacity;
        }
        return null;
      })(),
      new Promise<IntentLiquidityProjection["suggestedMarketBuy"] | null>(
        (resolve) => {
          timer = setTimeout(() => {
            console.warn("[funding] market Buy suggestion timed out", {
              liquidityProjectionId: projection.liquidityProjectionId,
            });
            resolve(freshDirect());
          }, timeoutMs);
        },
      ),
    ]);
  } catch {
    console.warn("[funding] market Buy suggestion quote unavailable", {
      liquidityProjectionId: projection.liquidityProjectionId,
    });
    return freshDirect();
  } finally {
    clearTimeout(timer);
  }
}
