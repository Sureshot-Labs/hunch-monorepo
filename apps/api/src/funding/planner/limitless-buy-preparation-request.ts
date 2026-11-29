import { isLimitlessAmmMarketMetadata } from "../../services/limitless-market-mode.js";
import {
  fetchLimitlessClobMarket,
  marketLimitlessFeePolicy,
} from "../../services/limitless-clob-fee-runtime.js";
import { limitlessPreparationBuyRawSchema } from "../domain/schemas.js";
import type {
  FundingDiscoveryRequest,
  IntentLiquidityProjection,
  LimitlessBuyPreparationRequest,
} from "../domain/types.js";

/** Describe the existing preparation protocol. Never create a run or send an
 * approval from discovery: only the wallet can authorize a scoped action. */
export async function limitlessBuyPreparationRequest(
  request: FundingDiscoveryRequest,
  projection: Pick<
    IntentLiquidityProjection,
    "venueId" | "venueBindingOptionId" | "marketContextId" | "mode"
  >,
  market: Readonly<{
    id: string;
    venue: string;
    slug: string | null;
    metadata: unknown;
  }> | null,
  loadMarket: typeof fetchLimitlessClobMarket = fetchLimitlessClobMarket,
): Promise<LimitlessBuyPreparationRequest | null> {
  const intent = request.consumerIntent;
  if (
    request.limitlessCollateralBuyPreparationVersion !== 1 ||
    request.purpose !== "trade_shortfall" ||
    intent?.venueId !== "limitless" ||
    intent.side !== "BUY" ||
    market?.venue !== "limitless" ||
    market.id !== intent.marketId ||
    !market.slug ||
    isLimitlessAmmMarketMetadata(market.metadata) ||
    projection.venueId !== "limitless" ||
    projection.mode === "unavailable" ||
    projection.marketContextId !== intent.marketContextId ||
    !request.controllerWalletRef ||
    !request.venueBindingOptionId ||
    projection.venueBindingOptionId !== request.venueBindingOptionId ||
    !limitlessPreparationBuyRawSchema.safeParse(intent.spend.raw).success
  )
    return null;
  try {
    const venueMarket = await loadMarket(market.slug, { timeoutMs: 2_500 });
    if (marketLimitlessFeePolicy(venueMarket).mode !== "collateral")
      return null;
  } catch {
    // Advisory only: an unavailable fee policy is not readiness, and the
    // existing quote/commit checks remain the authoritative guards.
    return null;
  }
  return {
    purpose: "buy",
    marketContextId: market.id,
    marketClass: null,
    controllerWalletRef: request.controllerWalletRef,
    venueBindingOptionId: request.venueBindingOptionId,
    limitlessMarketBuyRaw: intent.spend.raw,
  };
}
