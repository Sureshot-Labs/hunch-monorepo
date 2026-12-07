import { randomBytes } from "node:crypto";
import { stableOpaqueId } from "../../account-value/canonical.js";
import { multiplyRawByUnitPrice } from "../../account-value/decimal.js";
import { deriveExecutionGas } from "../../account-value/execution-gas.js";
import type { AccountValueReadModel } from "../../account-value/runtime-service.js";
import { inspectEvmTransactionGas } from "../../services/polygon-rpc.js";
import { sameAccountAddress, sameAsset } from "../domain/asset-identity.js";
import type {
  FundingSourceBlocker,
  JsonObject,
  SourceOption,
} from "../domain/types.js";
import { canonicalJsonHash } from "../persistence/canonical.js";
import { FUNDING_OPERATION_RECONCILIATION_TTL_MS } from "../persistence/funding-operation-repository.js";
import type { FundingSourcePlanningResult } from "../planner/planner.js";
import type {
  FundingSourceAdapter,
  FundingSourcePlanningInput,
} from "../planner/source-adapter.js";
import { fundingSidecarRuntimeConfig } from "../runtime/sidecar-runtime-config.js";
import {
  isPolymarketPusdBinding,
  isPositiveUint256,
  POLYMARKET_DIRECT_PUSD,
  POLYMARKET_PUSD_ASSET,
  polymarketDirectPusdCalldata,
} from "./polymarket-direct-pusd.js";

type GasCheck = (input: {
  from: string;
  to: string;
  data: string;
}) => Promise<"ready" | "insufficient_gas">;

const EMPTY: FundingSourcePlanningResult = { sources: [], reasonCodes: [] };
const asJson = (value: unknown) => value as JsonObject;

export class PolymarketDirectPusdSource implements FundingSourceAdapter {
  readonly adapterId = POLYMARKET_DIRECT_PUSD;

  constructor(
    private readonly account: AccountValueReadModel,
    private readonly gasCheck: GasCheck = (call) =>
      inspectEvmTransactionGas({
        ...call,
        rpcUrl: fundingSidecarRuntimeConfig.polygonRpcUrl,
        timeoutMs: Math.min(
          fundingSidecarRuntimeConfig.polygonRpcTimeoutMs,
          1500,
        ),
      }),
  ) {}

  async list() {
    return [];
  }

  async fallback(
    input: FundingSourcePlanningInput,
  ): Promise<FundingSourcePlanningResult> {
    const {
      destinationFacts: facts,
      request,
      requiredAmount: amount,
      marketContext,
    } = input;
    const binding = facts?.venueBinding;
    if (
      request.purpose !== "trade_shortfall" ||
      !marketContext ||
      request.serverExecutionProfileId != null ||
      request.confirmedSourceAmount != null ||
      !facts ||
      !binding ||
      facts.bindingOption.topology !== "deposit_wallet" ||
      facts.bindingOption.preparationPurpose !== "buy" ||
      !facts.option.selectable ||
      facts.option.preparationStatus !== "ready" ||
      facts.freshness !== "fresh" ||
      !facts.collateralValuation ||
      !isPolymarketPusdBinding(binding) ||
      facts.target.kind !== "owned_location" ||
      input.destination.target.kind !== "owned_location" ||
      facts.target.location.locationId !==
        binding.settlementLocation.locationId ||
      input.destination.target.location.locationId !==
        binding.settlementLocation.locationId ||
      binding.settlementLocation.accountId !== input.accountId ||
      !sameAsset(amount.asset, POLYMARKET_PUSD_ASSET) ||
      !isPositiveUint256(amount.raw)
    )
      return EMPTY;
    const requiredRaw = BigInt(amount.raw);
    const capacityProbe = request.serverQuoteAvailableSourceCapacity === true;
    const asset = POLYMARKET_PUSD_ASSET;
    const depositWallet = binding.accountRef;
    const networkId = asset.networkId;
    const addressMatches = (a: string, b: string) =>
      sameAccountAddress(networkId, a, b);
    const wallets = this.account.ownership?.wallets ?? [];
    const controller = wallets.find(
      (wallet) =>
        wallet.networkId === networkId &&
        wallet.walletId === binding.executionWalletId,
    );
    if (!controller) return EMPTY;
    const availableByComponent = new Map(
      this.account.cashAvailability.components.map((component) => [
        component.componentId,
        component,
      ]),
    );
    const requestedRefs = new Set(request.connectedExternalWalletRefs);
    const verifiedRefs = new Set(this.account.connectedExternalWalletRefs);
    const candidates = wallets
      .flatMap((wallet) => {
        if (
          wallet.networkId !== networkId ||
          wallet.source !== "external" ||
          !wallet.signingModes.includes("web_client") ||
          !wallet.controllerWalletRef ||
          !requestedRefs.has(wallet.controllerWalletRef) ||
          !verifiedRefs.has(wallet.controllerWalletRef) ||
          addressMatches(wallet.address, depositWallet) ||
          addressMatches(wallet.address, controller.address)
        )
          return [];
        const components = this.account.projection.components.filter(
          (component) =>
            component.location.kind === "wallet" &&
            component.location.accountId === input.accountId &&
            typeof component.location.details.address === "string" &&
            addressMatches(
              component.location.details.address,
              wallet.address,
            ) &&
            sameAsset(component.amount.asset, asset) &&
            component.category !== "in_transit" &&
            component.observationFreshness === "fresh" &&
            !component.observationError &&
            component.valuationEligibility === "included" &&
            !input.excludedSourceComponentIds?.includes(component.componentId),
        );
        const component = components.length === 1 ? components[0] : null;
        const available = component
          ? availableByComponent.get(component.componentId)
          : null;
        if (!component || available?.freshness !== "fresh") return [];
        const availableRaw = BigInt(available.availableRaw);
        const observedRaw = BigInt(component.amount.raw);
        const balance = availableRaw < observedRaw ? availableRaw : observedRaw;
        if (balance <= 0n || (!capacityProbe && balance < requiredRaw))
          return [];
        return [
          {
            wallet,
            component,
            availableRaw: available.availableRaw,
            contribution: balance < requiredRaw ? balance : requiredRaw,
            gasLikelyReady:
              deriveExecutionGas(this.account, wallet).status === "ready",
          },
        ];
      })
      .sort(
        (a, b) =>
          Number(b.gasLikelyReady) - Number(a.gasLikelyReady) ||
          (a.contribution === b.contribution
            ? 0
            : a.contribution > b.contribution
              ? -1
              : 1),
      );

    const sourceBlockers: FundingSourceBlocker[] = [];
    let gasUnavailable = candidates.length > 4;
    if (candidates.length === 0) return EMPTY;
    const transferTag = randomBytes(32).toString("hex");
    // Keep discovery bounded even when a session has many linked wallets.
    const gasResults = await Promise.all(
      candidates.slice(0, 4).map(async (candidate) => {
        const data = polymarketDirectPusdCalldata(
          depositWallet,
          candidate.contribution.toString(),
          transferTag,
        );
        try {
          return {
            ...candidate,
            data,
            gas: await this.gasCheck({
              from: candidate.wallet.address,
              to: asset.assetId,
              data,
            }),
          };
        } catch {
          return { ...candidate, data, gas: "unavailable" as const };
        }
      }),
    );
    for (const {
      wallet,
      component,
      availableRaw,
      gas,
      contribution,
      data,
    } of gasResults) {
      if (gas === "unavailable") {
        gasUnavailable = true;
        continue;
      }
      if (gas === "insufficient_gas") {
        sourceBlockers.push({
          networkId,
          walletAddress: wallet.address,
          assetId: asset.assetId,
          availableSourceRaw: availableRaw,
          reason: "insufficient_gas",
        });
        continue;
      }
      const raw = contribution.toString();
      const exactAmount = { asset, raw };
      const fullyFunded = contribution === requiredRaw && !capacityProbe;
      const action = {
        actionId: stableOpaqueId(
          "funding_action",
          canonicalJsonHash({
            bindingId: binding.bindingId,
            walletId: wallet.walletId,
            raw,
            marketContextId: marketContext.marketContextId,
            transferTag,
            at: input.now.toISOString(),
          }),
        ),
        kind: "evm_transaction",
        networkId,
        senderWalletId: wallet.walletId,
        to: asset.assetId,
        data,
        valueRaw: "0",
        gasLimitRaw: null,
      };
      const expiresAt = facts.spendability.expiresAt;
      const option: SourceOption = {
        sourceOptionId: stableOpaqueId("source", action.actionId),
        kind: "venue_preparation",
        safeLabel: "Transfer pUSD from connected wallet",
        source: {
          kind: "venue_preparation",
          venueId: "polymarket",
          venueBindingId: binding.bindingId,
          inputCount: 1,
          inputs: [
            {
              asset,
              locationId: component.location.locationId,
              rawAmount: raw,
            },
          ],
        },
        amountMode: "exact_output",
        maximumSourceRaw: raw,
        expectedDestination: exactAmount,
        minimumDestination: exactAmount,
        estimatedUsd: multiplyRawByUnitPrice({
          raw,
          decimals: asset.decimals,
          unitPriceUsd: facts.collateralValuation.unitPriceUsd,
        }),
        fees: [],
        eta: { minSeconds: 5, maxSeconds: 90 },
        experienceMode: "prepare_first",
        requiredActions: [
          {
            kind: "evm_transaction",
            actor: "user",
            valueMoving: true,
            sponsorship: "none",
            safeLabel: "Confirm the pUSD transfer in your connected wallet",
          },
        ],
        expiresAt,
        recommended: fullyFunded,
        selectable: fullyFunded,
        reasonCodes: fullyFunded ? [] : ["minimum_output_not_met"],
      };
      return {
        reasonCodes: [],
        sources: [
          {
            option,
            routeId: null,
            providerId: null,
            compositeEligible: false,
            commitPlan: {
              operation: {
                purpose: "trade_shortfall",
                initialState: { status: "in_progress", stage: "committed" },
                experienceMode: "prepare_first",
                planKind: "venue_preparation",
                sourceSnapshot: asJson(option),
                destinationTargetSnapshot: asJson(facts.target),
                externalRecipientId: null,
                venueId: "polymarket",
                marketId: marketContext.marketId,
                marketContextSnapshot: asJson(marketContext),
                venueBindingSnapshot: asJson(binding),
                walletExecutionSnapshot: asJson(wallet),
                placementSnapshot: asJson(input.placement),
                requestedSourceAmount: asJson(exactAmount),
                requestedDestinationAmount: asJson(exactAmount),
                supportMetadata: {
                  preparationKind: this.adapterId,
                  adapterId: this.adapterId,
                  planValidation: { validatorId: this.adapterId, version: 1 },
                  containsVenuePreparation: true,
                  venueBindingOptionId:
                    facts.bindingOption.venueBindingOptionId,
                  fundingPlan: { depositWallet, totalAmountRaw: raw },
                  transferTag,
                  // Include only pre-existing available collateral, not locked or reserved funds.
                  minimumReadyRaw: (
                    BigInt(facts.availableNow.raw) + BigInt(raw)
                  ).toString(),
                  depositControllerAddress: controller.address,
                },
              },
              segments: [],
              steps: [
                {
                  ordinal: 0,
                  segmentOrdinal: null,
                  dependsOnOrdinal: null,
                  stepKind: "venue_preparation",
                  state: "action_required",
                  executorId: "wallet_profile_evm_v1",
                  payerRequirement: "user",
                  normalizedAction: action,
                  actionFingerprint: canonicalJsonHash(action),
                  actionValidationResult: {
                    valid: true,
                    validatorId: this.adapterId,
                    signerAddress: wallet.address,
                    signingMode: "web_client",
                    sponsorshipPolicyId: null,
                    postconditionEvidenceKind:
                      "exact_erc20_destination_credit_v1",
                    requiresDestinationEventIdentity: true,
                    expectedDestinationAssetId: asset.assetId,
                    expectedDestinationAddress: depositWallet,
                    expectedDestinationRaw: raw,
                  },
                },
              ],
              reservations: [
                {
                  segmentOrdinal: null,
                  componentId: component.componentId,
                  locationId: component.location.locationId,
                  networkId,
                  assetId: asset.assetId,
                  assetDecimals: asset.decimals,
                  rawAmount: raw,
                  mode: "subtract_available",
                  expiresAt: new Date(
                    Date.parse(expiresAt) +
                      FUNDING_OPERATION_RECONCILIATION_TTL_MS,
                  ).toISOString(),
                },
              ],
            },
          },
        ],
      };
    }
    return {
      sources: [],
      sourceBlockers,
      reasonCodes: [
        ...(sourceBlockers.length ? ["insufficient_gas" as const] : []),
        ...(gasUnavailable ? ["rpc_unavailable" as const] : []),
      ],
    };
  }
}
