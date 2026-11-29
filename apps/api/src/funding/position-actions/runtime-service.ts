import type { Pool } from "@hunch/infra";
import { ethers } from "ethers";
import {
  parsePolymarketAssetContext,
  POLYMARKET_PROTOCOL_CONTRACTS,
} from "@hunch/shared";
import { positionStorageContract } from "../../lib/position-asset-context.js";
import { fetchPolymarketAssetBindings } from "@hunch/db";
import { polymarketContextFromBinding } from "../../services/polymarket-asset-context.js";
import { parsePrivyFundingTransactionReference } from "../execution/privy-transaction-reference.js";
import {
  positionActionPrivyReference,
  resolvePositionActionPrivyHash,
} from "./privy-submission-reference.js";
import {
  createPrivyFundingReferenceResolver,
  type PrivyFundingReferenceResolver,
} from "../execution/privy-delegated-funding-driver.js";

import { isRecord } from "../../lib/type-guards.js";
import { fetchMarketsByTokenIds } from "../../repos/unified-read.js";
import {
  buildRedemptionNotification,
  createNotificationSafe,
} from "../../services/notifications.js";
import type { RedemptionPlan } from "../../services/redemption-plan.js";
import type {
  PositionActionInspectionInput,
  PositionActionReadiness,
  PositionActionResult,
} from "../domain/contracts.js";
import type {
  JsonObject,
  JsonValue,
  NormalizedAction,
} from "../domain/types.js";
import {
  canonicalJsonEqual,
  canonicalJsonHash,
} from "../persistence/canonical.js";
import {
  PreparationContractError,
  type PreparationFactCheck,
} from "../preparation/core-adapter.js";
import { OwnerBoundPositionActionExecutor } from "../preparation/position-action-executor.js";
import { WalletPreparationRuntimeService } from "../preparation/runtime-service.js";
import {
  bindPositionActionSubmissionTransactionHash,
  claimPositionActionSubmission,
  completePositionActionEffect,
  fetchPositionActionNotificationFacts,
  fetchPositionActionSubmissionStartedAt,
  createOrReplayPositionAction,
  failPositionActionEffect,
  fetchPositionActionByIdempotencyKey,
  fetchPositionActionForUser,
  markStalePositionActionClaimForRecovery,
  POSITION_ACTION_SUBMISSION_REPORT_GRACE_MS,
  quarantinePreClaimPositionActionReference,
  recordPositionActionPayoutObservation,
  recordPositionActionPostconditions,
  recordPositionActionReceipt,
  recordPositionActionSubmission,
  type PositionActionSubmissionClaim,
  type StoredPositionAction,
} from "./position-action-repository.js";
import { parsePolymarketRelayerTransactionReference } from "../execution/polymarket-deposit-wallet-handoff.js";
import {
  buildRedemptionPositionFacts,
  externalRedemptionApproval,
  REDEMPTION_POSITION_REQUIRED_CHECKS,
  type RedemptionRuntimeEvidence,
} from "./redemption-runtime-facts.js";
import { createLimitlessPositionActionVenueDriver } from "./limitless-redemption-driver.js";
import { createPolymarketPositionActionVenueDriver } from "./polymarket-redemption-driver.js";
import {
  PositionActionVenueRegistry,
  type PositionActionVenueDriver,
  type RedemptionMarketContext,
  type StoredPositionContext,
} from "./venue-driver.js";
import { preparedPositionActionFromStoredOperation } from "./position-action-replay.js";
import { recoverMissingPositionSubmission } from "./canonical-redemption-recovery.js";

const POSITION_ACTION_TTL_MS = 45_000;
export { POSITION_ACTION_SUBMISSION_REPORT_GRACE_MS } from "./position-action-repository.js";
const ZERO_POSITION_RE = /^0(?:\.0+)?$/;

type CollectedRedemptionEvidence = Readonly<{
  controllerWalletRef: string;
  driver: PositionActionVenueDriver;
  evidence: RedemptionRuntimeEvidence;
  executionAddress: string;
  executionMode:
    | "privy_authorization"
    | "privy_delegated"
    | "venue_relayer"
    | "web_client";
  market: RedemptionMarketContext;
  plan: RedemptionPlan;
  position: StoredPositionContext;
}>;

export type PreparedPositionAction = Readonly<{
  actions: readonly NormalizedAction[];
  controllerWalletRef: string;
  operation: StoredPositionAction;
  replayed: boolean;
}>;

export class PositionActionRuntimeError extends Error {
  constructor(
    readonly code:
      | "invalid_submission"
      | "market_not_found"
      | "position_not_found"
      | "redemption_operator_approval_required"
      | "redemption_review_required"
      | "unsupported_position_action",
    message: string,
  ) {
    super(message);
    this.name = "PositionActionRuntimeError";
  }
}

function normalizeAddress(value: string): string {
  return ethers.getAddress(value).toLowerCase();
}

function jsonObject(value: unknown): JsonObject {
  const parsed = JSON.parse(JSON.stringify(value)) as unknown;
  if (!isRecord(parsed)) {
    throw new Error("position action snapshot must be a JSON object");
  }
  return parsed as JsonObject;
}

function jsonValues(value: readonly unknown[]): readonly JsonValue[] {
  return JSON.parse(JSON.stringify(value)) as JsonValue[];
}

function actionFingerprint(actions: readonly JsonValue[]): string {
  return `position_action_${canonicalJsonHash(actions)}`;
}

function transactionHash(value: string | null): string | null {
  const normalized = value?.trim() ?? "";
  return /^0x[a-fA-F0-9]{64}$/.test(normalized)
    ? normalized.toLowerCase()
    : null;
}

function postconditionsFromChecks(
  checks: readonly PreparationFactCheck[],
): readonly JsonValue[] {
  return jsonValues(
    checks.flatMap((check) =>
      check.postcondition ? [check.postcondition] : [],
    ),
  );
}

function publicResult(operation: StoredPositionAction): PositionActionResult {
  const status =
    operation.status === "completed"
      ? "completed"
      : operation.status === "failed" || operation.status === "cancelled"
        ? "failed"
        : operation.status === "reconcile_required" ||
            operation.postconditionStatus === "failed" ||
            operation.postconditionStatus === "unavailable"
          ? "reconcile_required"
          : "in_progress";
  return {
    status,
    submissionFingerprint: operation.submissionFingerprint,
    reasonCodes:
      status === "reconcile_required" ? ["operation_reconcile_required"] : [],
  };
}

export class PositionActionRuntimeService {
  private readonly preparation: WalletPreparationRuntimeService;
  private readonly venueDrivers: PositionActionVenueRegistry;

  constructor(
    private readonly db: Pool,
    private readonly clock: () => Date = () => new Date(),
    venueDrivers: readonly PositionActionVenueDriver[] = [
      createPolymarketPositionActionVenueDriver(),
      createLimitlessPositionActionVenueDriver(),
    ],
    private readonly resolvePrivyReference: PrivyFundingReferenceResolver | null = createPrivyFundingReferenceResolver(
      {
        appId: process.env.PRIVY_APP_ID ?? "",
        appSecret: process.env.PRIVY_APP_SECRET ?? "",
      },
    ),
  ) {
    this.preparation = new WalletPreparationRuntimeService(db, clock);
    this.venueDrivers = new PositionActionVenueRegistry(venueDrivers);
  }

  private venueDriver(venueId: string): PositionActionVenueDriver {
    if (!this.venueDrivers.has(venueId)) {
      throw new PositionActionRuntimeError(
        "unsupported_position_action",
        `owner-bound redemption is unavailable for venue ${venueId}`,
      );
    }
    return this.venueDrivers.require(venueId);
  }

  private async loadPosition(
    userId: string,
    positionRef: string,
  ): Promise<StoredPositionContext> {
    const { rows } = await this.db.query<{
      id: string;
      size_raw: string;
      token_id: string;
      venue: string;
      wallet_address: string | null;
      position_contract: string;
      asset_context: unknown;
    }>(
      `
        select
          id,
          size::text as size_raw,
          token_id,
          venue,
          wallet_address,
          position_contract,
          asset_context
        from positions
        where user_id = $1
          and id = $2
          and position_scope = 'own'
        limit 1
      `,
      [userId, positionRef],
    );
    const row = rows[0];
    if (!row || !row.wallet_address) {
      throw new PositionActionRuntimeError(
        "position_not_found",
        "owned position was not found",
      );
    }
    this.venueDriver(row.venue);
    let assetContext = parsePolymarketAssetContext(row.asset_context);
    if (row.venue === "polymarket") {
      if (row.asset_context != null && !assetContext)
        throw new PositionActionRuntimeError(
          "unsupported_position_action",
          "Position asset context is malformed. Refresh the position.",
        );
      if (!assetContext) {
        const bindings = await fetchPolymarketAssetBindings(
          this.db,
          row.token_id,
          row.position_contract ||
            POLYMARKET_PROTOCOL_CONTRACTS.conditionalTokens,
        );
        if (bindings.length > 1)
          throw new PositionActionRuntimeError(
            "unsupported_position_action",
            "Position ledger has conflicting asset bindings.",
          );
        assetContext = bindings[0]
          ? polymarketContextFromBinding(bindings[0])
          : null;
        if (bindings.length && !assetContext)
          throw new PositionActionRuntimeError(
            "unsupported_position_action",
            "Position asset binding is malformed. Refresh the position.",
          );
      }
      if (
        positionStorageContract({
          venue: row.venue,
          tokenId: row.token_id,
          assetContext,
        }) !== (row.position_contract ?? "")
      )
        throw new PositionActionRuntimeError(
          "unsupported_position_action",
          "Position ledger does not match its canonical asset context.",
        );
    }
    return {
      id: row.id,
      sizeRaw: row.size_raw,
      tokenId: row.token_id,
      venueId: row.venue,
      walletAddress: ethers.getAddress(row.wallet_address),
      positionContract: row.position_contract ?? "",
      assetContext,
    };
  }

  private async loadMarket(
    position: StoredPositionContext,
  ): Promise<RedemptionMarketContext> {
    const rows = await fetchMarketsByTokenIds(this.db, {
      tokenIds: [position.tokenId],
      venue: position.venueId,
      includeTop: false,
      ...(position.assetContext
        ? {
            marketAssetBinding: {
              marketId: position.assetContext.marketId,
              side:
                position.assetContext.outcomeIndex === 0
                  ? ("YES" as const)
                  : ("NO" as const),
            },
          }
        : {}),
    });
    const exact = rows.filter(
      (row) =>
        row.venue === position.venueId && row.token_id === position.tokenId,
    );
    if (exact.length !== 1) {
      throw new PositionActionRuntimeError(
        "market_not_found",
        exact.length > 1
          ? "position token maps to multiple canonical markets"
          : "position token does not map to a canonical market",
      );
    }
    const exactMarket = exact[0];
    if (!exactMarket) {
      throw new PositionActionRuntimeError(
        "market_not_found",
        "canonical position market disappeared",
      );
    }
    const outcome = exactMarket.side?.toUpperCase();
    if (outcome !== "YES" && outcome !== "NO") {
      throw new PositionActionRuntimeError(
        "market_not_found",
        "position outcome could not be resolved to a canonical market side",
      );
    }
    return this.venueDriver(position.venueId).buildMarketContext(
      position.assetContext
        ? {
            ...exactMarket,
            condition_id: position.assetContext.conditionId,
            pm_neg_risk: position.assetContext.negRisk,
          }
        : exactMarket,
      outcome,
    );
  }

  private async collectEvidence(
    userId: string,
    positionRef: string,
  ): Promise<CollectedRedemptionEvidence> {
    const position = await this.loadPosition(userId, positionRef);
    const driver = this.venueDriver(position.venueId);
    const market = await this.loadMarket(position);
    const ownerPreparation = await this.preparation.resolveOwnerPreparation({
      accountId: userId,
      venueId: position.venueId,
      ownerAddress: position.walletAddress,
      marketContextId: market.marketId,
      marketClass: market.marketClass,
    });
    const preparation = ownerPreparation.frozen.preparation;
    const plan = await driver.buildPlan({ market, position });
    const operatorApproved = await driver.inspectOperatorApproval({
      market,
      ownerAddress: position.walletAddress,
      plan,
      signerAddress: ownerPreparation.wallet.walletAddress,
      userId,
    });
    const executionProfile = driver.resolveExecutionProfile({
      executionMode: preparation.executionMode,
      ownerAddress: position.walletAddress,
      topology: preparation.topology,
    });
    const now = this.clock();
    return {
      controllerWalletRef: ownerPreparation.wallet.id,
      driver,
      position,
      market,
      plan,
      executionAddress: ownerPreparation.wallet.walletAddress,
      executionMode: preparation.executionMode,
      evidence: {
        conditionalTokensAddress:
          plan.positionContract ?? driver.conditionalTokensAddress(),
        expiresAt: new Date(
          now.getTime() + POSITION_ACTION_TTL_MS,
        ).toISOString(),
        observedAt: now.toISOString(),
        operatorApproved,
        ownerBinding: preparation.binding,
        ownerMatchesBinding:
          normalizeAddress(preparation.binding.accountRef) ===
          normalizeAddress(position.walletAddress),
        plan,
        positionRef: position.id,
        topology: preparation.topology,
        topologySupported: executionProfile.topologySupported,
        unsupportedTopologyReason: executionProfile.unsupportedReason,
        externalHandoff: executionProfile.externalHandoff,
        venueId: position.venueId,
        walletInternal: ownerPreparation.wallet.isInternalWallet,
      },
    };
  }

  private executor(
    adapterId: string,
    collect: () => Promise<CollectedRedemptionEvidence>,
    capture?: (collected: CollectedRedemptionEvidence) => void,
  ): OwnerBoundPositionActionExecutor {
    return new OwnerBoundPositionActionExecutor(
      adapterId,
      REDEMPTION_POSITION_REQUIRED_CHECKS,
      async () => {
        const collected = await collect();
        capture?.(collected);
        return buildRedemptionPositionFacts(collected.evidence);
      },
      async (input) => ({
        status: "reconcile_required",
        submissionFingerprint: input.submissionFingerprint,
        reasonCodes: ["operation_reconcile_required"],
      }),
      this.clock,
    );
  }

  async inspect(
    userId: string,
    input: Omit<PositionActionInspectionInput, "accountId">,
  ): Promise<PositionActionReadiness> {
    if (input.action !== "redeem") {
      throw new PositionActionRuntimeError(
        "unsupported_position_action",
        "this runtime currently supports owner-bound redemption only",
      );
    }
    const driver = this.venueDriver(input.venueId);
    const collected = await this.collectEvidence(userId, input.positionRef);
    const readiness = await this.executor(
      driver.adapterId,
      async () => collected,
    ).inspect({ ...input, accountId: userId });
    const externalApproval =
      input.externalRedemptionApprovalVersion === 1 &&
      collected.executionMode === "web_client"
        ? externalRedemptionApproval({
            readiness,
            evidence: collected.evidence,
            controllerWalletRef: collected.controllerWalletRef,
          })
        : undefined;
    return externalApproval ? { ...readiness, externalApproval } : readiness;
  }

  async prepare(
    userId: string,
    input: Omit<PositionActionInspectionInput, "accountId"> &
      Readonly<{
        expectedInspectionRevision: string;
        idempotencyKey: string;
      }>,
  ): Promise<PreparedPositionAction> {
    if (input.action !== "redeem") {
      throw new PositionActionRuntimeError(
        "unsupported_position_action",
        "this runtime currently supports owner-bound redemption only",
      );
    }
    const replay = await fetchPositionActionByIdempotencyKey(this.db, {
      userId,
      venueId: input.venueId,
      action: input.action,
      positionRef: input.positionRef,
      ownerBindingId: input.ownerBindingId,
      inspectionRevision: input.expectedInspectionRevision,
      idempotencyKey: input.idempotencyKey,
    });
    if (replay) {
      if (
        input.externalRedemptionApprovalVersion === 1 &&
        replay.executionMode === "web_client" &&
        replay.status === "awaiting_user" &&
        replay.normalizedActions.some(
          (action) =>
            isRecord(action) && action.kind === "evm_transaction_batch",
        )
      ) {
        throw new PositionActionRuntimeError(
          "redemption_review_required",
          "Refresh the redemption review before continuing with this wallet",
        );
      }
      return preparedPositionActionFromStoredOperation(replay);
    }

    let captured: CollectedRedemptionEvidence | null = null;
    const driver = this.venueDriver(input.venueId);
    const correlationId = `position_action_${canonicalJsonHash({
      idempotencyKey: input.idempotencyKey,
      userId,
    }).slice(0, 32)}`;
    const executor = this.executor(
      driver.adapterId,
      () => this.collectEvidence(userId, input.positionRef),
      (collected) => {
        captured = collected;
      },
    );
    const actions = await executor.prepare({
      accountId: userId,
      action: input.action,
      actionOperationId: correlationId,
      venueId: input.venueId,
      positionRef: input.positionRef,
      ownerBindingId: input.ownerBindingId,
      expectedInspectionRevision: input.expectedInspectionRevision,
    });
    const collected = captured as CollectedRedemptionEvidence | null;
    if (!collected) {
      throw new PreparationContractError(
        "evidence_invalid",
        "position action evidence was not captured during preparation",
      );
    }
    const externalApprovalFlow =
      input.externalRedemptionApprovalVersion === 1 &&
      collected.executionMode === "web_client" &&
      !collected.evidence.walletInternal &&
      !collected.evidence.externalHandoff;
    if (
      externalApprovalFlow &&
      actions.some((action) => action.kind === "evm_transaction_batch")
    ) {
      throw new PositionActionRuntimeError(
        "redemption_operator_approval_required",
        "Confirm the redemption operator approval before preparing redemption",
      );
    }
    const facts = buildRedemptionPositionFacts(collected.evidence);
    const digest = `position_action_${canonicalJsonHash({
      actions,
      bindingId: collected.evidence.ownerBinding.bindingId,
      plan: collected.plan,
      positionRef: collected.position.id,
    })}`;
    const created = await createOrReplayPositionAction(this.db, {
      userId,
      marketId: collected.market.marketId,
      venueId: collected.position.venueId,
      action: "redeem",
      positionRef: collected.position.id,
      ownerBindingId: collected.evidence.ownerBinding.bindingId,
      ownerAddress: collected.position.walletAddress,
      executionWalletId: collected.evidence.ownerBinding.executionWalletId,
      executionAddress: collected.executionAddress,
      executionMode: collected.executionMode,
      inspectionRevision: input.expectedInspectionRevision,
      actionDigest: digest,
      idempotencyKey: input.idempotencyKey,
      status:
        collected.executionMode === "privy_delegated"
          ? "prepared"
          : "awaiting_user",
      planSnapshot: jsonObject({
        plan: collected.plan,
        marketClass: collected.market.marketClass,
        marketId: collected.market.marketId,
        outcome: collected.market.outcome,
        tokenId: collected.position.tokenId,
        positionContract: collected.position.positionContract ?? "",
        assetContext: collected.position.assetContext ?? null,
        positionSize: collected.position.sizeRaw,
      }),
      evidenceSnapshot: jsonObject({
        ...facts.evidence,
        ownerBinding: collected.evidence.ownerBinding,
      }),
      normalizedActions: jsonValues(actions),
      postconditions: postconditionsFromChecks(facts.checks),
      replaceUndispatchedExternalRedemptionBatch:
        externalApprovalFlow && collected.evidence.operatorApproved === true,
    });
    return created.replayed
      ? preparedPositionActionFromStoredOperation(created.operation)
      : {
          actions,
          controllerWalletRef: collected.controllerWalletRef,
          operation: created.operation,
          replayed: false,
        };
  }

  async operation(
    userId: string,
    operationId: string,
  ): Promise<StoredPositionAction | null> {
    return fetchPositionActionForUser(this.db, { userId, operationId }, true);
  }

  async claimSubmission(
    userId: string,
    operationId: string,
    embeddedDispatchProtocol?: "privy_position_v1",
  ): Promise<PositionActionSubmissionClaim> {
    const operation = await fetchPositionActionForUser(this.db, {
      userId,
      operationId,
    });
    if (!operation) {
      throw new PositionActionRuntimeError(
        "position_not_found",
        "position action operation was not found",
      );
    }
    return claimPositionActionSubmission(this.db, {
      userId,
      operationId,
      canonicalActionFingerprint: actionFingerprint(
        operation.normalizedActions,
      ),
      executorId: `position-action:${operation.executionMode}`,
      embeddedDispatchProtocol,
    });
  }

  async reportSubmission(
    userId: string,
    input: Readonly<{
      attemptNumber: number;
      errorCode: string | null;
      operationId: string;
      outcome: "ambiguous" | "failed" | "not_broadcast" | "submitted";
      submissionFingerprint: string | null;
    }>,
  ): Promise<StoredPositionAction> {
    const operation = await fetchPositionActionForUser(this.db, {
      userId,
      operationId: input.operationId,
    });
    if (!operation) {
      throw new PositionActionRuntimeError(
        "position_not_found",
        "position action operation was not found",
      );
    }
    const txHash = transactionHash(input.submissionFingerprint);
    const providerReference =
      operation.venueId === "polymarket" &&
      operation.executionMode === "venue_relayer" &&
      input.submissionFingerprint &&
      parsePolymarketRelayerTransactionReference(input.submissionFingerprint)
        ? input.submissionFingerprint.trim()
        : null;
    const privyReference =
      input.submissionFingerprint &&
      positionActionPrivyReference(
        input.submissionFingerprint,
        operation.executionMode,
      )
        ? input.submissionFingerprint.trim()
        : null;
    const submissionReference = txHash ?? providerReference ?? privyReference;
    if (
      (input.submissionFingerprint != null && !submissionReference) ||
      (input.outcome === "submitted" && !submissionReference) ||
      ((input.outcome === "failed" || input.outcome === "not_broadcast") &&
        input.submissionFingerprint != null)
    ) {
      throw new PositionActionRuntimeError(
        "invalid_submission",
        "position action submission report has an invalid transaction reference",
      );
    }
    return recordPositionActionSubmission(this.db, {
      userId,
      operationId: input.operationId,
      attemptNumber: input.attemptNumber,
      outcome: input.outcome,
      submissionFingerprint: submissionReference,
      errorCode: input.errorCode,
    });
  }

  private async finishEffects(
    operation: StoredPositionAction,
  ): Promise<StoredPositionAction> {
    let current = operation;
    if (current.status !== "completed" || !current.submissionFingerprint) {
      return current;
    }
    current = await completePositionActionEffect(this.db, {
      userId: current.userId,
      operationId: current.id,
      effectKind: "activity",
      evidence: {
        projection: "position_action_operations",
        transactionHash: current.submissionFingerprint,
      },
    });
    // Preserve completed legacy notifications across a retry/rollout without
    // skipping a still-incomplete activity projection.
    const notificationFacts = await fetchPositionActionNotificationFacts(
      this.db,
      current.userId,
      current.id,
    );
    if (notificationFacts.existingDedupeKey) {
      return completePositionActionEffect(this.db, {
        userId: current.userId,
        operationId: current.id,
        effectKind: "notification",
        evidence: { dedupeKey: notificationFacts.existingDedupeKey },
      });
    }
    const plan = isRecord(current.planSnapshot.plan)
      ? current.planSnapshot.plan
      : null;
    const payoutRaw =
      notificationFacts.actualPayoutRaw ??
      (typeof plan?.expectedPayoutRaw === "string"
        ? plan.expectedPayoutRaw
        : null);
    const notificationInput = buildRedemptionNotification({
      userId: current.userId,
      positionActionId: current.id,
      positionId: current.positionRef,
      positionContract:
        typeof plan?.positionContract === "string"
          ? plan.positionContract.toLowerCase()
          : undefined,
      venue: current.venueId,
      amountUsd:
        payoutRaw && /^(0|[1-9][0-9]*)$/.test(payoutRaw)
          ? Number(payoutRaw) / 1_000_000
          : null,
      marketId: current.marketId,
      tokenId:
        typeof current.planSnapshot.tokenId === "string"
          ? current.planSnapshot.tokenId
          : null,
      txHash: current.submissionFingerprint,
      walletAddress: current.ownerAddress,
    });
    const notification = await createNotificationSafe(
      this.db,
      {
        ...notificationInput,
        replaceExisting: true,
      },
      undefined,
      { publish: false },
    );
    if (!notification) {
      return failPositionActionEffect(this.db, {
        userId: current.userId,
        operationId: current.id,
        effectKind: "notification",
        errorCode: "redemption_notification_failed",
      });
    }
    return completePositionActionEffect(this.db, {
      userId: current.userId,
      operationId: current.id,
      effectKind: "notification",
      evidence: {
        dedupeKey: notificationInput.dedupeKey ?? null,
      },
    });
  }

  async reconcile(
    userId: string,
    operationId: string,
  ): Promise<PositionActionResult> {
    let operation = await this.operation(userId, operationId);
    if (!operation) {
      throw new PositionActionRuntimeError(
        "position_not_found",
        "position action operation was not found",
      );
    }
    if (operation.status === "completed") {
      operation = await this.finishEffects(operation);
      return publicResult(operation);
    }
    if (operation.status === "failed" || operation.status === "cancelled") {
      return publicResult(operation);
    }
    if (
      (operation.status === "submitting" ||
        operation.status === "reconcile_required") &&
      !operation.submissionFingerprint
    ) {
      operation = await markStalePositionActionClaimForRecovery(this.db, {
        userId,
        operationId,
        staleBefore: new Date(
          this.clock().getTime() - POSITION_ACTION_SUBMISSION_REPORT_GRACE_MS,
        ),
      });
      if (operation.status === "failed") return publicResult(operation);
      if (
        !operation.submissionFingerprint &&
        operation.broadcastMayHaveOccurred
      ) {
        operation = await recoverMissingPositionSubmission(
          this.db,
          operation,
          operation.venueId === "polymarket" &&
            isRecord(operation.planSnapshot.plan) &&
            operation.planSnapshot.plan.executionKind === "protocol_router"
            ? POLYMARKET_PROTOCOL_CONTRACTS.positionManager
            : this.venueDriver(operation.venueId).conditionalTokensAddress(),
        );
      }
    }
    const submissionReference = operation.submissionFingerprint;
    let txHash = transactionHash(submissionReference);
    if (operation.broadcastMayHaveOccurred && submissionReference && !txHash) {
      const privyReference =
        parsePrivyFundingTransactionReference(submissionReference);
      const plan = isRecord(operation.planSnapshot.plan)
        ? operation.planSnapshot.plan
        : null;
      // A provider acceptance is not receipt success. Resolve the hash, then
      // retain the existing owner/plan/receipt and payout verification below.
      const resolved = privyReference
        ? await resolvePositionActionPrivyHash({
            reference: submissionReference,
            executionMode: operation.executionMode,
            chainId: plan?.chainId,
            resolve: this.resolvePrivyReference,
          })
        : await this.venueDriver(
            operation.venueId,
          ).resolveSubmissionTransactionHash?.(submissionReference);
      if (resolved) {
        operation = await bindPositionActionSubmissionTransactionHash(this.db, {
          userId,
          operationId,
          expectedSubmissionReference: submissionReference,
          transactionHash: resolved,
        });
        txHash = resolved;
      }
    }
    if (!operation.broadcastMayHaveOccurred || !txHash) {
      return {
        status: operation.broadcastMayHaveOccurred
          ? "reconcile_required"
          : "in_progress",
        submissionFingerprint: operation.submissionFingerprint,
        reasonCodes: operation.broadcastMayHaveOccurred
          ? ["operation_reconcile_required"]
          : [],
      };
    }
    const driver = this.venueDriver(operation.venueId);
    const plan = isRecord(operation.planSnapshot.plan)
      ? (operation.planSnapshot.plan as RedemptionPlan)
      : null;
    if (!plan) {
      return {
        status: "reconcile_required",
        submissionFingerprint: operation.submissionFingerprint,
        reasonCodes: ["operation_reconcile_required"],
      };
    }
    const checkedAtMs = this.clock().getTime();
    const receipt = await driver.observeReceipt({
      ownerAddress: operation.ownerAddress,
      plan,
      transactionHash: txHash,
      operation,
      submissionStartedAt:
        (await fetchPositionActionSubmissionStartedAt(this.db, {
          userId,
          operationId,
        })) ?? undefined,
      conditionalTokensAddress:
        plan.positionContract ?? driver.conditionalTokensAddress(),
    });
    const payoutSeen =
      receipt?.evidence.finality === "mined" &&
      receipt.succeeded &&
      receipt.actualPayoutRaw !== null &&
      receipt.expectedPayoutRaw !== null &&
      BigInt(receipt.actualPayoutRaw) > 0n &&
      BigInt(receipt.actualPayoutRaw) >= BigInt(receipt.expectedPayoutRaw);
    if (
      operation.venueId === "limitless" &&
      operation.action === "redeem" &&
      (operation.status === "submitted" ||
        operation.status === "reconcile_required") &&
      operation.submissionFingerprint &&
      (!receipt || receipt.evidence.finality === "mined")
    ) {
      await recordPositionActionPayoutObservation(this.db, {
        userId,
        operationId,
        submissionFingerprint: operation.submissionFingerprint,
        checkedAtMs,
        seen: payoutSeen,
      });
    }
    if (!receipt) return publicResult(operation);
    if (receipt.evidence.finality === "mined") {
      // Provisional evidence does not authorize the ledger effects.
      const current = publicResult(operation);
      return payoutSeen
        ? { ...current, confirmationStage: "payout_seen_awaiting_finality" }
        : current;
    }
    if (receipt.evidence.receiptPrecedesClaim === true) {
      operation = await quarantinePreClaimPositionActionReference(this.db, {
        userId,
        operationId,
        expectedTransactionHash: txHash,
        receiptEvidence: receipt.evidence,
      });
      return publicResult(operation);
    }
    operation = await recordPositionActionReceipt(this.db, {
      userId,
      operationId,
      receipt: receipt.succeeded ? "success" : "reverted",
      receiptEvidence: receipt.evidence,
      errorCode: receipt.succeeded ? null : "position_action_reverted",
    });
    if (!receipt.succeeded) return publicResult(operation);
    const expected =
      receipt.expectedPayoutRaw &&
      /^(0|[1-9][0-9]*)$/.test(receipt.expectedPayoutRaw)
        ? BigInt(receipt.expectedPayoutRaw)
        : null;
    const actual =
      receipt.actualPayoutRaw &&
      /^(0|[1-9][0-9]*)$/.test(receipt.actualPayoutRaw)
        ? BigInt(receipt.actualPayoutRaw)
        : null;
    if (expected == null || actual == null || actual < expected) {
      operation = await recordPositionActionPostconditions(this.db, {
        userId,
        operationId,
        status: "unavailable",
        errorCode: "redemption_payout_unverified",
      });
      return publicResult(operation);
    }
    operation = await completePositionActionEffect(this.db, {
      userId,
      operationId,
      effectKind: "collateral_refresh",
      evidence: {
        actualPayoutRaw: actual.toString(),
        expectedPayoutRaw: expected.toString(),
        transactionHash: txHash,
      },
    });
    try {
      await driver.refreshPositions({
        db: this.db,
        userId,
        walletAddress: operation.ownerAddress,
        tokenId:
          typeof operation.planSnapshot.tokenId === "string"
            ? operation.planSnapshot.tokenId
            : undefined,
        receiptBlock:
          typeof receipt.evidence.blockNumber === "number"
            ? receipt.evidence.blockNumber
            : undefined,
      });
    } catch {
      operation = await failPositionActionEffect(this.db, {
        userId,
        operationId,
        effectKind: "position_refresh",
        errorCode: "redemption_position_refresh_failed",
      });
      operation = await recordPositionActionPostconditions(this.db, {
        userId,
        operationId,
        status: "unavailable",
        errorCode: "redemption_position_refresh_failed",
      });
      return publicResult(operation);
    }
    operation = await completePositionActionEffect(this.db, {
      userId,
      operationId,
      effectKind: "position_refresh",
      evidence: {
        positionRef: operation.positionRef,
        transactionHash: txHash,
      },
    });
    const refreshed = await this.loadPosition(userId, operation.positionRef);
    // Exact V2 consumption is proven by the receipt, not by total owner balance
    // becoming zero: other fills can legitimately remain after this redemption.
    const positionReconciled =
      plan.executionKind === "protocol_router"
        ? receipt.evidence.positionConsumptionVerified === true &&
          refreshed.tokenId === operation.planSnapshot.tokenId &&
          refreshed.positionContract ===
            (plan.positionContract?.toLowerCase() ?? "") &&
          refreshed.assetContext != null &&
          canonicalJsonEqual(
            refreshed.assetContext,
            parsePolymarketAssetContext(plan.assetContext),
          )
        : ZERO_POSITION_RE.test(refreshed.sizeRaw);
    operation = await recordPositionActionPostconditions(this.db, {
      userId,
      operationId,
      status: positionReconciled ? "satisfied" : "unavailable",
      errorCode: positionReconciled
        ? null
        : "redemption_position_not_reconciled",
    });
    operation = await this.finishEffects(operation);
    return publicResult(operation);
  }
}
