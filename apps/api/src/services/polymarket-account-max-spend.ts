import type { Pool } from "@hunch/infra";

import {
  buildAccountValueReadModel,
  type AccountValueReadModel,
} from "../account-value/runtime-service.js";
import {
  parseUnsignedDecimal,
  rawForUsdCeil,
} from "../account-value/decimal.js";
import { accountValueDisplayPriceAdapters } from "../account-value/display-price-adapters.js";
import type { PriceAdapter } from "../funding/domain/contracts.js";
import { unavailableSessionSourceLocationIds } from "../funding/planner/session-source-account.js";
export { externalWalletSourceLocationIds } from "../funding/planner/session-source-account.js";
import type {
  FundingDiscoveryRequest,
  IntentLiquidityProjection,
  Money,
} from "../funding/domain/types.js";
import { maximumInternalFundingCapacityRaw } from "../funding/planner/composite-source-options.js";
import { FundingPlanningRuntime } from "../funding/planner/runtime-service.js";
import { effectiveFundingEconomicsLimits } from "../funding/planner/source-options.js";
import { buildFundingTradeConsumerIntent } from "../funding/persistence/funding-trade-consumer-intent.js";
import { fundingEconomicSourceReservations } from "../funding/persistence/funding-operation-repository.js";
import { fetchPolymarketMarketInfo } from "../repos/polymarket-markets.js";
import { env } from "../env.js";
import { toChecksumAddress } from "./api-trading-common.js";
import { findMaxPolymarketMarketBuyUsdForFunds } from "./polymarket-trading-service.js";
import {
  loadPolymarketQuoteContext,
  findMaxPolymarketLimitBuyShares,
  quoteContextIsFresh,
} from "./polymarket-quote.js";

const POLYMARKET_PUSD_DECIMALS = 6;
const MARKET_BUY_MIN_NOMINAL_RAW = 1_000_000n;

export type PolymarketAccountMaxSpendFunds = Readonly<{
  funderPusdRaw: bigint;
  funderPusdAvailableRaw: bigint;
  funderLockedRaw: bigint;
  signerLockedRaw: bigint;
  signerPusdTopUpRaw: bigint;
  signerUsdceTopUpRaw: bigint;
  usesSignerTopUp: boolean;
}>;

type PolymarketAccountMaxSpendLogger = Readonly<{
  warn?: (input: unknown, message?: string) => void;
}>;

export type PolymarketAccountMaxSpendDependencies = Readonly<{
  amountEstimatePriceAdapters: readonly PriceAdapter[];
  buildAccountValueReadModel: typeof buildAccountValueReadModel;
  createFundingRuntime: (
    pool: Pool,
  ) => Pick<FundingPlanningRuntime, "previewLiquidity">;
  fetchPolymarketMarketInfo: typeof fetchPolymarketMarketInfo;
  findMaxPolymarketMarketBuyUsdForFunds: typeof findMaxPolymarketMarketBuyUsdForFunds;
  loadPolymarketQuoteContext: typeof loadPolymarketQuoteContext;
}>;

const defaultAccountMaxSpendDependencies: PolymarketAccountMaxSpendDependencies =
  {
    amountEstimatePriceAdapters: accountValueDisplayPriceAdapters,
    buildAccountValueReadModel,
    createFundingRuntime: (pool) => new FundingPlanningRuntime(pool),
    fetchPolymarketMarketInfo,
    findMaxPolymarketMarketBuyUsdForFunds,
    loadPolymarketQuoteContext,
  };

type AccountMaxSpendUnavailableReason =
  | "balance_unavailable"
  | "no_executable_funds"
  | "no_liquidity"
  | "below_min_order";

function unavailable(
  reason: AccountMaxSpendUnavailableReason,
  message: string,
): Record<string, unknown> {
  return { ok: false, reason, message };
}

function accountControllerWalletRef(
  account: AccountValueReadModel,
  signer: string,
): string | null {
  const normalizedSigner = toChecksumAddress(signer);
  if (!normalizedSigner) return null;
  return (
    account.ownership?.wallets.find(
      (profile) =>
        profile.networkId === "evm:137" &&
        toChecksumAddress(profile.address) === normalizedSigner &&
        Boolean(profile.controllerWalletRef?.trim()),
    )?.controllerWalletRef ?? null
  );
}

function polymarketPusdMoney(raw: bigint): Money {
  return {
    asset: {
      networkId: "evm:137",
      assetId: env.polymarketPusdAddress,
      decimals: POLYMARKET_PUSD_DECIMALS,
    },
    raw: raw.toString(),
  };
}

function buildAccountFundingRequest(input: {
  connectedExternalWalletRefs?: string[];
  capacityQuote: boolean;
  exactShortfallOverride?: boolean;
  controllerWalletRef: string;
  directAvailableRaw: bigint;
  marketId: string;
  requestedRaw: bigint;
  slippageBps: number | null;
  tokenId: string;
}): FundingDiscoveryRequest {
  const additionalRaw =
    input.requestedRaw > input.directAvailableRaw
      ? input.requestedRaw - input.directAvailableRaw
      : 0n;
  const requestedDestinationAmount = polymarketPusdMoney(input.requestedRaw);
  return {
    purpose: "trade_shortfall",
    requestedDestinationAmount,
    confirmedSourceAmount: null,
    marketContextId: input.tokenId,
    consumerIntent: buildFundingTradeConsumerIntent({
      venueId: "polymarket",
      marketId: input.marketId,
      marketContextId: input.tokenId,
      spend: requestedDestinationAmount,
    }),
    destinationOptionId: null,
    withdrawalRecipientId: null,
    venueBindingOptionId: null,
    controllerWalletRef: input.controllerWalletRef,
    connectedExternalWalletRefs: input.connectedExternalWalletRefs ?? [],
    ...(input.capacityQuote || input.exactShortfallOverride
      ? {
          serverAdditionalDestinationAmount: polymarketPusdMoney(additionalRaw),
        }
      : {}),
    ...(input.capacityQuote
      ? { serverQuoteAvailableSourceCapacity: true }
      : {}),
    maxFeeUsd: null,
    // Order price tolerance is not bridge slippage. Use the same funding
    // policy defaults as ordinary Buy preparation.
    maxSlippageBps: null,
    deadline: null,
  };
}

function accountCapacityProbeRaw(
  account: AccountValueReadModel,
  directAvailableRaw: bigint,
): bigint {
  let valuedCashRaw = 0n;
  try {
    valuedCashRaw = BigInt(
      rawForUsdCeil({
        usd: account.cashAvailability.cashAvailableEstimatedUsd,
        decimals: POLYMARKET_PUSD_DECIMALS,
        unitPriceUsd: "1",
      }),
    );
  } catch {
    valuedCashRaw = 0n;
  }
  const observedUpperRaw =
    (valuedCashRaw > directAvailableRaw ? valuedCashRaw : directAvailableRaw) *
      2n +
    1_000_000n;
  return observedUpperRaw;
}

function directFunderAvailableRaw(input: {
  funder: string;
  funds: PolymarketAccountMaxSpendFunds;
  preview: Awaited<ReturnType<FundingPlanningRuntime["previewLiquidity"]>>;
}): Readonly<{
  availableRaw: bigint;
  locationId: string;
  lockedRaw: bigint;
  observedRaw: bigint;
  reservedRaw: bigint;
  submittedDebitRaw: bigint;
}> | null {
  const destination = input.preview.plannerSnapshot.destination;
  if (
    !destination ||
    destination.target.kind !== "owned_location" ||
    toChecksumAddress(destination.venueBinding.accountRef) !==
      toChecksumAddress(input.funder)
  ) {
    return null;
  }
  const spendability = destination.spendability;
  try {
    const observedRaw = BigInt(spendability.observedAmount.raw);
    const funderObservedRaw =
      observedRaw < input.funds.funderPusdRaw
        ? observedRaw
        : input.funds.funderPusdRaw;
    const frozenLockedRaw = BigInt(spendability.lockedRaw);
    const openOrderLockedRaw =
      frozenLockedRaw > input.funds.funderLockedRaw
        ? frozenLockedRaw
        : input.funds.funderLockedRaw;
    const reservedRaw = BigInt(spendability.reservedRaw);
    const submittedDebitRaw = BigInt(spendability.submittedDebitRaw);
    const unavailableRaw = openOrderLockedRaw + reservedRaw + submittedDebitRaw;
    return {
      availableRaw:
        funderObservedRaw > unavailableRaw
          ? funderObservedRaw - unavailableRaw
          : 0n,
      locationId: destination.target.location.locationId,
      lockedRaw: openOrderLockedRaw,
      observedRaw: funderObservedRaw,
      reservedRaw,
      submittedDebitRaw,
    };
  } catch {
    return null;
  }
}

function completeFreshProjection(
  projection: IntentLiquidityProjection,
): boolean {
  return (
    projection.completeness === "complete" &&
    projection.freshness === "fresh" &&
    projection.errors.length === 0 &&
    projection.destinationOptionId != null &&
    projection.venueId === "polymarket"
  );
}

function verifiedMarketDestinationExpiresAt(
  preview: Awaited<ReturnType<FundingPlanningRuntime["previewLiquidity"]>>,
): number {
  const {
    projection,
    plannerSnapshot: { destination },
  } = preview;
  if (
    projection.venueId !== "polymarket" ||
    !projection.destinationOptionId ||
    !destination?.option.selectable ||
    destination.option.destinationOptionId !== projection.destinationOptionId ||
    destination.completeness !== "complete" ||
    destination.freshness !== "fresh" ||
    projection.reasonCodes.includes("cash_availability_unknown")
  )
    return 0;
  return Math.min(
    Date.parse(projection.expiresAt),
    Date.parse(destination.spendability.expiresAt),
  );
}

function maximumPreviewInternalFundingRaw(input: {
  excludedSourceLocationIds: readonly string[];
  maximumFeeBps: number;
  maximumFeeUsd: string;
  maximumSlippageBps: number;
  minimumDestinationUsd: string;
  preview: Awaited<ReturnType<FundingPlanningRuntime["previewLiquidity"]>>;
}): bigint | null {
  return maximumInternalFundingCapacityRaw({
    candidates: input.preview.plannerSnapshot.sources,
    destinationAsset: polymarketPusdMoney(0n).asset,
    destinationUnitPriceUsd: "1",
    maximumFeeUsd: input.maximumFeeUsd,
    maximumFeeBps: input.maximumFeeBps,
    maximumSlippageBps: input.maximumSlippageBps,
    minimumDestinationUsd: input.minimumDestinationUsd,
    // The Deposit Wallet balance is already counted as direct executable
    // collateral. Excluding its frozen source location prevents a
    // Deposit Wallet -> controller -> Deposit Wallet loop from counting
    // the same pUSD a second time.
    excludedSourceLocationIds: input.excludedSourceLocationIds,
  });
}

/**
 * Computes a fee-aware Polymarket nominal from owned account liquidity only.
 * The first preview measures every eligible source at exact input; the second
 * preview proves the chosen amount with the ordinary production route shape.
 * The caller may expose `fundingScope: account` only when this function does.
 */
export async function computePolymarketAccountMaxSpend(input: {
  limitPrice?: number;
  orderType?: "GTC" | "GTD";
  amountEstimateOnly?: boolean;
  connectedExternalWalletRefs?: string[];
  funder: string;
  funds: PolymarketAccountMaxSpendFunds;
  log?: PolymarketAccountMaxSpendLogger | null;
  pool: Pool;
  signer: string;
  slippageBps: number | null;
  tokenId: string;
  userId: string;
  dependencies?: Partial<PolymarketAccountMaxSpendDependencies>;
}): Promise<Record<string, unknown>> {
  try {
    const dependencies = {
      ...defaultAccountMaxSpendDependencies,
      ...input.dependencies,
    };
    const verifyMarketFunding = !input.orderType && !input.amountEstimateOnly;
    const readQuoteContext = () =>
      dependencies.loadPolymarketQuoteContext(input.pool, {
        tokenId: input.tokenId,
        ...(verifyMarketFunding ? { freshBook: true } : {}),
        logWarn: ({ error, tokenId, conditionId }) =>
          input.log?.warn?.(
            { error, tokenId, conditionId },
            "Failed to fetch Polymarket CLOB fee curve for account-wide max",
          ),
      });
    // Start in parallel, but renew an expired book at the two decision points.
    const [account, marketInfo, initialQuoteContext] = await Promise.all([
      dependencies.buildAccountValueReadModel({
        pool: input.pool,
        userId: input.userId,
        ...(input.amountEstimateOnly
          ? {
              additionalPriceAdapters: dependencies.amountEstimatePriceAdapters,
            }
          : {}),
      }),
      dependencies.fetchPolymarketMarketInfo(input.pool, {
        tokenId: input.tokenId,
      }),
      readQuoteContext(),
    ]);
    let quoteContext = initialQuoteContext;
    const findMaxForBudget = async (executableFundsRaw: bigint) => {
      if (input.orderType)
        return findMaxPolymarketLimitBuyShares({
          context: quoteContext,
          tokenId: input.tokenId,
          executableFundsRaw,
          limitPrice: input.limitPrice ?? NaN,
          orderType: input.orderType,
        });
      const result = await dependencies.findMaxPolymarketMarketBuyUsdForFunds(
        input.pool,
        {
          tokenId: input.tokenId,
          executableFundsRaw,
          context: quoteContext,
          slippageBps: input.slippageBps ?? undefined,
          // Match the normal BUY quote's tick rounding, while still requiring
          // full FOK depth for the signed collateral amount.
          ...(verifyMarketFunding ? { strictSlippage: false } : {}),
        },
      );
      // Existing clients require a $1 nominal Market Buy even when the
      // quote math can size a smaller FOK. Leave legacy callers unchanged.
      if (
        verifyMarketFunding &&
        result.ok &&
        BigInt(result.maxAmountUsdRaw) < MARKET_BUY_MIN_NOMINAL_RAW
      ) {
        return { ok: false, reason: "below_min_order" } as const;
      }
      return result;
    };
    const controllerWalletRef = accountControllerWalletRef(
      account,
      input.signer,
    );
    const marketId = marketInfo?.unified_market_id ?? null;
    const runtimePolicy = account.runtimePolicy;
    if (!controllerWalletRef || !marketId || !runtimePolicy) {
      return unavailable(
        "balance_unavailable",
        "Account-wide Polymarket funding is unavailable.",
      );
    }

    if (input.amountEstimateOnly) {
      // MAX fills an editable amount; only ordinary Buy preparation certifies
      // routing. Never ask Relay to price this input suggestion.
      const excluded = new Set(
        unavailableSessionSourceLocationIds(
          account,
          input.connectedExternalWalletRefs,
        ),
      );
      const eligibleIds = new Set(
        account.projection.components
          .filter((component) => !excluded.has(component.location.locationId))
          .map((component) => component.componentId),
      );
      let estimatedRaw = 0n;
      for (const component of account.cashAvailability.components) {
        if (
          !eligibleIds.has(component.componentId) ||
          component.availableEstimatedUsd == null
        )
          continue;
        const valued = parseUnsignedDecimal(component.availableEstimatedUsd);
        estimatedRaw +=
          (valued.coefficient * 10n ** BigInt(POLYMARKET_PUSD_DECIMALS)) /
          10n ** BigInt(valued.scale);
      }
      // Max is an editable estimate. Venue fees are handled below; live
      // routing costs belong to Buy preparation, not a blanket haircut.
      if (estimatedRaw <= 0n)
        return unavailable(
          "below_min_order",
          "Estimated cash is below the minimum order amount.",
        );
      const estimate = await findMaxForBudget(estimatedRaw);
      if (!estimate.ok)
        return unavailable(
          estimate.reason,
          "An estimated order amount is unavailable.",
        );
      return {
        ...estimate.quote,
        ok: true,
        reason: "ok",
        fundingScope: "account",
        tokenId: input.tokenId,
        side: "BUY",
        orderType: input.orderType ?? "FOK",
        amountType: input.orderType ? "shares" : "usd",
        ...(input.orderType
          ? { maxSharesRaw: estimate.quote.takerAmount }
          : {}),
        maxAmountUsd: Number(estimate.maxAmountUsdRaw) / 1_000_000,
        maxAmountUsdRaw: estimate.maxAmountUsdRaw,
        executableFundsRaw: estimatedRaw.toString(),
        funderPusdRaw: input.funds.funderPusdRaw.toString(),
        funderPusdAvailableRaw: input.funds.funderPusdAvailableRaw.toString(),
        funderLockedRaw: input.funds.funderLockedRaw.toString(),
        signerLockedRaw: input.funds.signerLockedRaw.toString(),
        signerPusdTopUpRaw: input.funds.signerPusdTopUpRaw.toString(),
        signerUsdceTopUpRaw: input.funds.signerUsdceTopUpRaw.toString(),
        usesSignerTopUp: input.funds.usesSignerTopUp,
      };
    }

    const runtime = dependencies.createFundingRuntime(input.pool);
    // A provider quote can fail transiently even after capacity was verified.
    // Share one retry budget across both phases; never retry indefinitely or
    // return an earlier amount without a successful exact-route proof.
    let providerRetryAvailable = true;
    const previewLiquidity = async (request: FundingDiscoveryRequest) => {
      let preview = await runtime.previewLiquidity(
        input.userId,
        request,
        account,
      );
      if (
        providerRetryAvailable &&
        !completeFreshProjection(preview.projection) &&
        preview.projection.reasonCodes.includes("provider_status_unknown") &&
        !preview.projection.reasonCodes.includes("rpc_unavailable")
      ) {
        providerRetryAvailable = false;
        input.log?.warn?.(
          { userId: input.userId, reasonCodes: preview.projection.reasonCodes },
          "Retrying transient Polymarket max funding route discovery",
        );
        preview = await runtime.previewLiquidity(
          input.userId,
          request,
          account,
        );
      }
      return preview;
    };
    const provisionalDirectRaw = input.funds.funderPusdAvailableRaw;
    const probeRaw = accountCapacityProbeRaw(account, provisionalDirectRaw);
    const capacityPreview = await previewLiquidity(
      buildAccountFundingRequest({
        capacityQuote: true,
        connectedExternalWalletRefs: input.connectedExternalWalletRefs ?? [],
        controllerWalletRef,
        directAvailableRaw: provisionalDirectRaw,
        marketId,
        requestedRaw: probeRaw,
        slippageBps: input.slippageBps,
        tokenId: input.tokenId,
      }),
    );
    let destinationExpiresAtMs = verifyMarketFunding
      ? verifiedMarketDestinationExpiresAt(capacityPreview)
      : Infinity;
    const capacityVerified = completeFreshProjection(
      capacityPreview.projection,
    );
    if (
      verifyMarketFunding
        ? !(destinationExpiresAtMs > Date.now())
        : !capacityVerified
    ) {
      return unavailable(
        "balance_unavailable",
        "Account-wide funding balances could not be verified.",
      );
    }

    const directFunder = directFunderAvailableRaw({
      funder: input.funder,
      funds: input.funds,
      preview: capacityPreview,
    });
    if (directFunder == null) {
      return unavailable(
        "balance_unavailable",
        "Account-wide Polymarket destination balance could not be verified.",
      );
    }
    const directAvailableRaw = directFunder.availableRaw;
    const economics = effectiveFundingEconomicsLimits(runtimePolicy, {
      maximumFeeUsd: null,
      maximumSlippageBps: null,
    });
    const excludedSourceLocationIds = [
      directFunder.locationId,
      ...unavailableSessionSourceLocationIds(
        account,
        input.connectedExternalWalletRefs,
      ),
    ];
    const additionalCapacityRaw = capacityVerified
      ? maximumPreviewInternalFundingRaw({
          excludedSourceLocationIds,
          maximumFeeUsd: economics.maximumFeeUsd,
          maximumFeeBps: economics.maximumFeeBps,
          maximumSlippageBps: economics.maximumSlippageBps,
          minimumDestinationUsd: economics.minimumDestinationUsd,
          preview: capacityPreview,
        })
      : 0n;
    if (additionalCapacityRaw == null && !verifyMarketFunding) {
      input.log?.warn?.(
        {
          reason: "capacity_candidate_overflow",
          userId: input.userId,
          signer: input.signer,
          tokenId: input.tokenId,
          directAvailableRaw: directAvailableRaw.toString(),
          destinationObservedRaw: directFunder.observedRaw.toString(),
          destinationLockedRaw: directFunder.lockedRaw.toString(),
          destinationReservedRaw: directFunder.reservedRaw.toString(),
          destinationSubmittedDebitRaw:
            directFunder.submittedDebitRaw.toString(),
          excludedSourceLocationIds,
          funderLockedRaw: input.funds.funderLockedRaw.toString(),
          signerLockedRaw: input.funds.signerLockedRaw.toString(),
        },
        "Polymarket account-wide max funding capacity unavailable",
      );
      return unavailable(
        "balance_unavailable",
        "Account-wide funding capacity is too complex to verify safely.",
      );
    }
    const executableFundsRaw =
      directAvailableRaw + (additionalCapacityRaw ?? 0n);
    const capacityUnknown = !capacityVerified || additionalCapacityRaw == null;
    if (executableFundsRaw <= 0n) {
      input.log?.warn?.(
        {
          reason: "no_executable_funds",
          userId: input.userId,
          signer: input.signer,
          tokenId: input.tokenId,
          directAvailableRaw: directAvailableRaw.toString(),
          destinationObservedRaw: directFunder.observedRaw.toString(),
          destinationLockedRaw: directFunder.lockedRaw.toString(),
          destinationReservedRaw: directFunder.reservedRaw.toString(),
          destinationSubmittedDebitRaw:
            directFunder.submittedDebitRaw.toString(),
          additionalCapacityRaw: additionalCapacityRaw?.toString(),
          excludedSourceLocationIds,
          funderLockedRaw: input.funds.funderLockedRaw.toString(),
          signerLockedRaw: input.funds.signerLockedRaw.toString(),
        },
        "Polymarket account-wide max has no executable funds",
      );
      return unavailable(
        capacityUnknown ? "balance_unavailable" : "no_executable_funds",
        capacityUnknown
          ? "Account-wide funding balances could not be verified."
          : "No account-wide Polymarket funding route is available.",
      );
    }

    if (verifyMarketFunding && !quoteContextIsFresh(quoteContext)) {
      quoteContext = await readQuoteContext();
    }
    let maxSpend = await findMaxForBudget(executableFundsRaw);
    if (!maxSpend.ok) {
      input.log?.warn?.(
        {
          reason: maxSpend.reason,
          userId: input.userId,
          signer: input.signer,
          tokenId: input.tokenId,
          executableFundsRaw: executableFundsRaw.toString(),
          directAvailableRaw: directAvailableRaw.toString(),
          destinationObservedRaw: directFunder.observedRaw.toString(),
          destinationLockedRaw: directFunder.lockedRaw.toString(),
          destinationReservedRaw: directFunder.reservedRaw.toString(),
          destinationSubmittedDebitRaw:
            directFunder.submittedDebitRaw.toString(),
          additionalCapacityRaw: additionalCapacityRaw?.toString(),
          marketOrderMinSize: marketInfo?.order_min_size ?? null,
          excludedSourceLocationIds,
          funderLockedRaw: input.funds.funderLockedRaw.toString(),
          signerLockedRaw: input.funds.signerLockedRaw.toString(),
        },
        "Polymarket account-wide max is not executable",
      );
      return unavailable(
        capacityUnknown && maxSpend.reason === "below_min_order"
          ? "balance_unavailable"
          : maxSpend.reason,
        capacityUnknown && maxSpend.reason === "below_min_order"
          ? "Account-wide funding balances could not be verified."
          : maxSpend.reason === "no_liquidity"
            ? "No executable Polymarket liquidity is available for account-wide max spend."
            : "Account-wide funds are below the minimum Polymarket order amount.",
      );
    }

    const totalRequiredRaw = BigInt(maxSpend.quote.totalRequiredUsdcRaw ?? "0");
    const additionalRequiredRaw =
      totalRequiredRaw > directAvailableRaw
        ? totalRequiredRaw - directAvailableRaw
        : 0n;
    let verifiedFundsRaw =
      verifyMarketFunding && additionalRequiredRaw === 0n
        ? directAvailableRaw
        : executableFundsRaw;
    let verifiedDirectRaw = directAvailableRaw;
    let routeProof: { requiredRaw: bigint; expiresAtMs: number } | null = null;
    if (additionalRequiredRaw > 0n) {
      const exactPreview = await previewLiquidity(
        buildAccountFundingRequest({
          capacityQuote: false,
          // Use ordinary BUY placement (including its minimum refill rules)
          // for market Max. Leave the explicitly verified limit path intact.
          exactShortfallOverride: !verifyMarketFunding,
          connectedExternalWalletRefs: input.connectedExternalWalletRefs ?? [],
          controllerWalletRef,
          directAvailableRaw,
          marketId,
          requestedRaw: totalRequiredRaw,
          slippageBps: input.slippageBps,
          tokenId: input.tokenId,
        }),
      );
      const exactFunder = verifyMarketFunding
        ? directFunderAvailableRaw({
            funder: input.funder,
            funds: input.funds,
            preview: exactPreview,
          })
        : directFunder;
      const exactProjectionVerified = completeFreshProjection(
        exactPreview.projection,
      );
      if (verifyMarketFunding)
        destinationExpiresAtMs =
          verifiedMarketDestinationExpiresAt(exactPreview);
      const exactDestinationVerified =
        exactFunder?.locationId === directFunder.locationId &&
        (verifyMarketFunding
          ? destinationExpiresAtMs > Date.now()
          : exactProjectionVerified);
      const exactDirectRaw = exactFunder?.availableRaw ?? 0n;
      const exactAdditionalRaw =
        totalRequiredRaw > exactDirectRaw
          ? totalRequiredRaw - exactDirectRaw
          : 0n;
      // The market plan has already validated the specific route against the
      // full BUY's fee budget. Rechecking a capacity estimate would apply the
      // fee ratio to the refill alone and reject otherwise executable routes.
      const exactCapacityRaw = verifyMarketFunding
        ? null
        : maximumPreviewInternalFundingRaw({
            excludedSourceLocationIds,
            maximumFeeUsd: economics.maximumFeeUsd,
            maximumFeeBps: economics.maximumFeeBps,
            maximumSlippageBps: economics.maximumSlippageBps,
            minimumDestinationUsd: economics.minimumDestinationUsd,
            preview: exactPreview,
          });
      const routeExpiryMs = exactProjectionVerified
        ? exactPreview.projection.sourceOptions.reduce(
            (latestExpiry, option) => {
              const source = exactPreview.plannerSnapshot.sources.find(
                (candidate) =>
                  candidate.option.sourceOptionId === option.sourceOptionId,
              );
              if (
                option.selectable &&
                (!verifyMarketFunding ||
                  Date.parse(option.expiresAt) > Date.now()) &&
                option.minimumDestination != null &&
                BigInt(option.minimumDestination.raw) >= exactAdditionalRaw &&
                source != null &&
                !fundingEconomicSourceReservations(
                  source.commitPlan.reservations,
                ).some(({ reservation }) =>
                  excludedSourceLocationIds.includes(reservation.locationId),
                )
              ) {
                return Math.max(
                  latestExpiry,
                  verifyMarketFunding ? Date.parse(option.expiresAt) : Infinity,
                );
              }
              return latestExpiry;
            },
            0,
          )
        : 0;
      if (
        !exactDestinationVerified ||
        (exactAdditionalRaw > 0n &&
          (routeExpiryMs <= Date.now() ||
            (!verifyMarketFunding &&
              (exactCapacityRaw ?? -1n) < exactAdditionalRaw)))
      ) {
        input.log?.warn?.(
          {
            reason: "exact_route_capacity_mismatch",
            userId: input.userId,
            signer: input.signer,
            tokenId: input.tokenId,
            executableFundsRaw: executableFundsRaw.toString(),
            directAvailableRaw: directAvailableRaw.toString(),
            destinationObservedRaw: directFunder.observedRaw.toString(),
            destinationLockedRaw: directFunder.lockedRaw.toString(),
            destinationReservedRaw: directFunder.reservedRaw.toString(),
            destinationSubmittedDebitRaw:
              directFunder.submittedDebitRaw.toString(),
            additionalCapacityRaw: additionalCapacityRaw?.toString(),
            additionalRequiredRaw: exactAdditionalRaw.toString(),
            exactCapacityRaw: exactCapacityRaw?.toString() ?? null,
            exactCompleteness: exactPreview.projection.completeness,
            exactFreshness: exactPreview.projection.freshness,
            exactReasonCodes: exactPreview.projection.reasonCodes,
            excludedSourceLocationIds,
            funderLockedRaw: input.funds.funderLockedRaw.toString(),
            signerLockedRaw: input.funds.signerLockedRaw.toString(),
          },
          "Polymarket account-wide max exact route verification failed",
        );
        // A declined top-up must not hide a smaller valid Buy funded entirely
        // by the current destination balance. Never reuse an older balance.
        if (
          verifyMarketFunding &&
          exactDestinationVerified &&
          !quoteContextIsFresh(quoteContext)
        ) {
          quoteContext = await readQuoteContext();
        }
        const directOnly =
          verifyMarketFunding && exactDestinationVerified
            ? await findMaxForBudget(exactDirectRaw)
            : null;
        if (!directOnly?.ok) {
          return unavailable(
            "balance_unavailable",
            "The exact account-wide funding route could not be verified.",
          );
        }
        maxSpend = directOnly;
        verifiedFundsRaw = exactDirectRaw;
      } else if (verifyMarketFunding) {
        verifiedFundsRaw =
          exactAdditionalRaw > 0n ? totalRequiredRaw : exactDirectRaw;
        if (exactAdditionalRaw > 0n) {
          routeProof = {
            requiredRaw: totalRequiredRaw,
            expiresAtMs: routeExpiryMs,
          };
        }
      }
      verifiedDirectRaw = exactDirectRaw;
    }

    if (
      verifyMarketFunding &&
      (!quoteContextIsFresh(quoteContext) ||
        (routeProof && routeProof.expiresAtMs <= Date.now()))
    ) {
      if (!quoteContextIsFresh(quoteContext))
        quoteContext = await readQuoteContext();
      const refreshed = await findMaxForBudget(verifiedFundsRaw);
      // A refreshed book can change the required debit. Never attach a
      // previously verified provider route to a different trade amount.
      if (
        refreshed.ok &&
        refreshed.quote.totalRequiredUsdcRaw &&
        (BigInt(refreshed.quote.totalRequiredUsdcRaw) <= verifiedDirectRaw ||
          (routeProof &&
            routeProof.expiresAtMs > Date.now() &&
            BigInt(refreshed.quote.totalRequiredUsdcRaw) ===
              routeProof.requiredRaw))
      ) {
        maxSpend = refreshed;
      } else {
        const directOnly = await findMaxForBudget(verifiedDirectRaw);
        if (!directOnly.ok) {
          return unavailable(
            "balance_unavailable",
            "The exact account-wide funding route could not be verified.",
          );
        }
        maxSpend = directOnly;
        verifiedFundsRaw = verifiedDirectRaw;
      }
    }
    if (
      verifyMarketFunding &&
      (destinationExpiresAtMs <= Date.now() ||
        !quoteContextIsFresh(quoteContext))
    ) {
      return unavailable(
        "balance_unavailable",
        "Account-wide funding balances could not be verified.",
      );
    }

    const quote = maxSpend.quote;
    return {
      // Account market Max has always returned quote metadata (including
      // the resolved asset context). Keep the existing wire shape.
      ...(verifyMarketFunding ? quote : {}),
      ok: true,
      reason: "ok",
      fundingScope: "account",
      tokenId: input.tokenId,
      side: "BUY",
      orderType: input.orderType ?? "FOK",
      amountType: input.orderType ? "shares" : "usd",
      ...(input.orderType ? { maxSharesRaw: quote.takerAmount } : {}),
      maxAmountUsd: Number(maxSpend.maxAmountUsdRaw) / 1_000_000,
      maxAmountUsdRaw: maxSpend.maxAmountUsdRaw,
      totalRequiredUsdcRaw: quote.totalRequiredUsdcRaw ?? "0",
      totalFeeEstimateRaw: quote.totalFeeEstimateRaw,
      platformFeeEstimateRaw: quote.platformFeeEstimateRaw,
      builderFeeEstimateRaw: quote.builderFeeEstimateRaw,
      makerAmount: quote.makerAmount,
      takerAmount: quote.takerAmount,
      price: quote.price,
      size: quote.size,
      amountUsdUsed: quote.amountUsdUsed,
      bestBid: quote.bestBid,
      bestAsk: quote.bestAsk,
      slippageBps: quote.slippageBps,
      executableFundsRaw: verifiedFundsRaw.toString(),
      funderPusdRaw: input.funds.funderPusdRaw.toString(),
      funderPusdAvailableRaw: verifiedDirectRaw.toString(),
      funderLockedRaw: input.funds.funderLockedRaw.toString(),
      signerLockedRaw: input.funds.signerLockedRaw.toString(),
      signerPusdTopUpRaw: input.funds.signerPusdTopUpRaw.toString(),
      signerUsdceTopUpRaw: input.funds.signerUsdceTopUpRaw.toString(),
      usesSignerTopUp: input.funds.usesSignerTopUp,
    };
  } catch (error) {
    input.log?.warn?.(
      {
        error,
        userId: input.userId,
        signer: input.signer,
        tokenId: input.tokenId,
      },
      "Failed to compute account-wide Polymarket max spend",
    );
    return unavailable(
      "balance_unavailable",
      "Account-wide Polymarket funding could not be verified.",
    );
  }
}
