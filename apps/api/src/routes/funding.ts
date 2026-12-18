import type {
  FastifyInstance,
  FastifyPluginAsync,
  FastifyReply,
  FastifyRequest,
  preHandlerHookHandler,
} from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z as schema } from "zod";

import { createAuthMiddleware } from "../auth.js";
import { pool } from "../db.js";
import { env } from "../env.js";
import { buildAccountValueReadModel } from "../account-value/runtime-service.js";
import { stableOpaqueId } from "../account-value/canonical.js";
import { LimitlessClobFeeError } from "../services/limitless-clob-fees.js";
import type {
  FundingCommitRequest,
  FundingDestinationOption,
  FundingDiscoveryRequest,
  FundingQuoteRequest,
  FundingQuoteSummary,
  IntentLiquidityProjection,
  NormalizedAction,
  PreparationPurpose,
} from "../funding/domain/types.js";
import { parseMoneyJson } from "../funding/domain/money-json.js";
import { sameAsset } from "../funding/domain/asset-identity.js";
import { needsManualSellApprovalRecovery } from "../funding/preparation/approval-receipt.js";
import { expiredLimitlessBuyConnectSigner } from "../funding/preparation/limitless-buy-reconnect.js";
import { replaceableLimitlessSellApproval } from "../funding/preparation/limitless-sell-approval-replacement.js";
import type { PreparationResult } from "../funding/domain/contracts.js";
import { FundingPlannerError } from "../funding/planner/money.js";
import {
  FundingPlanningRuntime,
  type FundingDestinationQuery,
} from "../funding/planner/runtime-service.js";
import { preflightTrustedTradeShortfall } from "../funding/planner/trade-shortfall-preflight.js";
import {
  readFundingExecutionPreflight,
  type FundingExecutionPreflight,
} from "../funding/execution/operation-execution-preflight.js";
import {
  FundingReceiveSessionSelectionConflictError,
  FundingReceiveSessionService,
  type FundingReceiveSessionResponse,
  type OpenFundingReceiveSessionRequest,
} from "../funding/receive/receive-session-service.js";
import type { FundingReceiveOptionsResponse } from "../funding/receive/receive-option-catalog.js";
import { PreparationContractError } from "../funding/preparation/core-adapter.js";
import type { DestinationInspectionTrace } from "../funding/preparation/runtime-service.js";
import type { FundingActionFailureCode } from "../funding/execution/action-report.js";
import { WithdrawalDestinationError } from "../funding/execution/withdrawal-destination-runtime.js";
import {
  submitSafeFundingAction,
  SafeFundingSubmissionUnknownError,
  type SafeFundingSubmitInput,
} from "../funding/execution/safe-funding-submission.js";
import { cancelFundingOperationForUser } from "../funding/reconciliation/funding-operation-cancellation.js";
import {
  FundingPersistenceError,
  FundingSourceCapacityChangedError,
  type FundingOperationRow,
} from "../funding/persistence/funding-operation-repository.js";
import {
  fetchFundingConsumerReservationForUser,
  type FundingConsumerReservation,
  type FundingOperationStep,
} from "../funding/persistence/funding-evidence-repository.js";
import type {
  FundingPreparationActionReport,
  FundingPreparationRun,
  FundingPreparationAdmissionResult,
} from "../funding/persistence/funding-preparation-run-repository.js";
import { checkRateLimit } from "../lib/rate-limit.js";
import {
  fundingApiErrorResponseSchema,
  fundingCommitRequestSchema,
  fundingCapabilitiesResponseSchema,
  fundingDestinationsQuerySchema,
  fundingDestinationsResponseSchema,
  fundingLiquidityResponseSchema,
  fundingTradeShortfallPreflightRequestSchema,
  fundingTradeShortfallPreflightResponseSchema,
  fundingDiscoveryRequestSchema,
  fundingOperationParamsSchema,
  fundingOperationActionParamsSchema,
  fundingOperationActionPrepareResponseSchema,
  fundingOperationActionPrepareRequestSchema,
  fundingOperationActionReportRequestSchema,
  fundingOperationActionReportResponseSchema,
  fundingOperationResponseSchema,
  fundingOperationsQuerySchema,
  fundingOperationsResponseSchema,
  fundingQuoteRequestSchema,
  fundingQuoteResponseSchema,
  fundingPreparationInspectRequestSchema,
  fundingPreparationInspectResponseSchema,
  fundingPreparationActionParamsSchema,
  fundingPreparationActionReportRequestSchema,
  fundingPreparationAdmissionRequestSchema,
  fundingPreparationAdmissionResponseSchema,
  fundingPreparationPrepareRequestSchema,
  fundingPreparationPrepareResponseSchema,
  fundingPreparationRunParamsSchema,
  fundingPreparationRunResponseSchema,
  fundingReceiveSessionOpenRequestSchema,
  fundingReceiveSessionSelectionConflictResponseSchema,
  fundingReceiveOptionsResponseSchema,
  fundingReceiveReceiptParamsSchema,
  fundingReceiveReceiptReviewQuoteResponseSchema,
  fundingReceiveSessionParamsSchema,
  fundingReceiveSessionResponseSchema,
  fundingReceiveSessionWithDepositStatusResponseSchema,
  fundingValidationErrorResponseSchema,
  fundingWithdrawalDestinationParamsSchema,
  fundingWithdrawalDestinationRequestSchema,
  fundingWithdrawalDestinationResponseSchema,
  fundingWithdrawalDestinationRevokeResponseSchema,
  externalIngressInstructionSchema,
} from "../schemas/funding.js";
import { createApiTradingApplicationService } from "../services/api-trading-service.js";

const DEFAULT_FUNDING_REQUESTS_PER_MINUTE = 30;
const ACTIVE_FUNDING_READ_REQUESTS_PER_MINUTE = 180;

const FUNDING_REQUEST_LIMITS_BY_ENDPOINT: Readonly<Record<string, number>> = {
  operation: ACTIVE_FUNDING_READ_REQUESTS_PER_MINUTE,
  "receive-session-read": ACTIVE_FUNDING_READ_REQUESTS_PER_MINUTE,
};

export function fundingRequestsPerMinute(endpoint: string): number {
  return (
    FUNDING_REQUEST_LIMITS_BY_ENDPOINT[endpoint] ??
    DEFAULT_FUNDING_REQUESTS_PER_MINUTE
  );
}

export type FundingRouteDependencies = Readonly<{
  withdrawalCapacity?: FundingPlanningRuntime["withdrawalCapacity"];
  authenticate: preHandlerHookHandler;
  rateLimit(userId: string, endpoint: string): Promise<boolean>;
  capabilities(userId: string): Promise<
    Readonly<{
      fundingApiVersion: 1;
      receiveSessionsVersion: 1;
      creationMode: "off" | "on";
      destinationVenues: readonly string[];
      supportedActionKinds: readonly (
        | "add_funds"
        | "trade_shortfall"
        | "convert_asset"
        | "withdrawal"
        | "redeem"
      )[];
    }>
  >;
  registerWithdrawalDestination(
    userId: string,
    request: Readonly<{
      asset: Readonly<{
        networkId: string;
        assetId: string;
        decimals: number;
      }>;
      address: string;
    }>,
  ): Promise<
    Readonly<{
      recipientId: string;
      networkId: string;
      asset: Readonly<{
        networkId: string;
        assetId: string;
        decimals: number;
      }>;
      safeAddress: string;
      addressFingerprint: string;
      validatedAt: string;
      expiresAt: string;
      validationPolicyVersion: number;
      replayed: boolean;
    }>
  >;
  revokeWithdrawalDestination(
    userId: string,
    recipientId: string,
  ): Promise<
    Readonly<{
      recipientId: string;
      revoked: true;
      revokedAt: string | null;
    }>
  >;
  destinations(
    userId: string,
    query: FundingDestinationQuery,
    trace?: DestinationInspectionTrace,
  ): Promise<readonly FundingDestinationOption[]>;
  receiveOptions(userId: string): Promise<FundingReceiveOptionsResponse>;
  inspectPreparation(
    userId: string,
    request: Readonly<{
      venueBindingOptionId: string;
      purpose: PreparationPurpose;
      marketContextId: string | null;
      marketClass: string | null;
      positionActionRef?: string | null;
      controllerWalletRef?: string | null;
      limitlessMarketBuyRaw?: string;
      limitlessTakerSellFeePreparationVersion?: 1;
    }>,
  ): Promise<PreparationResult>;
  prepare(
    userId: string,
    request: Readonly<{
      venueBindingOptionId: string;
      purpose: PreparationPurpose;
      marketContextId: string | null;
      marketClass: string | null;
      positionActionRef?: string | null;
      controllerWalletRef?: string | null;
      operationId?: string;
      expectedInspectionRevision: string;
      admissionProtocolVersion?: 1;
      replaceApprovalRunId?: string;
      limitlessMarketBuyRaw?: string;
      limitlessTakerSellFeePreparationVersion?: 1;
    }>,
    validateNewActions?: (actions: readonly NormalizedAction[]) => void,
  ): Promise<FundingPreparationRun>;
  admitPreparationAction(
    userId: string,
    input: Readonly<{ runId: string; actionId: string; requestKey: string }>,
  ): Promise<FundingPreparationAdmissionResult>;
  preparationRun(
    userId: string,
    runId: string,
  ): Promise<FundingPreparationRun | null>;
  reportPreparationAction(
    userId: string,
    input: Readonly<{
      runId: string;
      actionId: string;
      report: FundingPreparationActionReport;
    }>,
  ): Promise<FundingPreparationRun>;
  reconcilePreparationRun(
    userId: string,
    runId: string,
  ): Promise<FundingPreparationRun | null>;
  liquidity(
    userId: string,
    request: FundingDiscoveryRequest,
  ): Promise<IntentLiquidityProjection>;
  tradeShortfallPreflight(
    userId: string,
    request: FundingDiscoveryRequest,
  ): Promise<
    Readonly<{
      additionalDestinationAmount: FundingDiscoveryRequest["requestedDestinationAmount"];
      fundingRequired: boolean;
      liquidity: IntentLiquidityProjection | null;
    }>
  >;
  quote(
    userId: string,
    request: FundingQuoteRequest,
  ): Promise<FundingQuoteSummary>;
  commit(
    userId: string,
    request: FundingCommitRequest,
  ): Promise<Readonly<{ operation: FundingOperationRow; replayed: boolean }>>;
  operation(
    userId: string,
    operationId: string,
  ): Promise<FundingOperationRow | null>;
  operationSteps(
    userId: string,
    operationId: string,
  ): Promise<readonly FundingOperationStep[]>;
  executionPreflight?(
    userId: string,
    operation: FundingOperationRow,
    steps: readonly FundingOperationStep[],
  ): Promise<FundingExecutionPreflight>;
  consumerReservation(
    userId: string,
    operationId: string,
  ): Promise<FundingConsumerReservation | null>;
  operations(
    userId: string,
    input: Readonly<{ limit: number; before: Date | null }>,
  ): Promise<readonly FundingOperationRow[]>;
  cancelOperation(
    userId: string,
    operationId: string,
  ): Promise<FundingOperationRow>;
  prepareOperationAction(
    userId: string,
    input: Readonly<{
      operationId: string;
      stepId: string;
      submissionProtocols?: { safe?: 1; embedded?: 1; solana?: 1 };
    }>,
  ): Promise<
    Readonly<{
      attemptId: string;
      action: NormalizedAction;
      actionFingerprint: string;
      controllerWalletRef: string;
      executorId: string;
      executionMode: "web_client" | "privy_authorization" | "venue_relayer";
      payerRequirement: "user" | "privy_sponsor" | "provider";
      sponsorshipPolicyId: string | null;
      safeSubmission?: Readonly<{ version: 1; expiresAt: string }>;
      embeddedSubmission?: Readonly<{ version: 1; expiresAt: string }>;
      solanaSigningContext?: Readonly<{
        blockhash: string;
        lastValidBlockHeight: number;
      }>;
    }>
  >;
  submitSafeOperationAction?(
    userId: string,
    input: SafeFundingSubmitInput,
  ): Promise<{ transactionReference: string }>;
  reportOperationAction(
    userId: string,
    input: Readonly<{
      operationId: string;
      stepId: string;
      attemptId: string;
      outcome: "submitted" | "ambiguous" | "failed" | "cancelled";
      signedTransaction?: string;
      transactionReference: string | null;
      failureCode: FundingActionFailureCode | null;
      actualCosts: Readonly<{ networkFeeRaw: string | null }>;
    }>,
  ): Promise<
    Readonly<{
      accepted: true;
      stepState: "submitted" | "reconcile_required" | "failed" | "cancelled";
    }>
  >;
  openReceiveSession(
    userId: string,
    request: OpenFundingReceiveSessionRequest,
  ): Promise<FundingReceiveSessionResponse>;
  receiveSession(
    userId: string,
    receiveSessionId: string,
  ): Promise<FundingReceiveSessionResponse | null>;
  cancelReceiveSession(
    userId: string,
    receiveSessionId: string,
  ): Promise<FundingReceiveSessionResponse | null>;
  reviewReceiveReceipt(
    userId: string,
    receiveSessionId: string,
    receiptId: string,
  ): ReturnType<FundingReceiveSessionService["reviewQuote"]>;
  commitReceiveReceiptReview(
    userId: string,
    receiveSessionId: string,
    receiptId: string,
    request: FundingCommitRequest,
  ): Promise<Readonly<{ operation: FundingOperationRow; replayed: boolean }>>;
}>;

function publicOperation(operation: FundingOperationRow) {
  return {
    operationId: operation.id,
    purpose: operation.purpose,
    status: operation.status,
    progressStage: operation.progressStage,
    experienceMode: operation.experienceMode,
    planKind: operation.planKind,
    venueId: operation.venueId,
    requestedSourceAmount: parseMoneyJson(operation.requestedSourceAmount),
    requestedDestinationAmount: parseMoneyJson(
      operation.requestedDestinationAmount,
    ),
    actualSourceAmount: parseMoneyJson(operation.actualSourceAmount),
    actualDestinationAmount: parseMoneyJson(operation.actualDestinationAmount),
    errorCode: operation.errorCode,
    recoveryMode: operation.recoveryMode,
    version: operation.version,
    createdAt: operation.createdAt.toISOString(),
    updatedAt: operation.updatedAt.toISOString(),
    expiresAt: operation.expiresAt.toISOString(),
    completedAt: operation.completedAt?.toISOString() ?? null,
  };
}

function summarizeSellReadiness(
  options: readonly FundingDestinationOption[],
  trace: DestinationInspectionTrace,
) {
  if (trace.marketResolved === false)
    return {
      status: "unavailable" as const,
      reasonCodes: ["sell_market_unresolved"],
    };
  if (options.filter((option) => option.selectable).length > 1)
    return {
      status: "selection_required" as const,
      reasonCodes: ["sell_destination_ambiguous"],
    };
  const ready = options.some(
    (option) => option.selectable && option.preparationStatus === "ready",
  );
  if (ready && trace.positionTransferRequired)
    return {
      status: "setup_required" as const,
      reasonCodes: ["position_funder_transfer_required"],
    };
  const setup = options.filter(
    (option) =>
      option.selectable &&
      (option.preparationStatus === "setup_required" ||
        option.preparationStatus === "user_action_required"),
  );
  const status = ready
    ? ("ready" as const)
    : setup.length
      ? ("setup_required" as const)
      : ("unavailable" as const);
  const relevant = setup.length ? setup : options;
  const reasonCodes: string[] = ready
    ? []
    : [...new Set(relevant.flatMap((option) => option.reasonCodes))];
  if (!ready && !reasonCodes.length) {
    if (
      trace.failureCodes?.length === 1 &&
      trace.failureCodes[0] === "binding_mismatch"
    )
      reasonCodes.push("position_owner_mismatch");
    else if (trace.failed) reasonCodes.push("sell_inspection_unavailable");
    else reasonCodes.push("sell_destination_no_match");
  }
  return { status, reasonCodes: reasonCodes.slice(0, 24) };
}

// Compatibility only, never an identity or authorization check. These builds
// cannot consume a Safe admission or submit a Limitless buy below $1.
function needsLegacyIosBuyCompatibility(request: FastifyRequest): boolean {
  return /^Hunch\/(?:87|88|89) CFNetwork\//.test(
    request.headers["user-agent"] ?? "",
  );
}

function legacyIosBuyLiquidity(
  request: FundingDiscoveryRequest,
  liquidity: IntentLiquidityProjection,
): IntentLiquidityProjection {
  if (
    liquidity.venueId === "limitless" &&
    liquidity.suggestedMarketBuy &&
    liquidity.suggestedMarketBuy.amountUsdCents < 100
  )
    return { ...liquidity, suggestedMarketBuy: undefined };

  // Build 89 recognizes a short route only when minimum_output_not_met is
  // the sole source reason. A fee warning is advisory, never a blocker.
  // Keep the planner snapshot, fees and all executable options unchanged.
  const now = Date.now();
  if (
    request.purpose !== "trade_shortfall" ||
    request.consumerIntent?.side !== "BUY" ||
    request.consumerIntent.venueId !== "polymarket" ||
    liquidity.venueId !== "polymarket" ||
    liquidity.mode !== "unavailable" ||
    liquidity.freshness !== "fresh" ||
    liquidity.completeness !== "complete" ||
    liquidity.errors.length ||
    !(Date.parse(liquidity.expiresAt) > now) ||
    !liquidity.reasonCodes.includes("insufficient_liquidity") ||
    !liquidity.reasonCodes.includes("provider_quote_rejected") ||
    liquidity.reasonCodes.some(
      (code) =>
        ![
          "insufficient_liquidity",
          "provider_quote_rejected",
          "destination_setup_required",
        ].includes(code),
    ) ||
    !liquidity.sourceOptions.length ||
    !liquidity.sourceOptions.every((option) => {
      const minimum = option.minimumDestination;
      return (
        !option.selectable &&
        option.reasonCodes.includes("minimum_output_not_met") &&
        option.reasonCodes.every(
          (code) =>
            code === "minimum_output_not_met" ||
            code === "funding_cost_warning",
        ) &&
        Date.parse(option.expiresAt) > now &&
        minimum &&
        sameAsset(minimum.asset, liquidity.collateralAsset) &&
        BigInt(minimum.raw) > 0n &&
        BigInt(minimum.raw) < BigInt(liquidity.shortfallRaw)
      );
    })
  )
    return liquidity;
  return {
    ...liquidity,
    sourceOptions: liquidity.sourceOptions.map((option) => ({
      ...option,
      reasonCodes: ["minimum_output_not_met"],
    })),
  };
}

class UnsupportedSafeBuy extends PreparationContractError {
  constructor() {
    super(
      "preparation_unavailable",
      "This app version cannot approve a Polymarket Safe purchase. Review it in the Hunch web app.",
    );
  }
}

function validateLegacyIosBuy(actions: readonly NormalizedAction[]) {
  if (
    actions.some(
      (action) =>
        action.kind === "external_handoff" &&
        action.handoffKind === "polymarket_proxy_execute" &&
        action.payload.topology === "safe_1_1",
    )
  ) {
    throw new UnsupportedSafeBuy();
  }
}

// A same-amount review restores its saved run before it can call prepare.
// Only its grant window has expired: the historical dispatch is still
// ambiguous. This read never authorizes or replaces anything. A new prepare
// must still prove the missing delegation and recheck all wallet evidence.
function readPreparationRun(
  request: FastifyRequest,
  run: FundingPreparationRun,
) {
  const view = publicPreparationRun(run);
  return needsLegacyIosBuyCompatibility(request) &&
    expiredLimitlessBuyConnectSigner(run)
    ? { ...view, status: "expired" as const, journalStatus: run.status }
    : view;
}

function publicPreparationRun(run: FundingPreparationRun) {
  if (!run.controllerWalletRef) {
    throw new FundingPersistenceError(
      "invalid_state_transition",
      "funding preparation run is not materialized",
    );
  }
  const requiresAdmission = run.request.executionJournal?.version === 1;
  const manualRecovery =
    !run.readinessSource && needsManualSellApprovalRecovery(run);
  return {
    runId: run.runId,
    status: run.readinessSource ? ("succeeded" as const) : run.status,
    ...(run.readinessSource
      ? { readinessSource: run.readinessSource, journalStatus: run.status }
      : {}),
    inspectionRevision: run.inspectionRevision,
    actions:
      requiresAdmission || manualRecovery
        ? []
        : run.actions.map((attempt) => attempt.action),
    actionAttempts: run.actions.map((attempt) => {
      const grant = run.request.executionJournal?.admissions[attempt.actionId];
      const nonDispatchProven =
        requiresAdmission &&
        run.request.purpose === "sell" &&
        /^limitless:\d+$/.test(run.request.marketContextId ?? "") &&
        grant?.delivery === "embedded" &&
        !attempt.broadcastMayHaveOccurred &&
        !attempt.transactionReference &&
        ((attempt.state === "cancelled" &&
          grant.phase === "not_started" &&
          attempt.report?.serverDispatchNotStarted === true) ||
          (run.status === "expired" &&
            attempt.state === "action_required" &&
            grant.phase === "reserved"));
      return {
        actionId: attempt.actionId,
        ordinal: attempt.ordinal,
        actionFingerprint: attempt.actionFingerprint,
        action: requiresAdmission || manualRecovery ? null : attempt.action,
        state: attempt.state,
        broadcastMayHaveOccurred: attempt.broadcastMayHaveOccurred,
        transactionReference: attempt.transactionReference,
        reportedAt: attempt.reportedAt?.toISOString() ?? null,
        resolvedAt: attempt.resolvedAt?.toISOString() ?? null,
        ...(nonDispatchProven ? { nonDispatchProven: true as const } : {}),
      };
    }),
    controllerWalletRef: run.controllerWalletRef,
    expiresAt: run.expiresAt.toISOString(),
    resolvedAt: run.resolvedAt?.toISOString() ?? null,
    replayed: run.replayed,
    ...(manualRecovery
      ? {
          recovery: {
            code: "approval_reference_missing" as const,
            automaticPolling: false as const,
            ...(replaceableLimitlessSellApproval(run)
              ? { replacementRequiresConfirmation: true as const }
              : {}),
          },
        }
      : {}),
    ...(run.request.limitlessMarketBuyRaw !== undefined ||
    run.request.limitlessTakerSellFeePreparationVersion === 1
      ? { limitlessFeePreparation: true as const }
      : {}),
    admissionProtocolVersion: requiresAdmission ? (1 as const) : null,
  };
}

function publicIngress(operation: FundingOperationRow) {
  const parsed = externalIngressInstructionSchema.safeParse(
    operation.sourceSnapshot?.ingress,
  );
  return parsed.success ? parsed.data : null;
}

function publicConsumerReservation(
  reservation: FundingConsumerReservation | null,
) {
  return reservation
    ? {
        operationId: reservation.operationId,
        reservationId: reservation.reservationId,
        rawAmount: reservation.rawAmount,
        asset: reservation.asset,
        consumerIntent: reservation.consumerIntent,
        expiresAt: reservation.expiresAt.toISOString(),
      }
    : null;
}

function publicOperationStep(step: FundingOperationStep) {
  return {
    stepId: step.id,
    ordinal: step.ordinal,
    kind: step.stepKind,
    state: step.state,
    dependsOnStepId: step.dependsOnStepId,
    dependencyState: step.dependencyState,
    actionable: step.actionable === true,
  };
}

function publicOperationSteps(steps: readonly FundingOperationStep[]) {
  return steps
    .filter(
      (step) =>
        !(
          step.state === "planned" &&
          step.actionValidationResult.activation === "after_verified_ingress"
        ),
    )
    .map(publicOperationStep);
}

/**
 * Funding mutations return the result just written by the common reducer. The
 * reducer derived that result from facts under the mutation lock; the action
 * rows below are independently projector-backed. Ordinary GET/list reads use
 * the runtime's projector-backed read model as well.
 */
async function publicProjectedOperationResponse(
  dependencies: FundingRouteDependencies,
  userId: string,
  operation: FundingOperationRow,
) {
  const steps = await dependencies.operationSteps(userId, operation.id);
  return {
    operation: publicOperation(operation),
    steps: publicOperationSteps(steps),
    executionPreflight: dependencies.executionPreflight
      ? await dependencies.executionPreflight(userId, operation, steps)
      : null,
    ingress: publicIngress(operation),
  };
}

function errorStatus(error: unknown): number {
  if (error instanceof LimitlessClobFeeError) return error.responseStatus;
  if (error instanceof WithdrawalDestinationError) {
    if (error.code === "withdrawal_destination_not_found") return 404;
    if (error.code === "withdrawal_destination_expired") return 410;
    if (error.code === "withdrawal_destination_unsupported") return 409;
    return 400;
  }
  if (error instanceof PreparationContractError) {
    if (error.code === "binding_mismatch") return 404;
    if (error.code === "evidence_expired") return 410;
    if (error.code === "evidence_stale") return 409;
    if (
      error.code === "preparation_unavailable" ||
      error.code === "unsupported_market_class"
    ) {
      return 409;
    }
    return 400;
  }
  if (error instanceof FundingPlannerError) {
    if (
      error.code === "stale_projection" ||
      error.code === "receive_option_expired"
    ) {
      return 410;
    }
    if (error.code === "funding_policy_disabled") return 409;
    if (
      error.code === "invalid_policy" ||
      error.code === "provider_unavailable"
    ) {
      return 503;
    }
    if (
      error.code === "destination_selection_required" ||
      error.code === "source_not_selected" ||
      error.code === "receive_channel_conflict" ||
      error.code === "receive_session_idempotency_conflict" ||
      error.code === "receive_session_selection_conflict"
    ) {
      return 409;
    }
    return 400;
  }
  if (error instanceof FundingPersistenceError) {
    if (
      error.code === "operation_not_found" ||
      error.code === "quote_not_found"
    ) {
      return 404;
    }
    if (error.code === "quote_expired") return 410;
    return 409;
  }
  return 500;
}

function errorCode(error: unknown): string {
  if (
    error instanceof FundingPlannerError ||
    error instanceof FundingPersistenceError ||
    error instanceof PreparationContractError ||
    error instanceof LimitlessClobFeeError ||
    error instanceof WithdrawalDestinationError
  ) {
    return error.code;
  }
  return "funding_request_failed";
}

async function authorizeRequest(
  request: FastifyRequest,
  reply: FastifyReply,
  dependencies: FundingRouteDependencies,
  endpoint: string,
): Promise<string | null> {
  if (!request.user) {
    reply
      .code(401)
      .send({ error: "Unauthorized", code: "account_not_authenticated" });
    return null;
  }
  if (!(await dependencies.rateLimit(request.user.id, endpoint))) {
    reply.code(429).send({
      error: "Too many funding requests",
      code: "rate_limit_exceeded",
    });
    return null;
  }
  return request.user.id;
}

async function handleFundingRequest<T>(
  request: FastifyRequest,
  reply: FastifyReply,
  dependencies: FundingRouteDependencies,
  input: Readonly<{
    endpoint: string;
    logMessage: string;
    publicError: string;
  }>,
  execute: (userId: string) => Promise<T>,
): Promise<T | undefined> {
  const userId = await authorizeRequest(
    request,
    reply,
    dependencies,
    input.endpoint,
  );
  if (!userId) return;
  try {
    return await execute(userId);
  } catch (error) {
    if (input.endpoint === "destinations") {
      request.log.warn(
        {
          code: errorCode(error),
          status: errorStatus(error),
          accountKey: stableOpaqueId("trade", userId),
        },
        input.logMessage,
      );
    } else {
      request.log.error({ err: error, userId }, input.logMessage);
    }
    const response = {
      error:
        error instanceof FundingSourceCapacityChangedError
          ? "Available funds changed or are reserved. Refresh your funding options and try again."
          : error instanceof LimitlessClobFeeError ||
              error instanceof UnsupportedSafeBuy
            ? error.message
            : input.publicError,
      code: errorCode(error),
      // Preserve the old code, but distinguish a preparation prerequisite
      // from a rejected order. No transfer or order was submitted at this step.
      ...(input.endpoint === "quote" &&
      error instanceof LimitlessClobFeeError &&
      error.responseStatus === 409 &&
      (error.code === "limitless_fee_module_approval_required" ||
        (error.code === "limitless_trade_validation_rejected" &&
          error.exchangeAllowance?.availableRaw != null))
        ? { recoveryAction: "prepare_limitless_buy" as const }
        : {}),
      ...(error instanceof FundingReceiveSessionSelectionConflictError
        ? { activeReceiveSessionId: error.activeReceiveSessionId }
        : {}),
    };
    reply.code(errorStatus(error)).send(response);
    return;
  }
}

export function registerFundingRoutes(
  app: FastifyInstance,
  dependencies: FundingRouteDependencies,
): void {
  const z = app.withTypeProvider<ZodTypeProvider>();
  const errors = {
    400: fundingValidationErrorResponseSchema,
    401: fundingApiErrorResponseSchema,
    403: fundingApiErrorResponseSchema,
    404: fundingApiErrorResponseSchema,
    409: fundingApiErrorResponseSchema,
    410: fundingApiErrorResponseSchema,
    429: fundingApiErrorResponseSchema,
    500: fundingApiErrorResponseSchema,
    503: fundingApiErrorResponseSchema,
  };
  const receiveSessionOpenErrors = {
    ...errors,
    409: fundingReceiveSessionSelectionConflictResponseSchema.or(
      fundingApiErrorResponseSchema,
    ),
  };

  z.post(
    "/funding/preparation/runs/:runId/actions/:actionId/admit",
    {
      preHandler: dependencies.authenticate,
      schema: {
        params: fundingPreparationActionParamsSchema,
        body: fundingPreparationAdmissionRequestSchema,
        response: { 200: fundingPreparationAdmissionResponseSchema, ...errors },
      },
    },
    (request, reply) =>
      handleFundingRequest(
        request,
        reply,
        dependencies,
        {
          endpoint: "preparation-admit",
          logMessage: "Funding preparation admission failed",
          publicError: "Wallet action could not be admitted",
        },
        async (userId) => {
          const result = await dependencies.admitPreparationAction(userId, {
            ...request.params,
            requestKey: request.body.requestKey,
          });
          return reply.send(
            fundingPreparationAdmissionResponseSchema.parse({
              ok: true,
              ...result,
            }),
          );
        },
      ),
  );

  z.get(
    "/funding/capabilities",
    {
      preHandler: dependencies.authenticate,
      schema: {
        response: { 200: fundingCapabilitiesResponseSchema, ...errors },
      },
    },
    (request, reply) =>
      handleFundingRequest(
        request,
        reply,
        dependencies,
        {
          endpoint: "capabilities",
          logMessage: "Funding capabilities failed",
          publicError: "Funding capabilities are unavailable",
        },
        async (userId) => {
          const capabilities = await dependencies.capabilities(userId);
          return reply.send(
            fundingCapabilitiesResponseSchema.parse({
              ok: true,
              ...capabilities,
              limitlessGtcFundingOrderBinding: true,
              limitlessCollateralBuyPreparationVersion: 1,
              limitlessTakerSellFeePreparationVersion: 1,
              externalRedemptionApprovalVersion: 1,
            }),
          );
        },
      ),
  );

  z.post(
    "/funding/withdrawal-capacity",
    {
      preHandler: dependencies.authenticate,
      schema: {
        body: schema
          .object({
            componentId: schema.string().min(1).max(200),
            recipientId: schema.string().uuid(),
            requestedSourceRaw: schema
              .string()
              .regex(/^[1-9][0-9]{0,19}$/)
              .optional(),
          })
          .strict(),
        response: {
          200: schema.object({
            ok: schema.literal(true),
            componentId: schema.string(),
            recipientId: schema.string(),
            maximumSourceRaw: schema.string(),
            sourceAmountRaw: schema.string(),
            networkFeeRaw: schema.string(),
            accountRentRaw: schema.string(),
            payer: schema.enum(["user", "privy_sponsor"]),
            reasonCodes: schema.array(schema.string()),
            expiresAt: schema.string(),
          }),
          ...errors,
        },
      },
    },
    (request, reply) =>
      handleFundingRequest(
        request,
        reply,
        dependencies,
        {
          endpoint: "withdrawal-capacity",
          logMessage: "Withdrawal capacity check failed",
          publicError:
            "Withdrawal capacity could not be checked; retry before sending",
        },
        async (userId) => {
          if (!dependencies.withdrawalCapacity)
            throw new Error("Withdrawal capacity unavailable");
          return reply.send({
            ok: true as const,
            ...(await dependencies.withdrawalCapacity(userId, request.body)),
          });
        },
      ),
  );

  z.post(
    "/funding/withdrawal-destinations",
    {
      preHandler: dependencies.authenticate,
      schema: {
        body: fundingWithdrawalDestinationRequestSchema,
        response: {
          200: fundingWithdrawalDestinationResponseSchema,
          ...errors,
        },
      },
    },
    (request, reply) =>
      handleFundingRequest(
        request,
        reply,
        dependencies,
        {
          endpoint: "withdrawal-destination-register",
          logMessage: "Funding withdrawal destination registration failed",
          publicError: "Withdrawal destination could not be registered",
        },
        async (userId) => {
          const destination = await dependencies.registerWithdrawalDestination(
            userId,
            request.body,
          );
          return reply.send(
            fundingWithdrawalDestinationResponseSchema.parse({
              ok: true,
              ...destination,
            }),
          );
        },
      ),
  );

  z.delete(
    "/funding/withdrawal-destinations/:id",
    {
      preHandler: dependencies.authenticate,
      schema: {
        params: fundingWithdrawalDestinationParamsSchema,
        response: {
          200: fundingWithdrawalDestinationRevokeResponseSchema,
          ...errors,
        },
      },
    },
    (request, reply) =>
      handleFundingRequest(
        request,
        reply,
        dependencies,
        {
          endpoint: "withdrawal-destination-revoke",
          logMessage: "Funding withdrawal destination revocation failed",
          publicError: "Withdrawal destination could not be revoked",
        },
        async (userId) => {
          const destination = await dependencies.revokeWithdrawalDestination(
            userId,
            request.params.id,
          );
          return reply.send(
            fundingWithdrawalDestinationRevokeResponseSchema.parse({
              ok: true,
              ...destination,
            }),
          );
        },
      ),
  );

  z.get(
    "/funding/destinations",
    {
      onRequest: async (request, reply) => {
        reply.header("x-hunch-request-id", request.id);
      },
      preHandler: dependencies.authenticate,
      schema: {
        querystring: fundingDestinationsQuerySchema,
        response: { 200: fundingDestinationsResponseSchema, ...errors },
      },
    },
    (request, reply) =>
      handleFundingRequest(
        request,
        reply,
        dependencies,
        {
          endpoint: "destinations",
          logMessage: "Funding destinations failed",
          publicError: "Funding destinations are unavailable",
        },
        async (userId) => {
          const sell = request.query.purpose === "sell";
          const trace: DestinationInspectionTrace | undefined = sell
            ? {}
            : undefined;
          const options = await dependencies.destinations(
            userId,
            request.query,
            trace,
          );
          const sellReadiness = trace
            ? summarizeSellReadiness(options, trace)
            : undefined;
          if (sellReadiness) {
            request.log.info(
              {
                ...sellReadiness,
                accountKey: stableOpaqueId("trade", userId),
                inspection: trace,
                optionCount: options.length,
                positionScoped: Boolean(request.query.positionActionRef),
                controllerScoped: Boolean(request.query.controllerWalletRef),
              },
              "Funding SELL destination inspected",
            );
          }
          return reply.send(
            fundingDestinationsResponseSchema.parse({
              ok: true,
              options,
              sellReadiness,
            }),
          );
        },
      ),
  );

  z.get(
    "/funding/receive-options",
    {
      preHandler: dependencies.authenticate,
      schema: {
        response: { 200: fundingReceiveOptionsResponseSchema, ...errors },
      },
    },
    (request, reply) => {
      reply.header("Cache-Control", "private, no-store");
      return handleFundingRequest(
        request,
        reply,
        dependencies,
        {
          endpoint: "receive-options",
          logMessage: "Funding receive options failed",
          publicError: "Receive options are unavailable",
        },
        async (userId) =>
          reply.send(
            fundingReceiveOptionsResponseSchema.parse({
              ok: true,
              ...(await dependencies.receiveOptions(userId)),
            }),
          ),
      );
    },
  );

  const receiveSessionResponse = (result: FundingReceiveSessionResponse) =>
    fundingReceiveSessionWithDepositStatusResponseSchema.parse({
      ok: true,
      ...result,
      depositStatus: result.receipts.length ? "observed" : "not_observed",
    });

  z.post(
    "/funding/receive-sessions",
    {
      preHandler: dependencies.authenticate,
      schema: {
        body: fundingReceiveSessionOpenRequestSchema,
        response: {
          200: fundingReceiveSessionWithDepositStatusResponseSchema,
          ...receiveSessionOpenErrors,
        },
      },
    },
    (request, reply) =>
      handleFundingRequest(
        request,
        reply,
        dependencies,
        {
          endpoint: "receive-session-open",
          logMessage: "Funding receive session open failed",
          publicError: "Receive options could not be prepared",
        },
        async (userId) => {
          const opened = await dependencies.openReceiveSession(
            userId,
            request.body,
          );
          return reply.send(receiveSessionResponse(opened));
        },
      ),
  );

  z.get(
    "/funding/receive-sessions/:id",
    {
      preHandler: dependencies.authenticate,
      schema: {
        params: fundingReceiveSessionParamsSchema,
        response: {
          200: fundingReceiveSessionWithDepositStatusResponseSchema,
          ...errors,
        },
      },
    },
    (request, reply) =>
      handleFundingRequest(
        request,
        reply,
        dependencies,
        {
          endpoint: "receive-session-read",
          logMessage: "Funding receive session read failed",
          publicError: "Receive status could not be read",
        },
        async (userId) => {
          const found = await dependencies.receiveSession(
            userId,
            request.params.id,
          );
          if (!found) {
            return reply.code(404).send({
              error: "Receive session not found",
              code: "receive_session_not_found",
            });
          }
          return reply.send(receiveSessionResponse(found));
        },
      ),
  );

  z.post(
    "/funding/receive-sessions/:id/cancel",
    {
      preHandler: dependencies.authenticate,
      schema: {
        params: fundingReceiveSessionParamsSchema,
        response: { 200: fundingReceiveSessionResponseSchema, ...errors },
      },
    },
    (request, reply) =>
      handleFundingRequest(
        request,
        reply,
        dependencies,
        {
          endpoint: "receive-session-cancel",
          logMessage: "Funding receive session cancellation failed",
          publicError: "Receive session could not be cancelled",
        },
        async (userId) => {
          const cancelled = await dependencies.cancelReceiveSession(
            userId,
            request.params.id,
          );
          if (!cancelled) {
            return reply.code(409).send({
              error: "Receive session can no longer be cancelled",
              code: "receive_session_not_cancellable",
            });
          }
          return reply.send(
            fundingReceiveSessionResponseSchema.parse({
              ok: true,
              ...cancelled,
            }),
          );
        },
      ),
  );

  z.post(
    "/funding/receive-sessions/:id/receipts/:receiptId/quote",
    {
      preHandler: dependencies.authenticate,
      schema: {
        params: fundingReceiveReceiptParamsSchema,
        response: {
          200: fundingReceiveReceiptReviewQuoteResponseSchema,
          ...errors,
        },
      },
    },
    (request, reply) =>
      handleFundingRequest(
        request,
        reply,
        dependencies,
        {
          endpoint: "receive-receipt-review-quote",
          logMessage: "Funding receive receipt review quote failed",
          publicError: "Conversion review could not be prepared",
        },
        async (userId) => {
          const reviewed = await dependencies.reviewReceiveReceipt(
            userId,
            request.params.id,
            request.params.receiptId,
          );
          return reply.send(
            fundingReceiveReceiptReviewQuoteResponseSchema.parse({
              ok: true,
              ...reviewed,
            }),
          );
        },
      ),
  );

  z.post(
    "/funding/receive-sessions/:id/receipts/:receiptId/commit",
    {
      preHandler: dependencies.authenticate,
      schema: {
        params: fundingReceiveReceiptParamsSchema,
        body: fundingCommitRequestSchema,
        response: { 200: fundingOperationResponseSchema, ...errors },
      },
    },
    (request, reply) =>
      handleFundingRequest(
        request,
        reply,
        dependencies,
        {
          endpoint: "receive-receipt-review-commit",
          logMessage: "Funding receive receipt review commit failed",
          publicError: "Reviewed conversion could not be started",
        },
        async (userId) => {
          const committed = await dependencies.commitReceiveReceiptReview(
            userId,
            request.params.id,
            request.params.receiptId,
            request.body,
          );
          return reply.send({
            ok: true,
            ...(await publicProjectedOperationResponse(
              dependencies,
              userId,
              committed.operation,
            )),
            replayed: committed.replayed,
          });
        },
      ),
  );

  z.post(
    "/funding/operations/:id/actions/:stepId/prepare",
    {
      preHandler: dependencies.authenticate,
      schema: {
        body: fundingOperationActionPrepareRequestSchema,
        params: fundingOperationActionParamsSchema,
        response: {
          200: fundingOperationActionPrepareResponseSchema,
          ...errors,
        },
      },
    },
    (request, reply) =>
      handleFundingRequest(
        request,
        reply,
        dependencies,
        {
          endpoint: "operation-action-prepare",
          logMessage: "Funding operation action prepare failed",
          publicError: "Funding action could not be prepared",
        },
        async (userId) => {
          const prepared = await dependencies.prepareOperationAction(userId, {
            operationId: request.params.id,
            stepId: request.params.stepId,
            ...(request.body?.submissionProtocols
              ? { submissionProtocols: request.body.submissionProtocols }
              : {}),
          });
          return reply.send(
            fundingOperationActionPrepareResponseSchema.parse({
              ok: true,
              ...prepared,
            }),
          );
        },
      ),
  );

  z.post(
    "/funding/operations/:id/actions/:stepId/safe-submit",
    {
      preHandler: dependencies.authenticate,
      schema: {
        params: fundingOperationActionParamsSchema,
        body: schema
          .object({
            attemptId: schema.string().uuid(),
            request: schema.record(schema.string(), schema.unknown()),
          })
          .strict(),
        response: {
          200: schema.object({ transactionReference: schema.string() }),
          ...errors,
          502: schema.object({
            error: schema.string(),
            code: schema.literal("RELAYER_SUBMISSION_UNKNOWN"),
            retryable: schema.literal(false),
          }),
        },
      },
    },
    (request, reply) =>
      handleFundingRequest(
        request,
        reply,
        dependencies,
        {
          endpoint: "operation-safe-submit",
          logMessage: "Funding Safe submission failed",
          publicError: "Safe funding transfer could not be submitted",
        },
        async (userId) => {
          if (!dependencies.submitSafeOperationAction)
            throw new FundingPersistenceError(
              "quote_invalidated",
              "Safe submission unavailable",
            );
          try {
            return reply.send(
              await dependencies.submitSafeOperationAction(userId, {
                operationId: request.params.id,
                stepId: request.params.stepId,
                ...request.body,
              }),
            );
          } catch (error) {
            if (error instanceof SafeFundingSubmissionUnknownError)
              return reply.code(502).send({
                error: error.message,
                code: "RELAYER_SUBMISSION_UNKNOWN" as const,
                retryable: false as const,
              });
            throw error;
          }
        },
      ),
  );

  z.post(
    "/funding/operations/:id/actions/:stepId/report",
    {
      preHandler: dependencies.authenticate,
      schema: {
        params: fundingOperationActionParamsSchema,
        body: fundingOperationActionReportRequestSchema,
        response: {
          200: fundingOperationActionReportResponseSchema,
          ...errors,
        },
      },
    },
    (request, reply) =>
      handleFundingRequest(
        request,
        reply,
        dependencies,
        {
          endpoint: "operation-action-report",
          logMessage: "Funding operation action report failed",
          publicError: "Funding action report could not be recorded",
        },
        async (userId) => {
          const reported = await dependencies.reportOperationAction(userId, {
            operationId: request.params.id,
            stepId: request.params.stepId,
            attemptId: request.body.attemptId,
            outcome: request.body.outcome,
            signedTransaction: request.body.signedTransaction,
            transactionReference: request.body.transactionReference,
            failureCode: request.body.failureCode ?? null,
            actualCosts: request.body.actualCosts,
          });
          return reply.send(
            fundingOperationActionReportResponseSchema.parse({
              ok: true,
              ...reported,
            }),
          );
        },
      ),
  );

  z.post(
    "/funding/preparation/inspect",
    {
      preHandler: dependencies.authenticate,
      schema: {
        body: fundingPreparationInspectRequestSchema,
        response: {
          200: fundingPreparationInspectResponseSchema,
          ...errors,
        },
      },
    },
    (request, reply) =>
      handleFundingRequest(
        request,
        reply,
        dependencies,
        {
          endpoint: "preparation-inspect",
          logMessage: "Funding preparation inspection failed",
          publicError: "Wallet preparation could not be inspected",
        },
        async (userId) => {
          const preparation = await dependencies.inspectPreparation(
            userId,
            request.body,
          );
          return reply.send(
            fundingPreparationInspectResponseSchema.parse({
              ok: true,
              preparation,
            }),
          );
        },
      ),
  );

  z.post(
    "/funding/preparation/prepare",
    {
      preHandler: dependencies.authenticate,
      schema: {
        body: fundingPreparationPrepareRequestSchema,
        response: {
          200: fundingPreparationPrepareResponseSchema,
          ...errors,
        },
      },
    },
    (request, reply) =>
      handleFundingRequest(
        request,
        reply,
        dependencies,
        {
          endpoint: "preparation-prepare",
          logMessage: "Funding preparation action construction failed",
          publicError: "Wallet preparation actions could not be constructed",
        },
        async (userId) => {
          const prepared = await dependencies.prepare(
            userId,
            request.body,
            request.body.admissionProtocolVersion === 1 &&
              request.body.purpose === "buy" &&
              needsLegacyIosBuyCompatibility(request)
              ? validateLegacyIosBuy
              : undefined,
          );
          return reply.send(
            fundingPreparationPrepareResponseSchema.parse({
              ok: true,
              ...publicPreparationRun(prepared),
            }),
          );
        },
      ),
  );

  z.get(
    "/funding/preparation/runs/:runId",
    {
      preHandler: dependencies.authenticate,
      schema: {
        params: fundingPreparationRunParamsSchema,
        response: {
          200: fundingPreparationRunResponseSchema,
          ...errors,
        },
      },
    },
    (request, reply) =>
      handleFundingRequest(
        request,
        reply,
        dependencies,
        {
          endpoint: "preparation-run",
          logMessage: "Funding preparation run read failed",
          publicError: "Wallet preparation run could not be read",
        },
        async (userId) => {
          const run = await dependencies.preparationRun(
            userId,
            request.params.runId,
          );
          if (!run) {
            throw new FundingPersistenceError(
              "operation_not_found",
              "funding preparation run was not found",
            );
          }
          return reply.send(
            fundingPreparationRunResponseSchema.parse({
              ok: true,
              ...readPreparationRun(request, run),
            }),
          );
        },
      ),
  );

  z.post(
    "/funding/preparation/runs/:runId/actions/:actionId/report",
    {
      preHandler: dependencies.authenticate,
      schema: {
        params: fundingPreparationActionParamsSchema,
        body: fundingPreparationActionReportRequestSchema,
        response: {
          200: fundingPreparationRunResponseSchema,
          ...errors,
        },
      },
    },
    (request, reply) =>
      handleFundingRequest(
        request,
        reply,
        dependencies,
        {
          endpoint: "preparation-action-report",
          logMessage: "Funding preparation action report failed",
          publicError: "Wallet preparation action report was not accepted",
        },
        async (userId) => {
          const run = await dependencies.reportPreparationAction(userId, {
            runId: request.params.runId,
            actionId: request.params.actionId,
            report: {
              outcome: request.body.outcome,
              transactionReference: request.body.transactionReference,
              networkFeeRaw: request.body.actualCosts.networkFeeRaw,
              admissionKey: request.body.admissionKey,
              notStartedReason: request.body.notStartedReason,
            },
          });
          return reply.send(
            fundingPreparationRunResponseSchema.parse({
              ok: true,
              ...publicPreparationRun(run),
            }),
          );
        },
      ),
  );

  z.post(
    "/funding/preparation/runs/:runId/reconcile",
    {
      preHandler: dependencies.authenticate,
      schema: {
        params: fundingPreparationRunParamsSchema,
        response: {
          200: fundingPreparationRunResponseSchema,
          ...errors,
        },
      },
    },
    (request, reply) =>
      handleFundingRequest(
        request,
        reply,
        dependencies,
        {
          endpoint: "preparation-reconcile",
          logMessage: "Funding preparation reconciliation failed",
          publicError: "Wallet preparation could not be reconciled",
        },
        async (userId) => {
          const run = await dependencies.reconcilePreparationRun(
            userId,
            request.params.runId,
          );
          if (!run) {
            throw new FundingPersistenceError(
              "operation_not_found",
              "funding preparation run was not found",
            );
          }
          return reply.send(
            fundingPreparationRunResponseSchema.parse({
              ok: true,
              ...readPreparationRun(request, run),
            }),
          );
        },
      ),
  );

  z.post(
    "/funding/trade-shortfall-preflight",
    {
      preHandler: dependencies.authenticate,
      schema: {
        body: fundingTradeShortfallPreflightRequestSchema,
        response: {
          200: fundingTradeShortfallPreflightResponseSchema,
          ...errors,
        },
      },
    },
    (request, reply) =>
      handleFundingRequest(
        request,
        reply,
        dependencies,
        {
          endpoint: "trade-shortfall-preflight",
          logMessage: "Trusted trade shortfall preflight failed",
          publicError: "Trade funding could not be calculated",
        },
        async (userId) => {
          const result = await dependencies.tradeShortfallPreflight(
            userId,
            request.body,
          );
          return reply.send(
            fundingTradeShortfallPreflightResponseSchema.parse({
              ok: true,
              ...result,
            }),
          );
        },
      ),
  );

  z.post(
    "/funding/liquidity",
    {
      preHandler: dependencies.authenticate,
      schema: {
        body: fundingDiscoveryRequestSchema,
        response: { 200: fundingLiquidityResponseSchema, ...errors },
      },
    },
    (request, reply) =>
      handleFundingRequest(
        request,
        reply,
        dependencies,
        {
          endpoint: "liquidity",
          logMessage: "Funding liquidity failed",
          publicError: "Funding liquidity could not be calculated",
        },
        async (userId) => {
          const liquidity = await dependencies.liquidity(userId, request.body);
          return reply.send(
            fundingLiquidityResponseSchema.parse({
              ok: true,
              liquidity: needsLegacyIosBuyCompatibility(request)
                ? legacyIosBuyLiquidity(request.body, liquidity)
                : liquidity,
            }),
          );
        },
      ),
  );

  z.post(
    "/funding/quotes",
    {
      preHandler: dependencies.authenticate,
      schema: {
        body: fundingQuoteRequestSchema,
        response: { 200: fundingQuoteResponseSchema, ...errors },
      },
    },
    (request, reply) =>
      handleFundingRequest(
        request,
        reply,
        dependencies,
        {
          endpoint: "quote",
          logMessage: "Funding quote failed",
          publicError: "Funding quote could not be created",
        },
        async (userId) => {
          const quote = await dependencies.quote(userId, request.body);
          return reply.send(
            fundingQuoteResponseSchema.parse({ ok: true, quote }),
          );
        },
      ),
  );

  z.post(
    "/funding/operations",
    {
      preHandler: dependencies.authenticate,
      schema: {
        body: fundingCommitRequestSchema,
        response: { 200: fundingOperationResponseSchema, ...errors },
      },
    },
    (request, reply) =>
      handleFundingRequest(
        request,
        reply,
        dependencies,
        {
          endpoint: "commit",
          logMessage: "Funding commit failed",
          publicError: "Funding operation could not be committed",
        },
        async (userId) => {
          const committed = await dependencies.commit(userId, request.body);
          return reply.send({
            ok: true,
            ...(await publicProjectedOperationResponse(
              dependencies,
              userId,
              committed.operation,
            )),
            replayed: committed.replayed,
          });
        },
      ),
  );

  z.post(
    "/funding/operations/:id/cancel",
    {
      preHandler: dependencies.authenticate,
      schema: {
        params: fundingOperationParamsSchema,
        response: { 200: fundingOperationResponseSchema, ...errors },
      },
    },
    (request, reply) =>
      handleFundingRequest(
        request,
        reply,
        dependencies,
        {
          endpoint: "cancel",
          logMessage: "Funding operation cancellation failed",
          publicError: "Funding operation could not be cancelled",
        },
        async (userId) => {
          const operation = await dependencies.cancelOperation(
            userId,
            request.params.id,
          );
          return reply.send({
            ok: true,
            ...(await publicProjectedOperationResponse(
              dependencies,
              userId,
              operation,
            )),
          });
        },
      ),
  );

  z.get(
    "/funding/operations/:id",
    {
      preHandler: dependencies.authenticate,
      schema: {
        params: fundingOperationParamsSchema,
        response: { 200: fundingOperationResponseSchema, ...errors },
      },
    },
    (request, reply) =>
      handleFundingRequest(
        request,
        reply,
        dependencies,
        {
          endpoint: "operation",
          logMessage: "Funding operation read failed",
          publicError: "Funding operation could not be read",
        },
        async (userId) => {
          const operation = await dependencies.operation(
            userId,
            request.params.id,
          );
          if (!operation) {
            return reply.code(404).send({
              error: "Funding operation not found",
              code: "operation_not_found",
            });
          }
          return reply.send({
            ok: true,
            ...(await publicProjectedOperationResponse(
              dependencies,
              userId,
              operation,
            )),
            consumerReservation: publicConsumerReservation(
              await dependencies.consumerReservation(userId, request.params.id),
            ),
          });
        },
      ),
  );

  z.get(
    "/funding/operations",
    {
      preHandler: dependencies.authenticate,
      schema: {
        querystring: fundingOperationsQuerySchema,
        response: { 200: fundingOperationsResponseSchema, ...errors },
      },
    },
    (request, reply) =>
      handleFundingRequest(
        request,
        reply,
        dependencies,
        {
          endpoint: "operations",
          logMessage: "Funding history read failed",
          publicError: "Funding operations could not be read",
        },
        async (userId) => {
          const operations = await dependencies.operations(userId, {
            limit: request.query.limit,
            before: request.query.before
              ? new Date(request.query.before)
              : null,
          });
          return reply.send({
            ok: true,
            operations: operations.map(publicOperation),
          });
        },
      ),
  );
}

export const fundingRoutes: FastifyPluginAsync = async (app) => {
  const runtime = new FundingPlanningRuntime(pool);
  // Domain-separated HMAC use keeps receive option IDs opaque without making
  // sidecar-owned funding modules import API-wide environment configuration.
  const receiveSessions = new FundingReceiveSessionService(pool, {
    receiveOptionTokenKey: env.adminServiceTokenPepper,
  });
  registerFundingRoutes(app, {
    authenticate: createAuthMiddleware(),
    rateLimit: (userId, endpoint) =>
      checkRateLimit(
        `funding:${endpoint}:${userId}`,
        fundingRequestsPerMinute(endpoint),
        60_000,
        {
          onError: "fail_closed",
        },
      ),
    capabilities: (userId) => runtime.capabilities(userId),
    destinations: (userId, query, trace) =>
      runtime.destinations(userId, query, trace),
    receiveOptions: (userId) => receiveSessions.options(userId),
    withdrawalCapacity: (userId, request) =>
      runtime.withdrawalCapacity(userId, request),
    registerWithdrawalDestination: (userId, request) =>
      runtime.registerWithdrawalDestination(userId, request),
    revokeWithdrawalDestination: (userId, recipientId) =>
      runtime.revokeWithdrawalDestination(userId, recipientId),
    inspectPreparation: (userId, request) =>
      runtime.inspectPreparation(userId, request, { forceFresh: true }),
    prepare: (userId, request, validateNewActions) =>
      runtime.prepare(userId, request, validateNewActions),
    admitPreparationAction: (userId, input) =>
      runtime.admitPreparationAction(userId, input),
    preparationRun: (userId, runId) => runtime.preparationRun(userId, runId),
    reportPreparationAction: (userId, input) =>
      runtime.reportPreparationAction(userId, input),
    reconcilePreparationRun: (userId, runId) =>
      runtime.reconcilePreparationRun(userId, runId, {
        observeCurrentApproval: true,
      }),
    liquidity: (userId, request) => runtime.liquidity(userId, request),
    tradeShortfallPreflight: async (userId, request) =>
      preflightTrustedTradeShortfall({
        account: await buildAccountValueReadModel({ pool, userId }),
        liquidity: (trustedRequest) =>
          runtime.liquidity(userId, trustedRequest),
        request,
        trading: createApiTradingApplicationService({
          logger: app.log,
          pool,
        }),
        userId,
      }),
    quote: (userId, request) => runtime.quote(userId, request),
    commit: (userId, request) => runtime.commit(userId, request),
    operation: (userId, operationId) => runtime.operation(userId, operationId),
    operationSteps: (userId, operationId) =>
      runtime.operationSteps(userId, operationId),
    executionPreflight: (userId, operation, steps) =>
      readFundingExecutionPreflight(pool, userId, operation, steps),
    consumerReservation: (userId, operationId) =>
      fetchFundingConsumerReservationForUser(pool, {
        userId,
        operationId,
      }),
    operations: (userId, input) => runtime.operations(userId, input),
    cancelOperation: (userId, operationId) =>
      cancelFundingOperationForUser(pool, { userId, operationId }),
    prepareOperationAction: (userId, input) =>
      runtime.prepareOperationAction(userId, input),
    submitSafeOperationAction: (userId, input) => {
      const {
        polymarketBuilderApiKey: key,
        polymarketBuilderApiSecret: secret,
        polymarketBuilderApiPassphrase: passphrase,
      } = env;
      if (!key || !secret || !passphrase)
        throw new FundingPersistenceError(
          "quote_invalidated",
          "Polymarket relayer signing is unavailable",
        );
      return submitSafeFundingAction(pool, userId, input, {
        key,
        secret,
        passphrase,
      });
    },
    reportOperationAction: (userId, input) =>
      runtime.reportOperationAction(userId, input),
    openReceiveSession: (userId, request) =>
      receiveSessions.open(userId, request),
    receiveSession: (userId, receiveSessionId) =>
      receiveSessions.get(userId, receiveSessionId),
    cancelReceiveSession: (userId, receiveSessionId) =>
      receiveSessions.cancel(userId, receiveSessionId),
    reviewReceiveReceipt: (userId, receiveSessionId, receiptId) =>
      receiveSessions.reviewQuote(userId, receiveSessionId, receiptId, "web"),
    commitReceiveReceiptReview: (
      userId,
      receiveSessionId,
      receiptId,
      request,
    ) =>
      receiveSessions.commitReview(
        userId,
        receiveSessionId,
        receiptId,
        request,
        "web",
      ),
  });
};
