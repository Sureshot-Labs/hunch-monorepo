import { isAddress } from "ethers";
import { isRecord } from "../../lib/type-guards.js";
import { sameAccountAddress } from "../domain/asset-identity.js";
import type { VenueAccountBinding } from "../domain/types.js";
import { canonicalJsonHash } from "../persistence/canonical.js";
import type { FundingCommitPlan } from "../persistence/funding-operation-repository.js";
import {
  POLYMARKET_DIRECT_PUSD,
  POLYMARKET_PUSD_ASSET,
  isPolymarketPusdBinding,
  isPositiveUint256,
  polymarketDirectPusdCalldata,
} from "../preparation/polymarket-direct-pusd.js";

export function isPolymarketDirectPusdCommitPlan({
  operation,
  steps,
}: Pick<FundingCommitPlan, "operation" | "steps">): boolean {
  const metadata = operation.supportMetadata;
  const profile = operation.walletExecutionSnapshot;
  const binding = operation.venueBindingSnapshot;
  const target = operation.destinationTargetSnapshot;
  const destination = operation.requestedDestinationAmount;
  const source = operation.requestedSourceAmount;
  const fundingPlan = metadata?.fundingPlan;
  const step = steps[0];
  if (
    steps.length !== 1 ||
    !step ||
    step.ordinal !== 0 ||
    step.segmentOrdinal !== null ||
    step.dependsOnOrdinal !== null ||
    step.stepKind !== "venue_preparation" ||
    step.state !== "action_required" ||
    step.executorId !== "wallet_profile_evm_v1" ||
    step.payerRequirement !== "user" ||
    operation.planKind !== "venue_preparation" ||
    operation.purpose !== "trade_shortfall" ||
    operation.venueId !== "polymarket" ||
    !operation.marketId ||
    operation.externalRecipientId !== null ||
    metadata?.adapterId !== POLYMARKET_DIRECT_PUSD ||
    metadata.preparationKind !== POLYMARKET_DIRECT_PUSD ||
    typeof metadata.transferTag !== "string" ||
    !/^[0-9a-f]{64}$/.test(metadata.transferTag) ||
    metadata.containsVenuePreparation !== true ||
    typeof metadata.venueBindingOptionId !== "string" ||
    !metadata.venueBindingOptionId ||
    typeof metadata.depositControllerAddress !== "string" ||
    !isAddress(metadata.depositControllerAddress) ||
    !isPositiveUint256(metadata.minimumReadyRaw) ||
    !isRecord(fundingPlan) ||
    typeof fundingPlan.depositWallet !== "string" ||
    !isPositiveUint256(fundingPlan.totalAmountRaw) ||
    BigInt(metadata.minimumReadyRaw) < BigInt(fundingPlan.totalAmountRaw) ||
    !binding ||
    !isRecord(binding.settlementLocation) ||
    !isRecord(binding.settlementLocation.asset) ||
    !isRecord(binding.settlementLocation.details) ||
    typeof binding.accountRef !== "string" ||
    !target ||
    target.kind !== "owned_location" ||
    canonicalJsonHash(target.location) !==
      canonicalJsonHash(binding.settlementLocation) ||
    !destination ||
    destination.raw !== fundingPlan.totalAmountRaw ||
    canonicalJsonHash(destination.asset) !==
      canonicalJsonHash(POLYMARKET_PUSD_ASSET) ||
    canonicalJsonHash(source) !== canonicalJsonHash(destination) ||
    !profile ||
    profile.source !== "external" ||
    profile.networkId !== "evm:137" ||
    typeof profile.controllerWalletRef !== "string" ||
    !profile.controllerWalletRef ||
    typeof profile.walletId !== "string" ||
    profile.walletId === binding.executionWalletId ||
    typeof profile.address !== "string" ||
    !isAddress(profile.address) ||
    !Array.isArray(profile.signingModes) ||
    !profile.signingModes.includes("web_client")
  )
    return false;
  const addressMatches = (a: string, b: string) =>
    sameAccountAddress("evm:137", a, b);
  if (
    !isPolymarketPusdBinding(binding as unknown as VenueAccountBinding) ||
    !addressMatches(binding.accountRef, fundingPlan.depositWallet) ||
    addressMatches(profile.address, fundingPlan.depositWallet) ||
    addressMatches(profile.address, metadata.depositControllerAddress)
  )
    return false;
  const action = step.normalizedAction;
  const validation = step.actionValidationResult;
  return (
    action.kind === "evm_transaction" &&
    action.senderWalletId === profile.walletId &&
    action.networkId === "evm:137" &&
    action.to === POLYMARKET_PUSD_ASSET.assetId &&
    action.data ===
      polymarketDirectPusdCalldata(
        fundingPlan.depositWallet,
        fundingPlan.totalAmountRaw,
        metadata.transferTag,
      ) &&
    action.valueRaw === "0" &&
    action.gasLimitRaw === null &&
    step.actionFingerprint === canonicalJsonHash(action) &&
    validation.valid === true &&
    validation.validatorId === POLYMARKET_DIRECT_PUSD &&
    validation.signerAddress === profile.address &&
    validation.signingMode === "web_client" &&
    validation.sponsorshipPolicyId === null &&
    validation.postconditionEvidenceKind ===
      "exact_erc20_destination_credit_v1" &&
    validation.requiresDestinationEventIdentity === true &&
    validation.expectedDestinationAssetId === action.to &&
    validation.expectedDestinationAddress === fundingPlan.depositWallet &&
    validation.expectedDestinationRaw === fundingPlan.totalAmountRaw
  );
}
