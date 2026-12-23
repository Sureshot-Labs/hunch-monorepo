import type { Pool, PoolClient } from "@hunch/infra";
import {
  buildPolymarketAssetContext,
  parsePolymarketMarketAssets,
} from "@hunch/shared";
import { isRecord } from "../../lib/type-guards.js";
import { confirmedMissingLimitlessDelegation } from "../../services/limitless-auth.js";
import { AuthService } from "../../auth.js";
import {
  needsManualSellApprovalRecovery,
  readPreparationReceipt,
  verifyPreparationApprovalReceipts,
  type PreparationReceiptReader,
} from "../preparation/approval-receipt.js";
import {
  matchesCurrentLimitlessSellApproval,
  pendingLimitlessSellApprovalTargets,
} from "../preparation/limitless-sell-approval-replacement.js";

import {
  buildAccountValueReadModel,
  type AccountValueReadModel,
} from "../../account-value/runtime-service.js";
import {
  stableOpaqueId,
  stableWalletOpaqueId,
} from "../../account-value/canonical.js";
import {
  findTradeMarketById,
  resolveTradeMarketByRef,
  resolveTradeMarketOutcomeIdentity,
  type ApiTradeMarket,
} from "../../services/api-trading-market-repo.js";
import {
  fetchLimitlessClobMarket,
  marketLimitlessFeePolicy,
  verifyLimitlessExchangeAllowance,
  verifyLimitlessFeeModuleAllowance,
} from "../../services/limitless-clob-fee-runtime.js";
import { extractLimitlessMarketExchangeAddress } from "../../services/limitless-market-contracts.js";
import { assertLimitlessTradeFundingFeeAllowance } from "./limitless-fee-preflight.js";
import { limitlessBuyPreparationRequest } from "./limitless-buy-preparation-request.js";
import {
  canonicalJsonHash,
  fundingSubjectLookupHmac,
} from "../persistence/canonical.js";
import {
  checkQuoteSourceReservations,
  commitFundingOperationInTransaction,
  createFundingQuote,
  FundingPersistenceError,
  type FundingCommitPlan,
  type FundingQuoteCommitScope,
} from "../persistence/funding-operation-repository.js";
import {
  listProjectedFundingOperationsForUser,
  loadProjectedFundingOperationForUser,
} from "../lifecycle/funding-lifecycle-read-model.js";
import { listFundingOperationStepsForUser } from "../persistence/funding-evidence-repository.js";
import {
  createOrReplayFundingPreparationRun,
  admitFundingPreparationAction,
  isPreparationAdmissionStatus,
  fetchFundingPreparationRun,
  reportFundingPreparationAction,
  resolveFundingPreparationRun,
  type FundingPreparationActionReport,
  type FundingPreparationRun,
  type FundingPreparationRunRequest,
} from "../persistence/funding-preparation-run-repository.js";
import { PostgresFundingPlanningStore } from "../persistence/funding-planning-repository.js";
import { resolveFundingPolicy } from "../policies/funding-policy-service.js";
import { recommendFundingDestinations } from "./destination-adapters.js";
import {
  fundingDestinationEnabled,
  fundingVenueReceiveEnabled,
} from "../policies/funding-policy-v2.js";
import type {
  FundingCommitRequest,
  FundingDestinationOption,
  FundingDiscoveryRequest,
  FundingQuoteRequest,
  IntentLiquidityProjection,
  NormalizedAction,
  PreparationPurpose,
  WalletExecutionProfile,
} from "../domain/types.js";
import type { PreparationResult } from "../domain/contracts.js";
import type { FundingActionFailureCode } from "../execution/action-report.js";
import { FundingPlanner } from "./planner.js";
import { FundingQuoteService } from "./quote-service.js";
import { assertSharedFundingSourceCapacity } from "./source-reservation-capacity.js";
import {
  FundingOperationService,
  type PreparedFundingOperationCommit,
} from "./operation-service.js";
import {
  canonicalMarketUpdatedAt,
  matchesCanonicalMarketIdentity,
} from "./market-context-revision.js";
import { FundingPlannerError } from "./money.js";
import {
  WalletPreparationRuntimeService,
  type DestinationInspectionTrace,
} from "../preparation/runtime-service.js";
import { PreparationContractError } from "../preparation/core-adapter.js";
import { ProductionFundingSourcePlanner } from "./production-source-planner.js";
import { sessionSourceAccount } from "./session-source-account.js";
import { suggestSmallerMarketBuy } from "./market-buy-suggestion.js";
import { PolymarketFundingSourceAdapter } from "../preparation/polymarket-funding-source-adapter.js";
import { PolymarketDirectPusdSource } from "../preparation/polymarket-direct-pusd-source.js";
import { DirectIngressFundingSourceAdapter } from "./direct-ingress-source-adapter.js";
import { DirectWithdrawalSourceAdapter } from "./direct-withdrawal-source-adapter.js";
import { DIRECT_WITHDRAWAL_ADAPTER_ID } from "../execution/direct-withdrawal-transfer.js";
import { parsePositiveInteger } from "../runtime/positive-integer.js";
import {
  FundingOperationActionRuntime,
  type FundingActionReportOutcome,
} from "../execution/operation-action-runtime.js";
import { WithdrawalDestinationRuntime } from "../execution/withdrawal-destination-runtime.js";
import { sameAsset } from "../domain/asset-identity.js";
import {
  verifyAdaptedFundingSourceCommit,
  type FundingSourceAdapter,
  type FundingSourcePlanningInput,
} from "./source-adapter.js";
import { lockFundingControllerWallet } from "../execution/funding-controller-wallet-lock.js";
import type {
  FundingPlanningSnapshot,
  FundingPlanningStore,
  PersistedFundingPlanningSnapshot,
} from "./planning-types.js";

const PREPARATION_RUN_TTL_MS = 15 * 60_000;
export const OPPORTUNISTIC_PREPARATION_RECONCILE_TIMEOUT_MS = 2_500;

function productionFundingSourceAdapters(
  account: AccountValueReadModel,
): readonly FundingSourceAdapter[] {
  return [
    new PolymarketFundingSourceAdapter(account),
    new PolymarketDirectPusdSource(account),
    new DirectWithdrawalSourceAdapter(account),
    new DirectIngressFundingSourceAdapter(account),
  ];
}

function durableControllerProfiles(
  account: AccountValueReadModel,
): readonly WalletExecutionProfile[] {
  const byController = new Map<string, WalletExecutionProfile>();
  for (const profile of account.ownership?.wallets ?? []) {
    if (
      profile.source === "smart" ||
      !profile.controllerWalletRef ||
      byController.has(profile.controllerWalletRef)
    ) {
      continue;
    }
    byController.set(profile.controllerWalletRef, profile);
  }
  return [...byController.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, profile]) => profile);
}

export type PreparedFundingRuntimeCommit = Readonly<{
  operation: PreparedFundingOperationCommit;
  service: FundingOperationService;
}>;

export type FundingLiquidityPreview = Readonly<{
  projection: IntentLiquidityProjection;
  plannerSnapshot: FundingPlanningSnapshot;
}>;

export type FundingDestinationQuery = Readonly<{
  purpose: "fund" | "buy" | "sell" | "redeem" | "withdraw";
  marketContextId?: string | null;
  marketClass?: string | null;
  positionActionRef?: string | null;
  controllerWalletRef?: string | null;
}>;

export class FundingLiquiditySingleflight {
  private readonly inflight = new Map<
    string,
    Promise<IntentLiquidityProjection>
  >();

  run(
    userId: string,
    request: FundingDiscoveryRequest,
    discover: () => Promise<IntentLiquidityProjection>,
  ): Promise<IntentLiquidityProjection> {
    const key = canonicalJsonHash({
      userId,
      request: {
        ...request,
        controllerWalletRef: request.controllerWalletRef ?? null,
      },
    });
    const pending = this.inflight.get(key);
    if (pending) return pending;

    const started = Promise.resolve()
      .then(discover)
      .finally(() => {
        this.inflight.delete(key);
      });
    this.inflight.set(key, started);
    return started;
  }
}

class CapturingFundingPlanningStore implements FundingPlanningStore {
  latest: PersistedFundingPlanningSnapshot | null = null;

  constructor(private readonly delegate?: FundingPlanningStore) {}

  async create(
    input: Parameters<FundingPlanningStore["create"]>[0],
  ): Promise<PersistedFundingPlanningSnapshot> {
    if (this.delegate) {
      this.latest = await this.delegate.create(input);
      return this.latest;
    }
    const createdAt = new Date();
    const stored: PersistedFundingPlanningSnapshot = {
      id: input.projection.liquidityProjectionId,
      userId: input.userId,
      request: input.request,
      projection: input.projection,
      plannerSnapshot: input.plannerSnapshot,
      policyVersion: input.policyVersion,
      policyRevision: input.policyRevision,
      ownershipRevision: input.ownershipRevision,
      expiresAt: input.expiresAt,
      createdAt,
    };
    this.latest = stored;
    return stored;
  }

  async fetchOwnedCurrent(): Promise<PersistedFundingPlanningSnapshot | null> {
    return null;
  }
}

function sourceCapacityOptions(plan: FundingCommitPlan) {
  return {
    directWithdrawal:
      plan.operation.purpose === "withdrawal" &&
      plan.operation.supportMetadata?.adapterId ===
        DIRECT_WITHDRAWAL_ADAPTER_ID,
  };
}

export class FundingPlanningRuntime {
  private readonly planningStore: PostgresFundingPlanningStore;
  private readonly preparationRuntime: WalletPreparationRuntimeService;
  private readonly actionRuntime: FundingOperationActionRuntime;
  private readonly withdrawalRuntime: WithdrawalDestinationRuntime;
  private readonly liquiditySingleflight = new FundingLiquiditySingleflight();
  private readonly receiveCatalogSingleflight =
    new FundingLiquiditySingleflight();

  private readonly opportunisticPreparationReconcileTimeoutMs: number;
  private readonly preparationReceiptReader: PreparationReceiptReader;

  constructor(
    private readonly db: Pool,
    options: Readonly<{
      opportunisticPreparationReconcileTimeoutMs?: number;
      unreadyInspectionReuseMs?: number;
      preparationReceiptReader?: PreparationReceiptReader;
    }> = {},
  ) {
    this.planningStore = new PostgresFundingPlanningStore(db);
    this.preparationRuntime = new WalletPreparationRuntimeService(
      db,
      undefined,
      undefined,
      undefined,
      options.unreadyInspectionReuseMs,
    );
    this.actionRuntime = new FundingOperationActionRuntime(db, {
      verifyTradeFundingFeeAllowance: (operation) =>
        this.verifyTradeFundingFeeAllowance(operation),
    });
    this.withdrawalRuntime = new WithdrawalDestinationRuntime(db);
    this.opportunisticPreparationReconcileTimeoutMs =
      options.opportunisticPreparationReconcileTimeoutMs ??
      OPPORTUNISTIC_PREPARATION_RECONCILE_TIMEOUT_MS;
    this.preparationReceiptReader =
      options.preparationReceiptReader ?? readPreparationReceipt;
  }

  registerWithdrawalDestination(
    userId: string,
    input: Readonly<{
      asset: Readonly<{
        networkId: string;
        assetId: string;
        decimals: number;
      }>;
      address: string;
    }>,
  ) {
    return this.withdrawalRuntime.register(userId, input);
  }

  revokeWithdrawalDestination(userId: string, recipientId: string) {
    return this.withdrawalRuntime.revoke(userId, recipientId);
  }

  async withdrawalCapacity(
    userId: string,
    input: {
      componentId: string;
      recipientId: string;
      requestedSourceRaw?: string;
    },
  ) {
    const [account, recipient] = await Promise.all([
      buildAccountValueReadModel({ pool: this.db, userId }),
      this.withdrawalRuntime.resolve(userId, input.recipientId),
    ]);
    const cost = await new DirectWithdrawalSourceAdapter(account).capacity(
      input.componentId,
      recipient,
      {
        normalizeAmount: true,
        requestedRaw:
          input.requestedSourceRaw == null
            ? undefined
            : BigInt(input.requestedSourceRaw),
      },
    );
    return {
      componentId: input.componentId,
      recipientId: input.recipientId,
      maximumSourceRaw: cost.maximumSourceRaw.toString(),
      sourceAmountRaw: cost.sourceAmountRaw.toString(),
      networkFeeRaw: cost.networkFeeRaw.toString(),
      accountRentRaw: cost.accountRentRaw.toString(),
      payer: cost.payer,
      reasonCodes: cost.reasonCode ? [cost.reasonCode] : [],
      expiresAt: new Date(
        Math.min(Date.now() + 15_000, Date.parse(recipient.expiresAt)),
      ).toISOString(),
    };
  }

  async capabilities(userId = "") {
    const resolvedPolicy = await resolveFundingPolicy(this.db, userId);
    return {
      fundingApiVersion: 1 as const,
      preparationAdmissionVersion: 1 as const,
      receiveSessionsVersion: 1 as const,
      creationMode: resolvedPolicy.runtime.creationMode,
      destinationVenues: resolvedPolicy.runtime.venues
        .filter((venue) =>
          fundingVenueReceiveEnabled(resolvedPolicy.runtime, venue.venueId),
        )
        .map((venue) => venue.venueId)
        .sort((left, right) => left.localeCompare(right)),
      supportedActionKinds: [
        "add_funds",
        "trade_shortfall",
        "convert_asset",
        "withdrawal",
        "redeem",
      ] as const,
    };
  }

  /**
   * Owner-scoped internal consumers use this to prove a sealed plan was
   * created under the same funding policy without reaching into runtime state.
   */
  async currentPolicyRevision(): Promise<string> {
    return (await resolveFundingPolicy(this.db)).revision;
  }

  async destinations(
    userId: string,
    query: FundingDestinationQuery,
    trace?: DestinationInspectionTrace,
  ): Promise<readonly FundingDestinationOption[]> {
    return (await this.destinationAccess(userId, query, trace)).options;
  }

  async destinationAccess(
    userId: string,
    query: FundingDestinationQuery,
    trace?: DestinationInspectionTrace,
  ): Promise<
    Readonly<{
      options: readonly FundingDestinationOption[];
      policyDisabledOptions: readonly FundingDestinationOption[];
      worldReceiveEnabled?: boolean;
    }>
  > {
    const inspection = this.preparationRuntime.listDestinationOptions(
      {
        accountId: userId,
        purpose: query.purpose,
        marketContextId: query.marketContextId ?? null,
        marketClass: query.marketClass ?? null,
        positionActionRef: query.positionActionRef ?? null,
        compatibleVenueBindingOptionIds: null,
        controllerWalletRef: query.controllerWalletRef ?? null,
      },
      trace,
    );
    if (query.purpose === "sell") {
      return { options: await inspection, policyDisabledOptions: [] };
    }
    const [resolvedPolicy, rawOptions] = await Promise.all([
      resolveFundingPolicy(this.db, userId),
      inspection,
    ]);
    const options: FundingDestinationOption[] = [];
    const policyDisabledOptions: FundingDestinationOption[] = [];
    for (const option of rawOptions) {
      (fundingDestinationEnabled(resolvedPolicy.runtime, option, query.purpose)
        ? options
        : policyDisabledOptions
      ).push(option);
    }
    return {
      options:
        query.purpose === "fund"
          ? recommendFundingDestinations(
              options,
              resolvedPolicy.runtime.genericAddFundsRecommendationOrder,
            )
          : options,
      policyDisabledOptions,
      worldReceiveEnabled: fundingVenueReceiveEnabled(
        resolvedPolicy.runtime,
        "world",
      ),
    };
  }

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
    options: Readonly<{ forceFresh?: boolean }> = {},
  ): Promise<PreparationResult> {
    return this.preparationRuntime.inspectBindingOption(
      {
        accountId: userId,
        venueBindingOptionId: request.venueBindingOptionId,
        purpose: request.purpose,
        marketContextId: request.marketContextId,
        marketClass: request.marketClass,
        positionActionRef: request.positionActionRef ?? null,
        compatibleVenueBindingOptionIds: [request.venueBindingOptionId],
        controllerWalletRef: request.controllerWalletRef ?? null,
        limitlessMarketBuyRaw: request.limitlessMarketBuyRaw,
        limitlessTakerSellFeePreparationVersion:
          request.limitlessTakerSellFeePreparationVersion,
      },
      options,
    );
  }

  async prepare(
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
  ): Promise<FundingPreparationRun> {
    const resolvedMarket = request.marketContextId
      ? await resolveTradeMarketByRef(this.db, request.marketContextId)
      : null;
    const snapshot: FundingPreparationRunRequest = {
      venueBindingOptionId: request.venueBindingOptionId,
      purpose: request.purpose,
      marketContextId: resolvedMarket?.market.id ?? request.marketContextId,
      marketClass: request.marketClass,
      positionActionRef: request.positionActionRef ?? null,
      controllerWalletRef: request.controllerWalletRef ?? null,
      expectedInspectionRevision: request.expectedInspectionRevision,
      ...(request.limitlessMarketBuyRaw === undefined
        ? {}
        : { limitlessMarketBuyRaw: request.limitlessMarketBuyRaw }),
      ...(request.limitlessTakerSellFeePreparationVersion === 1
        ? { limitlessTakerSellFeePreparationVersion: 1 }
        : {}),
    };
    const run = await createOrReplayFundingPreparationRun(this.db, {
      userId,
      request: snapshot,
      expiresAt: new Date(Date.now() + PREPARATION_RUN_TTL_MS),
      admissionProtocolVersion: request.admissionProtocolVersion,
      replaceApprovalRunId: request.replaceApprovalRunId,
      verifyMissingLimitlessDelegation: confirmedMissingLimitlessDelegation,
      verifyCurrentLimitlessSellOperatorApproval: async (run) => {
        const targets = pendingLimitlessSellApprovalTargets(run);
        if (!targets) return false;
        try {
          const operatorOnly = await this.refreshPreparationInspection(run, {
            operatorOnly: true,
          });
          return matchesCurrentLimitlessSellApproval(targets, operatorOnly);
        } catch (error) {
          if (error instanceof PreparationContractError) return false;
          throw error;
        }
      },
      materialize: async (runId, renewal) => {
        const prepared = await this.preparationRuntime.prepareBindingOption(
          {
            accountId: userId,
            venueBindingOptionId: snapshot.venueBindingOptionId,
            purpose: snapshot.purpose,
            marketContextId: snapshot.marketContextId,
            marketClass: snapshot.marketClass,
            positionActionRef: snapshot.positionActionRef,
            compatibleVenueBindingOptionIds: [snapshot.venueBindingOptionId],
            controllerWalletRef:
              renewal?.controllerWalletRef ?? snapshot.controllerWalletRef,
            operationId: runId,
            expectedInspectionRevision: snapshot.expectedInspectionRevision,
            limitlessMarketBuyRaw: snapshot.limitlessMarketBuyRaw,
            limitlessTakerSellFeePreparationVersion:
              snapshot.limitlessTakerSellFeePreparationVersion,
          },
          renewal,
        );
        // Still inside createOrReplay's transaction: a client that cannot
        // execute this plan must not leave an orphan run or retire its predecessor.
        validateNewActions?.(prepared.actions);
        return prepared;
      },
    });
    if (!run.replayed) return run;
    const current = await this.reconcilePendingPreparationRun(run, true);
    const journal = current.request.executionJournal;
    if (
      validateNewActions &&
      journal &&
      isPreparationAdmissionStatus(current.status)
    ) {
      // Another client may have prepared this run. Only validate steps that
      // can still receive a new grant, never an existing admission.
      const remaining = current.actions
        .filter(
          (attempt) =>
            attempt.state === "action_required" &&
            !journal.admissions[attempt.actionId],
        )
        .map((attempt) => attempt.action);
      if (remaining.length) validateNewActions(remaining);
    }
    return current;
  }

  async preparationRun(userId: string, runId: string) {
    const run = await fetchFundingPreparationRun(this.db, { userId, runId });
    return run ? this.reconcilePendingPreparationRun(run, true) : null;
  }

  async admitPreparationAction(
    userId: string,
    input: Readonly<{ runId: string; actionId: string; requestKey: string }>,
  ) {
    let run = await fetchFundingPreparationRun(this.db, {
      userId,
      runId: input.runId,
    });
    if (!run?.controllerWalletRef)
      throw new FundingPersistenceError(
        "operation_not_found",
        "funding preparation run was not found",
      );
    const prior = run.request.executionJournal?.admissions[input.actionId];
    if (prior)
      return admitFundingPreparationAction(this.db, {
        ...input,
        userId,
        inspectionRevision: run.inspectionRevision,
        controllerWalletRef: run.controllerWalletRef,
        executionMode:
          prior.delivery === "embedded" ? "privy_authorization" : "web_client",
        signer: prior.signer,
      });
    run = await this.reconcilePendingPreparationRun(run);
    const preparation = await this.refreshPreparationInspection(run);
    if (preparation.inspectionRevision !== run.inspectionRevision)
      throw new PreparationContractError(
        "evidence_stale",
        "Preparation requirements changed; inspect and prepare the remaining actions",
      );
    if (
      preparation.executionMode !== "web_client" &&
      preparation.executionMode !== "privy_authorization"
    )
      throw new FundingPersistenceError(
        "invalid_state_transition",
        "This wallet execution mode does not support preparation admission",
      );
    const wallet = (await AuthService.getUserWallets(userId)).find(
      (candidate) => candidate.id === run.controllerWalletRef,
    );
    if (!wallet)
      throw new FundingPersistenceError(
        "invalid_state_transition",
        "Preparation controller is no longer available",
      );
    const attempt = run.actions.find(
      (candidate) => candidate.actionId === input.actionId,
    );
    const action = attempt?.action;
    const actor =
      action &&
      ("senderWalletId" in action
        ? action.senderWalletId
        : "signerWalletId" in action
          ? action.signerWalletId
          : "actorWalletId" in action
            ? action.actorWalletId
            : null);
    if (
      !action ||
      (actor !== wallet.id &&
        actor !==
          stableWalletOpaqueId({
            walletType: wallet.walletType,
            networkId: action.networkId,
            address: wallet.walletAddress,
          }))
    )
      throw new FundingPersistenceError(
        "quote_mismatch",
        "Preparation action does not belong to its exact controller",
      );
    return admitFundingPreparationAction(this.db, {
      ...input,
      userId,
      inspectionRevision: preparation.inspectionRevision,
      controllerWalletRef: wallet.id,
      executionMode: preparation.executionMode,
      signer: wallet.walletAddress,
    });
  }

  reportPreparationAction(
    userId: string,
    input: Readonly<{
      runId: string;
      actionId: string;
      report: FundingPreparationActionReport;
    }>,
  ) {
    return reportFundingPreparationAction(this.db, {
      userId,
      runId: input.runId,
      actionId: input.actionId,
      report: input.report,
    });
  }

  async reconcilePreparationRun(
    userId: string,
    runId: string,
    options: Readonly<{ observeCurrentApproval?: boolean }> = {},
  ): Promise<FundingPreparationRun | null> {
    const run = await fetchFundingPreparationRun(this.db, { userId, runId });
    if (!run || (run.resolvedAt != null && run.status !== "succeeded")) {
      return run;
    }
    return this.reconcilePreparationRunSnapshot(
      run,
      options.observeCurrentApproval === true,
    );
  }

  private async reconcilePendingPreparationRun(
    run: FundingPreparationRun,
    observeCurrentApproval = false,
  ): Promise<FundingPreparationRun> {
    if (
      run.status !== "submitted" &&
      run.status !== "ambiguous" &&
      run.status !== "succeeded"
    )
      return run;

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const durableFallback = new Promise<FundingPreparationRun>((resolve) => {
        timer = setTimeout(
          () => resolve(run),
          this.opportunisticPreparationReconcileTimeoutMs,
        );
      });
      return await Promise.race([
        this.reconcilePreparationRunSnapshot(run, observeCurrentApproval),
        durableFallback,
      ]);
    } catch (error) {
      // Reads and idempotent prepare replays are recovery opportunities, not
      // availability or authority gates. Once an action crossed the broadcast
      // boundary, a removed wallet/binding must not make its durable status
      // disappear behind a 404. Explicit reconcile still surfaces contract
      // errors; opportunistic reads preserve the run for a later retry.
      if (error instanceof PreparationContractError) {
        return run;
      }
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async reconcilePreparationRunSnapshot(
    run: FundingPreparationRun,
    observeCurrentApproval: boolean,
  ): Promise<FundingPreparationRun> {
    // Check current permission even before expiry. This neither closes the old
    // dispatch nor relaxes the conditions for user-confirmed replacement.
    // The finance worker reconciles receipts, not transient UI readiness.
    const approvalTargets = observeCurrentApproval
      ? pendingLimitlessSellApprovalTargets(run)
      : null;
    if (approvalTargets) {
      try {
        const operatorOnly = await this.refreshPreparationInspection(run, {
          operatorOnly: true,
        });
        if (matchesCurrentLimitlessSellApproval(approvalTargets, operatorOnly))
          return { ...run, readinessSource: "limitless_operator_approval" };
      } catch {
        // Unavailable evidence cannot clear a hold or authorize a new action.
        return run;
      }
    }
    if (needsManualSellApprovalRecovery(run)) return run;
    // Another process may have resolved this run while this API instance
    // still holds pre-approval readiness. Refresh locally without re-reading
    // receipts, changing the terminal journal, or submitting another action.
    if (run.status === "succeeded") {
      return this.refreshSuccessfulPreparationRun(run);
    }
    if (run.status === "submitted" || run.status === "ambiguous") {
      const approvalOutcomes = await verifyPreparationApprovalReceipts(
        run,
        await AuthService.getUserWallets(run.userId),
        this.preparationReceiptReader,
      );
      if (approvalOutcomes !== null) {
        const resolved = await resolveFundingPreparationRun(this.db, {
          userId: run.userId,
          runId: run.runId,
          approvalOutcomes,
          expectedActions: run.actions,
        });
        if (resolved.status === "succeeded") {
          await this.refreshSuccessfulPreparationRun(resolved);
        }
        if (resolved.status === "succeeded" || !run.request.executionJournal)
          return run.replayed ? { ...resolved, replayed: true } : resolved;
        run = run.replayed ? { ...resolved, replayed: true } : resolved;
      }
    }
    // A preparation inspection is reusable for discovery, but it is not valid
    // reconciliation evidence after an action was broadcast. In particular,
    // an approval can confirm while the pre-submit inspection remains cached.
    // Re-read the authoritative venue/RPC state and resolve the existing run;
    // never materialize or submit a replacement action from this path.
    const preparation = await this.refreshPreparationInspection(run);
    if (
      run.request.executionJournal?.version === 1 &&
      preparation.status !== "unavailable" &&
      preparation.requiredActions.every(
        (action) => action.kind !== "signature",
      ) &&
      run.actions.some(
        (action) =>
          action.action.kind === "signature" &&
          ["submitted", "ambiguous"].includes(action.state),
      )
    ) {
      run = await resolveFundingPreparationRun(this.db, {
        userId: run.userId,
        runId: run.runId,
        expectedActions: run.actions,
        signaturePostcondition: {
          inspectionRevision: preparation.inspectionRevision,
        },
      });
    }
    if (
      run.request.executionJournal?.version === 1 &&
      run.actions.some(
        (action) =>
          action.action.kind !== "signature" &&
          action.action.kind !== "external_handoff" &&
          action.broadcastMayHaveOccurred &&
          !["succeeded", "failed"].includes(action.state),
      )
    )
      return run;
    const resolved = await resolveFundingPreparationRun(this.db, {
      userId: run.userId,
      runId: run.runId,
      succeeded: preparation.status === "ready",
    });
    return run.replayed && !resolved.replayed
      ? { ...resolved, replayed: true }
      : resolved;
  }

  private async refreshSuccessfulPreparationRun(run: FundingPreparationRun) {
    // Historical execution success is not permission to trade now. A failed
    // readiness refresh must not undo that success or unlock another approval.
    try {
      await this.refreshPreparationInspection(run);
    } catch {
      console.warn("[funding-preparation] readiness refresh unavailable", {
        runId: run.runId,
      });
    }
    return run;
  }

  private refreshPreparationInspection(
    run: FundingPreparationRun,
    options: Readonly<{ operatorOnly?: boolean }> = {},
  ) {
    return this.inspectPreparation(
      run.userId,
      {
        ...run.request,
        ...(options.operatorOnly
          ? { limitlessTakerSellFeePreparationVersion: undefined }
          : {}),
        // Materialization resolves and persists the exact controller even when
        // the original client request omitted the optional controller hint.
        // Reconciliation must not broaden that durable selection to every
        // wallet on the account.
        controllerWalletRef:
          run.controllerWalletRef ?? run.request.controllerWalletRef,
      },
      { forceFresh: true },
    );
  }

  liquidity(
    userId: string,
    request: FundingDiscoveryRequest,
    /** Server-owned scope, never populated from the public discovery request. */
    options?: Readonly<{ sourceScope: "receive_catalog" }>,
  ): Promise<IntentLiquidityProjection> {
    if (options?.sourceScope === "receive_catalog") {
      // The catalog consumes only receive/card ingress. Its one-raw-unit
      // placeholder is not an economic swap request and must neither quote
      // owned balances nor persist a client-quotable liquidity projection.
      // Keep this isolated from the full-source singleflight cache as well.
      return this.receiveCatalogSingleflight.run(userId, request, () =>
        this.discoverLiquidity(userId, request, {
          sourceScope: "receive_catalog",
          store: new CapturingFundingPlanningStore(),
        }),
      );
    }
    return this.liquiditySingleflight.run(userId, request, () =>
      this.discoverLiquidity(userId, request),
    );
  }

  /**
   * Runs authoritative discovery without persisting a client-quotable
   * projection. Internal capacity checks need the frozen planned sources, but
   * must not fill funding_liquidity_projections with probes that can never be
   * committed.
   */
  async previewLiquidity(
    userId: string,
    request: FundingDiscoveryRequest,
    account: AccountValueReadModel,
  ): Promise<FundingLiquidityPreview> {
    if (
      account.projection.accountId !== userId ||
      account.ownership?.accountId !== userId
    ) {
      throw new Error("funding liquidity preview account ownership mismatch");
    }
    const store = new CapturingFundingPlanningStore();
    const projection = await this.discoverLiquidity(userId, request, {
      account,
      store,
    });
    const plannerSnapshot = store.latest?.plannerSnapshot;
    if (!plannerSnapshot) {
      throw new Error("funding liquidity preview did not capture its plan");
    }
    return { projection, plannerSnapshot };
  }

  private async discoverLiquidity(
    userId: string,
    request: FundingDiscoveryRequest,
    preview?: Readonly<{
      account?: AccountValueReadModel;
      store: FundingPlanningStore;
      sourceScope?: "receive_catalog" | "direct_polymarket_pusd";
    }>,
  ): Promise<IntentLiquidityProjection> {
    let resolvedMarketForPreparation: ApiTradeMarket | null = null;
    const accountPromise = preview?.account
      ? Promise.resolve(preview.account)
      : buildAccountValueReadModel({ pool: this.db, userId });
    // Discovery can resolve the market and inspect its exact destination while
    // the authoritative owned-source inventory is being collected. Keep the
    // same account snapshot for source selection and ownership persistence;
    // only remove the former sequential wait between these independent reads.
    void accountPromise.catch(() => undefined);
    const previewRuntimePolicy = preview?.account?.runtimePolicy;
    if (preview?.account && !previewRuntimePolicy) {
      throw new Error("account value runtime policy snapshot is unavailable");
    }
    const resolvedPolicy = previewRuntimePolicy
      ? {
          runtime: previewRuntimePolicy,
          revision: preview?.account?.policy.revision ?? "",
        }
      : await resolveFundingPolicy(this.db, userId);
    const sourcePlannerPromise = accountPromise.then((account) => {
      const sources = sessionSourceAccount(
        account,
        request.connectedExternalWalletRefs,
      );
      if (preview?.sourceScope === "direct_polymarket_pusd") {
        const direct = new PolymarketDirectPusdSource(sources);
        return {
          list: async (sourceInput: FundingSourcePlanningInput) =>
            (await direct.fallback(sourceInput)).sources,
          discover: (sourceInput: FundingSourcePlanningInput) =>
            direct.fallback(sourceInput),
          listBlockingReasonCodes: async () => [],
        };
      }
      if (preview?.sourceScope === "receive_catalog") {
        const receiveIngress = new DirectIngressFundingSourceAdapter(sources);
        return {
          list: (sourceInput: FundingSourcePlanningInput) =>
            receiveIngress.list(sourceInput),
          discover: async (sourceInput: FundingSourcePlanningInput) => ({
            sources: await receiveIngress.list(sourceInput),
            reasonCodes: [],
          }),
          listBlockingReasonCodes: async () => [],
        };
      }
      return new ProductionFundingSourcePlanner(
        this.db,
        sources,
        productionFundingSourceAdapters(sources),
      );
    });
    const capture =
      !preview && request.marketBuyAmountUsdCents != null
        ? new CapturingFundingPlanningStore(this.planningStore)
        : null;
    const planner = new FundingPlanner({
      exactTradeShortfall: preview?.sourceScope === "direct_polymarket_pusd",
      listDestinations: async ({ accountId, request, marketContext }) =>
        this.preparationRuntime.resolvedCandidates(
          {
            accountId,
            purpose:
              request.purpose === "trade_shortfall"
                ? "buy"
                : request.purpose === "withdrawal"
                  ? "withdraw"
                  : "fund",
            marketContextId: marketContext?.marketId ?? null,
            marketClass: null,
            compatibleVenueBindingOptionIds:
              request.venueBindingOptionId != null
                ? [request.venueBindingOptionId]
                : marketContext &&
                    marketContext.compatibleVenueBindingOptionIds.length > 0
                  ? marketContext.compatibleVenueBindingOptionIds
                  : null,
            controllerWalletRef: request.controllerWalletRef ?? null,
          },
          resolvedMarketForPreparation,
          preview?.sourceScope === "direct_polymarket_pusd"
            ? preview.sourceScope
            : undefined,
        ),
      resolveMarketContext: async ({ marketContextId }) => {
        const requestedAmount = request.requestedDestinationAmount;
        const consumerIntent = request.consumerIntent;
        if (!requestedAmount || !consumerIntent) {
          throw new FundingPlannerError(
            "invalid_market_context",
            "trade funding requires an exact normalized consumer intent",
          );
        }
        const resolved = await resolveTradeMarketOutcomeIdentity(this.db, {
          venue: consumerIntent.venueId,
          marketId: consumerIntent.marketId,
          marketContextId,
        });
        if (!resolved?.market || !resolved.side) return null;
        const market = resolved.market;
        if (
          !matchesCanonicalMarketIdentity(consumerIntent, market) ||
          consumerIntent.marketContextId !== marketContextId ||
          consumerIntent.side !== "BUY" ||
          !sameAsset(consumerIntent.spend.asset, requestedAmount.asset) ||
          BigInt(requestedAmount.raw) < BigInt(consumerIntent.spend.raw)
        ) {
          throw new FundingPlannerError(
            "invalid_market_context",
            "trade consumer intent differs from the resolved funding market",
          );
        }
        if (
          market.venue === "world" &&
          (!request.controllerWalletRef ||
            !request.venueBindingOptionId ||
            request.serverExecutionProfileId ||
            requestedAmount.raw !== consumerIntent.spend.raw ||
            consumerIntent.spend.asset.networkId !== "solana:mainnet" ||
            consumerIntent.spend.asset.decimals !== 6 ||
            consumerIntent.spend.asset.assetId !==
              (await import("../../world/trade-contract.js")).USDC)
        )
          throw new FundingPlannerError(
            "invalid_market_context",
            "World requires a wallet-bound USDC Buy",
          );
        resolvedMarketForPreparation = market.venue === "world" ? null : market;
        // The opaque binding is still revalidated by the one authoritative
        // destination discovery below. Do not perform the same live wallet
        // inspection once here merely to rediscover an ID the client already
        // selected, and then immediately perform it again for placement.
        const explicitBindingOptionId = request.venueBindingOptionId;
        const compatibleVenueBindingOptionIds = explicitBindingOptionId
          ? [explicitBindingOptionId]
          : [];
        const now = new Date();
        const protocol =
          market.venue === "polymarket" && isRecord(market.metadata)
            ? parsePolymarketMarketAssets(market.metadata.polymarketProtocol)
            : null;
        const positionAssetContext =
          protocol && protocol.assets.includes(marketContextId)
            ? buildPolymarketAssetContext(market.id, protocol, marketContextId)
            : null;
        return {
          ...(positionAssetContext ? { positionAssetContext } : {}),
          marketContextId,
          venueId: market.venue,
          marketId: market.id,
          side: resolved.side,
          executionProfileId: `funding_${market.venue}_buy_v1`,
          marketPriceRevision: stableOpaqueId(
            "market_revision",
            canonicalJsonHash({
              marketId: market.id,
              side: resolved.side,
              status: market.status,
              acceptingOrders: market.accepting_orders,
              updatedAt: canonicalMarketUpdatedAt(market.updated_at),
            }),
          ),
          collateralAsset: consumerIntent.spend.asset,
          requestedCollateralRaw: consumerIntent.spend.raw,
          compatibleVenueBindingOptionIds,
          expiresAt: new Date(
            now.getTime() + resolvedPolicy.runtime.ttl.quoteMs,
          ).toISOString(),
        };
      },
      resolveWithdrawalRecipient: async ({ accountId, recipientId }) =>
        this.withdrawalRuntime.resolve(accountId, recipientId),
      listSources: async (sourceInput) =>
        (await sourcePlannerPromise).list(sourceInput),
      discoverSources: async (sourceInput) =>
        (await sourcePlannerPromise).discover(sourceInput),
      listSourceBlockers: async (sourceInput) =>
        (await sourcePlannerPromise).listBlockingReasonCodes(sourceInput),
      store: preview?.store ?? capture ?? this.planningStore,
    });
    let discovered = await planner.discover({
      accountId: userId,
      request,
      policy: resolvedPolicy.runtime,
      policyRevision: resolvedPolicy.revision,
      ownershipRevision: accountPromise.then(
        (account) => account.ownershipEvidenceRevision,
      ),
    });
    if (
      !preview?.sourceScope &&
      request.purpose === "trade_shortfall" &&
      request.consumerIntent?.venueId === "polymarket" &&
      request.serverExecutionProfileId == null &&
      request.confirmedSourceAmount == null &&
      request.connectedExternalWalletRefs?.length &&
      resolvedMarketForPreparation &&
      (discovered.venueId == null || BigInt(discovered.shortfallRaw) > 0n) &&
      !discovered.sourceOptions.some(
        (source) =>
          source.selectable && source.source.kind !== "external_ingress",
      )
    ) {
      const isolated = new CapturingFundingPlanningStore();
      const direct = await this.discoverLiquidity(userId, request, {
        account: await accountPromise,
        store: isolated,
        sourceScope: "direct_polymarket_pusd",
      }).catch((error: unknown) => {
        // The isolated scope deliberately excludes Safe/legacy/unprepared
        // wallets. The ordinary discovery already validated the market.
        if (
          error instanceof FundingPlannerError &&
          error.code === "invalid_market_context"
        )
          return null;
        throw error;
      });
      if (
        direct &&
        isolated.latest &&
        direct.sourceOptions.some(
          (source) =>
            source.selectable ||
            (request.serverQuoteAvailableSourceCapacity === true &&
              source.minimumDestination !== null),
        )
      ) {
        await (preview?.store ?? this.planningStore).create(isolated.latest);
        return direct;
      }
      if (direct?.sourceBlockers?.length) {
        const blockers = [
          ...(discovered.sourceBlockers ?? []),
          ...direct.sourceBlockers,
        ];
        discovered = {
          ...discovered,
          // Clients read the top-level reason before displaying a wallet's
          // network-fee blocker; keep both views of the same evidence.
          reasonCodes: [
            ...new Set([
              ...discovered.reasonCodes,
              ...direct.sourceBlockers.map((blocker) => blocker.reason),
            ]),
          ],
          sourceBlockers: [
            ...new Map(
              blockers.map((blocker) => [
                `${blocker.networkId}:${blocker.walletAddress.toLowerCase()}:${blocker.assetId.toLowerCase()}:${blocker.reason}`,
                blocker,
              ]),
            ).values(),
          ],
        };
      }
    }
    const preparation = await limitlessBuyPreparationRequest(
      request,
      discovered,
      resolvedMarketForPreparation,
    );
    const projection = preparation
      ? { ...discovered, limitlessBuyPreparation: preparation }
      : discovered;
    if (capture?.latest) {
      try {
        const suggestedMarketBuy = await suggestSmallerMarketBuy(
          this.db,
          capture.latest.plannerSnapshot,
          await accountPromise,
          resolvedPolicy.runtime,
          undefined,
          undefined,
          async (exact) =>
            (await this.previewLiquidity(userId, exact, await accountPromise))
              .projection,
        );
        if (suggestedMarketBuy) return { ...projection, suggestedMarketBuy };
        if (suggestedMarketBuy === null)
          return { ...projection, marketBuySuggestionUnavailable: true };
      } catch {
        // A failed advisory must not replace the authoritative funding result.
        console.warn("[funding] market Buy suggestion unavailable", {
          liquidityProjectionId: projection.liquidityProjectionId,
        });
        return { ...projection, marketBuySuggestionUnavailable: true };
      }
    }
    return projection;
  }

  private verifyTradeFundingFeeAllowance(
    operation: Parameters<typeof assertLimitlessTradeFundingFeeAllowance>[0],
  ) {
    return assertLimitlessTradeFundingFeeAllowance(operation, {
      loadMarket: (id) => findTradeMarketById(this.db, id),
      loadFeePolicy: async (slug) => {
        const payload = await fetchLimitlessClobMarket(slug);
        return {
          policy: marketLimitlessFeePolicy(payload),
          exchangeAddress: extractLimitlessMarketExchangeAddress(payload),
        };
      },
      verifyAllowance: verifyLimitlessFeeModuleAllowance,
      verifyExchangeAllowance: verifyLimitlessExchangeAllowance,
    });
  }

  private async quoteUsing(
    userId: string,
    request: FundingQuoteRequest,
    createQuote?: typeof createFundingQuote,
    commitScope?: FundingQuoteCommitScope,
  ) {
    const [resolvedPolicy, account] = await Promise.all([
      resolveFundingPolicy(this.db, userId),
      buildAccountValueReadModel({ pool: this.db, userId }),
    ]);
    return new FundingQuoteService({
      db: this.db,
      planningStore: this.planningStore,
      verifySourceCapacity: async (plan) => {
        await this.verifyTradeFundingFeeAllowance(plan.operation);
        await checkQuoteSourceReservations(
          this.db,
          userId,
          plan,
          async (sources) => {
            // A same-component hold may have arrived after the account snapshot.
            // Recollect once only when the snapshots visibly disagree.
            const needsRefresh = sources.some(
              ({ reservation, projectedHeldRaw }) =>
                BigInt(projectedHeldRaw) >
                BigInt(
                  account.cashAvailability.components.find(
                    (entry) => entry.componentId === reservation.componentId,
                  )?.reservedRaw ?? "0",
                ),
            );
            const quoteAccount = needsRefresh
              ? await buildAccountValueReadModel({ pool: this.db, userId })
              : account;
            assertSharedFundingSourceCapacity(
              quoteAccount,
              userId,
              sources,
              sourceCapacityOptions(plan),
            );
          },
        );
      },
      revalidateWithdrawalRecipient: async (ownerId, recipientId) => {
        await this.withdrawalRuntime.resolve(ownerId, recipientId);
      },
      ...(createQuote ? { createQuote } : {}),
    }).quote({
      userId,
      request,
      policy: resolvedPolicy.runtime,
      policyRevision: resolvedPolicy.revision,
      ownershipRevision: account.ownershipEvidenceRevision,
      ...(commitScope ? { commitScope } : {}),
    });
  }

  async quote(userId: string, request: FundingQuoteRequest) {
    return this.quoteUsing(userId, request);
  }

  async quoteForCommitScope(
    userId: string,
    request: FundingQuoteRequest,
    commitScope: FundingQuoteCommitScope,
  ) {
    return this.quoteUsing(userId, request, undefined, commitScope);
  }

  async prepareCommit(
    userId: string,
    request: FundingCommitRequest,
    options: Readonly<{ commitScope?: FundingQuoteCommitScope }> = {},
  ): Promise<PreparedFundingRuntimeCommit> {
    const [resolvedPolicy, account] = await Promise.all([
      resolveFundingPolicy(this.db, userId),
      buildAccountValueReadModel({ pool: this.db, userId }),
    ]);
    const lookupKey = process.env.FUNDING_REFERENCE_LOOKUP_HMAC_KEY?.trim();
    const keyVersion =
      parsePositiveInteger(process.env.FUNDING_REFERENCE_LOOKUP_KEY_VERSION) ??
      1;
    if (!lookupKey) {
      throw new FundingPlannerError(
        "invalid_policy",
        "funding subject fingerprint key is not configured",
      );
    }
    const sourceAdapters = productionFundingSourceAdapters(account);
    const controllerProfiles = durableControllerProfiles(account);
    const service = new FundingOperationService({
      db: this.db,
      verifySharedSourceCapacity: async (sources, plan) => {
        // Re-read after source locks, so a concurrent commit cannot spend the
        // same remainder. Normal exclusive commits need no extra collection.
        const currentAccount = await buildAccountValueReadModel({
          pool: this.db,
          userId,
        });
        assertSharedFundingSourceCapacity(
          currentAccount,
          userId,
          sources,
          sourceCapacityOptions(plan),
        );
      },
      subjectLookupHmac: (subjectUserId) =>
        fundingSubjectLookupHmac(subjectUserId, lookupKey),
      subjectLookupKeyVersion: keyVersion,
      verifySourceCommit: async (client, input) => {
        if (input.operation.venueId === "world") {
          const { canBuyWorld } =
            await import("../../services/venue-lifecycle.js");
          if (!(await canBuyWorld(client, input.userId)))
            throw new FundingPlannerError(
              "invalid_policy",
              "World funding is not available for this account",
            );
        }
        for (const profile of controllerProfiles) {
          await lockFundingControllerWallet(client, input.userId, profile);
        }
        await verifyAdaptedFundingSourceCommit(sourceAdapters, client, input);
      },
      revalidateWithdrawalRecipient: async (db, input) => {
        await this.withdrawalRuntime.resolve(input.userId, input.recipientId, {
          db,
          lockForShare: true,
        });
      },
    });
    const operation = await service.prepare({
      userId,
      request,
      policy: resolvedPolicy.runtime,
      policyRevision: resolvedPolicy.revision,
      ownershipRevision: account.ownershipEvidenceRevision,
      ...(options.commitScope ? { commitScope: options.commitScope } : {}),
    });
    // Let the repository check idempotency/consent for a previously consumed
    // quote. Current allowance is only a prerequisite for a new transfer.
    if (!operation.quote.consumedAt) {
      await this.verifyTradeFundingFeeAllowance(
        operation.quote.planSnapshot.operation,
      );
    }
    return { operation, service };
  }

  async commit(userId: string, request: FundingCommitRequest) {
    const prepared = await this.prepareCommit(userId, request);
    return prepared.service.commitPrepared(prepared.operation);
  }

  commitPreparedInTransaction(
    client: PoolClient,
    prepared: PreparedFundingRuntimeCommit,
  ) {
    return prepared.service.commitPrepared(prepared.operation, (_db, input) =>
      commitFundingOperationInTransaction(client, input),
    );
  }

  async operation(userId: string, operationId: string) {
    const projected = await loadProjectedFundingOperationForUser(this.db, {
      userId,
      operationId,
    });
    return projected?.operation ?? null;
  }

  operationSteps(userId: string, operationId: string) {
    return listFundingOperationStepsForUser(this.db, {
      userId,
      operationId,
    });
  }

  prepareOperationAction(
    userId: string,
    input: Readonly<{
      operationId: string;
      stepId: string;
      submissionProtocols?: { safe?: 1; embedded?: 1; solana?: 1 };
    }>,
  ) {
    return this.actionRuntime.prepare(userId, input);
  }

  reportOperationAction(
    userId: string,
    input: Readonly<{
      operationId: string;
      stepId: string;
      attemptId: string;
      outcome: FundingActionReportOutcome;
      signedTransaction?: string;
      transactionReference: string | null;
      failureCode: FundingActionFailureCode | null;
      actualCosts: Readonly<{ networkFeeRaw: string | null }>;
    }>,
  ) {
    return this.actionRuntime.report(userId, input);
  }

  async operations(
    userId: string,
    input: Readonly<{ limit: number; before: Date | null }>,
  ) {
    const operations = await listProjectedFundingOperationsForUser(this.db, {
      userId,
      limit: input.limit,
      beforeCreatedAt: input.before,
    });
    return operations.map((projected) => projected.operation);
  }
}
