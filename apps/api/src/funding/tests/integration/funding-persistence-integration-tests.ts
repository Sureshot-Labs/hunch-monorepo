#!/usr/bin/env tsx

// @api-integration

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { Interface } from "ethers";
import { buildPolymarketPreRouteHandoffSteps } from "../../../funding-providers/relay/operation-plan.js";
import { RELAY_PINNED_ASSETS } from "../../../funding-providers/relay/mappings.js";

import { tx } from "@hunch/infra";
import { closeExpiredSolanaPreparationsInTransaction } from "../../execution/solana-preparation.js";
import { closeExpiredEmbeddedFundingPreparationsInTransaction } from "../../execution/embedded-funding-submission.js";
import type { PoolClient } from "pg";

import "../../../integration-test-database-guard.js";
import {
  fundedAmmFingerprint,
  inspectStalledAmmBuy,
} from "../../reconciliation/limitless-amm-evidence.js";
import {
  FundingMergeConflictError,
  mergeUsers,
  type UserRow as MergeUserRow,
} from "../../../admin-merge-user-core.js";
import { pool } from "../../../db.js";
import { AuthService } from "../../../auth.js";
import { getCopyAttributionStatus } from "../../../services/social-copy.js";
import { storeExecutionInTransaction } from "../../../repos/executions-repo.js";
import { storeOrderInTransaction } from "../../../repos/orders-repo.js";
import {
  claimTelegramAppHandoffV2FundedTradeAttemptInTransaction,
  claimTelegramAppHandoffV2DirectTradeSubmissionInTransaction,
  failTelegramAppHandoffV2DirectTradeSubmissionInTransaction,
  type TelegramAppHandoffV2ScopeAssertion,
} from "../../../repos/telegram-app-handoff-v2-direct-trade-repository.js";
import {
  cancelTelegramAppHandoff,
  resolveTelegramAppHandoff,
} from "../../../services/telegram-app-handoff.js";
import {
  applyFundingSourceDebitSuppression,
  loadFundingAccountValueFacts,
} from "../../../account-value/funding-movement-feed.js";
import type { ValuedAssetComponent } from "../../domain/types.js";
import type { PreparationResult } from "../../domain/contracts.js";
import {
  assertFundingReservationReadyForTrade,
  consumeWorldBuyFunding,
  fetchFundingConsumerReservationForUser,
  consumeFundingReservationForLinkedConsumerInTransaction,
  fetchFundingWithdrawalDestinationForUser,
  finishFundingRouteObservationInTransaction,
  finishFundingStepAttemptInTransaction,
  finishFundingStepAttemptForUserInTransaction,
  releaseFundingReservationForAbandonedTradeInTransaction,
  registerFundingWithdrawalDestination,
  registerFundingWithdrawalDestinationInTransaction,
  revokeFundingWithdrawalDestinationInTransaction,
  startFundingRouteObservationInTransaction,
  startFundingStepAttemptInTransaction,
  upsertFundingProviderRequestInTransaction,
} from "../../persistence/funding-evidence-repository.js";
import { polymarketRelayerTransactionReference } from "../../execution/polymarket-deposit-wallet-handoff.js";
import { inspectEvmTarget } from "../../execution/step-receipt-reconciler.js";
import { TELEGRAM_RELAY_EVM_FUNDING_PROFILE_ID } from "../../execution/delegated-funding-profile-ids.js";
import {
  advanceFundingObservationFinalityInTransaction,
  allocateFundingObservationInTransaction,
  claimFundingReconciliationJobsInTransaction,
  commitFundingOperation,
  commitFundingOperationInTransaction,
  createFundingQuote,
  createFundingQuoteInTransaction,
  fetchFundingQuoteForUser,
  fetchFundingOperationForUser,
  finishFundingReconciliationLease,
  FundingPersistenceError,
  FundingSourceCapacityChangedError,
  checkQuoteSourceReservations,
  releaseFundingReservationInTransaction,
  renewFundingReconciliationLease,
  wakeFundingReconciliationInTransaction,
  writeFundingOperationLifecycleProjectionCacheInTransaction,
  writeFundingOperationSupportFactsInTransaction,
  type FundingCommitInput,
  type FundingCommitPlan,
  type FundingQuoteInsert,
} from "../../persistence/funding-operation-repository.js";
import {
  applyFundingStepReceiptEvidence,
  applyFundingStepReceiptEvidenceInTransaction,
} from "../../persistence/funding-step-receipt-repository.js";
import {
  claimFundingTradeAttemptInTransaction,
  claimAmbiguousPolymarketTradeAttemptsForReconciliation,
  attachRecoveredPolymarketAttemptOrderInTransaction,
  claimLimitlessTradeAttemptForReconciliation,
  fetchFundingLimitlessClobSubmission,
  findLimitlessFundedRecoveryId,
  FundingTradeAttemptError,
  markFundingTradeAttemptSubmissionStartedInTransaction,
  readLimitlessFundedCopyTerminalStatus,
  readLimitlessFundedOrderStatus,
  noteFundingLimitlessClobLocator,
  proveAmbiguousLimitlessTradeAttemptAbsentInTransaction,
  proveAmbiguousLimitlessFokNoFillInTransaction,
  proveAmbiguousLimitlessTerminalRejectionInTransaction,
  recoverFundingTradeAttemptForOrderInTransaction,
  recordFundingTradeAttemptOutcome,
  recordFundingTradeAttemptOutcomeInTransaction,
  yieldLimitlessHistoryObservationLease,
} from "../../persistence/funding-trade-attempt-repository.js";
import {
  buildLimitlessClobSubmissionContext,
  limitlessClobOrderStructHash,
  limitlessClobFrozenContext,
  readLimitlessHistoryTxHashes,
  type RetainedLimitlessClobSubmission,
} from "../../../services/limitless-clob-evidence-identity.js";
import {
  buildLimitlessReconciledOrderStoreInput,
  persistLimitlessReconciledOrderInTransaction,
  runLimitlessTradeAttemptReconciliationBatch,
} from "../../reconciliation/limitless-trade-attempt-reconciler.js";
import { buildFundingTradeConsumerIntent } from "../../persistence/funding-trade-consumer-intent.js";
import { fundingReservationHoldSql } from "../../persistence/source-reservation-hold.js";
import { canonicalJsonHash } from "../../persistence/canonical.js";
import { startFundingStepAttemptForUserInTransaction } from "../../persistence/funding-evidence-repository.js";
import {
  createOrReplayFundingPreparationRun,
  fetchFundingPreparationRun,
  reportFundingPreparationAction,
  resolveFundingPreparationRun,
} from "../../persistence/funding-preparation-run-repository.js";
import { ingestFundingObservationInTransaction } from "../../reconciliation/funding-observation-ingestion.js";
import {
  DEFAULT_FUNDING_RECONCILIATION_TERMINAL_TIMEOUT_MS,
  FUNDING_RECEIPT_REORG_UNRESOLVED_ERROR_CODE,
  FUNDING_RECONCILIATION_TIMEOUT_ERROR_CODE,
  fundingReconciliationPollDelayMs,
  fundingReconciliationWaitState,
  expireUnbroadcastActionWait,
  releaseExpiredUnusedSourceReservations,
  reduceFundingOperation,
  reduceFundingOperationInTransaction,
  runFundingReconciliationBatch,
} from "../../reconciliation/funding-reducer.js";
import {
  classifyOwnedRouteCanonicalDestinationEvents,
  recordOwnedRouteCanonicalDestinationCredit,
  OwnedRouteDestinationObserver,
} from "../../reconciliation/owned-route-destination-observer.js";
import { DirectIngressDestinationObserver } from "../../reconciliation/direct-ingress-observer.js";
import { reconcileRelayDestinationReceipts } from "../../reconciliation/relay-destination-receipts.js";
import {
  lockPolymarketFundingOperationPredecessor,
  PolymarketFundingPredecessorUnresolvedError,
} from "../../preparation/polymarket-funding-commit-guard.js";
import { hashOpaqueToken } from "../../persistence/canonical.js";
import { listProjectedFundingOperationsForUser } from "../../lifecycle/funding-lifecycle-read-model.js";
import { loadTelegramAppHandoffProjection } from "../../../services/telegram-bot-trading.js";
import { FundingPlanningRuntime } from "../../planner/runtime-service.js";
import { PreparationContractError } from "../../preparation/core-adapter.js";

const ASSET = {
  networkId: "eip155:137",
  assetId: "erc20:0x0000000000000000000000000000000000000001",
  decimals: 6,
} as const;

function opaque(prefix: string): string {
  return `${prefix}:${crypto.randomUUID()}`;
}

function hash(character: string): string {
  return character.repeat(64);
}

function money(raw: string) {
  return { asset: ASSET, raw } as const;
}

function buildPlan(
  input: {
    purpose?: "add_funds" | "trade_shortfall";
    planKind?: "wallet_route" | "already_available";
    marketId?: string | null;
    venueId?: string | null;
    includeReservation?: boolean;
    includeStep?: boolean;
    invalidDependency?: boolean;
    marketSide?: string;
    requestedCollateralRaw?: string;
    sourceComponentId?: string;
    sourceLocationId?: string;
  } = {},
): FundingCommitPlan {
  const planKind = input.planKind ?? "wallet_route";
  const sourceSnapshot = {
    componentId: input.sourceComponentId ?? opaque("component"),
    locationId: input.sourceLocationId ?? opaque("source-location"),
    networkId: ASSET.networkId,
    assetId: ASSET.assetId,
  };
  const destinationTargetSnapshot = {
    componentId: opaque("destination-component"),
    locationId: opaque("destination-location"),
    preparation: "none",
    networkId: ASSET.networkId,
    assetId: ASSET.assetId,
  };
  return {
    operation: {
      purpose: input.purpose ?? "add_funds",
      initialState:
        planKind === "already_available"
          ? { status: "completed", stage: "terminal" }
          : { status: "in_progress", stage: "committed" },
      experienceMode: "instant",
      planKind,
      sourceSnapshot,
      destinationTargetSnapshot,
      externalRecipientId: null,
      venueId: input.venueId ?? null,
      marketId: input.marketId ?? null,
      marketContextSnapshot:
        input.marketId && input.venueId
          ? {
              marketContextId: opaque("market-context"),
              marketId: input.marketId,
              venueId: input.venueId,
              side: input.marketSide ?? "BUY",
              collateralAsset: ASSET,
              requestedCollateralRaw: input.requestedCollateralRaw ?? "990000",
            }
          : null,
      venueBindingSnapshot: null,
      walletExecutionSnapshot: null,
      placementSnapshot: {},
      requestedSourceAmount: money("1000000"),
      requestedDestinationAmount: money("990000"),
      supportMetadata: { test: true },
    },
    segments:
      planKind === "already_available"
        ? []
        : [
            {
              providerId: "synthetic",
              adapterId: "synthetic-read-only",
              adapterVersion: 1,
              segmentKind: "same_network_swap",
              status: "planned",
              sourceSnapshot,
              destinationTargetSnapshot,
              quotedInput: money("1000000"),
              quotedExpectedOutput: money("990000"),
              quotedMinOutput: money("980000"),
              providerQuoteRefCiphertext: "ciphertext:quote",
              providerQuoteRefLookupHmac: hash("a"),
              depositAddressCiphertext: null,
              depositAddressLookupHmac: null,
              lookupKeyVersion: 1,
              refundLocationSnapshot: sourceSnapshot,
              quoteExpiresAt: new Date(Date.now() + 60_000).toISOString(),
            },
          ],
    steps:
      input.includeStep === false
        ? []
        : [
            {
              ordinal: 0,
              segmentOrdinal: planKind === "already_available" ? null : 0,
              stepKind: "transaction",
              state: "planned",
              actionFingerprint: hash("b"),
              executorId: "synthetic-executor",
              payerRequirement: "user",
              dependsOnOrdinal: input.invalidDependency ? 9 : null,
              normalizedAction: { kind: "synthetic" },
              actionValidationResult: { valid: true },
            },
          ],
    reservations:
      input.includeReservation === false || planKind === "already_available"
        ? []
        : [
            {
              segmentOrdinal:
                planKind === "wallet_route" ||
                planKind === "relay_deposit_address"
                  ? 0
                  : null,
              componentId: sourceSnapshot.componentId,
              locationId: sourceSnapshot.locationId,
              networkId: ASSET.networkId,
              assetId: ASSET.assetId,
              assetDecimals: ASSET.decimals,
              rawAmount: "1000000",
              mode: "subtract_available",
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
            },
          ],
  };
}

function quoteInput(
  userId: string,
  plan: FundingCommitPlan,
  consentToken: string,
): FundingQuoteInsert {
  return {
    userId,
    discoveryProjectionId: opaque("projection"),
    selectedSourceOptionSnapshot: plan.operation.sourceSnapshot ?? {},
    marketContextSnapshot: plan.operation.marketContextSnapshot,
    destinationOptionSnapshot: plan.operation.destinationTargetSnapshot,
    venueBindingSnapshot: plan.operation.venueBindingSnapshot,
    planSnapshot: plan,
    policyVersion: 1,
    policyRevision: "wp3-test",
    canonicalRequest: {
      source: plan.operation.sourceSnapshot,
      destination: plan.operation.destinationTargetSnapshot,
      amount: plan.operation.requestedSourceAmount,
    },
    consentToken,
    expiresAt: new Date(Date.now() + 60_000),
  };
}

function commitInput(
  userId: string,
  quoteId: string,
  consentToken: string,
  plan: FundingCommitPlan,
  idempotencyKey = opaque("idempotency"),
): FundingCommitInput {
  return {
    userId,
    quoteId,
    consentToken,
    idempotencyKey,
    plan,
    subjectLookupHmac: hash("c"),
    subjectLookupKeyVersion: 1,
  };
}

async function insertUser(client: Pick<PoolClient, "query">): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `
      insert into users (email, is_active, is_verified)
      values ($1, true, true)
      returning id
    `,
    [`funding-wp3-${crypto.randomUUID()}@example.com`],
  );
  const id = rows[0]?.id;
  assert.ok(id);
  return id;
}

async function expectFundingError(
  promise: Promise<unknown>,
  code: FundingPersistenceError["code"],
): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof FundingPersistenceError);
    assert.equal(error.code, code);
    return true;
  });
}

async function cleanupCommittedOperation(
  operationId: string | null,
  quoteId: string,
  userId: string,
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    if (operationId) {
      // Receipt observations are deliberately immutable in production. This
      // transaction is disposable-test cleanup only; disabling user triggers
      // locally lets the fixture remove its own evidence without weakening the
      // production guard.
      await client.query("set local session_replication_role = replica");
      await client.query(
        "delete from funding_reconciliation_jobs where operation_id = $1",
        [operationId],
      );
      await client.query(
        "delete from funding_observations where operation_id = $1",
        [operationId],
      );
      await client.query(
        "delete from balance_reservations where operation_id = $1",
        [operationId],
      );
      await client.query(
        "delete from funding_step_receipt_observations where operation_id = $1",
        [operationId],
      );
      await client.query(
        `
          delete from funding_operation_step_attempts attempt
          using funding_operation_steps step
          where attempt.step_id = step.id
            and step.operation_id = $1
        `,
        [operationId],
      );
      await client.query(
        "delete from funding_operation_steps where operation_id = $1",
        [operationId],
      );
      await client.query(
        `
          delete from funding_provider_requests
          where segment_id in (
            select id
            from funding_operation_segments
            where operation_id = $1
          )
        `,
        [operationId],
      );
      await client.query(
        "delete from funding_operation_segments where operation_id = $1",
        [operationId],
      );
      await client.query("delete from funding_operations where id = $1", [
        operationId,
      ]);
    }
    await client.query("delete from funding_quotes where id = $1", [quoteId]);
    await client.query("delete from users where id = $1", [userId]);
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

async function testConcurrentPreparationRunReplay(): Promise<void> {
  const userId = await insertUser(pool);
  let materializations = 0;
  const request = {
    venueBindingOptionId: "binding:test:preparation",
    purpose: "buy" as const,
    marketContextId: "market:test:preparation",
    marketClass: null,
    positionActionRef: null,
    controllerWalletRef: userId,
    expectedInspectionRevision: hash("b"),
  };
  const create = () =>
    createOrReplayFundingPreparationRun(pool, {
      userId,
      request,
      expiresAt: new Date(Date.now() + 60_000),
      materialize: async (runId) => {
        materializations += 1;
        return {
          controllerWalletRef: userId,
          actions: [
            {
              kind: "evm_transaction" as const,
              actionId: `preparation_action_${runId}`,
              networkId: "evm:137",
              senderWalletId: userId,
              to: "0x0000000000000000000000000000000000000001",
              data: "0x",
              valueRaw: "0",
              gasLimitRaw: null,
            },
          ],
        };
      },
    });
  const [first, second] = await Promise.all([create(), create()]);
  assert.equal(first.runId, second.runId);
  assert.equal(materializations, 1);
  assert.deepEqual([first.replayed, second.replayed].sort(), [false, true]);
  const action = first.actions[0];
  assert.ok(action);
  const report = {
    outcome: "submitted" as const,
    transactionReference: `0x${hash("c")}`,
    networkFeeRaw: null,
  };
  const submitted = await reportFundingPreparationAction(pool, {
    userId,
    runId: first.runId,
    actionId: action.actionId,
    report,
  });
  assert.equal(submitted.status, "submitted");
  const replayedReport = await reportFundingPreparationAction(pool, {
    userId,
    runId: first.runId,
    actionId: action.actionId,
    report,
  });
  assert.equal(replayedReport.replayed, true);
  await expectFundingError(
    reportFundingPreparationAction(pool, {
      userId,
      runId: first.runId,
      actionId: action.actionId,
      report: { ...report, outcome: "ambiguous" },
    }),
    "idempotency_conflict",
  );
  const staleReceipt = await resolveFundingPreparationRun(pool, {
    userId,
    runId: first.runId,
    succeeded: true,
    expectedActions: first.actions,
  });
  assert.equal(
    staleReceipt.status,
    "submitted",
    "late evidence cannot overwrite a changed action report",
  );
  const resolved = await resolveFundingPreparationRun(pool, {
    userId,
    runId: first.runId,
    succeeded: true,
    expectedActions: submitted.actions,
  });
  assert.equal(resolved.status, "succeeded");

  const expiring = await createOrReplayFundingPreparationRun(pool, {
    userId,
    request: {
      ...request,
      expectedInspectionRevision: hash("d"),
    },
    expiresAt: new Date(Date.now() - 1),
    materialize: async (runId) => ({
      controllerWalletRef: userId,
      actions: [
        {
          kind: "evm_transaction" as const,
          actionId: `preparation_action_${runId}`,
          networkId: "evm:137",
          senderWalletId: userId,
          to: "0x0000000000000000000000000000000000000001",
          data: "0x",
          valueRaw: "0",
          gasLimitRaw: null,
        },
      ],
    }),
  });
  const expired = await fetchFundingPreparationRun(pool, {
    userId,
    runId: expiring.runId,
  });
  assert.equal(expired?.status, "expired");
  const lateSubmitted = await reportFundingPreparationAction(pool, {
    userId,
    runId: expiring.runId,
    actionId: expiring.actions[0]?.actionId ?? "",
    report: {
      outcome: "submitted",
      transactionReference: `0x${hash("e")}`,
      networkFeeRaw: null,
    },
  });
  assert.equal(lateSubmitted.status, "submitted");
  const stillSubmitted = await fetchFundingPreparationRun(pool, {
    userId,
    runId: expiring.runId,
  });
  assert.equal(stillSubmitted?.status, "submitted");

  await pool.query(
    "delete from funding_preparation_action_attempts where run_id = any($1::uuid[])",
    [[first.runId, expiring.runId]],
  );
  await pool.query(
    "delete from funding_preparation_runs where id = any($1::uuid[])",
    [[first.runId, expiring.runId]],
  );
  await pool.query("delete from users where id = $1", [userId]);
}

async function testSubmittedPreparationRunSelfHealing(): Promise<void> {
  const userId = await insertUser(pool);
  const runIds: string[] = [];
  let inspectionAvailable = true;
  let inspectionStatus: PreparationResult["status"] = "ready";
  let inspectionError: PreparationContractError | null = null;
  let inspectionNeverSettles = false;
  const inspectionOptions: Array<Readonly<{ forceFresh?: boolean }>> = [];
  const inspectionInputs: Array<
    Readonly<{ controllerWalletRef?: string | null }>
  > = [];
  const runtime = new FundingPlanningRuntime(pool, {
    opportunisticPreparationReconcileTimeoutMs: 30,
  });
  Object.defineProperty(runtime, "preparationRuntime", {
    value: {
      inspectBindingOption: async (
        input: Readonly<{ controllerWalletRef?: string | null }>,
        options: Readonly<{ forceFresh?: boolean }> = {},
      ) => {
        inspectionInputs.push(input);
        inspectionOptions.push(options);
        if (inspectionNeverSettles) {
          return new Promise<PreparationResult>(() => undefined);
        }
        if (inspectionError) throw inspectionError;
        if (!inspectionAvailable) {
          throw new PreparationContractError(
            "preparation_unavailable",
            "test RPC unavailable",
          );
        }
        return { status: inspectionStatus } as PreparationResult;
      },
    },
  });

  const createSubmittedRun = async (
    revision: string,
    actionCount = 1,
    includeController = true,
  ) => {
    const request = {
      venueBindingOptionId: `binding:test:self-heal:${revision}`,
      purpose: "buy" as const,
      marketContextId: null,
      marketClass: "clob",
      positionActionRef: null,
      controllerWalletRef: includeController ? userId : null,
      expectedInspectionRevision: revision,
    };
    const created = await createOrReplayFundingPreparationRun(pool, {
      userId,
      request,
      expiresAt: new Date(Date.now() + 60_000),
      materialize: async (runId) => ({
        controllerWalletRef: userId,
        actions: Array.from({ length: actionCount }, (_, index) => ({
          kind: "evm_transaction" as const,
          actionId: `preparation_action_${runId}_${index}`,
          networkId: "evm:8453",
          senderWalletId: userId,
          to: "0x0000000000000000000000000000000000000001",
          data: "0x",
          valueRaw: "0",
          gasLimitRaw: null,
        })),
      }),
    });
    runIds.push(created.runId);
    const action = created.actions[0];
    assert.ok(action);
    const submitted = await reportFundingPreparationAction(pool, {
      userId,
      runId: created.runId,
      actionId: action.actionId,
      report: {
        outcome: "submitted",
        transactionReference: `0x${hash(revision.slice(0, 1))}`,
        networkFeeRaw: null,
      },
    });
    return { request, run: submitted };
  };

  try {
    const readable = await createSubmittedRun(hash("f"));
    const recoveredRead = await runtime.preparationRun(
      userId,
      readable.run.runId,
    );
    assert.equal(recoveredRead?.status, "succeeded");
    assert.equal(inspectionOptions.at(-1)?.forceFresh, true);

    const replayable = await createSubmittedRun(hash("a"), 2);
    inspectionAvailable = false;
    const unavailableRead = await runtime.preparationRun(
      userId,
      replayable.run.runId,
    );
    assert.equal(unavailableRead?.status, "submitted");

    inspectionAvailable = true;
    inspectionNeverSettles = true;
    const stalled = await createSubmittedRun(hash("c"));
    const stalledStartedAt = Date.now();
    const stalledRead = await runtime.preparationRun(userId, stalled.run.runId);
    assert.equal(stalledRead?.status, "submitted");
    assert.ok(Date.now() - stalledStartedAt < 500);
    inspectionNeverSettles = false;

    const rebound = await createSubmittedRun(hash("d"));
    inspectionError = new PreparationContractError(
      "binding_mismatch",
      "binding disappeared after broadcast",
    );
    const reboundRead = await runtime.preparationRun(userId, rebound.run.runId);
    assert.equal(reboundRead?.status, "submitted");
    await assert.rejects(
      runtime.reconcilePreparationRun(userId, rebound.run.runId),
      (error: unknown) =>
        error instanceof PreparationContractError &&
        error.code === "binding_mismatch",
    );
    inspectionError = null;

    inspectionStatus = "setup_required";
    const recoveredReplay = await runtime.prepare(userId, replayable.request);
    assert.equal(recoveredReplay.runId, replayable.run.runId);
    assert.equal(recoveredReplay.status, "submitted");
    assert.equal(recoveredReplay.replayed, true);
    const actionCount = await pool.query<{ count: string }>(
      `
        select count(*)::text as count
        from funding_preparation_action_attempts
        where run_id = $1
      `,
      [replayable.run.runId],
    );
    assert.equal(actionCount.rows[0]?.count, "2");

    inspectionStatus = "ready";
    const recoveredLater = await runtime.preparationRun(
      userId,
      replayable.run.runId,
    );
    assert.equal(recoveredLater?.status, "succeeded");

    const controllerless = await createSubmittedRun(hash("b"), 1, false);
    const recoveredControllerless = await runtime.preparationRun(
      userId,
      controllerless.run.runId,
    );
    assert.equal(recoveredControllerless?.status, "succeeded");
    assert.equal(inspectionInputs.at(-1)?.controllerWalletRef, userId);
  } finally {
    await pool.query(
      "delete from funding_preparation_action_attempts where run_id = any($1::uuid[])",
      [runIds],
    );
    await pool.query(
      "delete from funding_preparation_runs where id = any($1::uuid[])",
      [runIds],
    );
    await pool.query("delete from users where id = $1", [userId]);
  }
}

async function testConcurrentCommitReplay(): Promise<void> {
  const userId = await insertUser(pool);
  const plan = buildPlan({
    planKind: "already_available",
    includeStep: false,
  });
  const consentToken = opaque("consent");
  const quote = await createFundingQuote(
    pool,
    quoteInput(userId, plan, consentToken),
  );
  const input = commitInput(
    userId,
    quote.id,
    consentToken,
    plan,
    opaque("concurrent-idempotency"),
  );
  let operationId: string | null = null;
  try {
    const [left, right] = await Promise.all([
      commitFundingOperation(pool, input),
      commitFundingOperation(pool, input),
    ]);
    operationId = left.operation.id;
    assert.equal(left.operation.id, right.operation.id);
    assert.deepEqual([left.replayed, right.replayed].sort(), [false, true]);
    const count = await pool.query<{ count: string }>(
      `
        select count(*)::text as count
        from funding_operations
        where user_id = $1 and idempotency_key = $2
      `,
      [userId, input.idempotencyKey],
    );
    assert.equal(count.rows[0]?.count, "1");
  } finally {
    await cleanupCommittedOperation(operationId, quote.id, userId);
  }
}

async function testPersistedQuoteSurvivesStatelessCommitBoundary(): Promise<void> {
  const userId = await insertUser(pool);
  const plan = buildPlan({
    planKind: "already_available",
    includeStep: false,
  });
  const consentToken = opaque("consent");
  const quote = await createFundingQuote(
    pool,
    quoteInput(userId, plan, consentToken),
  );
  let operationId: string | null = null;
  try {
    const reloaded = await fetchFundingQuoteForUser(pool, {
      userId,
      quoteId: quote.id,
    });
    assert.ok(reloaded);
    const reloadedPlan = reloaded.planSnapshot as unknown as FundingCommitPlan;
    assert.deepEqual(reloadedPlan, plan);

    const committed = await commitFundingOperation(
      pool,
      commitInput(userId, quote.id, consentToken, reloadedPlan),
    );
    operationId = committed.operation.id;
    assert.equal(committed.replayed, false);
    assert.equal(committed.operation.quoteId, quote.id);
  } finally {
    await cleanupCommittedOperation(operationId, quote.id, userId);
  }
}

async function testExpiredQuoteCannotCommit(): Promise<void> {
  const userId = await insertUser(pool);
  const plan = buildPlan({
    planKind: "already_available",
    includeStep: false,
  });
  const consentToken = opaque("consent");
  const expiresAt = new Date(Date.now() + 60_000);
  const quote = await createFundingQuote(pool, {
    ...quoteInput(userId, plan, consentToken),
    expiresAt,
  });
  try {
    await expectFundingError(
      commitFundingOperation(pool, {
        ...commitInput(userId, quote.id, consentToken, plan),
        now: new Date(expiresAt.getTime() + 1),
      }),
      "quote_expired",
    );
    const reloaded = await fetchFundingQuoteForUser(pool, {
      userId,
      quoteId: quote.id,
    });
    assert.ok(reloaded);
    assert.equal(reloaded.consumedAt, null);
    const operationCount = await pool.query<{ count: string }>(
      `
        select count(*)::text as count
        from funding_operations
        where quote_id = $1
      `,
      [quote.id],
    );
    assert.equal(operationCount.rows[0]?.count, "0");
  } finally {
    await cleanupCommittedOperation(null, quote.id, userId);
  }
}

async function testQuoteCannotExpireDuringCurrentFactsCheck(): Promise<void> {
  const userId = await insertUser(pool);
  const plan = buildPlan({
    planKind: "already_available",
    includeStep: false,
  });
  const consentToken = opaque("consent");
  const { rows } = await pool.query<{ expires_at: Date }>(
    "select clock_timestamp() + interval '200 milliseconds' as expires_at",
  );
  const expiresAt = rows[0]?.expires_at;
  assert.ok(expiresAt);
  const quote = await createFundingQuote(pool, {
    ...quoteInput(userId, plan, consentToken),
    expiresAt,
  });
  try {
    await expectFundingError(
      commitFundingOperation(pool, {
        ...commitInput(userId, quote.id, consentToken, plan),
        verifyCurrentFacts: async (client) => {
          await client.query("select pg_sleep(0.3)");
        },
      }),
      "quote_expired",
    );
  } finally {
    await cleanupCommittedOperation(null, quote.id, userId);
  }
}

async function testAtomicRollbackAfterPartialInsert(): Promise<void> {
  const userId = await insertUser(pool);
  const plan = buildPlan({
    planKind: "already_available",
    invalidDependency: true,
  });
  const consentToken = opaque("consent");
  const quote = await createFundingQuote(
    pool,
    quoteInput(userId, plan, consentToken),
  );
  try {
    await expectFundingError(
      commitFundingOperation(
        pool,
        commitInput(userId, quote.id, consentToken, plan),
      ),
      "quote_mismatch",
    );
    const operationCount = await pool.query<{ count: string }>(
      "select count(*)::text as count from funding_operations where quote_id = $1",
      [quote.id],
    );
    const quoteState = await pool.query<{ consumed_at: Date | null }>(
      "select consumed_at from funding_quotes where id = $1",
      [quote.id],
    );
    assert.equal(operationCount.rows[0]?.count, "0");
    assert.equal(quoteState.rows[0]?.consumed_at, null);
  } finally {
    await cleanupCommittedOperation(null, quote.id, userId);
  }
}

async function testPollingFailureHonorsTerminalTimeout(): Promise<void> {
  const userId = await insertUser(pool);
  const basePlan = buildPlan();
  const firstStep = basePlan.steps[0];
  assert.ok(firstStep);
  const plan: FundingCommitPlan = {
    ...basePlan,
    steps: [
      firstStep,
      {
        ...firstStep,
        ordinal: 1,
        actionFingerprint: hash("d"),
        dependsOnOrdinal: 0,
      },
    ],
  };
  const consentToken = opaque("consent");
  const quote = await createFundingQuote(
    pool,
    quoteInput(userId, plan, consentToken),
  );
  let operationId: string | null = null;
  try {
    const committed = await commitFundingOperation(
      pool,
      commitInput(userId, quote.id, consentToken, plan),
    );
    operationId = committed.operation.id;
    const stepResult = await pool.query<{
      action_fingerprint: string;
      executor_id: string;
      id: string;
    }>(
      `select id, action_fingerprint, executor_id
         from funding_operation_steps
        where operation_id = $1::uuid and ordinal = 0`,
      [operationId],
    );
    const step = stepResult.rows[0];
    assert.ok(step);
    const attempt = await startFundingStepAttemptInTransaction(pool, {
      operationId,
      stepId: step.id,
      canonicalActionFingerprint: step.action_fingerprint,
      executorId: step.executor_id,
      now: new Date(Date.now() - 90_000),
    });
    await finishFundingStepAttemptInTransaction(pool, {
      attemptId: attempt.id,
      outcome: "ambiguous",
      broadcastMayHaveOccurred: true,
      referenceKind: "transaction",
      receiptRefCiphertext: "ciphertext:terminal-timeout",
      receiptRefLookupHmac: hash("e"),
      lookupKeyVersion: 1,
      actualCosts: {},
      now: new Date(Date.now() - 89_000),
    });
    await pool.query(
      `
        update funding_operation_steps
        set state = 'submitted'
        where operation_id = $1
          and ordinal = 0
          and state in ('planned', 'action_required')
      `,
      [operationId],
    );
    const now = new Date();
    await pool.query(
      `
        update funding_reconciliation_jobs
        set due_at = $2::timestamptz,
            status = 'scheduled',
            priority = 10000,
            lease_owner = null,
            lease_token = null,
            lease_until = null
        where operation_id = $1
      `,
      [operationId, now],
    );
    await pool.query(
      `
        update funding_operations
        set support_metadata = support_metadata || jsonb_build_object(
          'reconciliationActiveSince',
          ($2::timestamptz - interval '90 seconds')::text,
          'reconciliationActiveAttemptBaseline',
          0
        ),
            version = version + 1
        where id = $1
      `,
      [operationId, now],
    );

    const result = await runFundingReconciliationBatch(pool, {
      workerId: opaque("terminal-timeout-succeeded-worker"),
      limit: 1,
      terminalTimeoutMs: 90_000,
      now,
      providerPoll: async () => {
        throw new Error("synthetic provider timeout");
      },
    });

    assert.deepEqual(
      {
        claimed: result.claimed,
        deadLettered: result.deadLettered,
        failed: result.failed,
        requeued: result.requeued,
      },
      { claimed: 1, deadLettered: 0, failed: 0, requeued: 1 },
    );
    const operation = await pool.query<{
      error_code: string | null;
      recovery_mode: string | null;
      status: string;
    }>(
      `
        select status, error_code, recovery_mode
        from funding_operations
        where id = $1
      `,
      [operationId],
    );
    assert.deepEqual(operation.rows[0], {
      status: "recovery_required",
      error_code: FUNDING_RECONCILIATION_TIMEOUT_ERROR_CODE,
      recovery_mode: "automatic_evidence",
    });
    const steps = await pool.query<{ state: string }>(
      `
        select state
        from funding_operation_steps
        where operation_id = $1
        order by ordinal
      `,
      [operationId],
    );
    assert.deepEqual(
      steps.rows.map((step) => step.state),
      // A dependent action cannot remain plausibly runnable while its source
      // action is under automatic evidence recovery.
      ["recovery_required", "recovery_required"],
    );
    const job = await pool.query<{
      due_at: Date;
      last_error_code: string | null;
      status: string;
    }>(
      `
        select status, last_error_code, due_at
        from funding_reconciliation_jobs
        where operation_id = $1
      `,
      [operationId],
    );
    assert.deepEqual(job.rows[0], {
      status: "scheduled",
      last_error_code: null,
      due_at: new Date(now.getTime() + 60_000),
    });
  } finally {
    await cleanupCommittedOperation(operationId, quote.id, userId);
  }
}

async function testRecentBroadcastRecoveryUsesActiveReceiptCadence(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const userId = await insertUser(client);
    const plan = buildPlan();
    const consentToken = opaque("broadcast-recovery-consent");
    const quote = await createFundingQuoteInTransaction(
      client,
      quoteInput(userId, plan, consentToken),
    );
    const committed = await commitFundingOperationInTransaction(
      client,
      commitInput(userId, quote.id, consentToken, plan),
    );
    const operationId = committed.operation.id;
    const stepResult = await client.query<{ id: string }>(
      `select id
         from funding_operation_steps
        where operation_id = $1
          and ordinal = 0`,
      [operationId],
    );
    const stepId = stepResult.rows[0]?.id;
    assert.ok(stepId);
    const attempt = await startFundingStepAttemptInTransaction(client, {
      operationId,
      stepId,
      canonicalActionFingerprint: hash("b"),
      executorId: "synthetic-executor",
    });
    await finishFundingStepAttemptInTransaction(client, {
      attemptId: attempt.id,
      outcome: "ambiguous",
      broadcastMayHaveOccurred: true,
      referenceKind: "transaction",
      receiptRefCiphertext: "ciphertext:recent-broadcast",
      receiptRefLookupHmac: hash("9"),
      lookupKeyVersion: 1,
      actualCosts: {},
    });
    await client.query(
      `update funding_operation_steps set state = 'submitted' where id = $1`,
      [stepId],
    );
    await client.query(
      `update funding_operation_steps
          set state = 'reconcile_required'
        where id = $1`,
      [stepId],
    );
    await client.query(
      `update funding_operation_steps
          set state = 'recovery_required'
        where id = $1`,
      [stepId],
    );
    const waitState = await fundingReconciliationWaitState(
      client,
      operationId,
      90_000,
    );
    assert.equal(
      waitState.broadcastEvidenceActiveUntil?.getTime(),
      attempt.startedAt.getTime() + 90_000,
      "the persisted unresolved broadcast must define a bounded evidence window",
    );
    assert.equal(
      fundingReconciliationPollDelayMs(
        { status: "recovery_required", stage: "source_action" },
        {
          activePollDelayMs: 2_000,
          broadcastEvidenceActiveUntil: waitState.broadcastEvidenceActiveUntil,
          idlePollDelayMs: 15_000,
          now: new Date(attempt.startedAt.getTime() + 10_000),
          recoveryMode: "automatic_evidence",
          recoveryPollDelayMs: 60_000,
        },
      ),
      2_000,
    );
    await client.query("rollback");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

async function testClientReferencesKeepActiveReceiptPolling(): Promise<void> {
  for (const scenario of [
    { referenceKind: "provider_receipt", mixed: false },
    { referenceKind: "transaction", mixed: false },
    { referenceKind: "signature", mixed: false },
    { referenceKind: "provider_receipt", mixed: true },
    { referenceKind: "transaction", mixed: true },
    { referenceKind: "signature", mixed: true },
    { referenceKind: "provider_receipt", mixed: false, resolve: true },
  ] as const) {
    const { referenceKind, mixed } = scenario;
    const resolveDuringPoll = "resolve" in scenario;
    const executorId = resolveDuringPoll
      ? TELEGRAM_RELAY_EVM_FUNDING_PROFILE_ID
      : referenceKind === "signature"
        ? "wallet_profile_solana_v1"
        : "wallet_profile_evm_v1";
    const userId = await insertUser(pool);
    const basePlan = buildPlan();
    const plan: FundingCommitPlan = {
      ...basePlan,
      steps: basePlan.steps.flatMap((step) => [
        {
          ...step,
          executorId,
        },
        ...(mixed
          ? [
              {
                ...step,
                ordinal: 1,
                executorId: TELEGRAM_RELAY_EVM_FUNDING_PROFILE_ID,
                actionFingerprint: hash("d"),
              },
            ]
          : []),
      ]),
    };
    const consentToken = opaque("client-reference-cadence");
    const quote = await createFundingQuote(
      pool,
      quoteInput(userId, plan, consentToken),
    );
    let operationId: string | null = null;
    try {
      const committed = await commitFundingOperation(
        pool,
        commitInput(userId, quote.id, consentToken, plan),
      );
      operationId = committed.operation.id;
      const steps = (
        await pool.query<{
          id: string;
          ordinal: number;
          executor_id: string;
          action_fingerprint: string;
        }>(
          "select id, ordinal, executor_id, action_fingerprint from funding_operation_steps where operation_id = $1 order by ordinal",
          [operationId],
        )
      ).rows;
      assert.equal(steps.length, mixed ? 2 : 1);
      const now = new Date();
      let firstAttemptId: string | null = null;
      for (const step of steps) {
        const attempt = await startFundingStepAttemptInTransaction(pool, {
          operationId,
          stepId: step.id,
          canonicalActionFingerprint: step.action_fingerprint,
          executorId: step.executor_id,
          now,
        });
        if (step.ordinal === 0) firstAttemptId = attempt.id;
        const clientReportWait = await fundingReconciliationWaitState(
          pool,
          operationId,
          90_000,
          now,
        );
        assert.ok(clientReportWait.broadcastEvidenceActiveUntil);
        assert.equal(
          fundingReconciliationPollDelayMs(
            { status: "recovery_required", stage: "source_action" },
            {
              activePollDelayMs: 2_000,
              idlePollDelayMs: 15_000,
              recoveryMode: "automatic_evidence",
              broadcastEvidenceActiveUntil:
                clientReportWait.broadcastEvidenceActiveUntil,
              now,
            },
          ),
          2_000,
          "a fresh started attempt must not use minute-long recovery cadence",
        );
        await finishFundingStepAttemptInTransaction(pool, {
          attemptId: attempt.id,
          outcome: "ambiguous",
          broadcastMayHaveOccurred: true,
          referenceKind:
            step.ordinal === 0 ? referenceKind : "provider_receipt",
          receiptRefCiphertext: "ciphertext:client-accepted",
          receiptRefLookupHmac: hash("9"),
          lookupKeyVersion: 1,
          actualCosts: { providerReferenceKind: "privy_transaction" },
          now,
        });
      }
      const waitState = await fundingReconciliationWaitState(
        pool,
        operationId,
        90_000,
        now,
      );
      assert.equal(
        waitState.awaitingProviderReference,
        mixed || resolveDuringPoll,
      );
      if (resolveDuringPoll) assert.ok(waitState.providerReferenceRecoveryAt);
      else assert.equal(waitState.providerReferenceRecoveryAt, null);
      await pool.query(
        "update funding_reconciliation_jobs set priority = 10000, due_at = $2 where operation_id = $1",
        [operationId, now],
      );
      let polls = 0;
      const run = (at: Date) =>
        runFundingReconciliationBatch(pool, {
          workerId: opaque("client-reference-worker"),
          limit: 1,
          pollDelayMs: 2_000,
          now: at,
          receiptPoll: async (input) => {
            assert.equal(input, operationId);
            polls += 1;
            if (resolveDuringPoll && polls === 1) {
              assert.ok(firstAttemptId);
              const firstStep = steps[0];
              assert.ok(firstStep);
              await applyFundingStepReceiptEvidence(pool, {
                operationId: input,
                stepId: firstStep.id,
                attemptId: firstAttemptId,
                networkId: ASSET.networkId,
                receipt: {
                  status: "finalized",
                  actionMatch: true,
                  canonical: true,
                  ledgerHeight: "100",
                  blockHash: `0x${"13".repeat(32)}`,
                  failureCode: null,
                  evidence: { confirmations: 12 },
                },
                now: at,
              });
            }
            return { receiptsPolled: 1 };
          },
        });
      await run(now);
      const job = (
        await pool.query<{ due_at: Date }>(
          "select due_at from funding_reconciliation_jobs where operation_id = $1",
          [operationId],
        )
      ).rows[0];
      assert.equal(
        job?.due_at.getTime(),
        now.getTime() + 2_000,
        "an accepted client reference must be checked again in seconds, not after a provider replay lease",
      );
      await run(new Date(now.getTime() + 2_000));
      assert.equal(
        polls,
        2,
        "the next worker pass must actually poll the pending transfer",
      );
    } finally {
      await cleanupCommittedOperation(operationId, quote.id, userId);
    }
  }
}

async function testFinalizedBroadcastDoesNotHideUnbroadcastActionWait(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const userId = await insertUser(client);
    const basePlan = buildPlan();
    const firstStep = basePlan.steps[0];
    assert.ok(firstStep);
    const plan: FundingCommitPlan = {
      ...basePlan,
      steps: [
        firstStep,
        {
          ...firstStep,
          ordinal: 1,
          actionFingerprint: hash("d"),
          dependsOnOrdinal: 0,
        },
      ],
    };
    const consentToken = opaque("finalized-before-action-wait-consent");
    const quote = await createFundingQuoteInTransaction(
      client,
      quoteInput(userId, plan, consentToken),
    );
    const committed = await commitFundingOperationInTransaction(
      client,
      commitInput(userId, quote.id, consentToken, plan),
    );
    const steps = await client.query<{
      action_fingerprint: string;
      executor_id: string;
      id: string;
      ordinal: number;
    }>(
      `select id, ordinal, action_fingerprint, executor_id
         from funding_operation_steps
        where operation_id = $1::uuid
        order by ordinal`,
      [committed.operation.id],
    );
    const completedStep = steps.rows[0];
    assert.ok(completedStep);
    assert.equal(steps.rows.length, 2);
    const attempt = await startFundingStepAttemptInTransaction(client, {
      operationId: committed.operation.id,
      stepId: completedStep.id,
      canonicalActionFingerprint: completedStep.action_fingerprint,
      executorId: completedStep.executor_id,
    });
    await finishFundingStepAttemptInTransaction(client, {
      attemptId: attempt.id,
      outcome: "submitted",
      broadcastMayHaveOccurred: true,
      referenceKind: "transaction",
      receiptRefCiphertext: "ciphertext:finalized-before-action-wait",
      receiptRefLookupHmac: hash("9"),
      lookupKeyVersion: 1,
      actualCosts: {},
    });
    await applyFundingStepReceiptEvidenceInTransaction(client, {
      operationId: committed.operation.id,
      stepId: completedStep.id,
      attemptId: attempt.id,
      networkId: ASSET.networkId,
      receipt: {
        status: "finalized",
        actionMatch: true,
        ledgerHeight: "100",
        blockHash: `0x${"13".repeat(32)}`,
        canonical: true,
        failureCode: null,
        evidence: { confirmations: 12 },
      },
    });

    const waitState = await fundingReconciliationWaitState(
      client,
      committed.operation.id,
    );
    assert.equal(waitState.broadcastEvidenceActiveUntil, null);
    assert.equal(
      waitState.awaitingUnbroadcastActionReport,
      true,
      "a completed upstream broadcast must not hide the untouched dependent action",
    );
    await client.query("rollback");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

async function testLateCanonicalFailureRearmsRetryAndKeepsReorgWatch(): Promise<void> {
  const userId = await insertUser(pool);
  const plan = buildPlan();
  const consentToken = opaque("late-failure-retry-consent");
  const quote = await createFundingQuote(
    pool,
    quoteInput(userId, plan, consentToken),
  );
  let operationId: string | null = null;
  try {
    const committed = await commitFundingOperation(
      pool,
      commitInput(userId, quote.id, consentToken, plan),
    );
    operationId = committed.operation.id;
    const stepResult = await pool.query<{
      action_fingerprint: string;
      executor_id: string;
      id: string;
    }>(
      `select id, action_fingerprint, executor_id
         from funding_operation_steps
        where operation_id = $1::uuid and ordinal = 0`,
      [operationId],
    );
    const step = stepResult.rows[0];
    assert.ok(step);
    const failedAt = new Date();
    const attemptClient = await pool.connect();
    let attemptId: string;
    try {
      await attemptClient.query("begin");
      const attempt = await startFundingStepAttemptInTransaction(
        attemptClient,
        {
          operationId,
          stepId: step.id,
          canonicalActionFingerprint: step.action_fingerprint,
          executorId: step.executor_id,
          now: new Date(failedAt.getTime() - 5_000),
        },
      );
      attemptId = attempt.id;
      await finishFundingStepAttemptInTransaction(attemptClient, {
        attemptId,
        outcome: "submitted",
        broadcastMayHaveOccurred: true,
        referenceKind: "transaction",
        receiptRefCiphertext: "ciphertext:late-finalized-failure",
        receiptRefLookupHmac: hash("8"),
        lookupKeyVersion: 1,
        actualCosts: {},
        now: new Date(failedAt.getTime() - 4_000),
      });
      await attemptClient.query(
        `update funding_operation_steps
            set state = 'submitted', updated_at = $2::timestamptz
          where id = $1::uuid`,
        [step.id, new Date(failedAt.getTime() - 4_000)],
      );
      await attemptClient.query("commit");
    } catch (error) {
      await attemptClient.query("rollback");
      throw error;
    } finally {
      attemptClient.release();
    }

    const failedReceipt = await applyFundingStepReceiptEvidence(pool, {
      operationId,
      stepId: step.id,
      attemptId,
      networkId: ASSET.networkId,
      receipt: {
        status: "failed",
        actionMatch: true,
        ledgerHeight: "700",
        blockHash: `0x${"31".repeat(32)}`,
        canonical: true,
        failureCode: "polymarket_relayer_transaction_failed",
        evidence: { confirmations: 12, failureFinalized: true },
      },
      now: failedAt,
    });
    assert.equal(failedReceipt.status, "failed");
    const reduction = await pool.connect().then(async (client) => {
      try {
        await client.query("begin");
        const result = await reduceFundingOperationInTransaction(client, {
          operationId: committed.operation.id,
          now: failedAt,
        });
        await client.query("commit");
        return result;
      } catch (error) {
        await client.query("rollback");
        throw error;
      } finally {
        client.release();
      }
    });
    assert.deepEqual(reduction.finalState, {
      status: "in_progress",
      stage: "source_action",
    });
    const resumed = await pool.query<{
      error_code: string | null;
      recovery_mode: string | null;
      step_state: string;
    }>(
      `select operation.error_code,
              operation.recovery_mode,
              step.state as step_state
         from funding_operations operation
         join funding_operation_steps step on step.operation_id = operation.id
        where operation.id = $1::uuid and step.id = $2::uuid`,
      [operationId, step.id],
    );
    assert.deepEqual(resumed.rows[0], {
      error_code: null,
      recovery_mode: null,
      step_state: "action_required",
    });

    const outageAt = new Date(failedAt.getTime() + 250);
    await pool.query(
      `update funding_reconciliation_jobs
          set due_at = $2::timestamptz,
              status = 'scheduled',
              priority = 10000,
              lease_owner = null,
              lease_token = null,
              lease_until = null
        where operation_id = $1::uuid`,
      [operationId, outageAt],
    );
    const outageBatch = await runFundingReconciliationBatch(pool, {
      workerId: opaque("failed-receipt-provider-outage-worker"),
      limit: 1,
      now: outageAt,
      receiptPoll: async () => {
        throw new Error(
          "Polymarket relayer lookup is unavailable during hashless failure verification",
        );
      },
    });
    assert.deepEqual(
      {
        claimed: outageBatch.claimed,
        completed: outageBatch.completed,
        deadLettered: outageBatch.deadLettered,
        requeued: outageBatch.requeued,
      },
      { claimed: 1, completed: 0, deadLettered: 0, requeued: 1 },
      "a provider outage during a recent failed-receipt watch must requeue the job instead of consuming the watch",
    );
    const outageJob = await pool.query<{
      last_error_code: string | null;
      status: string;
    }>(
      `select status, last_error_code
         from funding_reconciliation_jobs
        where operation_id = $1::uuid`,
      [operationId],
    );
    assert.deepEqual(outageJob.rows[0], {
      status: "scheduled",
      last_error_code: "terminal_relay_receipt_verification_unavailable",
    });
    const stateAfterProviderOutage = await pool.query<{
      operation_status: string;
      receipt_status: string;
      step_state: string;
    }>(
      `select operation.status as operation_status,
              step.state as step_state,
              receipt.status as receipt_status
         from funding_operations operation
         join funding_operation_steps step on step.operation_id = operation.id
         join funding_step_receipt_observations receipt
           on receipt.step_id = step.id
        where operation.id = $1::uuid and step.id = $2::uuid`,
      [operationId, step.id],
    );
    assert.deepEqual(stateAfterProviderOutage.rows[0], {
      operation_status: "in_progress",
      step_state: "action_required",
      receipt_status: "failed",
    });

    const providerConflictProbe = await pool.connect();
    try {
      await providerConflictProbe.query("begin");
      const candidateTransactionHashA = `0x${"32".repeat(32)}`;
      const candidateTransactionHashB = `0x${"33".repeat(32)}`;
      const exactHashConflict = await inspectEvmTarget(
        {
          userId,
          operationId,
          stepId: step.id,
          segmentId: null,
          attemptId,
          attemptStartedAt: new Date(failedAt.getTime() - 5_000),
          stepKind: "external_handoff",
          payerRequirement: "user",
          networkId: "evm:137",
          action: {
            kind: "external_handoff",
            actionId: "action_late_hash_conflict",
            networkId: "evm:137",
            actorWalletId: "wallet_late_hash_conflict",
            handoffKind: "polymarket_deposit_wallet_transfer",
            payload: {},
          },
          actionValidationResult: {},
          receiptRefCiphertext: "ciphertext:late-hash-conflict",
          receiptRefLookupHmac: hash("7"),
          lookupKeyVersion: 1,
          referenceKind: "external_handoff",
          previousReceipt: failedReceipt,
        },
        polymarketRelayerTransactionReference("relayer_late_hash_conflict"),
        undefined,
        {
          findTransactionScan: async () => ({
            attributionComplete: true,
            attributionEndBlock: 701n,
            attributionEndBlockHash: `0x${"34".repeat(32)}`,
            attributionFenceChanged: false,
            attributionWindowClosed: true,
            candidateTransactions: {
              [candidateTransactionHashA]: failedAt.getTime(),
              [candidateTransactionHashB]: failedAt.getTime() + 1,
            },
            caughtUp: true,
            historyCovered: true,
            lastScannedFromBlock: 700n,
            lastScannedToBlock: 701n,
            match: null,
            newestScannedBlock: 701n,
            oldestScannedBlock: 700n,
            sweepTargetBlock: 701n,
          }),
          resolveReference: async () => {
            throw new Error("Polymarket relayer unavailable");
          },
        },
      );
      assert.deepEqual(
        {
          status: exactHashConflict.status,
          failureCode: exactHashConflict.failureCode,
          invalidatingReceiptStatus:
            exactHashConflict.evidence.invalidatingReceiptStatus,
          invalidatingReceiptFailureCode:
            exactHashConflict.evidence.invalidatingReceiptFailureCode,
          candidateCount: Object.keys(
            (exactHashConflict.evidence
              .polymarketHandoffCandidateTransactions ?? {}) as object,
          ).length,
        },
        {
          status: "reorged",
          failureCode: "polymarket_handoff_failure_evidence_invalidated",
          invalidatingReceiptStatus: "mismatch",
          invalidatingReceiptFailureCode:
            "polymarket_handoff_chain_candidate_ambiguity",
          candidateCount: 2,
        },
      );
      const invalidatedFailure =
        await applyFundingStepReceiptEvidenceInTransaction(
          providerConflictProbe,
          {
            operationId,
            stepId: step.id,
            attemptId,
            networkId: ASSET.networkId,
            receipt: exactHashConflict,
            now: new Date(failedAt.getTime() + 300),
          },
        );
      assert.equal(invalidatedFailure.status, "reorged");
      const conflictReduction = await reduceFundingOperationInTransaction(
        providerConflictProbe,
        {
          operationId,
          now: new Date(failedAt.getTime() + 301),
        },
      );
      assert.deepEqual(conflictReduction.finalState, {
        status: "recovery_required",
        stage: "source_action",
      });
      const conflictState = await providerConflictProbe.query<{
        recovery_mode: string | null;
        step_state: string;
      }>(
        `select operation.recovery_mode, step.state as step_state
           from funding_operations operation
           join funding_operation_steps step on step.operation_id = operation.id
          where operation.id = $1::uuid and step.id = $2::uuid`,
        [operationId, step.id],
      );
      assert.deepEqual(conflictState.rows[0], {
        recovery_mode: "automatic_evidence",
        step_state: "recovery_required",
      });
      await providerConflictProbe.query("rollback");
    } catch (error) {
      await providerConflictProbe.query("rollback");
      throw error;
    } finally {
      providerConflictProbe.release();
    }

    const retryProbe = await pool.connect();
    try {
      await retryProbe.query("begin");
      const retry = await startFundingStepAttemptInTransaction(retryProbe, {
        operationId,
        stepId: step.id,
        canonicalActionFingerprint: step.action_fingerprint,
        executorId: step.executor_id,
        now: new Date(failedAt.getTime() + 500),
      });
      assert.equal(retry.attemptNumber, 2);
      await retryProbe.query("rollback");
    } catch (error) {
      await retryProbe.query("rollback");
      throw error;
    } finally {
      retryProbe.release();
    }

    const expiresAt = new Date(failedAt.getTime() + 1_000);
    await pool.query(
      `update funding_operation_steps
          set action_expires_at = $2::timestamptz
        where id = $1::uuid`,
      [step.id, expiresAt],
    );
    await pool.query(
      `update funding_reconciliation_jobs
          set due_at = $2::timestamptz,
              status = 'scheduled',
              priority = 10000,
              lease_owner = null,
              lease_token = null,
              lease_until = null
        where operation_id = $1::uuid`,
      [operationId, expiresAt],
    );
    const polls: string[] = [];
    const batch = await runFundingReconciliationBatch(pool, {
      workerId: opaque("failed-receipt-expiry-watch-worker"),
      limit: 1,
      now: expiresAt,
      receiptPoll: async () => {
        polls.push("receipt");
        return { receiptsPolled: 1 };
      },
      postconditionPoll: async () => {
        polls.push("postcondition");
        return { postconditionsPolled: 0 };
      },
      destinationPoll: async () => {
        polls.push("destination");
        return { destinationsPolled: 0, destinationSatisfied: false };
      },
      providerPoll: async () => {
        polls.push("provider");
        return { requestsPolled: 0 };
      },
    });
    assert.deepEqual(
      {
        claimed: batch.claimed,
        completed: batch.completed,
        requeued: batch.requeued,
        polls: new Set(polls),
      },
      {
        claimed: 1,
        completed: 0,
        requeued: 1,
        polls: new Set(["receipt", "postcondition", "destination"]),
      },
    );
    const expired = await pool.query<{
      job_status: string;
      reservation_state: string;
      status: string;
    }>(
      `select operation.status,
              job.status as job_status,
              reservation.state as reservation_state
         from funding_operations operation
         join funding_reconciliation_jobs job on job.operation_id = operation.id
         join balance_reservations reservation
           on reservation.operation_id = operation.id
        where operation.id = $1::uuid`,
      [operationId],
    );
    // A finalized failed transaction followed by quote expiry is a failure,
    // not a cancellation. Release funds while retaining the reorg watch.
    assert.deepEqual(expired.rows[0], {
      status: "failed",
      job_status: "scheduled",
      reservation_state: "released",
    });
  } finally {
    await cleanupCommittedOperation(operationId, quote.id, userId);
  }
}

async function testUnresolvedExternalHandoffReorgBecomesManualReview(): Promise<void> {
  const userId = await insertUser(pool);
  const basePlan = buildPlan();
  const baseStep = basePlan.steps[0];
  assert.ok(baseStep);
  const plan: FundingCommitPlan = {
    ...basePlan,
    steps: [
      {
        ...baseStep,
        stepKind: "external_handoff",
        executorId: "polymarket_deposit_wallet_relayer_v1",
      },
    ],
  };
  const consentToken = opaque("external-handoff-reorg-consent");
  const quote = await createFundingQuote(
    pool,
    quoteInput(userId, plan, consentToken),
  );
  let operationId: string | null = null;
  try {
    const committed = await commitFundingOperation(
      pool,
      commitInput(userId, quote.id, consentToken, plan),
    );
    operationId = committed.operation.id;
    const client = await pool.connect();
    const reorgedAt = new Date();
    try {
      await client.query("begin");
      const step = await client.query<{
        action_fingerprint: string;
        executor_id: string;
        id: string;
      }>(
        `select id, action_fingerprint, executor_id
           from funding_operation_steps
          where operation_id = $1::uuid and ordinal = 0`,
        [operationId],
      );
      const stepRow = step.rows[0];
      assert.ok(stepRow);
      const attempt = await startFundingStepAttemptInTransaction(client, {
        operationId,
        stepId: stepRow.id,
        canonicalActionFingerprint: stepRow.action_fingerprint,
        executorId: stepRow.executor_id,
        now: new Date(reorgedAt.getTime() - 2_000),
      });
      await finishFundingStepAttemptForUserInTransaction(client, {
        userId,
        operationId,
        stepId: stepRow.id,
        attemptId: attempt.id,
        outcome: "submitted",
        broadcastMayHaveOccurred: true,
        referenceKind: "external_handoff",
        receiptRefCiphertext: "ciphertext:external-handoff-reorg",
        receiptRefLookupHmac: hash("9"),
        lookupKeyVersion: 1,
        actualCosts: {},
        now: new Date(reorgedAt.getTime() - 1_000),
      });
      const finalized = {
        status: "finalized" as const,
        actionMatch: true,
        ledgerHeight: "12345",
        blockHash: `0x${"61".repeat(32)}`,
        canonical: true,
        failureCode: null,
        evidence: {
          handoffEventIndex: "0",
          transactionHash: `0x${"62".repeat(32)}`,
        },
      };
      await applyFundingStepReceiptEvidenceInTransaction(client, {
        operationId,
        stepId: stepRow.id,
        attemptId: attempt.id,
        networkId: "evm:137",
        receipt: finalized,
        now: new Date(reorgedAt.getTime() - 500),
      });
      await applyFundingStepReceiptEvidenceInTransaction(client, {
        operationId,
        stepId: stepRow.id,
        attemptId: attempt.id,
        networkId: "evm:137",
        receipt: {
          ...finalized,
          status: "reorged",
          canonical: false,
          failureCode: "receipt_block_not_canonical",
        },
        now: reorgedAt,
      });
      await client.query(
        `update funding_operations
            set status = 'recovery_required',
                progress_stage = 'source_action',
                recovery_mode = 'automatic_evidence',
                error_code = 'receipt_block_not_canonical',
                version = version + 1,
                updated_at = $2::timestamptz
          where id = $1::uuid`,
        [operationId, reorgedAt],
      );
      await client.query(
        `update funding_reconciliation_jobs
            set status = 'scheduled',
                due_at = $2::timestamptz,
                priority = 10000,
                lease_owner = null,
                lease_token = null,
                lease_until = null
          where operation_id = $1::uuid`,
        [operationId, new Date(reorgedAt.getTime() + 15 * 60_000)],
      );
      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }

    const incidentAt = new Date(reorgedAt.getTime() + 15 * 60_000);
    const result = await runFundingReconciliationBatch(pool, {
      workerId: opaque("external-handoff-reorg-worker"),
      limit: 1,
      now: incidentAt,
      receiptPoll: async () => ({ receiptsPolled: 1 }),
      destinationPoll: async () => ({
        destinationsPolled: 1,
        destinationSatisfied: false,
      }),
    });
    assert.deepEqual(
      {
        claimed: result.claimed,
        deadLettered: result.deadLettered,
        requeued: result.requeued,
      },
      { claimed: 1, deadLettered: 1, requeued: 0 },
    );
    const state = await pool.query<{
      error_code: string | null;
      job_error_code: string | null;
      job_status: string;
      recovery_mode: string | null;
      status: string;
    }>(
      `select operation.status,
              operation.recovery_mode,
              operation.error_code,
              job.status as job_status,
              job.last_error_code as job_error_code
         from funding_operations operation
         join funding_reconciliation_jobs job
           on job.operation_id = operation.id
        where operation.id = $1::uuid`,
      [operationId],
    );
    assert.deepEqual(state.rows[0], {
      status: "recovery_required",
      recovery_mode: "manual_review",
      error_code: FUNDING_RECEIPT_REORG_UNRESOLVED_ERROR_CODE,
      job_status: "dead_letter",
      job_error_code: FUNDING_RECEIPT_REORG_UNRESOLVED_ERROR_CODE,
    });
  } finally {
    await cleanupCommittedOperation(operationId, quote.id, userId);
  }
}

async function testReconciliationBatchClaimsOnlyRunnableWave(): Promise<void> {
  const fixtures: Array<{
    operationId: string;
    quoteId: string;
    userId: string;
  }> = [];
  const now = new Date();
  try {
    for (let index = 0; index < 3; index += 1) {
      const userId = await insertUser(pool);
      const plan = buildPlan();
      const consentToken = opaque(`wave-consent-${index}`);
      const quote = await createFundingQuote(
        pool,
        quoteInput(userId, plan, consentToken),
      );
      const committed = await commitFundingOperation(
        pool,
        commitInput(userId, quote.id, consentToken, plan),
      );
      fixtures.push({
        operationId: committed.operation.id,
        quoteId: quote.id,
        userId,
      });
      const stepResult = await pool.query<{
        action_fingerprint: string;
        executor_id: string;
        id: string;
      }>(
        `select id, action_fingerprint, executor_id
           from funding_operation_steps
          where operation_id = $1::uuid and ordinal = 0`,
        [committed.operation.id],
      );
      const step = stepResult.rows[0];
      assert.ok(step);
      const attempt = await startFundingStepAttemptInTransaction(pool, {
        operationId: committed.operation.id,
        stepId: step.id,
        canonicalActionFingerprint: step.action_fingerprint,
        executorId: step.executor_id,
        now,
      });
      await finishFundingStepAttemptInTransaction(pool, {
        attemptId: attempt.id,
        outcome: "ambiguous",
        broadcastMayHaveOccurred: true,
        referenceKind: "transaction",
        receiptRefCiphertext: `ciphertext:wave-${index}`,
        receiptRefLookupHmac: hash(`${index + 3}`),
        lookupKeyVersion: 1,
        actualCosts: {},
        now,
      });
      await pool.query(
        `update funding_operation_steps
            set state = 'submitted', updated_at = $2::timestamptz
          where operation_id = $1::uuid`,
        [committed.operation.id, now],
      );
      await pool.query(
        `update funding_reconciliation_jobs
            set status = 'scheduled',
                due_at = $2::timestamptz,
                priority = 9000,
                lease_owner = null,
                lease_token = null,
                lease_until = null
          where operation_id = $1::uuid`,
        [committed.operation.id, now],
      );
    }

    let releaseFirstWave: (() => void) | null = null;
    const firstWaveReady = new Promise<void>((resolve) => {
      releaseFirstWave = resolve;
    });
    let started = 0;
    let active = 0;
    let peak = 0;
    const result = await runFundingReconciliationBatch(pool, {
      workerId: opaque("wave-worker"),
      concurrency: 2,
      limit: 3,
      now,
      pollDelayMs: 0,
      destinationPoll: async () => {
        started += 1;
        active += 1;
        peak = Math.max(peak, active);
        if (started === 2) releaseFirstWave?.();
        if (started <= 2) await firstWaveReady;
        active -= 1;
        return { destinationsPolled: 1, destinationSatisfied: false };
      },
    });
    assert.equal(peak, 2, "only one bounded claim wave may run concurrently");
    assert.equal(result.claimed, 3);
    assert.equal(new Set(result.operationIds).size, 3);
    assert.deepEqual(
      new Set(result.operationIds),
      new Set(fixtures.map((fixture) => fixture.operationId)),
      "a job requeued by an earlier wave must not be reclaimed in the same batch",
    );
  } finally {
    for (const fixture of fixtures.reverse()) {
      await cleanupCommittedOperation(
        fixture.operationId,
        fixture.quoteId,
        fixture.userId,
      );
    }
  }
}

async function testOlderFailedAttemptCannotRearmNewerBroadcast(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const userId = await insertUser(client);
    const plan = buildPlan();
    const consentToken = opaque("old-attempt-receipt-consent");
    const quote = await createFundingQuoteInTransaction(
      client,
      quoteInput(userId, plan, consentToken),
    );
    const committed = await commitFundingOperationInTransaction(
      client,
      commitInput(userId, quote.id, consentToken, plan),
    );
    const operationId = committed.operation.id;
    const stepResult = await client.query<{ id: string }>(
      `select id
         from funding_operation_steps
        where operation_id = $1
          and ordinal = 0`,
      [operationId],
    );
    const stepId = stepResult.rows[0]?.id;
    assert.ok(stepId);

    const firstAttempt = await startFundingStepAttemptInTransaction(client, {
      operationId,
      stepId,
      canonicalActionFingerprint: hash("b"),
      executorId: "synthetic-executor",
    });
    await finishFundingStepAttemptInTransaction(client, {
      attemptId: firstAttempt.id,
      outcome: "submitted",
      broadcastMayHaveOccurred: true,
      referenceKind: "transaction",
      receiptRefCiphertext: "ciphertext:first-broadcast",
      receiptRefLookupHmac: hash("7"),
      lookupKeyVersion: 1,
      actualCosts: {},
    });
    await client.query(
      `update funding_operation_steps
          set state = 'submitted'
        where id = $1`,
      [stepId],
    );
    const finalizedFailure = {
      status: "failed" as const,
      actionMatch: true,
      ledgerHeight: "100",
      blockHash: `0x${"12".repeat(32)}`,
      canonical: true,
      failureCode: "transaction_reverted",
      evidence: { confirmations: 12, failureFinalized: true },
    };
    await applyFundingStepReceiptEvidenceInTransaction(client, {
      operationId,
      stepId,
      attemptId: firstAttempt.id,
      networkId: ASSET.networkId,
      receipt: finalizedFailure,
    });
    const retryableStep = await client.query<{ state: string }>(
      `select state from funding_operation_steps where id = $1`,
      [stepId],
    );
    assert.equal(retryableStep.rows[0]?.state, "action_required");

    const secondAttempt = await startFundingStepAttemptInTransaction(client, {
      operationId,
      stepId,
      canonicalActionFingerprint: hash("b"),
      executorId: "synthetic-executor",
    });
    await finishFundingStepAttemptInTransaction(client, {
      attemptId: secondAttempt.id,
      outcome: "submitted",
      broadcastMayHaveOccurred: true,
      referenceKind: "transaction",
      receiptRefCiphertext: "ciphertext:second-broadcast",
      receiptRefLookupHmac: hash("8"),
      lookupKeyVersion: 1,
      actualCosts: {},
    });
    await client.query(
      `update funding_operation_steps
          set state = 'submitted'
        where id = $1
          and state = 'action_required'`,
      [stepId],
    );

    await applyFundingStepReceiptEvidenceInTransaction(client, {
      operationId,
      stepId,
      attemptId: firstAttempt.id,
      networkId: ASSET.networkId,
      receipt: finalizedFailure,
    });
    const afterStaleFailure = await client.query<{ state: string }>(
      `select state from funding_operation_steps where id = $1`,
      [stepId],
    );
    assert.equal(
      afterStaleFailure.rows[0]?.state,
      "submitted",
      "a canonical failure from attempt N must not authorize attempt N+2 after attempt N+1 already broadcast",
    );

    await applyFundingStepReceiptEvidenceInTransaction(client, {
      operationId,
      stepId,
      attemptId: firstAttempt.id,
      networkId: ASSET.networkId,
      receipt: {
        status: "reorged",
        actionMatch: true,
        ledgerHeight: "100",
        blockHash: `0x${"12".repeat(32)}`,
        canonical: false,
        failureCode: "canonical_block_hash_mismatch",
        evidence: { confirmations: 12, failureFinalized: true },
      },
    });
    const afterFailureReorg = await client.query<{ state: string }>(
      `select state from funding_operation_steps where id = $1`,
      [stepId],
    );
    assert.equal(
      afterFailureReorg.rows[0]?.state,
      "recovery_required",
      "a reorg of an older failure is operation-wide uncertainty and must stop a newer broadcast",
    );
    await client.query("rollback");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

async function testOwnedRouteCompetitionQueryParses(): Promise<void> {
  const observer = new OwnedRouteDestinationObserver();
  assert.deepEqual(await observer.pollOperation(pool, crypto.randomUUID()), {
    destinationsPolled: 0,
    destinationSatisfied: false,
  });
}

async function testPartialRelayReceiptSettlement(
  omittedAttempt:
    | "none"
    | "server_closed_solana"
    | "server_closed_embedded"
    | "client_cancelled" = "none",
): Promise<void> {
  const userId = await insertUser(pool);
  const base = buildPlan({ purpose: "trade_shortfall", venueId: "limitless" });
  const baseSegment = base.segments[0];
  const baseStep = base.steps[0];
  const baseReservation = base.reservations[0];
  assert.ok(baseSegment && baseStep && baseReservation);
  const destinationAddress = "0x00000000000000000000000000000000000000d2";
  const target = {
    ...base.operation.destinationTargetSnapshot,
    location: {
      asset: ASSET,
      details: { address: destinationAddress },
    },
  };
  const plan: FundingCommitPlan = {
    ...base,
    operation: {
      ...base.operation,
      planKind: "composite_route",
      destinationTargetSnapshot: target,
      requestedSourceAmount: money("2000000"),
      requestedDestinationAmount: money("1960000"),
    },
    segments: [0, 1].map(() => ({
      ...baseSegment,
      providerId: "relay",
      destinationTargetSnapshot: target,
    })),
    steps: [0, 1].map((ordinal) => ({
      ...baseStep,
      ordinal,
      segmentOrdinal: ordinal,
      actionFingerprint: hash(ordinal === 0 ? "b" : "c"),
      ...(ordinal === 1 && omittedAttempt !== "none"
        ? {
            executorId: "wallet_profile_svm_v1",
            normalizedAction: { kind: "svm_transaction" },
          }
        : {}),
    })),
    reservations: [0, 1].map((ordinal) => ({
      ...baseReservation,
      segmentOrdinal: ordinal,
      locationId: opaque("partial-source"),
      componentId: opaque("partial-component"),
    })),
  };
  const consent = opaque("partial-consent");
  const quote = await createFundingQuote(
    pool,
    quoteInput(userId, plan, consent),
  );
  let operationId: string | null = null;
  try {
    operationId = (
      await commitFundingOperation(
        pool,
        commitInput(userId, quote.id, consent, plan),
      )
    ).operation.id;
    const { rows: steps } = await pool.query<{
      id: string;
      segment_id: string;
    }>(
      "select id, segment_id from funding_operation_steps where operation_id=$1 order by ordinal",
      [operationId],
    );
    const first = steps[0];
    assert.ok(first);
    const started = await startFundingStepAttemptInTransaction(pool, {
      operationId,
      stepId: first.id,
      canonicalActionFingerprint: hash("b"),
      executorId: "synthetic-executor",
    });
    await finishFundingStepAttemptInTransaction(pool, {
      attemptId: started.id,
      outcome: "succeeded",
      broadcastMayHaveOccurred: false,
      referenceKind: null,
      receiptRefCiphertext: null,
      receiptRefLookupHmac: null,
      lookupKeyVersion: null,
      actualCosts: {},
    });
    const txHash = `0x${"91".repeat(32)}`;
    const fingerprint = () => hash("e");
    await pool.query(
      `update funding_operation_segments set raw_status='success',
      support_metadata = support_metadata || $2::jsonb where id=$1`,
      [
        first.segment_id,
        {
          relayStatusCategory: "provider_success",
          destinationTransactionReferenceCount: 1,
          relayTransactionReferenceFingerprints: [fingerprint()],
        },
      ],
    );
    const now = new Date(Date.now() + 120_000);
    if (omittedAttempt !== "none") {
      const second = steps[1];
      assert.ok(second);
      const cancelled = await startFundingStepAttemptInTransaction(pool, {
        operationId,
        stepId: second.id,
        canonicalActionFingerprint: hash("c"),
        executorId: "wallet_profile_svm_v1",
        solanaSigningContext: {
          blockhash: "11111111111111111111111111111111",
          lastValidBlockHeight: 100,
        },
        ...(omittedAttempt === "server_closed_solana"
          ? {
              solanaPreparation: {
                version: 1 as const,
                expiresAt: new Date(now.getTime() - 1).toISOString(),
              },
            }
          : {}),
        ...(omittedAttempt === "server_closed_embedded"
          ? {
              embeddedSubmission: {
                version: 1 as const,
                phase: "prepared" as const,
                expiresAt: new Date(now.getTime() - 1).toISOString(),
                signer: "11111111111111111111111111111111",
                payer: "privy_sponsor" as const,
              },
            }
          : {}),
      });
      if (
        omittedAttempt === "server_closed_solana" ||
        omittedAttempt === "server_closed_embedded"
      ) {
        await tx(pool, async (client) => {
          assert.ok(operationId);
          await client.query(
            "select id from funding_operations where id=$1 for update",
            [operationId],
          );
          assert.equal(
            await (
              omittedAttempt === "server_closed_solana"
                ? closeExpiredSolanaPreparationsInTransaction
                : closeExpiredEmbeddedFundingPreparationsInTransaction
            )(client, operationId, now),
            true,
          );
        });
      } else {
        await finishFundingStepAttemptInTransaction(pool, {
          attemptId: cancelled.id,
          outcome: "cancelled",
          broadcastMayHaveOccurred: false,
          referenceKind: null,
          receiptRefCiphertext: null,
          receiptRefLookupHmac: null,
          lookupKeyVersion: null,
          actualCosts: { reasonCode: "client_execution_failed" },
        });
      }
    }
    await ingestFundingObservationInTransaction(pool, {
      discoverySource: "chain_rpc",
      observation: {
        operationId,
        segmentId: first.segment_id,
        kind: "source_debit",
        networkId: ASSET.networkId,
        assetId: ASSET.assetId,
        assetDecimals: ASSET.decimals,
        txHash: opaque("partial-source"),
        eventIndex: "0",
        fromAddress: "0xsource",
        toAddress: "0xrouter",
        rawAmount: "1000000",
        observedAt: now,
        ledgerHeight: "100",
        blockHash: hash("d"),
        finalityStatus: "finalized",
        finalizedAt: now,
      },
    });
    for (let replay = 0; replay < 2; replay++) {
      await reconcileRelayDestinationReceipts(
        pool,
        {
          operationId,
          segmentId: first.segment_id,
          transactionHashes: [txHash],
          now,
          referenceCodec: { fingerprint },
        },
        async () => [
          {
            networkId: ASSET.networkId,
            asset: ASSET,
            destinationAddress,
            sourceAddress: "0xrouter",
            transactionHash: txHash,
            eventIndex: "3",
            rawAmount: "990000",
            ledgerHeight: "101",
            blockHash: hash("f"),
            observedAt: now,
          },
        ],
      );
    }
    const result = await reduceFundingOperation(pool, { operationId, now });
    assert.equal(
      result.finalState.status,
      omittedAttempt === "client_cancelled" ? "recovery_required" : "failed",
      "partial settled funding stops the Buy instead of waiting for an unsigned expired leg",
    );
    if (omittedAttempt === "server_closed_embedded") {
      const { rows } = await pool.query<{
        error_code: string;
        credited: string;
      }>(
        "select error_code,actual_destination_amount->>'raw' as credited from funding_operations where id=$1",
        [operationId],
      );
      assert.deepEqual(rows[0], {
        error_code: "funding_partial_settled",
        credited: "990000",
      });
    }
    const reservations = await pool.query<{ state: string }>(
      "select state from balance_reservations where operation_id=$1",
      [operationId],
    );
    assert.ok(reservations.rows.every((row) => row.state === "released"));
    const consumerAttempts = await pool.query<{ total: string }>(
      "select count(*)::text as total from funding_trade_attempts where operation_id=$1",
      [operationId],
    );
    assert.equal(
      consumerAttempts.rows[0]?.total,
      "0",
      "cash settlement cannot revive a historical Buy",
    );
    const credits = await pool.query<{ total: string }>(
      "select count(*)::text as total from funding_observations where operation_id=$1 and kind='destination_credit'",
      [operationId],
    );
    assert.equal(
      credits.rows[0]?.total,
      "1",
      "provider replay cannot allocate a transfer twice",
    );
  } finally {
    await cleanupCommittedOperation(operationId, quote.id, userId);
  }
}

async function testAutomaticRecoveryAcceptsLateDestinationEvidence(): Promise<void> {
  const userId = await insertUser(pool);
  const destinationLocationId = opaque("recovery-destination");
  const destinationComponentId = opaque("recovery-component");
  const destinationTargetSnapshot = {
    kind: "owned_location",
    componentId: destinationComponentId,
    locationId: destinationLocationId,
    preparation: "none",
    networkId: ASSET.networkId,
    assetId: ASSET.assetId,
    location: {
      kind: "venue_account",
      locationId: destinationLocationId,
      accountId: userId,
      asset: ASSET,
      details: {
        address: "0x00000000000000000000000000000000000000d2",
        venueId: "limitless",
      },
    },
  } as const;
  const basePlan = buildPlan({
    purpose: "trade_shortfall",
    venueId: "limitless",
  });
  const plan: FundingCommitPlan = {
    ...basePlan,
    operation: {
      ...basePlan.operation,
      destinationTargetSnapshot,
      requestedSourceAmount: money("5090982"),
      requestedDestinationAmount: money("5006577"),
      venueBindingSnapshot: {
        venueBindingOptionId: opaque("recovery-binding"),
      },
      supportMetadata: {
        // Relay route IDs are shared by client-signed and delegated plans.
        // This fixture deliberately keeps the synthetic client executor so
        // late destination evidence must recover without delegated gating.
        routeId: "polygon-pusd-to-base-usdc",
        destinationObservation: {
          observerId: "relay_owned_destination_observation_v1",
          locationId: destinationLocationId,
          asset: ASSET,
          baselineRaw: "4993423",
          baselineRevision: opaque("recovery-baseline"),
          baselineAsOf: "2026-07-31T02:23:04.647Z",
        },
      },
    },
    segments: basePlan.segments.map((segment) => ({
      ...segment,
      providerId: "relay",
      destinationTargetSnapshot,
      quotedInput: money("5090982"),
      quotedExpectedOutput: money("5057149"),
      quotedMinOutput: money("5006577"),
    })),
    reservations: basePlan.reservations.map((reservation) => ({
      ...reservation,
      rawAmount: "5090982",
    })),
  };
  const consentToken = opaque("recovery-consent");
  const quote = await createFundingQuote(
    pool,
    quoteInput(userId, plan, consentToken),
  );
  let operationId: string | null = null;
  try {
    const committed = await commitFundingOperation(
      pool,
      commitInput(userId, quote.id, consentToken, plan),
    );
    operationId = committed.operation.id;
    const operation = await writeFundingOperationSupportFactsInTransaction(
      pool,
      {
        operationId,
        expectedVersion: committed.operation.version,
        supportMetadataPatch: {
          lifecycleManualRecovery: {
            code: "manual_fixture",
            requestedAt: new Date().toISOString(),
          },
        },
        now: new Date(),
      },
    );
    const stepResult = await pool.query<{
      action_fingerprint: string;
      executor_id: string;
      id: string;
    }>(
      `select id, action_fingerprint, executor_id
         from funding_operation_steps
        where operation_id = $1 and ordinal = 0`,
      [operationId],
    );
    const step = stepResult.rows[0];
    assert.ok(step);
    const reportedAttempt = await startFundingStepAttemptInTransaction(pool, {
      operationId,
      stepId: step.id,
      canonicalActionFingerprint: step.action_fingerprint,
      executorId: step.executor_id,
    });
    await finishFundingStepAttemptInTransaction(pool, {
      attemptId: reportedAttempt.id,
      outcome: "succeeded",
      broadcastMayHaveOccurred: false,
      referenceKind: null,
      receiptRefCiphertext: null,
      receiptRefLookupHmac: null,
      lookupKeyVersion: null,
      actualCosts: {},
    });
    const observedAt = new Date();
    let balanceReads = 0;
    const observer = new OwnedRouteDestinationObserver({
      observe: async () => {
        balanceReads += 1;
        return {
          observedRaw: "10050674",
          revision: "recovery-observation",
          observedAt: observedAt.toISOString(),
        };
      },
    });
    assert.deepEqual(await observer.pollOperation(pool, operationId), {
      destinationsPolled: 0,
      destinationSatisfied: false,
    });
    assert.equal(balanceReads, 0);

    const manualRecoveryClient = await pool.connect();
    try {
      await manualRecoveryClient.query("begin");
      const segment = await manualRecoveryClient.query<{ id: string }>(
        `
          select id
          from funding_operation_segments
          where operation_id = $1 and ordinal = 0
        `,
        [operationId],
      );
      const segmentId = segment.rows[0]?.id;
      assert.ok(segmentId);
      await manualRecoveryClient.query(
        "savepoint canonical_route_classification",
      );
      const canonicalEvent = {
        networkId: ASSET.networkId,
        asset: ASSET,
        destinationAddress: "0x00000000000000000000000000000000000000d2",
        sourceAddress: "0x00000000000000000000000000000000000000e2",
        rawAmount: "5057251",
        transactionHash: `0x${"91".repeat(32)}`,
        eventIndex: "3",
        ledgerHeight: "200",
        blockHash: `0x${"92".repeat(32)}`,
        observedAt: new Date(),
      };
      const fingerprint = (value: string) =>
        crypto.createHash("sha256").update(value).digest("hex");
      const classify = async (event = canonicalEvent, accountId = userId) =>
        (
          await classifyOwnedRouteCanonicalDestinationEvents(
            manualRecoveryClient,
            {
              userId: accountId,
              events: [event],
              referenceCodec: { fingerprint },
            },
          )
        )
          .values()
          .next().value;
      assert.deepEqual(
        await classify(),
        { kind: "external" },
        "an unsubmitted route cannot hold an unrelated deposit",
      );
      await manualRecoveryClient.query(
        `update funding_operation_segments
         set support_metadata = support_metadata || '{"originTransactionReferenceCount":1}'::jsonb
         where id = $1`,
        [segmentId],
      );
      assert.deepEqual(
        await classify(),
        {
          kind: "recovery_required",
          reason: "owned_route_destination_correlation_pending",
        },
        "a live route waits for provider correlation before receive allocation",
      );
      assert.deepEqual(
        await classify(canonicalEvent, crypto.randomUUID()),
        { kind: "external" },
        "another account cannot own this transfer",
      );
      await manualRecoveryClient.query(
        `update funding_operation_segments
         set raw_status = 'success', support_metadata = support_metadata || $2::jsonb
         where id = $1`,
        [
          segmentId,
          {
            relayStatusCategory: "provider_success",
            destinationTransactionReferenceCount: 1,
            relayTransactionReferenceFingerprints: [
              fingerprint(canonicalEvent.transactionHash),
            ],
          },
        ],
      );
      const exact = await classify();
      assert.equal(exact?.kind, "internal");
      assert.equal(
        (await classify({ ...canonicalEvent, observedAt: new Date(0) }))?.kind,
        "internal",
        "exact chain identity is stronger than scanner wall-clock time",
      );
      assert.equal(
        (await classify({ ...canonicalEvent, rawAmount: "1" }))?.kind,
        "internal",
        "underfilled internal transfers are still not external deposits",
      );
      assert.deepEqual(
        await classify({
          ...canonicalEvent,
          transactionHash: `0x${"93".repeat(32)}`,
        }),
        { kind: "external" },
        "a known different destination transaction does not capture a new deposit",
      );
      assert.ok(exact?.kind === "internal");
      await recordOwnedRouteCanonicalDestinationCredit(manualRecoveryClient, {
        event: canonicalEvent,
        match: exact,
        now: new Date(),
      });
      await recordOwnedRouteCanonicalDestinationCredit(manualRecoveryClient, {
        event: canonicalEvent,
        match: exact,
        now: new Date(),
      });
      const credited = await manualRecoveryClient.query<{ total: string }>(
        `select count(*)::text as total from funding_observations
         where operation_id = $1 and kind = 'destination_credit' and tx_hash = $2`,
        [operationId, canonicalEvent.transactionHash],
      );
      assert.equal(
        credited.rows[0]?.total,
        "1",
        "re-observation credits the physical transfer exactly once",
      );
      await manualRecoveryClient.query(
        "rollback to savepoint canonical_route_classification",
      );
      await ingestFundingObservationInTransaction(manualRecoveryClient, {
        discoverySource: "chain_rpc",
        observation: {
          operationId,
          segmentId,
          kind: "destination_credit",
          networkId: ASSET.networkId,
          assetId: ASSET.assetId,
          assetDecimals: ASSET.decimals,
          txHash: opaque("manual-recovery-destination"),
          eventIndex: "0",
          fromAddress: "0xrouter",
          toAddress: "0x00000000000000000000000000000000000000d2",
          rawAmount: "5057251",
          observedAt,
          ledgerHeight: "200",
          blockHash: opaque("manual-recovery-block"),
          finalityStatus: "finalized",
          finalizedAt: observedAt,
        },
      });
      const manualRecovery = await reduceFundingOperationInTransaction(
        manualRecoveryClient,
        { operationId },
      );
      assert.deepEqual(manualRecovery.finalState, {
        status: "ready",
        stage: "ready_for_consumer",
      });
      const resolvedManual = await fetchFundingOperationForUser(
        manualRecoveryClient,
        { userId, operationId },
      );
      assert.equal(resolvedManual?.recoveryMode, null);
      assert.equal(resolvedManual?.errorCode, null);
      await manualRecoveryClient.query("rollback");
    } catch (error) {
      await manualRecoveryClient.query("rollback");
      throw error;
    } finally {
      manualRecoveryClient.release();
    }

    const recoveryDeadline = new Date(
      Date.now() - DEFAULT_FUNDING_RECONCILIATION_TERMINAL_TIMEOUT_MS - 1,
    );
    await writeFundingOperationSupportFactsInTransaction(pool, {
      operationId,
      expectedVersion: operation.version,
      supportMetadataPatch: {
        lifecycleManualRecovery: null,
        reconciliationActiveSince: recoveryDeadline.toISOString(),
        reconciliationActiveAttemptBaseline: 0,
        reconciliationEvidenceDeadline: recoveryDeadline.toISOString(),
      },
      now: new Date(),
    });

    const withoutEvidenceClient = await pool.connect();
    try {
      await withoutEvidenceClient.query("begin");
      const withoutEvidence = await reduceFundingOperationInTransaction(
        withoutEvidenceClient,
        { operationId },
      );
      assert.deepEqual(withoutEvidence.finalState, {
        status: "recovery_required",
        stage: "source_action",
      });
      const preserved = await fetchFundingOperationForUser(
        withoutEvidenceClient,
        { userId, operationId },
      );
      assert.equal(
        preserved?.errorCode,
        FUNDING_RECONCILIATION_TIMEOUT_ERROR_CODE,
      );
      assert.equal(preserved?.recoveryMode, "automatic_evidence");
      await withoutEvidenceClient.query("rollback");
    } catch (error) {
      await withoutEvidenceClient.query("rollback");
      throw error;
    } finally {
      withoutEvidenceClient.release();
    }

    assert.deepEqual(await observer.pollOperation(pool, operationId), {
      destinationsPolled: 1,
      destinationSatisfied: true,
    });
    assert.equal(balanceReads, 1);
    const reductionClient = await pool.connect();
    try {
      await reductionClient.query("begin");
      await reduceFundingOperationInTransaction(reductionClient, {
        operationId,
      });
      await reductionClient.query("commit");
    } catch (error) {
      await reductionClient.query("rollback");
      throw error;
    } finally {
      reductionClient.release();
    }

    const recovered = await fetchFundingOperationForUser(pool, {
      userId,
      operationId,
    });
    assert.equal(recovered?.status, "ready");
    assert.equal(recovered?.progressStage, "ready_for_consumer");
    assert.equal(recovered?.recoveryMode, null);
    assert.equal(recovered?.errorCode, null);
    const recoveredFacts = await pool.query<{
      destination_credit_count: string;
      segment_status: string;
      settled_reservation_count: string;
    }>(
      `
        select
          (
            select count(*)::text
            from funding_observations observation
            where observation.operation_id = operation.id
              and observation.kind = 'destination_credit'
          ) as destination_credit_count,
          (
            select segment.status
            from funding_operation_segments segment
            where segment.operation_id = operation.id
              and segment.ordinal = 0
          ) as segment_status,
          (
            select count(*)::text
            from balance_reservations reservation
            where reservation.operation_id = operation.id
              and reservation.mode = 'settled_for_consumer'
          ) as settled_reservation_count
        from funding_operations operation
        where operation.id = $1
      `,
      [operationId],
    );
    assert.deepEqual(recoveredFacts.rows[0], {
      destination_credit_count: "1",
      segment_status: "succeeded",
      settled_reservation_count: "1",
    });

    assert.deepEqual(await observer.pollOperation(pool, operationId), {
      destinationsPolled: 0,
      destinationSatisfied: false,
    });
    const replayClient = await pool.connect();
    try {
      await replayClient.query("begin");
      await reduceFundingOperationInTransaction(replayClient, { operationId });
      await replayClient.query("commit");
    } catch (error) {
      await replayClient.query("rollback");
      throw error;
    } finally {
      replayClient.release();
    }
    const replayFacts = await pool.query<{
      destination_credit_count: string;
      settled_reservation_count: string;
    }>(
      `
        select
          (
            select count(*)::text
            from funding_observations observation
            where observation.operation_id = operation.id
              and observation.kind = 'destination_credit'
          ) as destination_credit_count,
          (
            select count(*)::text
            from balance_reservations reservation
            where reservation.operation_id = operation.id
              and reservation.mode = 'settled_for_consumer'
          ) as settled_reservation_count
        from funding_operations operation
        where operation.id = $1
      `,
      [operationId],
    );
    assert.deepEqual(replayFacts.rows[0], {
      destination_credit_count: "1",
      settled_reservation_count: "1",
    });
  } finally {
    await cleanupCommittedOperation(operationId, quote.id, userId);
  }
}

async function testHistoricalReadyAndUnexposedRecoveryRoutesDoNotBlockDestinationObservation(): Promise<void> {
  const client = await pool.connect();
  await client.query("begin");
  try {
    const userId = await insertUser(client);
    const destinationLocationId = opaque("shared-destination");
    const destinationTargetSnapshot = {
      kind: "owned_location",
      location: {
        kind: "venue_account",
        locationId: destinationLocationId,
        accountId: userId,
        asset: ASSET,
        details: {
          address: "0x00000000000000000000000000000000000000d1",
          venueId: "polymarket",
        },
      },
    } as const;
    const basePlan = buildPlan({
      includeReservation: false,
      venueId: "polymarket",
    });
    const relayPlan: FundingCommitPlan = {
      ...basePlan,
      operation: {
        ...basePlan.operation,
        destinationTargetSnapshot,
        requestedDestinationAmount: money("980000"),
        venueBindingSnapshot: {
          venueBindingOptionId: opaque("binding"),
        },
        supportMetadata: {
          destinationObservation: {
            observerId: "relay_owned_destination_observation_v1",
            locationId: destinationLocationId,
            asset: ASSET,
            baselineRaw: "1000000",
            baselineRevision: opaque("baseline"),
            baselineAsOf: "2026-07-29T22:35:48.275Z",
          },
        },
      },
      segments: basePlan.segments.map((segment) => ({
        ...segment,
        providerId: "relay",
      })),
    };
    const commit = async (label: string) => {
      const consentToken = opaque(`consent-${label}`);
      const quote = await createFundingQuoteInTransaction(
        client,
        quoteInput(userId, relayPlan, consentToken),
      );
      return commitFundingOperationInTransaction(
        client,
        commitInput(
          userId,
          quote.id,
          consentToken,
          relayPlan,
          opaque(`idempotency-${label}`),
        ),
      );
    };
    const competingCommit = await commit("competing");
    const settledReadyCommit = await commit("settled-ready");
    const currentCommit = await commit("current");

    const currentStep = await client.query<{
      action_fingerprint: string;
      executor_id: string;
      id: string;
    }>(
      `select id, action_fingerprint, executor_id
         from funding_operation_steps
        where operation_id = $1 and ordinal = 0`,
      [currentCommit.operation.id],
    );
    const currentAction = currentStep.rows[0];
    assert.ok(currentAction);
    const currentAttempt = await startFundingStepAttemptInTransaction(client, {
      operationId: currentCommit.operation.id,
      stepId: currentAction.id,
      canonicalActionFingerprint: currentAction.action_fingerprint,
      executorId: currentAction.executor_id,
    });
    await finishFundingStepAttemptInTransaction(client, {
      attemptId: currentAttempt.id,
      outcome: "succeeded",
      broadcastMayHaveOccurred: false,
      referenceKind: "transaction",
      receiptRefCiphertext: "ciphertext:current-route",
      receiptRefLookupHmac: hash("c"),
      lookupKeyVersion: 1,
      actualCosts: {},
    });
    await client.query(
      `
        update funding_operation_segments
        set raw_status = 'success',
            support_metadata = support_metadata || jsonb_build_object(
              'relayStatusCategory', 'provider_success',
              'originTransactionReferenceCount', 1,
              'destinationTransactionReferenceCount', 1
            )
        where operation_id = $1
      `,
      [currentCommit.operation.id],
    );

    const settledStep = await client.query<{
      id: string;
      segment_id: string;
    }>(
      `
        select id, segment_id
        from funding_operation_steps
        where operation_id = $1 and ordinal = 0
      `,
      [settledReadyCommit.operation.id],
    );
    const settledStepId = settledStep.rows[0]?.id;
    const settledSegmentId = settledStep.rows[0]?.segment_id;
    assert.ok(settledStepId);
    assert.ok(settledSegmentId);
    const settledAttempt = await startFundingStepAttemptInTransaction(client, {
      operationId: settledReadyCommit.operation.id,
      stepId: settledStepId,
      canonicalActionFingerprint: hash("b"),
      executorId: "synthetic-executor",
    });
    await finishFundingStepAttemptInTransaction(client, {
      attemptId: settledAttempt.id,
      outcome: "succeeded",
      broadcastMayHaveOccurred: false,
      referenceKind: "transaction",
      receiptRefCiphertext: "ciphertext:settled-ready",
      receiptRefLookupHmac: hash("7"),
      lookupKeyVersion: 1,
      actualCosts: {},
    });
    const settledObservedAt = new Date("2026-07-29T22:35:00.000Z");
    await ingestFundingObservationInTransaction(client, {
      discoverySource: "chain_rpc",
      observation: {
        operationId: settledReadyCommit.operation.id,
        segmentId: settledSegmentId,
        kind: "destination_credit",
        networkId: ASSET.networkId,
        assetId: ASSET.assetId,
        assetDecimals: ASSET.decimals,
        txHash: opaque("settled-ready-destination"),
        eventIndex: "0",
        fromAddress: "0xrouter",
        toAddress: "0x00000000000000000000000000000000000000d1",
        rawAmount: "980000",
        observedAt: settledObservedAt,
        ledgerHeight: "300",
        blockHash: opaque("settled-ready-block"),
        finalityStatus: "finalized",
        finalizedAt: settledObservedAt,
      },
    });
    const observer = new OwnedRouteDestinationObserver({
      observe: async () => ({
        observedRaw: "1990000",
        revision: opaque("observation"),
        observedAt: "2026-07-29T22:36:30.000Z",
      }),
      persist: async () => true,
    });
    assert.deepEqual(
      await observer.pollOperation(
        client as unknown as Parameters<
          OwnedRouteDestinationObserver["pollOperation"]
        >[0],
        currentCommit.operation.id,
      ),
      { destinationsPolled: 1, destinationSatisfied: true },
      "an unbroadcast route and a ready route credited before the immutable baseline must not block a later delivered route",
    );

    const competingStep = await client.query<{
      action_fingerprint: string;
      executor_id: string;
      id: string;
    }>(
      `select id, action_fingerprint, executor_id
         from funding_operation_steps
        where operation_id = $1 and ordinal = 0`,
      [competingCommit.operation.id],
    );
    const competingAction = competingStep.rows[0];
    assert.ok(competingAction);
    const competingAttempt = await startFundingStepAttemptInTransaction(
      client,
      {
        operationId: competingCommit.operation.id,
        stepId: competingAction.id,
        canonicalActionFingerprint: competingAction.action_fingerprint,
        executorId: competingAction.executor_id,
      },
    );
    await finishFundingStepAttemptInTransaction(client, {
      attemptId: competingAttempt.id,
      outcome: "submitted",
      broadcastMayHaveOccurred: true,
      referenceKind: "transaction",
      receiptRefCiphertext: "ciphertext:competing-route",
      receiptRefLookupHmac: hash("d"),
      lookupKeyVersion: 1,
      actualCosts: {},
    });
    const recoveryDeadline = new Date(Date.now() - 1);
    await writeFundingOperationSupportFactsInTransaction(client, {
      operationId: competingCommit.operation.id,
      expectedVersion: competingCommit.operation.version,
      supportMetadataPatch: {
        reconciliationActiveSince: recoveryDeadline.toISOString(),
        reconciliationActiveAttemptBaseline: 0,
        reconciliationEvidenceDeadline: recoveryDeadline.toISOString(),
      },
      now: new Date(),
    });
    await client.query(
      `
        update funding_operation_segments
        set raw_status = 'submitted',
            support_metadata = support_metadata || jsonb_build_object(
              'relayStatusCategory', 'in_progress',
              'originTransactionReferenceCount', 1,
              'destinationTransactionReferenceCount', 0
            )
        where operation_id = $1
      `,
      [competingCommit.operation.id],
    );
    assert.deepEqual(
      await observer.pollOperation(
        client as unknown as Parameters<
          OwnedRouteDestinationObserver["pollOperation"]
        >[0],
        currentCommit.operation.id,
      ),
      { destinationsPolled: 1, destinationSatisfied: true },
    );

    await client.query(
      `
        update funding_operation_segments
        set raw_status = 'success',
            support_metadata = support_metadata || jsonb_build_object(
              'relayStatusCategory', 'provider_success',
              'destinationTransactionReferenceCount', 1
            )
        where operation_id = $1
      `,
      [competingCommit.operation.id],
    );
    assert.deepEqual(
      await observer.pollOperation(
        client as unknown as Parameters<
          OwnedRouteDestinationObserver["pollOperation"]
        >[0],
        currentCommit.operation.id,
      ),
      { destinationsPolled: 0, destinationSatisfied: false },
    );
  } finally {
    await client.query("rollback");
    client.release();
  }
}

async function testActionWaitUsesIdleReconciliationWithoutExternalPolling(): Promise<void> {
  const userId = await insertUser(pool);
  const basePlan = buildPlan();
  const firstStep = basePlan.steps[0];
  assert.ok(firstStep);
  const plan: FundingCommitPlan = {
    ...basePlan,
    steps: [
      firstStep,
      {
        ...firstStep,
        ordinal: 1,
        actionFingerprint: hash("d"),
      },
    ],
  };
  const consentToken = opaque("consent");
  const quote = await createFundingQuote(
    pool,
    quoteInput(userId, plan, consentToken),
  );
  let operationId: string | null = null;
  try {
    const committed = await commitFundingOperation(
      pool,
      commitInput(userId, quote.id, consentToken, plan),
    );
    operationId = committed.operation.id;
    const waitingAt = new Date(
      committed.operation.createdAt.getTime() + 10_000,
    );
    await pool.query(
      `
        update funding_operations
        set progress_stage = 'source_action',
            support_metadata = support_metadata || jsonb_build_object(
              'reconciliationActiveSince',
              '2026-07-29T14:00:00.000Z',
              'reconciliationActiveAttemptBaseline',
              0
            ),
            version = version + 1
        where id = $1
      `,
      [operationId],
    );
    await pool.query(
      `
        update funding_operation_steps
        set state = 'action_required'
        where operation_id = $1
      `,
      [operationId],
    );
    await pool.query(
      `
        update funding_reconciliation_jobs
        set due_at = $2,
            status = 'scheduled',
            priority = 10000,
            attempt_count = 99,
            lease_owner = null,
            lease_token = null,
            lease_until = null
        where operation_id = $1
      `,
      [operationId, waitingAt],
    );

    const externalPolls: string[] = [];
    const waitingResult = await runFundingReconciliationBatch(pool, {
      workerId: opaque("inactive-window-worker"),
      limit: 1,
      maxAttempts: 2,
      pollDelayMs: 2_000,
      idlePollDelayMs: 15_000,
      now: waitingAt,
      receiptPoll: async () => {
        externalPolls.push("receipt");
        return { receiptsPolled: 0 };
      },
      postconditionPoll: async () => {
        externalPolls.push("postcondition");
        return { postconditionsPolled: 0 };
      },
      destinationPoll: async () => {
        externalPolls.push("destination");
        return { destinationsPolled: 0, destinationSatisfied: false };
      },
      providerPoll: async () => {
        externalPolls.push("provider");
        return { requestsPolled: 0 };
      },
    });
    assert.deepEqual(
      {
        claimed: waitingResult.claimed,
        requeued: waitingResult.requeued,
        deadLettered: waitingResult.deadLettered,
        externalPolls,
      },
      { claimed: 1, requeued: 1, deadLettered: 0, externalPolls: [] },
    );
    const idleWait = await pool.query<{
      active_since: string | null;
      attempt_baseline: string | null;
      due_at: Date;
    }>(
      `
        select
          support_metadata ->> 'reconciliationActiveSince' as active_since,
          support_metadata ->> 'reconciliationActiveAttemptBaseline'
            as attempt_baseline,
          job.due_at
        from funding_operations operation
        join funding_reconciliation_jobs job
          on job.operation_id = operation.id
        where operation.id = $1
      `,
      [operationId],
    );
    assert.deepEqual(idleWait.rows[0], {
      active_since: null,
      attempt_baseline: null,
      due_at: new Date(waitingAt.getTime() + 15_000),
    });

    const firstStepResult = await pool.query<{
      action_fingerprint: string;
      executor_id: string;
      id: string;
    }>(
      `
        select id, action_fingerprint, executor_id
        from funding_operation_steps
        where operation_id = $1 and ordinal = 0
      `,
      [operationId],
    );
    const firstStep = firstStepResult.rows[0];
    assert.ok(firstStep);
    const reportedAt = new Date(waitingAt.getTime() + 1_000);
    const reportClient = await pool.connect();
    try {
      await reportClient.query("begin");
      const attempt = await startFundingStepAttemptInTransaction(reportClient, {
        operationId,
        stepId: firstStep.id,
        canonicalActionFingerprint: firstStep.action_fingerprint,
        executorId: firstStep.executor_id,
        now: reportedAt,
      });
      await finishFundingStepAttemptInTransaction(reportClient, {
        attemptId: attempt.id,
        outcome: "submitted",
        broadcastMayHaveOccurred: true,
        referenceKind: "transaction",
        receiptRefCiphertext: "ciphertext:idle-wait-resume",
        receiptRefLookupHmac: hash("f"),
        lookupKeyVersion: 1,
        actualCosts: {},
        now: reportedAt,
      });
      await reportClient.query(
        `
          update funding_operation_steps
          set state = 'submitted',
              updated_at = $3
          where operation_id = $1 and id = $2
        `,
        [operationId, firstStep.id, reportedAt],
      );
      await wakeFundingReconciliationInTransaction(reportClient, {
        operationId,
        dueAt: reportedAt,
      });
      await reportClient.query("commit");
    } catch (error) {
      await reportClient.query("rollback");
      throw error;
    } finally {
      reportClient.release();
    }
    const wokenJob = await pool.query<{ due_at: Date; status: string }>(
      `
        select due_at, status
        from funding_reconciliation_jobs
        where operation_id = $1
      `,
      [operationId],
    );
    assert.equal(wokenJob.rows[0]?.status, "scheduled");
    assert.ok(
      Number(wokenJob.rows[0]?.due_at.getTime()) <= reportedAt.getTime(),
      "action report must leave reconciliation immediately claimable",
    );

    const mixedPolls: string[] = [];
    const resumedResult = await runFundingReconciliationBatch(pool, {
      workerId: opaque("resumed-window-worker"),
      limit: 1,
      maxAttempts: 2,
      pollDelayMs: 2_000,
      idlePollDelayMs: 15_000,
      now: reportedAt,
      receiptPoll: async () => {
        mixedPolls.push("receipt");
        return { receiptsPolled: 1 };
      },
      postconditionPoll: async () => {
        mixedPolls.push("postcondition");
        return { postconditionsPolled: 0 };
      },
      destinationPoll: async () => {
        mixedPolls.push("destination");
        return { destinationsPolled: 0, destinationSatisfied: false };
      },
      providerPoll: async () => {
        mixedPolls.push("provider");
        throw new Error("synthetic provider timeout after resume");
      },
    });
    assert.deepEqual(
      {
        claimed: resumedResult.claimed,
        failed: resumedResult.failed,
        deadLettered: resumedResult.deadLettered,
        mixedPolls: new Set(mixedPolls),
      },
      {
        claimed: 1,
        failed: 1,
        deadLettered: 0,
        mixedPolls: new Set([
          "receipt",
          "postcondition",
          "destination",
          "provider",
        ]),
      },
    );
    const resumedWindow = await pool.query<{
      active_since: string | null;
      attempt_baseline: string | null;
      operation_status: string;
      job_status: string;
    }>(
      `
        select
          op.support_metadata ->> 'reconciliationActiveSince'
            as active_since,
          op.support_metadata ->> 'reconciliationActiveAttemptBaseline'
            as attempt_baseline,
          op.status as operation_status,
          job.status as job_status
        from funding_operations op
        join funding_reconciliation_jobs job
          on job.operation_id = op.id
        where op.id = $1
      `,
      [operationId],
    );
    assert.deepEqual(resumedWindow.rows[0], {
      active_since: reportedAt.toISOString(),
      attempt_baseline: "100",
      operation_status: "in_progress",
      job_status: "scheduled",
    });
  } finally {
    await cleanupCommittedOperation(operationId, quote.id, userId);
  }
}

async function testExpiredUnbroadcastActionWaitCancelsSafely(
  expireFromRequest = false,
  unresolvedAttempt?: "started" | "ambiguous",
): Promise<void> {
  const userId = await insertUser(pool);
  const plan = buildPlan();
  const consentToken = opaque("expiry-consent");
  const quote = await createFundingQuote(
    pool,
    quoteInput(userId, plan, consentToken),
  );
  let operationId: string | null = null;
  try {
    const committed = await commitFundingOperation(
      pool,
      commitInput(userId, quote.id, consentToken, plan),
    );
    operationId = committed.operation.id;
    if (unresolvedAttempt) {
      await tx(pool, async (client) => {
        const stepResult = await client.query<{
          id: string;
          action_fingerprint: string;
          executor_id: string;
        }>(
          `select id, action_fingerprint, executor_id
           from funding_operation_steps where operation_id = $1`,
          [operationId],
        );
        const step = stepResult.rows[0];
        assert.ok(step);
        const attempt = await startFundingStepAttemptInTransaction(client, {
          operationId: committed.operation.id,
          stepId: step.id,
          canonicalActionFingerprint: step.action_fingerprint,
          executorId: step.executor_id,
        });
        if (unresolvedAttempt === "ambiguous") {
          await finishFundingStepAttemptInTransaction(client, {
            attemptId: attempt.id,
            outcome: "ambiguous",
            broadcastMayHaveOccurred: true,
            referenceKind: null,
            receiptRefCiphertext: null,
            receiptRefLookupHmac: null,
            lookupKeyVersion: null,
            actualCosts: {},
          });
        }
      });
    }
    await pool.query(
      `
        update funding_operations
        set progress_stage = 'source_action',
            version = version + 1
        where id = $1
      `,
      [operationId],
    );
    await pool.query(
      `
        update funding_operation_steps
        set state = 'action_required',
            action_expires_at = created_at + interval '1 millisecond'
        where operation_id = $1
      `,
      [operationId],
    );
    const deadline = await pool.query<{ action_expires_at: Date }>(
      `select action_expires_at
         from funding_operation_steps
        where operation_id = $1`,
      [operationId],
    );
    const actionExpiresAt = deadline.rows[0]?.action_expires_at;
    assert.ok(actionExpiresAt);
    if (expireFromRequest) {
      // Rewind only this disposable fixture's reservation deadline. This
      // models manual recovery whose job stopped before the quote expired.
      await tx(pool, async (client) => {
        await client.query("set local session_replication_role = replica");
        await client.query(
          `update balance_reservations set expires_at = now() - interval '1 second'
           where operation_id = $1`,
          [operationId],
        );
        await client.query("set local session_replication_role = origin");
      });
      await releaseExpiredUnusedSourceReservations(pool);
      const swept = await pool.query<{ state: string }>(
        `select state from balance_reservations where operation_id = $1`,
        [operationId],
      );
      assert.equal(
        swept.rows[0]?.state,
        unresolvedAttempt ? "active" : "released",
      );
      assert.equal(
        await releaseExpiredUnusedSourceReservations(pool),
        0,
        "cleanup is idempotent and never clears an unresolved submission hold",
      );
    }
    if (unresolvedAttempt) {
      assert.equal(
        await expireUnbroadcastActionWait(pool, {
          operationId,
          now: actionExpiresAt,
        }),
        false,
        "quote expiry cannot cancel a signing attempt or an unknown submission",
      );
      const reservations = await pool.query<{ state: string }>(
        `select state from balance_reservations where operation_id = $1`,
        [operationId],
      );
      assert.equal(reservations.rows[0]?.state, "active");
      return;
    }
    await pool.query(
      `
        update funding_reconciliation_jobs
        set due_at = $2,
            status = 'scheduled',
            priority = 10000,
            lease_owner = null,
            lease_token = null,
            lease_until = null
        where operation_id = $1
      `,
      [operationId, actionExpiresAt],
    );

    if (expireFromRequest) {
      assert.equal(
        await expireUnbroadcastActionWait(pool, {
          operationId,
          now: actionExpiresAt,
        }),
        true,
        "the failed prepare request can expire safely without waiting for a worker",
      );
      assert.equal(
        await expireUnbroadcastActionWait(pool, {
          operationId,
          now: actionExpiresAt,
        }),
        false,
        "a concurrent or repeated expiry cannot create another cancellation",
      );
    }
    const externalPolls: string[] = [];
    const result = await runFundingReconciliationBatch(pool, {
      workerId: opaque("expired-action-wait-worker"),
      limit: 1,
      now: actionExpiresAt,
      receiptPoll: async () => {
        externalPolls.push("receipt");
        return { receiptsPolled: 0 };
      },
      postconditionPoll: async () => {
        externalPolls.push("postcondition");
        return { postconditionsPolled: 0 };
      },
      destinationPoll: async () => {
        externalPolls.push("destination");
        return { destinationsPolled: 0, destinationSatisfied: false };
      },
      providerPoll: async () => {
        externalPolls.push("provider");
        return { requestsPolled: 0 };
      },
    });
    assert.deepEqual(
      {
        claimed: result.claimed,
        completed: result.completed,
        externalPolls,
      },
      {
        claimed: 1,
        completed: 1,
        // Request-side expiry leaves the scheduled job intact. Its normal
        // terminal receipt checks still run once, but Relay is not requoted
        // or polled and no execution is restarted.
        externalPolls: expireFromRequest
          ? ["receipt", "postcondition", "destination"]
          : [],
      },
    );
    const expired = await pool.query<{
      completed_at: Date | null;
      cancellation_attempt_count: string;
      cancellation_attempt_outcome: string | null;
      expires_at: Date;
      job_status: string;
      reservation_state: string;
      status: string;
      step_state: string;
      terminal_reason: string | null;
    }>(
      `
        select
          operation.status,
          operation.completed_at,
          operation.expires_at,
          operation.support_metadata ->> 'terminalReason'
            as terminal_reason,
          step.state as step_state,
          (
            select count(*)::text
            from funding_operation_step_attempts attempt
            where attempt.step_id = step.id
          ) as cancellation_attempt_count,
          (
            select min(attempt.outcome)
            from funding_operation_step_attempts attempt
            where attempt.step_id = step.id
          ) as cancellation_attempt_outcome,
          reservation.state as reservation_state,
          job.status as job_status
        from funding_operations operation
        join funding_operation_steps step
          on step.operation_id = operation.id
        join balance_reservations reservation
          on reservation.operation_id = operation.id
        join funding_reconciliation_jobs job
          on job.operation_id = operation.id
        where operation.id = $1
      `,
      [operationId],
    );
    assert.deepEqual(expired.rows[0], {
      status: "cancelled",
      completed_at: actionExpiresAt,
      cancellation_attempt_count: "1",
      cancellation_attempt_outcome: "cancelled",
      expires_at: committed.operation.expiresAt,
      terminal_reason: "unbroadcast_action_expired",
      step_state: "cancelled",
      reservation_state: "released",
      job_status: "completed",
    });
  } finally {
    await cleanupCommittedOperation(operationId, quote.id, userId);
  }
}

async function testDepositWalletHandoffKeepsItsOwnActionTtl(): Promise<void> {
  const userId = await insertUser(pool);
  const basePlan = buildPlan();
  const quoteExpiresAt = new Date(Date.now() + 30_000).toISOString();
  const plan: FundingCommitPlan = {
    ...basePlan,
    operation: {
      ...basePlan.operation,
      planKind: "direct_external_handoff",
    },
    // The user-authorized Deposit Wallet handoff is a zero-provider action.
    // It must not inherit a short Relay segment/reservation deadline.
    segments: [],
    reservations: [],
    steps: basePlan.steps.map((step) => ({
      ...step,
      segmentOrdinal: null,
      stepKind: "venue_preparation" as const,
    })),
  };
  const consentToken = opaque("handoff-action-ttl-consent");
  const quote = await createFundingQuote(
    pool,
    quoteInput(userId, plan, consentToken),
  );
  let operationId: string | null = null;
  try {
    const committed = await commitFundingOperation(
      pool,
      commitInput(userId, quote.id, consentToken, plan),
    );
    operationId = committed.operation.id;
    const persisted = await pool.query<{
      action_expires_at: Date;
      created_at: Date;
    }>(
      `
        select action_expires_at, created_at
        from funding_operation_steps
        where operation_id = $1
      `,
      [operationId],
    );
    const step = persisted.rows[0];
    assert.ok(step?.action_expires_at);
    assert.ok(step?.created_at);
    assert.ok(
      step.action_expires_at.getTime() - step.created_at.getTime() >=
        14 * 60_000,
      "an exact Deposit Wallet handoff must not inherit a 30-second Relay quote expiry",
    );
    assert.ok(
      step.action_expires_at.getTime() > Date.parse(quoteExpiresAt),
      "the handoff remains actionable after its downstream Relay quote expires",
    );
  } finally {
    await cleanupCommittedOperation(operationId, quote.id, userId);
  }
}

async function testExistingSafeHandoffCommitsAndGatesRoute(
  preparation = false,
  crossController = false,
  depositPusd = false,
  ownedRecipient = false,
): Promise<void> {
  const userId = await insertUser(pool);
  const base = buildPlan();
  const asset = {
    networkId: "evm:137",
    assetId: ownedRecipient
      ? RELAY_PINNED_ASSETS.polygonUsdc
      : depositPusd
        ? RELAY_PINNED_ASSETS.polygonPusd
        : RELAY_PINNED_ASSETS.polygonUsdce,
    decimals: 6,
  };
  const owner = "0x1111111111111111111111111111111111111111";
  const safe = "0x2222222222222222222222222222222222222222";
  const steps = buildPolymarketPreRouteHandoffSteps({
    source: {
      preRouteHandoff: {
        kind: ownedRecipient
          ? "polymarket_safe_to_owned_wallet_v1"
          : depositPusd
            ? "polymarket_deposit_wallet_to_controller_v1"
            : "polymarket_safe_to_controller_v1",
        controllerAddress: ownedRecipient
          ? "0x3333333333333333333333333333333333333333"
          : owner,
        ...(ownedRecipient
          ? {
              ownerProfile: {
                walletId: opaque("safe-owner"),
                networkId: "evm:137",
                address: owner,
                source: "external" as const,
                signingModes: ["web_client" as const],
                controllerWalletRef: opaque("external-controller"),
                serverWalletRef: null,
                sponsorshipPolicyIds: [],
              },
            }
          : {}),
        funderAddress: safe,
        tokenAddress: asset.assetId,
        sourceLocation: {
          kind: "venue_account",
          accountId: userId,
          locationId: opaque("safe-location"),
          asset,
          details: {
            address: safe,
            linkedAddress: owner,
            venueId: "polymarket",
            polymarketFunderKind: depositPusd ? "deposit_wallet" : "safe",
          },
        },
      },
    },
    sourceAmount: { asset, raw: "1000000" },
    profile: {
      walletId: opaque("wallet"),
      networkId: "evm:137",
      address: ownedRecipient
        ? "0x3333333333333333333333333333333333333333"
        : owner,
      source: ownedRecipient ? "embedded" : "external",
      signingModes: ownedRecipient ? ["privy_authorization"] : ["web_client"],
      serverWalletRef: ownedRecipient ? opaque("privy-internal") : null,
      sponsorshipPolicyIds: [],
    },
    steps: base.steps,
  });
  let plan: FundingCommitPlan = { ...base, steps };
  if (preparation) {
    const validatorId = "polymarket_funding_router_v1";
    const first = steps[0];
    const baseStep = base.steps[0];
    assert.ok(first && baseStep);
    const second = buildPolymarketPreRouteHandoffSteps({
      source: {
        preRouteHandoff: {
          kind: "polymarket_safe_to_controller_v1",
          funderAddress: safe,
          controllerAddress: owner,
          tokenAddress: RELAY_PINNED_ASSETS.polygonPusd,
          sourceLocation: {
            kind: "venue_account",
            accountId: userId,
            locationId: opaque("safe-pusd"),
            asset: { ...asset, assetId: RELAY_PINNED_ASSETS.polygonPusd },
            details: {},
          },
        },
      },
      sourceAmount: {
        asset: { ...asset, assetId: RELAY_PINNED_ASSETS.polygonPusd },
        raw: "1000000",
      },
      profile: {
        walletId: opaque("wallet"),
        networkId: "evm:137",
        address: owner,
        source: "external",
        signingModes: ["web_client"],
        serverWalletRef: null,
        sponsorshipPolicyIds: [],
      },
      steps: [],
    })[0];
    assert.ok(second);
    plan = {
      ...base,
      operation: {
        ...base.operation,
        planKind: "venue_preparation",
        venueId: "polymarket",
        supportMetadata: {
          adapterId: validatorId,
          preparationKind: "polymarket_funding_router",
          planValidation: { validatorId, version: 3 },
        },
      },
      segments: [],
      steps: [
        first,
        { ...second, ordinal: 1, dependsOnOrdinal: 0 },
        {
          ...baseStep,
          ordinal: 2,
          segmentOrdinal: null,
          stepKind: "venue_preparation",
          executorId: "wallet_profile_evm_v1",
          state: "action_required",
          dependsOnOrdinal: 1,
          normalizedAction: { kind: "evm_transaction" },
          actionValidationResult: {
            valid: true,
            validatorId,
            signerAddress: owner,
          },
        },
      ],
      reservations: base.reservations.map((entry) => ({
        ...entry,
        segmentOrdinal: null,
      })),
    };
  }
  if (crossController) {
    const recipient = "0x3333333333333333333333333333333333333333";
    const handoff = plan.steps[0];
    const fund = plan.steps.at(-1);
    assert.ok(handoff && fund);
    const actorWalletId = handoff.normalizedAction.actorWalletId;
    assert.equal(typeof actorWalletId, "string");
    assert.ok(actorWalletId);
    const validatorId = "polymarket_funding_router_v1";
    plan = {
      ...plan,
      operation: {
        ...plan.operation,
        supportMetadata: {
          ...plan.operation.supportMetadata,
          planValidation: { validatorId, version: depositPusd ? 5 : 4 },
        },
      },
      steps: [
        handoff,
        {
          ...fund,
          ordinal: 1,
          dependsOnOrdinal: 0,
          stepKind: "transaction",
          actionFingerprint: opaque("cross-controller-transfer"),
          normalizedAction: {
            kind: "evm_transaction",
            actionId: opaque("cross-controller-action"),
            networkId: "evm:137",
            senderWalletId: actorWalletId,
            to: asset.assetId,
            data: new Interface([
              "function transfer(address recipient,uint256 amount)",
            ]).encodeFunctionData("transfer", [recipient, "1000000"]),
            valueRaw: "0",
            gasLimitRaw: null,
          },
          actionValidationResult: {
            valid: true,
            validatorId,
            kind: depositPusd
              ? "owned_deposit_controller_transfer"
              : "owned_safe_controller_transfer",
            signerAddress: owner,
            postconditionEvidenceKind: "exact_erc20_destination_credit_v1",
            expectedDestinationAddress: recipient,
            expectedDestinationAssetId: asset.assetId,
            expectedDestinationRaw: "1000000",
          },
        },
        {
          ...fund,
          ordinal: 2,
          dependsOnOrdinal: 1,
          actionValidationResult: {
            ...fund.actionValidationResult,
            signerAddress: recipient,
          },
        },
      ],
    };
  }
  const consent = opaque("safe-consent");
  const quote = await createFundingQuote(
    pool,
    quoteInput(userId, plan, consent),
  );
  let operationId: string | null = null;
  try {
    const committed = await commitFundingOperation(
      pool,
      commitInput(userId, quote.id, consent, plan),
    );
    operationId = committed.operation.id;
    const result = await pool.query<{
      executor_id: string;
      dependency_ordinal: number | null;
      segment_id: string | null;
    }>(
      `select step_row.executor_id, predecessor_row.ordinal as dependency_ordinal, step_row.segment_id
       from funding_operation_steps step_row
       left join funding_operation_steps predecessor_row on predecessor_row.id = step_row.depends_on_step_id
       where step_row.operation_id = $1 order by step_row.ordinal`,
      [operationId],
    );
    assert.equal(
      result.rows[0]?.executor_id,
      depositPusd
        ? "polymarket_deposit_wallet_relayer_v1"
        : "polymarket_safe_relayer_v1",
    );
    assert.equal(result.rows[0]?.segment_id, null);
    assert.equal(result.rows[1]?.dependency_ordinal, 0);
    if (preparation) {
      assert.equal(result.rows.length, 3);
      assert.equal(
        result.rows[1]?.executor_id,
        crossController
          ? "wallet_profile_evm_v1"
          : "polymarket_safe_relayer_v1",
      );
      assert.equal(result.rows[2]?.dependency_ordinal, 1);
    }
  } finally {
    await cleanupCommittedOperation(operationId, quote.id, userId);
  }
}

async function testSourceReservationEvidenceLifetime(): Promise<void> {
  const client = await pool.connect();
  await client.query("begin");
  try {
    const userId = await insertUser(client);
    for (const expired of [false, true]) {
      const basePlan = buildPlan();
      const sourceReservation = basePlan.reservations[0];
      assert.ok(sourceReservation);
      const plan: FundingCommitPlan = {
        ...basePlan,
        reservations: [
          {
            ...sourceReservation,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
        ],
      };
      const consent = opaque("source-hold-consent");
      const quote = await createFundingQuoteInTransaction(
        client,
        quoteInput(userId, plan, consent),
      );
      const committed = await commitFundingOperationInTransaction(
        client,
        commitInput(userId, quote.id, consent, plan),
      );
      const steps = await client.query<{ id: string; segment_id: string }>(
        `select id, segment_id from funding_operation_steps where operation_id = $1`,
        [committed.operation.id],
      );
      const step = steps.rows[0];
      assert.ok(step);
      const attempt = await startFundingStepAttemptInTransaction(client, {
        operationId: committed.operation.id,
        stepId: step.id,
        canonicalActionFingerprint: hash("b"),
        executorId: "synthetic-executor",
      });
      if (expired) {
        // Only the disposable fixture rewinds the immutable deadline. This
        // models an already-started action outliving its original quote.
        await client.query("set local session_replication_role = replica");
        await client.query(
          `update balance_reservations set expires_at = now() - interval '1 second' where operation_id = $1`,
          [committed.operation.id],
        );
        await client.query("set local session_replication_role = origin");
      }
      const availability = async () =>
        (await loadFundingAccountValueFacts(client, userId)).availability.find(
          (entry) => entry.componentId === sourceReservation.componentId,
        );
      assert.equal(
        (await availability())?.reservedRaw,
        "1000000",
        "a started source action retains its hold beyond quote expiry",
      );
      await finishFundingStepAttemptInTransaction(client, {
        attemptId: attempt.id,
        outcome: "ambiguous",
        broadcastMayHaveOccurred: true,
        referenceKind: "transaction",
        receiptRefCiphertext: "ciphertext:source-hold",
        receiptRefLookupHmac: hash("e"),
        lookupKeyVersion: 1,
        actualCosts: {},
      });
      await allocateFundingObservationInTransaction(client, {
        operationId: committed.operation.id,
        segmentId: step.segment_id,
        kind: "source_credit",
        networkId: ASSET.networkId,
        assetId: ASSET.assetId,
        assetDecimals: ASSET.decimals,
        txHash: opaque("source-hold-ingress"),
        eventIndex: "0",
        fromAddress: "external-sender",
        toAddress: "owned-source",
        rawAmount: "1000000",
        observedAt: new Date(),
        ledgerHeight: "100",
        blockHash: hash("a"),
        finalityStatus: "finalized",
        finalizedAt: new Date(),
      });
      await reduceFundingOperationInTransaction(client, {
        operationId: committed.operation.id,
      });
      assert.equal(
        (await availability())?.reservedRaw,
        "1000000",
        "incoming credit must not unlock a pending outbound route",
      );
      const competingPlan = buildPlan({
        sourceComponentId: sourceReservation.componentId,
        sourceLocationId: sourceReservation.locationId,
      });
      const competingConsent = opaque("competing-source-hold");
      const competingQuote = await createFundingQuoteInTransaction(
        client,
        quoteInput(userId, competingPlan, competingConsent),
      );
      await client.query("savepoint competing_source_hold");
      await expectFundingError(
        commitFundingOperationInTransaction(
          client,
          commitInput(
            userId,
            competingQuote.id,
            competingConsent,
            competingPlan,
          ),
        ),
        "quote_invalidated",
      );
      await client.query("rollback to savepoint competing_source_hold");

      await allocateFundingObservationInTransaction(client, {
        operationId: committed.operation.id,
        segmentId: step.segment_id,
        kind: "source_debit",
        networkId: ASSET.networkId,
        assetId: ASSET.assetId,
        assetDecimals: ASSET.decimals,
        txHash: opaque("source-hold-debit"),
        eventIndex: "0",
        fromAddress: "owned-source",
        toAddress: "provider",
        rawAmount: "1000000",
        observedAt: new Date(),
        ledgerHeight: "101",
        blockHash: hash("c"),
        finalityStatus: "finalized",
        finalizedAt: new Date(),
      });
      await reduceFundingOperationInTransaction(client, {
        operationId: committed.operation.id,
      });
      assert.equal((await availability())?.reservedRaw, "0");
      assert.equal(
        (await availability())?.submittedDebitRaw,
        "1000000",
        "debit accounting replaces the released hold without exposing stale cash",
      );
      await commitFundingOperationInTransaction(
        client,
        commitInput(userId, competingQuote.id, competingConsent, competingPlan),
      );
    }
    await client.query("set constraints all immediate");
  } finally {
    await client.query("rollback");
    client.release();
  }
}

async function testCanonicalFailureAndReorgRetryAdmission(): Promise<void> {
  const client = await pool.connect();
  await client.query("begin");
  try {
    const userId = await insertUser(client);
    for (const status of ["failed", "reorged"] as const) {
      const plan = buildPlan();
      const consent = opaque("retry-evidence");
      const quote = await createFundingQuoteInTransaction(
        client,
        quoteInput(userId, plan, consent),
      );
      const committed = await commitFundingOperationInTransaction(
        client,
        commitInput(userId, quote.id, consent, plan),
      );
      const steps = await client.query<{ id: string }>(
        `select id from funding_operation_steps where operation_id = $1`,
        [committed.operation.id],
      );
      const step = steps.rows[0];
      assert.ok(step);
      const startInput = {
        operationId: committed.operation.id,
        stepId: step.id,
        canonicalActionFingerprint: hash("b"),
        executorId: "synthetic-executor",
      };
      const attempt = await startFundingStepAttemptInTransaction(
        client,
        startInput,
      );
      await finishFundingStepAttemptInTransaction(client, {
        attemptId: attempt.id,
        outcome: "submitted",
        broadcastMayHaveOccurred: true,
        referenceKind: "transaction",
        receiptRefCiphertext: "ciphertext:retry",
        receiptRefLookupHmac: hash("f"),
        lookupKeyVersion: 1,
        actualCosts: {},
      });
      await applyFundingStepReceiptEvidenceInTransaction(client, {
        operationId: committed.operation.id,
        stepId: step.id,
        attemptId: attempt.id,
        networkId: ASSET.networkId,
        receipt: {
          status,
          actionMatch: true,
          ledgerHeight: "100",
          blockHash: hash("a"),
          canonical: status === "failed",
          failureCode: "test-retry",
          evidence: { failureFinalized: status === "failed" },
        },
      });
      if (status === "reorged") {
        await expectFundingError(
          startFundingStepAttemptInTransaction(client, startInput),
          "invalid_state_transition",
        );
        await client.query("savepoint rejected_non_cleanup_reorg");
        await assert.rejects(
          client.query(
            `update funding_operation_step_attempts set actual_costs = actual_costs || '{"retryableAfterReorg":true}'::jsonb where id = $1`,
            [attempt.id],
          ),
          /finished funding operation attempt cannot be rewritten/,
        );
        await client.query("rollback to savepoint rejected_non_cleanup_reorg");
        continue;
      }
      const retry = await startFundingStepAttemptInTransaction(
        client,
        startInput,
      );
      assert.equal(retry.attemptNumber, 2);
      await expectFundingError(
        startFundingStepAttemptInTransaction(client, startInput),
        "invalid_state_transition",
      );
    }
    await client.query("set constraints all immediate");
  } finally {
    await client.query("rollback");
    client.release();
  }
}

async function testDeadLetterPublishesManualRecovery(
  settlesDuringPoll = false,
): Promise<void> {
  const userId = await insertUser(pool);
  const plan = buildPlan();
  const consent = opaque("dead-letter-incident");
  const quote = await createFundingQuote(
    pool,
    quoteInput(userId, plan, consent),
  );
  let operationId: string | null = null;
  try {
    const committed = await commitFundingOperation(
      pool,
      commitInput(userId, quote.id, consent, plan),
    );
    operationId = committed.operation.id;
    const steps = await pool.query<{ id: string; segment_id: string }>(
      `select id, segment_id from funding_operation_steps where operation_id = $1`,
      [operationId],
    );
    const step = steps.rows[0];
    assert.ok(step);
    const attempt = await startFundingStepAttemptInTransaction(pool, {
      operationId,
      stepId: step.id,
      canonicalActionFingerprint: hash("b"),
      executorId: "synthetic-executor",
    });
    await finishFundingStepAttemptInTransaction(pool, {
      attemptId: attempt.id,
      outcome: "submitted",
      broadcastMayHaveOccurred: true,
      referenceKind: "transaction",
      receiptRefCiphertext: "ciphertext:dead-letter",
      receiptRefLookupHmac: hash("f"),
      lookupKeyVersion: 1,
      actualCosts: {},
    });
    await applyFundingStepReceiptEvidence(pool, {
      operationId,
      stepId: step.id,
      attemptId: attempt.id,
      networkId: ASSET.networkId,
      receipt: {
        status: "finalized",
        actionMatch: true,
        ledgerHeight: "100",
        blockHash: hash("a"),
        canonical: true,
        failureCode: null,
        evidence: {},
      },
    });
    const now = new Date(Date.now() + 16 * 60_000);
    await pool.query(
      `update funding_reconciliation_jobs set priority = 10000 where operation_id = $1`,
      [operationId],
    );
    const result = await runFundingReconciliationBatch(pool, {
      workerId: opaque("dead-letter-worker"),
      limit: 1,
      now,
      receiptPoll: async () => {
        throw new Error("synthetic receipt unavailable");
      },
      destinationPoll: settlesDuringPoll
        ? async () => {
            for (const kind of [
              "source_debit",
              "destination_credit",
            ] as const) {
              await allocateFundingObservationInTransaction(pool, {
                operationId: committed.operation.id,
                segmentId: step.segment_id,
                kind,
                networkId: ASSET.networkId,
                assetId: ASSET.assetId,
                assetDecimals: ASSET.decimals,
                txHash: opaque(kind),
                eventIndex: "0",
                fromAddress: "owned-source",
                toAddress: "owned-destination",
                rawAmount: kind === "source_debit" ? "1000000" : "990000",
                observedAt: now,
                ledgerHeight: "101",
                blockHash: hash("c"),
                finalityStatus: "finalized",
                finalizedAt: now,
              });
            }
            return { destinationsPolled: 1, destinationSatisfied: true };
          }
        : undefined,
    });
    assert.equal(result.deadLettered, 1);
    if (settlesDuringPoll) {
      const cached = await pool.query<{
        status: string;
        recovery_mode: string | null;
        active_reservations: string;
      }>(
        `select operation_row.status, operation_row.recovery_mode,
                (select count(*) from balance_reservations reservation_row
                 where reservation_row.operation_id = operation_row.id
                   and reservation_row.state = 'active') as active_reservations
         from funding_operations operation_row where operation_row.id = $1`,
        [operationId],
      );
      assert.deepEqual(cached.rows[0], {
        status: "completed",
        recovery_mode: null,
        active_reservations: "0",
      });
      return;
    }
    const projected = (
      await listProjectedFundingOperationsForUser(pool, {
        userId,
        limit: 1,
        now,
      })
    )[0];
    assert.equal(projected?.lifecycle.status, "recovery_required");
    assert.equal(projected?.lifecycle.recoveryMode, "manual_review");
    assert.equal(
      projected?.lifecycle.errorCode,
      "terminal_relay_receipt_verification_unavailable",
    );
    assert.equal(projected?.lifecycle.safety.retryAllowed, false);
  } finally {
    await cleanupCommittedOperation(operationId, quote.id, userId);
  }
}

async function testSolanaSigningContextOnRealAttemptSchema(
  negotiated = false,
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const userId = await insertUser(client);
    const base = buildPlan({ includeReservation: negotiated });
    const action = {
      kind: "svm_transaction",
      actionId: "solana-context-test",
      networkId: "solana:mainnet",
      signerWalletId: "wallet_test",
      instructions: [],
      addressLookupTables: [],
    };
    const step = base.steps[0];
    assert.ok(step);
    const plan: FundingCommitPlan = {
      ...base,
      steps: [
        {
          ...step,
          normalizedAction: action,
          actionFingerprint: canonicalJsonHash(action),
          executorId: "wallet_profile_svm_v1",
        },
      ],
    };
    const consent = opaque("solana-context");
    const quote = await createFundingQuoteInTransaction(
      client,
      quoteInput(userId, plan, consent),
    );
    const committed = await commitFundingOperationInTransaction(
      client,
      commitInput(userId, quote.id, consent, plan),
    );
    const stepRows = await client.query<{ id: string }>(
      "select id from funding_operation_steps where operation_id=$1",
      [committed.operation.id],
    );
    const persistedStep = stepRows.rows[0];
    assert.ok(persistedStep);
    const context = {
      blockhash: "11111111111111111111111111111111",
      lastValidBlockHeight: 100,
    };
    const input = {
      userId,
      operationId: committed.operation.id,
      stepId: persistedStep.id,
      canonicalActionFingerprint: canonicalJsonHash(action),
      executorId: "wallet_profile_svm_v1",
      solanaSigningContext: context,
      ...(negotiated ? { solanaSubmissionProtocol: true as const } : {}),
    };
    await assert.rejects(
      () =>
        startFundingStepAttemptForUserInTransaction(client, {
          ...input,
          solanaSigningContext: { ...context, lastValidBlockHeight: -1 },
        }),
      (error: unknown) =>
        error instanceof FundingPersistenceError &&
        error.code === "quote_mismatch",
    );
    const started = await startFundingStepAttemptForUserInTransaction(
      client,
      input,
    );
    assert.equal(started.attempt.outcome, "started");
    assert.equal(started.attempt.broadcastMayHaveOccurred, false);
    assert.deepEqual(started.attempt.actualCosts.solanaSigningContext, context);
    const afterExpiry = new Date(Date.now() + 300_000);
    assert.equal(
      await closeExpiredSolanaPreparationsInTransaction(
        client,
        committed.operation.id,
        new Date(0),
      ),
      false,
    );
    await client.query("savepoint close_solana_preparation");
    assert.equal(
      await closeExpiredSolanaPreparationsInTransaction(
        client,
        committed.operation.id,
        afterExpiry,
      ),
      negotiated,
    );
    if (negotiated) {
      await assert.rejects(
        () =>
          finishFundingStepAttemptForUserInTransaction(client, {
            userId,
            operationId: committed.operation.id,
            stepId: persistedStep.id,
            attemptId: started.attempt.id,
            outcome: "ambiguous",
            broadcastMayHaveOccurred: true,
            referenceKind: "transaction",
            receiptRefCiphertext: "ciphertext:late-solana",
            receiptRefLookupHmac: hash("8"),
            lookupKeyVersion: 1,
            actualCosts: {
              verifiedSolanaSubmission: {
                version: 1,
                signature: "late-signature",
                ...context,
              },
            },
          }),
        (error: unknown) =>
          error instanceof FundingPersistenceError &&
          error.code === "solana_preparation_closed",
      );
      const lateCancellation =
        await finishFundingStepAttemptForUserInTransaction(client, {
          userId,
          operationId: committed.operation.id,
          stepId: persistedStep.id,
          attemptId: started.attempt.id,
          outcome: "failed",
          broadcastMayHaveOccurred: false,
          referenceKind: null,
          receiptRefCiphertext: null,
          receiptRefLookupHmac: null,
          lookupKeyVersion: null,
          actualCosts: {},
        });
      assert.equal(lateCancellation.stepState, "cancelled");
      assert.equal(
        await closeExpiredSolanaPreparationsInTransaction(
          client,
          committed.operation.id,
          afterExpiry,
        ),
        false,
      );
      await reduceFundingOperationInTransaction(client, {
        operationId: committed.operation.id,
        now: afterExpiry,
      });
      const reservations = await client.query<{ count: string }>(
        "select count(*) from balance_reservations where operation_id=$1 and state='active'",
        [committed.operation.id],
      );
      assert.equal(reservations.rows[0]?.count, "0");
    }
    await client.query("rollback to savepoint close_solana_preparation");
    await assert.rejects(
      () =>
        startFundingStepAttemptForUserInTransaction(client, {
          ...input,
          solanaSigningContext: { ...context, lastValidBlockHeight: 200 },
        }),
      (error: unknown) =>
        error instanceof FundingPersistenceError &&
        error.code === "invalid_state_transition",
    );

    // This reproduces the production exception. The guard must remain enabled:
    // prepare binds context in INSERT, never by mutating a started attempt.
    await client.query("savepoint reject_started_context_rewrite");
    await assert.rejects(
      () =>
        client.query(
          "update funding_operation_step_attempts set actual_costs=jsonb_set(actual_costs, '{solanaSigningContext,lastValidBlockHeight}', '200'::jsonb) where id=$1",
          [started.attempt.id],
        ),
      (error: unknown) => (error as { code?: string }).code === "23514",
    );
    await client.query("rollback to savepoint reject_started_context_rewrite");
    const finished = await finishFundingStepAttemptForUserInTransaction(
      client,
      {
        userId,
        operationId: committed.operation.id,
        stepId: persistedStep.id,
        attemptId: started.attempt.id,
        outcome: "ambiguous",
        broadcastMayHaveOccurred: true,
        referenceKind: "transaction",
        receiptRefCiphertext: "ciphertext:solana-test",
        receiptRefLookupHmac: hash("7"),
        lookupKeyVersion: 1,
        actualCosts: {
          verifiedSolanaSubmission: {
            version: 1,
            signature: "test-signature",
            ...context,
          },
        },
      },
    );
    assert.equal(finished.attempt.outcome, "ambiguous");
    assert.equal(
      await closeExpiredSolanaPreparationsInTransaction(
        client,
        committed.operation.id,
        afterExpiry,
      ),
      false,
    );
  } finally {
    await client.query("rollback");
    client.release();
  }
}

async function testConcurrentSourceReservationExclusion(
  shared = false,
): Promise<void> {
  const userId = await insertUser(pool);
  const sourceComponentId = opaque("shared-component");
  const sourceLocationId = opaque("shared-source-location");
  const makePlan = (raw: string): FundingCommitPlan => {
    const plan = buildPlan({ sourceComponentId, sourceLocationId });
    return {
      ...plan,
      reservations: plan.reservations.map((entry) => ({
        ...entry,
        rawAmount: raw,
      })),
    };
  };
  const planA = makePlan(shared ? "384360" : "1000000");
  const planB = makePlan(shared ? "384360" : "1000000");
  const consentA = opaque("consent");
  const consentB = opaque("consent");
  const quoteA = await createFundingQuote(
    pool,
    quoteInput(userId, planA, consentA),
  );
  const quoteB = await createFundingQuote(
    pool,
    quoteInput(userId, planB, consentB),
  );
  const operationIds: string[] = [];
  const quoteIds = [quoteA.id, quoteB.id];
  let cleanupFailure: unknown;
  try {
    if (shared) {
      const seedPlan = makePlan("1398210");
      const seedConsent = opaque("seed-consent");
      const seedQuote = await createFundingQuote(
        pool,
        quoteInput(userId, seedPlan, seedConsent),
      );
      quoteIds.push(seedQuote.id);
      const seed = await commitFundingOperation(
        pool,
        commitInput(userId, seedQuote.id, seedConsent, seedPlan),
      );
      operationIds.push(seed.operation.id);
      for (const metadata of [
        { economicRole: "future_credit_fence" as const, segmentOrdinal: null },
        { sourceInputRawAmount: "1" },
      ]) {
        const fencePlan = {
          ...planA,
          reservations: planA.reservations.map((entry) => ({
            ...entry,
            ...metadata,
          })),
        };
        const fenceConsent = opaque("fence-consent");
        const fenceQuote = await createFundingQuote(
          pool,
          quoteInput(userId, fencePlan, fenceConsent),
        );
        quoteIds.push(fenceQuote.id);
        await assert.rejects(
          () =>
            commitFundingOperation(pool, {
              ...commitInput(userId, fenceQuote.id, fenceConsent, fencePlan),
              verifySharedSourceCapacity: async () => {
                assert.fail("future-credit fences must remain exclusive");
              },
            }),
          (error: unknown) =>
            error instanceof FundingPersistenceError &&
            error.code === "quote_invalidated",
        );
      }
      const expiryConsent = opaque("shared-expiry-consent");
      const expiryQuote = await createFundingQuote(
        pool,
        quoteInput(userId, planA, expiryConsent),
      );
      quoteIds.push(expiryQuote.id);
      const commitClock = new Date();
      await assert.rejects(
        () =>
          commitFundingOperation(pool, {
            ...commitInput(userId, expiryQuote.id, expiryConsent, planA),
            now: commitClock,
            verifySharedSourceCapacity: async () => {
              commitClock.setTime(expiryQuote.expiresAt.getTime() + 1);
            },
          }),
        (error: unknown) =>
          error instanceof FundingPersistenceError &&
          error.code === "quote_expired",
      );
    }
    const seenHolds: string[] = [];
    const verifySharedSourceCapacity: FundingCommitInput["verifySharedSourceCapacity"] =
      async (sources) => {
        assert.equal(sources.length, 1);
        const current = await pool.query<{ held: string }>(
          `
        select coalesce(sum(raw_amount::numeric), 0)::text as held
        from balance_reservations
        where user_id=$1 and component_id=$2 and state='active'
          and mode='subtract_available' and ${fundingReservationHoldSql("balance_reservations")}
      `,
          [userId, sourceComponentId],
        );
        const currentRow = current.rows[0];
        const source = sources[0];
        assert.ok(currentRow);
        assert.ok(source);
        const held = currentRow.held;
        assert.equal(
          source.heldRaw,
          held,
          "capacity re-read must include the lock winner's committed reservation",
        );
        seenHolds.push(held);
        if (BigInt(held) + BigInt(source.reservation.rawAmount) > 1782570n) {
          throw new FundingPersistenceError(
            "quote_invalidated",
            "insufficient remaining source capacity",
          );
        }
      };
    const results = await Promise.allSettled([
      commitFundingOperation(pool, {
        ...commitInput(userId, quoteA.id, consentA, planA),
        ...(shared ? { verifySharedSourceCapacity } : {}),
      }),
      commitFundingOperation(pool, {
        ...commitInput(userId, quoteB.id, consentB, planB),
        ...(shared ? { verifySharedSourceCapacity } : {}),
      }),
    ]);
    const successes = results.filter(
      (
        result,
      ): result is PromiseFulfilledResult<
        Awaited<ReturnType<typeof commitFundingOperation>>
      > => result.status === "fulfilled",
    );
    const failures = results.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    assert.equal(successes.length, 1);
    assert.equal(failures.length, 1);
    const committed = successes[0]?.value;
    assert.ok(committed);
    operationIds.push(committed.operation.id);
    assert.ok(failures[0]?.reason instanceof FundingPersistenceError);
    assert.equal(failures[0]?.reason.code, "quote_invalidated");
    if (shared) {
      assert.deepEqual(seenHolds, ["1398210", "1782570"]);
      const totals = await pool.query<{
        reservation_count: string;
        total_raw: string;
      }>(
        "select count(*)::text as reservation_count, sum(raw_amount::numeric)::text as total_raw from balance_reservations where user_id=$1 and component_id=$2 and state='active'",
        [userId, sourceComponentId],
      );
      assert.deepEqual(
        totals.rows,
        [{ reservation_count: "2", total_raw: "1782570" }],
        "the old hold stays intact; the rejected commit adds no reservation",
      );
      const winner =
        results[0]?.status === "fulfilled"
          ? commitInput(userId, quoteA.id, consentA, planA)
          : commitInput(userId, quoteB.id, consentB, planB);
      const stored = await pool.query<{ idempotency_key: string }>(
        "select idempotency_key from funding_operations where id=$1",
        [committed.operation.id],
      );
      const storedRow = stored.rows[0];
      assert.ok(storedRow);
      const replay = await commitFundingOperation(pool, {
        ...winner,
        idempotencyKey: storedRow.idempotency_key,
        verifySharedSourceCapacity: async () => {
          assert.fail("replay must not reserve again");
        },
      });
      assert.equal(replay.replayed, true);
    }
  } finally {
    const cleanupClient = await pool.connect();
    try {
      await cleanupClient.query("begin");
      for (const operationId of operationIds) {
        await cleanupClient.query(
          "delete from funding_reconciliation_jobs where operation_id = $1",
          [operationId],
        );
        await cleanupClient.query(
          "delete from balance_reservations where operation_id = $1",
          [operationId],
        );
        await cleanupClient.query(
          "delete from funding_operation_steps where operation_id = $1",
          [operationId],
        );
        await cleanupClient.query(
          `
            delete from funding_provider_requests
            where segment_id in (
              select id
              from funding_operation_segments
              where operation_id = $1
            )
          `,
          [operationId],
        );
        await cleanupClient.query(
          "delete from funding_operation_segments where operation_id = $1",
          [operationId],
        );
        await cleanupClient.query(
          "delete from funding_operations where id = $1",
          [operationId],
        );
      }
      await cleanupClient.query(
        "delete from funding_quotes where id = any($1::uuid[])",
        [quoteIds],
      );
      await cleanupClient.query("delete from users where id = $1", [userId]);
      await cleanupClient.query("commit");
    } catch (error) {
      await cleanupClient.query("rollback");
      cleanupFailure = error;
    } finally {
      cleanupClient.release();
    }
  }
  if (cleanupFailure) {
    throw cleanupFailure;
  }
}

async function testAliasedPhysicalSourceReservation(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const userId = await insertUser(client);
    const sourceLocationId = opaque("historical-shared-wallet");
    const makePlan = (componentId: string, rawAmount: string) => {
      const plan = buildPlan({
        sourceComponentId: componentId,
        sourceLocationId,
      });
      return {
        ...plan,
        reservations: plan.reservations.map((entry) => ({
          ...entry,
          rawAmount,
        })),
      };
    };
    const depositPlan = makePlan(opaque("receive-component"), "2000000");
    const tradePlan = makePlan(opaque("trade-component"), "1112645");
    const depositConsent = opaque("deposit-consent");
    const tradeConsent = opaque("trade-consent");
    const depositQuote = await createFundingQuoteInTransaction(
      client,
      quoteInput(userId, depositPlan, depositConsent),
    );
    const tradeQuote = await createFundingQuoteInTransaction(
      client,
      quoteInput(userId, tradePlan, tradeConsent),
    );
    const deposit = await commitFundingOperationInTransaction(
      client,
      commitInput(userId, depositQuote.id, depositConsent, depositPlan),
    );
    const tradeComponentId = tradePlan.reservations[0]?.componentId;
    assert.ok(tradeComponentId);
    await client.query(
      `insert into balance_reservations (
         user_id, operation_id, segment_id, component_id, location_id,
         network_id, asset_id, asset_decimals, raw_amount, mode,
         state, expires_at
       )
       select user_id, operation_id, null, $2, location_id,
              network_id, asset_id, asset_decimals, '1000000',
              'advisory_destination', 'active', expires_at
       from balance_reservations
       where operation_id = $1 and mode = 'subtract_available'
       limit 1`,
      [deposit.operation.id, tradeComponentId],
    );
    await assert.rejects(
      checkQuoteSourceReservations(
        client,
        userId,
        tradePlan,
        async (sources) => {
          assert.equal(sources.length, 1);
          assert.equal(sources[0]?.heldRaw, "2000000");
          assert.equal(sources[0]?.projectedHeldRaw, "0");
          throw new FundingSourceCapacityChangedError("fixture capacity used");
        },
      ),
      (error: unknown) =>
        error instanceof FundingSourceCapacityChangedError &&
        error.code === "quote_invalidated",
    );
    await checkQuoteSourceReservations(
      client,
      userId,
      makePlan(tradeComponentId, "500000"),
      async (sources) => {
        assert.equal(sources[0]?.reservation.rawAmount, "500000");
        assert.equal(sources[0]?.heldRaw, "2000000");
      },
    );
    await client.query("savepoint alias_conflict");
    await assert.rejects(
      () =>
        commitFundingOperationInTransaction(client, {
          ...commitInput(userId, tradeQuote.id, tradeConsent, tradePlan),
          verifySharedSourceCapacity: async (sources) => {
            assert.equal(sources.length, 1);
            assert.equal(sources[0]?.heldRaw, "2000000");
            assert.equal(
              sources[0]?.projectedHeldRaw,
              "0",
              "a non-source reservation on the trade component cannot mask an alias source hold",
            );
            throw new FundingPersistenceError(
              "quote_invalidated",
              "historical physical source has no free remainder",
            );
          },
        }),
      (error: unknown) =>
        error instanceof FundingPersistenceError &&
        error.code === "quote_invalidated",
    );
    await client.query("rollback to savepoint alias_conflict");
    await client.query("savepoint finalized_debit_capacity");
    await client.query(
      `insert into funding_observations (
         operation_id, segment_id, kind, network_id, asset_id, asset_decimals,
         tx_hash, event_index, to_address, raw_amount,
         observed_at, finality_status, finalized_at
       )
       select operation_id, segment_id, 'source_debit', network_id, asset_id,
              asset_decimals,
              $2, '0', 'synthetic-spent-destination', raw_amount,
              now(), 'finalized', now()
       from balance_reservations
       where operation_id = $1 and mode = 'subtract_available'
       limit 1`,
      [deposit.operation.id, opaque("finalized-source-debit")],
    );
    const afterDebit = await commitFundingOperationInTransaction(client, {
      ...commitInput(userId, tradeQuote.id, tradeConsent, tradePlan),
      verifySharedSourceCapacity: async () => {
        assert.fail(
          "a finalized source debit is no longer an active physical hold",
        );
      },
    });
    assert.ok(afterDebit.operation.id);
    await client.query("rollback to savepoint finalized_debit_capacity");
    await client.query(
      `update balance_reservations
          set state = 'released', released_at = now(),
              outcome_reason = 'synthetic_release'
        where operation_id = $1 and mode = 'subtract_available'`,
      [deposit.operation.id],
    );
    const trade = await commitFundingOperationInTransaction(client, {
      ...commitInput(userId, tradeQuote.id, tradeConsent, tradePlan),
      verifySharedSourceCapacity: async () => {
        assert.fail("released physical-source hold must not block a new trade");
      },
    });
    assert.equal(trade.operation.status, "in_progress");
  } finally {
    await client.query("rollback");
    client.release();
  }
}

async function readMergeUser(userId: string): Promise<MergeUserRow> {
  const { rows } = await pool.query<MergeUserRow>(
    `
      select
        id,
        email,
        username,
        display_name,
        avatar_url,
        privy_user_id,
        referral_code,
        is_admin,
        kalshi_proof_bypass,
        last_login_at
      from users
      where id = $1
    `,
    [userId],
  );
  const row = rows[0];
  assert.ok(row);
  return row;
}

async function testDirectIngressWithDeferredPreparationCommit(): Promise<void> {
  const userId = await insertUser(pool);
  const destinationLocationId = opaque("destination-location");
  const venueBindingOptionId = opaque("venue-binding-option");
  const destinationAddress = "0x00000000000000000000000000000000000000d1";
  const ingressVariant = {
    variantId: opaque("direct-ingress-variant"),
    networkId: ASSET.networkId,
    asset: ASSET,
    destinationAddress,
    destinationLocationId,
    baselineRaw: "1000000",
    baselineRevision: opaque("direct-ingress-baseline"),
    observation: {
      adapterId: "owned_destination_spendability_v1",
      payload: {},
    },
    completion: {
      kind: "committed_venue_preparation",
      stepOrdinal: 0,
    },
  } as const;
  const plan: FundingCommitPlan = {
    operation: {
      purpose: "add_funds",
      initialState: {
        status: "awaiting_external_funds",
        stage: "source_action",
      },
      experienceMode: "prepare_first",
      planKind: "direct_external_handoff",
      sourceSnapshot: {
        kind: "external_ingress",
        ingressKind: "manual",
      },
      destinationTargetSnapshot: {
        kind: "owned_location",
        location: {
          locationId: destinationLocationId,
          details: { address: destinationAddress },
        },
      },
      externalRecipientId: null,
      venueId: "polymarket",
      marketId: null,
      marketContextSnapshot: null,
      venueBindingSnapshot: {
        venueId: "polymarket",
        venueBindingOptionId,
      },
      walletExecutionSnapshot: {
        profileId: opaque("wallet-profile"),
      },
      placementSnapshot: {},
      requestedSourceAmount: money("1000000"),
      requestedDestinationAmount: money("1000000"),
      supportMetadata: {
        preparationKind: "polymarket_funding_router",
        venueBindingOptionId,
        ingressVariants: [ingressVariant],
      },
    },
    segments: [],
    steps: [
      {
        ordinal: 0,
        segmentOrdinal: null,
        stepKind: "venue_preparation",
        state: "planned",
        actionFingerprint: hash("d"),
        executorId: "wallet_profile_evm_v1",
        payerRequirement: "privy_sponsor",
        dependsOnOrdinal: null,
        normalizedAction: {
          kind: "polymarket_funding_router",
        },
        actionValidationResult: {
          valid: true,
          activation: "after_verified_ingress",
        },
      },
    ],
    reservations: [
      {
        segmentOrdinal: null,
        componentId: opaque("direct-pusd"),
        locationId: destinationLocationId,
        networkId: ASSET.networkId,
        assetId: ASSET.assetId,
        assetDecimals: ASSET.decimals,
        rawAmount: "1000000",
        mode: "advisory_destination",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      {
        segmentOrdinal: null,
        componentId: opaque("direct-usdce"),
        locationId: destinationLocationId,
        networkId: ASSET.networkId,
        assetId: "erc20:0x0000000000000000000000000000000000000002",
        assetDecimals: ASSET.decimals,
        rawAmount: "1000000",
        mode: "advisory_destination",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    ],
  };
  const consentToken = opaque("consent");
  const quote = await createFundingQuote(
    pool,
    quoteInput(userId, plan, consentToken),
  );
  let operationId: string | null = null;
  try {
    const committed = await commitFundingOperation(
      pool,
      commitInput(userId, quote.id, consentToken, plan),
    );
    operationId = committed.operation.id;
    assert.equal(committed.operation.planKind, "direct_external_handoff");
    const shape = await pool.query<{
      reservation_count: string;
      step_count: string;
    }>(
      `
        select
          (
            select count(*)::text
            from funding_operation_steps
            where operation_id = $1
          ) as step_count,
          (
            select count(*)::text
            from balance_reservations
            where operation_id = $1
          ) as reservation_count
      `,
      [operationId],
    );
    assert.deepEqual(shape.rows[0], {
      reservation_count: "2",
      step_count: "1",
    });
    // Simulate a stale materialized cache from an interrupted older writer.
    // The commit guard and ingress observer must still follow immutable plan
    // plus evidence facts and not allow that cache to bypass a live route.
    await pool.query(
      `update funding_operations
          set status = 'completed',
              progress_stage = 'terminal',
              completed_at = clock_timestamp(),
              updated_at = clock_timestamp(),
              version = version + 1
        where id = $1`,
      [operationId],
    );
    await assert.rejects(
      tx(pool, (client) =>
        lockPolymarketFundingOperationPredecessor(client, {
          userId,
          venueBindingOptionId,
        }),
      ),
      PolymarketFundingPredecessorUnresolvedError,
    );
    const observed = await new DirectIngressDestinationObserver({
      observe: async () => ({
        variants: [
          {
            variantId: ingressVariant.variantId,
            observedRaw: "2000000",
            revision: opaque("direct-ingress-observed"),
            observedAt: new Date().toISOString(),
          },
        ],
      }),
    }).pollOperation(pool, operationId);
    assert.deepEqual(observed, {
      destinationsPolled: 1,
      destinationSatisfied: true,
    });
    const projection = await pool.query<{
      status: string;
      progress_stage: string;
      step_state: string;
    }>(
      `
        select
          operation.status,
          operation.progress_stage,
          step.state as step_state
        from funding_operations operation
        join funding_operation_steps step
          on step.operation_id = operation.id
        where operation.id = $1
      `,
      [operationId],
    );
    assert.deepEqual(projection.rows[0], {
      status: "in_progress",
      progress_stage: "source_observed",
      step_state: "action_required",
    });
  } finally {
    await cleanupCommittedOperation(operationId, quote.id, userId);
  }
}

async function testCompositePreparationAndRelayCommit(
  relayFirst = false,
  providerHandoff = false,
): Promise<void> {
  const userId = await insertUser(pool);
  const venueMarketId = opaque("composite-consumer-market");
  const marketId = `polymarket:${venueMarketId}`;
  const eventId = opaque("composite-consumer-event");
  await pool.query(
    "insert into unified_events (id,venue,venue_event_id,title,status,end_date) values ($1,'polymarket',$1,'Composite consumer test','ACTIVE',now()+interval '1 day')",
    [eventId],
  );
  await pool.query(
    "insert into unified_markets (id,venue,venue_market_id,event_id,title,status,market_type) values ($1,'polymarket',$2,$3,'Composite consumer test','ACTIVE','binary')",
    [marketId, venueMarketId, eventId],
  );
  const relaySource = {
    componentId: opaque("relay-component"),
    locationId: opaque("relay-source-location"),
    networkId: ASSET.networkId,
    assetId: ASSET.assetId,
  };
  const preparationSource = {
    componentId: opaque("preparation-component"),
    locationId: opaque("preparation-source-location"),
  };
  const destinationTarget = {
    componentId: opaque("destination-component"),
    locationId: opaque("destination-location"),
    preparation: "polymarket_funding_router",
    networkId: ASSET.networkId,
    assetId: ASSET.assetId,
  };
  const venueBindingOptionId = opaque("venue-binding-option");
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const plan: FundingCommitPlan = {
    operation: {
      purpose: "trade_shortfall",
      initialState: { status: "in_progress", stage: "committed" },
      experienceMode: "prepare_first",
      planKind: "composite_route",
      sourceSnapshot: { kind: "composite", legCount: 2 },
      destinationTargetSnapshot: destinationTarget,
      externalRecipientId: null,
      venueId: "polymarket",
      marketId,
      marketContextSnapshot: {
        venueId: "polymarket",
        marketId,
        marketContextId: "123456789",
        collateralAsset: ASSET,
        requestedCollateralRaw: "5000000",
      },
      venueBindingSnapshot: { venueId: "polymarket", venueBindingOptionId },
      walletExecutionSnapshot: {},
      placementSnapshot: {},
      requestedSourceAmount: null,
      requestedDestinationAmount: money("4227649"),
      supportMetadata: {
        containsVenuePreparation: true,
        venuePreparationMinimumDestination: money("3569075"),
        preparationKind: "polymarket_funding_router",
        venueBindingOptionId,
        fundingPlan: {
          totalAmountRaw: "3569075",
        },
      },
    },
    segments: [
      {
        providerId: "relay",
        adapterId: "relay_quote_v2",
        adapterVersion: 1,
        segmentKind: "same_network_swap",
        status: "planned",
        sourceSnapshot: relaySource,
        destinationTargetSnapshot: destinationTarget,
        quotedInput: money("670000"),
        quotedExpectedOutput: money("660000"),
        quotedMinOutput: money("658574"),
        providerQuoteRefCiphertext: "ciphertext:composite-request",
        providerQuoteRefLookupHmac: hash("e"),
        depositAddressCiphertext: null,
        depositAddressLookupHmac: null,
        lookupKeyVersion: 1,
        refundLocationSnapshot: relaySource,
        quoteExpiresAt: expiresAt,
      },
    ],
    steps: [
      {
        ordinal: 0,
        segmentOrdinal: null,
        stepKind: "venue_preparation",
        state: "action_required",
        actionFingerprint: hash("f"),
        executorId: "wallet_profile_evm_v1",
        payerRequirement: "privy_sponsor",
        dependsOnOrdinal: null,
        normalizedAction: {
          actionId: opaque("preparation-action"),
          data: "0x",
          gasLimitRaw: null,
          kind: "evm_transaction",
          networkId: ASSET.networkId,
          senderWalletId: userId,
          to: "0x0000000000000000000000000000000000000001",
          valueRaw: "0",
        },
        actionValidationResult: { valid: true },
      },
      {
        ordinal: 1,
        segmentOrdinal: 0,
        stepKind: "transaction",
        state: "action_required",
        actionFingerprint: hash("1"),
        executorId: "wallet_profile_evm_v1",
        payerRequirement: "privy_sponsor",
        dependsOnOrdinal: null,
        normalizedAction: {
          actionId: opaque("relay-action"),
          data: "0x",
          gasLimitRaw: null,
          kind: "evm_transaction",
          networkId: ASSET.networkId,
          senderWalletId: userId,
          to: "0x0000000000000000000000000000000000000002",
          valueRaw: "0",
        },
        actionValidationResult: { valid: true },
      },
    ],
    reservations: [
      {
        segmentOrdinal: null,
        componentId: preparationSource.componentId,
        locationId: preparationSource.locationId,
        networkId: ASSET.networkId,
        assetId: ASSET.assetId,
        assetDecimals: ASSET.decimals,
        rawAmount: "3569075",
        mode: "subtract_available",
        expiresAt,
      },
      {
        segmentOrdinal: 0,
        componentId: relaySource.componentId,
        locationId: relaySource.locationId,
        networkId: ASSET.networkId,
        assetId: ASSET.assetId,
        assetDecimals: ASSET.decimals,
        rawAmount: "670000",
        mode: "subtract_available",
        expiresAt,
      },
    ],
  };
  const [preparationFixture, relayFixture] = plan.steps;
  assert.ok(preparationFixture && relayFixture);
  const providerPlan: FundingCommitPlan = providerHandoff
    ? {
        ...plan,
        operation: {
          ...plan.operation,
          supportMetadata: {
            ...plan.operation.supportMetadata,
            adapterId: "polymarket_funding_router_v1",
            planValidation: {
              validatorId: "polymarket_funding_router_v1",
              version: 1,
            },
          },
        },
        steps: [
          {
            ...preparationFixture,
            actionValidationResult: {
              valid: true,
              validatorId: "polymarket_funding_router_v1",
              compositeSourceLegId: "router-leg",
              compositeSegmentOrdinal: null,
            },
          },
          {
            ordinal: 1,
            segmentOrdinal: null,
            stepKind: "external_handoff",
            state: "action_required",
            actionFingerprint: hash("8"),
            executorId: "polymarket_safe_relayer_v1",
            payerRequirement: "provider",
            dependsOnOrdinal: null,
            normalizedAction: {
              kind: "external_handoff",
              actionId: opaque("safe-handoff"),
              handoffKind: "polymarket_safe_transfer",
              actorWalletId: userId,
              networkId: ASSET.networkId,
              payload: { topology: "safe" },
            },
            actionValidationResult: {
              compositeSourceLegId: "relay-leg",
              compositeSegmentOrdinal: 0,
            },
          },
          {
            ...relayFixture,
            ordinal: 2,
            dependsOnOrdinal: 1,
            actionValidationResult: {
              valid: true,
              compositeSourceLegId: "relay-leg",
              compositeSegmentOrdinal: 0,
            },
          },
        ],
      }
    : plan;
  const orderedPlan = relayFirst
    ? {
        ...providerPlan,
        steps: [...providerPlan.steps]
          .reverse()
          .map((step, ordinal) => ({ ...step, ordinal })),
      }
    : providerPlan;
  const consentToken = opaque("consent");
  const quote = await createFundingQuote(
    pool,
    quoteInput(userId, orderedPlan, consentToken),
  );
  let operationId: string | null = null;
  try {
    const committed = await commitFundingOperation(
      pool,
      commitInput(userId, quote.id, consentToken, orderedPlan),
    );
    operationId = committed.operation.id;
    // Production composite plans carry a versioned validator marker. Exercise
    // the SQL branch too: legacy fixtures alone missed provider-first ordering.
    const shapeClient = await pool.connect();
    try {
      await shapeClient.query("begin");
      await shapeClient.query(
        `update funding_operations set version = version + 1, support_metadata = support_metadata ||
          '{"planValidation":{"validatorId":"polymarket_funding_router_v1","version":1}}'::jsonb
         where id = $1`,
        [operationId],
      );
      await shapeClient.query(
        "select funding_validate_operation_segment_shape($1)",
        [operationId],
      );
      await shapeClient.query("set constraints all immediate");
      await shapeClient.query("rollback");
    } finally {
      await shapeClient.query("rollback");
      shapeClient.release();
    }
    const shape = await pool.query<{
      bound_reservations: string;
      segment_count: string;
      unbound_reservations: string;
      unbound_steps: string;
    }>(
      `
        select
          (
            select count(*)::text
            from funding_operation_segments
            where operation_id = $1
          ) as segment_count,
          (
            select count(*)::text
            from funding_operation_steps
            where operation_id = $1 and segment_id is null
          ) as unbound_steps,
          (
            select count(*)::text
            from balance_reservations
            where operation_id = $1 and segment_id is null
          ) as unbound_reservations,
          (
            select count(*)::text
            from balance_reservations
            where operation_id = $1 and segment_id is not null
          ) as bound_reservations
      `,
      [operationId],
    );
    assert.deepEqual(shape.rows[0], {
      bound_reservations: "1",
      segment_count: "1",
      unbound_reservations: "1",
      unbound_steps: providerHandoff ? "2" : "1",
    });

    // This variant verifies the real tables, deferred triggers and commit path;
    // the existing variants below exercise preparation receipt lifecycle.
    if (providerHandoff) return;

    const replayClient = await pool.connect();
    await replayClient.query("begin");
    try {
      const preparationStep = await replayClient.query<{ id: string }>(
        `
          select id
          from funding_operation_steps
          where operation_id = $1
            and step_kind = 'venue_preparation'
        `,
        [operationId],
      );
      const preparationStepId = preparationStep.rows[0]?.id;
      assert.ok(preparationStepId);
      const preparationAttempt = await startFundingStepAttemptInTransaction(
        replayClient,
        {
          operationId,
          stepId: preparationStepId,
          canonicalActionFingerprint: hash("f"),
          executorId: "wallet_profile_evm_v1",
        },
      );
      await finishFundingStepAttemptInTransaction(replayClient, {
        attemptId: preparationAttempt.id,
        outcome: "submitted",
        broadcastMayHaveOccurred: true,
        referenceKind: "transaction",
        receiptRefCiphertext: "ciphertext:preparation-transaction",
        receiptRefLookupHmac: hash("2"),
        lookupKeyVersion: 1,
        actualCosts: {},
      });
      await replayClient.query(
        `
          update funding_operation_steps
          set state = 'submitted'
          where operation_id = $1
            and id = $2
            and state = 'action_required'
        `,
        [operationId, preparationStepId],
      );
      const finalizedPreparationReceipt = {
        status: "finalized",
        actionMatch: true,
        ledgerHeight: "100",
        blockHash: hash("3"),
        canonical: true,
        failureCode: null,
        evidence: { confirmations: 2 },
      } as const;
      const firstFinalizedAt = new Date("2026-08-13T10:00:00.000Z");
      const firstFinalized = await applyFundingStepReceiptEvidenceInTransaction(
        replayClient,
        {
          operationId,
          stepId: preparationStepId,
          attemptId: preparationAttempt.id,
          networkId: ASSET.networkId,
          receipt: finalizedPreparationReceipt,
          now: firstFinalizedAt,
        },
      );
      assert.equal(
        firstFinalized.finalizedAt?.getTime(),
        firstFinalizedAt.getTime(),
      );
      await replayClient.query(
        `
          update funding_operation_steps
          set state = 'succeeded'
          where operation_id = $1
            and id = $2
            and state = 'submitted'
        `,
        [operationId, preparationStepId],
      );
      await replayClient.query(
        `
          update funding_step_receipt_observations
          set evidence = evidence || jsonb_build_object(
            'allowanceExact', true,
            'allowanceRaw', '1000000',
            'allowanceBlock', ledger_height,
            'allowanceBlockHash', block_hash
          )
          where attempt_id = $1
        `,
        [preparationAttempt.id],
      );

      const repeatedFinalizedAt = new Date("2026-08-13T10:01:00.000Z");
      const repeatedFinalized =
        await applyFundingStepReceiptEvidenceInTransaction(replayClient, {
          operationId,
          stepId: preparationStepId,
          attemptId: preparationAttempt.id,
          networkId: ASSET.networkId,
          receipt: {
            ...finalizedPreparationReceipt,
            blockHash: hash("4"),
            evidence: { confirmations: 3 },
          },
          now: repeatedFinalizedAt,
        });
      assert.equal(
        repeatedFinalized.finalizedAt?.getTime(),
        firstFinalizedAt.getTime(),
        "repeated finalized polling must preserve the bounded-watch origin",
      );
      assert.equal(
        repeatedFinalized.observedAt.getTime(),
        repeatedFinalizedAt.getTime(),
      );
      assert.equal(repeatedFinalized.evidence.confirmations, 3);
      assert.equal(
        repeatedFinalized.evidence.allowanceExact,
        true,
        "repeated polling of the same receipt must preserve derived evidence",
      );
      assert.equal(repeatedFinalized.evidence.allowanceRaw, "1000000");
      assert.equal(repeatedFinalized.evidence.allowanceBlock, "100");
      assert.equal(repeatedFinalized.evidence.allowanceBlockHash, hash("3"));
      assert.equal(
        repeatedFinalized.blockHash,
        hash("4"),
        "provider receipt identity refreshes must not erase profile evidence",
      );
      const replayedPreparationStep = await replayClient.query<{
        state: string;
      }>(
        `
          select state
          from funding_operation_steps
          where operation_id = $1
            and id = $2
        `,
        [operationId, preparationStepId],
      );
      assert.equal(replayedPreparationStep.rows[0]?.state, "succeeded");
      // The sealed preparation amount, not mutable operation metadata, must
      // contribute alongside the independent Relay credit.
      await replayClient.query(
        "update funding_operations set support_metadata=support_metadata-'venuePreparationMinimumDestination',version=version+1 where id=$1",
        [operationId],
      );
      const relayStep = (
        await replayClient.query<{ id: string; segment_id: string }>(
          "select id,segment_id from funding_operation_steps where operation_id=$1 and segment_id is not null",
          [operationId],
        )
      ).rows[0];
      assert.ok(relayStep);
      const relayAttempt = await startFundingStepAttemptInTransaction(
        replayClient,
        {
          operationId,
          stepId: relayStep.id,
          canonicalActionFingerprint: hash("1"),
          executorId: "wallet_profile_evm_v1",
        },
      );
      await finishFundingStepAttemptInTransaction(replayClient, {
        attemptId: relayAttempt.id,
        outcome: "succeeded",
        broadcastMayHaveOccurred: false,
        referenceKind: null,
        receiptRefCiphertext: null,
        receiptRefLookupHmac: null,
        lookupKeyVersion: null,
        actualCosts: {},
      });
      for (const [kind, amount, segmentId] of [
        ["venue_readiness", "3569075", null],
        ["source_debit", "670000", relayStep.segment_id],
        ["destination_credit", "658574", relayStep.segment_id],
      ] as const) {
        await allocateFundingObservationInTransaction(replayClient, {
          operationId,
          segmentId,
          kind,
          networkId: ASSET.networkId,
          assetId: ASSET.assetId,
          assetDecimals: ASSET.decimals,
          txHash: `composite-settlement-${kind}-${operationId}`,
          eventIndex: "0",
          fromAddress: "source",
          toAddress: "destination",
          rawAmount: amount,
          observedAt: new Date(),
          ledgerHeight: "100",
          blockHash: hash("4"),
          finalityStatus: "finalized",
          finalizedAt: new Date(),
        });
      }
      await reduceFundingOperationInTransaction(replayClient, { operationId });
      const ready = await fetchFundingOperationForUser(replayClient, {
        operationId,
        userId,
      });
      assert.equal(ready?.status, "ready");
      assert.equal(ready?.actualDestinationAmount?.raw, "4227649");
      const consumerReservation = await fetchFundingConsumerReservationForUser(
        replayClient,
        { operationId, userId },
      );
      assert.ok(consumerReservation);
      assert.equal(consumerReservation.rawAmount, "4227649");
      await assertFundingReservationReadyForTrade(replayClient, {
        userId,
        link: { operationId, reservationId: consumerReservation.reservationId },
        intent: buildFundingTradeConsumerIntent({
          venueId: "polymarket",
          marketId,
          marketContextId: "123456789",
          spend: money("5000000"),
        }),
      });
      await reduceFundingOperationInTransaction(replayClient, { operationId });
      assert.equal(
        (
          await fetchFundingConsumerReservationForUser(replayClient, {
            operationId,
            userId,
          })
        )?.rawAmount,
        "4227649",
        "repeated reduction must not add the preparation contribution twice",
      );
      const reservation = (
        await replayClient.query<{ id: string }>(
          "select id from balance_reservations where operation_id=$1 and mode='settled_for_consumer' and state='active'",
          [operationId],
        )
      ).rows[0];
      assert.ok(reservation);
      await releaseFundingReservationForAbandonedTradeInTransaction(
        replayClient,
        {
          userId,
          link: { operationId, reservationId: reservation.id },
          outcomeReason: "test_abandoned",
        },
      );
      await lockPolymarketFundingOperationPredecessor(replayClient, {
        userId,
        venueBindingOptionId,
      });
    } finally {
      await replayClient.query("rollback");
      replayClient.release();
    }
  } finally {
    await cleanupCommittedOperation(operationId, quote.id, userId);
    await pool.query("delete from unified_markets where id=$1", [marketId]);
    await pool.query("delete from unified_events where id=$1", [eventId]);
  }
}

async function testTerminalFundingMergeLifecycle(): Promise<void> {
  const sourceId = await insertUser(pool);
  const targetId = await insertUser(pool);
  const plan = buildPlan({
    planKind: "already_available",
    includeStep: false,
  });
  const consentToken = opaque("consent");
  const quote = await createFundingQuote(
    pool,
    quoteInput(sourceId, plan, consentToken),
  );
  const committed = await commitFundingOperation(
    pool,
    commitInput(sourceId, quote.id, consentToken, plan),
  );
  const destination = await registerFundingWithdrawalDestination(pool, {
    userId: sourceId,
    networkId: ASSET.networkId,
    assetId: ASSET.assetId,
    assetDecimals: ASSET.decimals,
    addressCiphertext: "ciphertext:merge-destination",
    addressLookupHmac: hash("9"),
    lookupKeyVersion: 1,
    validationEvidence: { owned: true },
    policyVersion: 1,
    expiresAt: new Date(Date.now() + 60_000),
  });
  const routeObservationId = await startFundingRouteObservationInTransaction(
    pool,
    {
      userId: sourceId,
      operationId: committed.operation.id,
      routeKeyHmac: hash("8"),
      routeKeyVersion: 1,
      providerId: "synthetic",
      adapterVersion: 1,
      amountBand: "merge-test",
      policyRevision: "wp3-test",
    },
  );
  try {
    await assert.rejects(
      mergeUsers(
        await readMergeUser(sourceId),
        await readMergeUser(targetId),
        { dryRun: false, keepSource: false },
        pool,
      ),
      (error: unknown) => {
        assert.ok(error instanceof FundingMergeConflictError);
        assert.equal(error.conflicts.activeFundingRoutes, 1);
        return true;
      },
    );
    await finishFundingRouteObservationInTransaction(pool, {
      userId: sourceId,
      routeObservationId,
      outcome: "succeeded",
      latencyStages: { totalMs: 1 },
      refundObserved: false,
      recoveryRequired: false,
    });
    // The operation is terminal by facts. Leave a coherent but stale live
    // cache behind: merge eligibility must use the factual projection, then
    // move the frozen row without applying a second status-cache predicate.
    await pool.query(
      `
        update funding_operations
        set status = 'recovery_required',
            progress_stage = 'source_action',
            error_code = 'reconciliation_evidence_timeout',
            recovery_mode = 'automatic_evidence',
            completed_at = null,
            version = version + 1
        where id = $1
      `,
      [committed.operation.id],
    );
    const result = await mergeUsers(
      await readMergeUser(sourceId),
      await readMergeUser(targetId),
      { dryRun: false, keepSource: false },
      pool,
    );
    assert.equal(result.summary.fundingOperationsMoved, 1);
    assert.equal(result.summary.fundingQuotesMoved, 1);
    assert.equal(result.summary.fundingDestinationsRevoked, 1);
    assert.equal(result.summary.fundingDestinationsMoved, 1);
    assert.equal(result.summary.fundingRouteObservationsMoved, 1);
    assert.equal(result.summary.sourceUserDeleted, 1);

    const operation = await pool.query<{
      support_metadata: Record<string, unknown>;
      user_id: string;
    }>(
      `
        select user_id, support_metadata
        from funding_operations
        where id = $1
      `,
      [committed.operation.id],
    );
    assert.equal(operation.rows[0]?.user_id, targetId);
    assert.ok(operation.rows[0]?.support_metadata.userMergeAudit);
    const movedQuote = await pool.query<{ user_id: string }>(
      "select user_id from funding_quotes where id = $1",
      [quote.id],
    );
    assert.equal(movedQuote.rows[0]?.user_id, targetId);
    const movedDestination = await pool.query<{
      revoked_at: Date | null;
      user_id: string;
    }>(
      `
        select user_id, revoked_at
        from funding_withdrawal_destinations
        where id = $1
      `,
      [destination.destination.id],
    );
    assert.equal(movedDestination.rows[0]?.user_id, targetId);
    assert.ok(movedDestination.rows[0]?.revoked_at);
    const movedRoute = await pool.query<{ user_id: string }>(
      "select user_id from funding_route_observations where id = $1",
      [routeObservationId],
    );
    assert.equal(movedRoute.rows[0]?.user_id, targetId);
  } finally {
    await pool.query("delete from funding_route_observations where id = $1", [
      routeObservationId,
    ]);
    await pool.query(
      "delete from funding_withdrawal_destinations where id = $1",
      [destination.destination.id],
    );
    await cleanupCommittedOperation(committed.operation.id, quote.id, targetId);
    await pool.query("delete from users where id = $1", [sourceId]);
  }
}

async function testWorldCredit(
  client: PoolClient,
  userId: string,
  eventId: string,
) {
  const venueMarketId = opaque("world-test");
  const marketId = "world:" + venueMarketId;
  await client.query(
    `insert into unified_markets(id,venue,venue_market_id,event_id,title,status,market_type)
  values($1,'world',$2,$3,'World test','ACTIVE','binary')`,
    [marketId, venueMarketId, eventId],
  );
  const wallet = opaque("wallet");
  const locationId = opaque("world-location");
  const asset = {
    networkId: "solana:mainnet",
    assetId: (await import("../../../world/trade-contract.js")).USDC,
    decimals: 6,
  };
  const base = buildPlan({
    venueId: "world",
    marketId,
    purpose: "trade_shortfall",
  });
  const destinationTargetSnapshot = {
    kind: "owned_location",
    location: { locationId, details: { accountRef: wallet } },
  };
  const requestedDestinationAmount = { asset, raw: "990000" };
  const marketContextId = opaque("yes");
  const plan = {
    ...base,
    operation: {
      ...base.operation,
      destinationTargetSnapshot,
      requestedDestinationAmount,
      marketContextSnapshot: {
        marketId,
        venueId: "world",
        marketContextId,
        side: "YES",
        collateralAsset: asset,
        requestedCollateralRaw: "1000000",
      },
    },
    segments: base.segments.map((s) => ({
      ...s,
      destinationTargetSnapshot,
      quotedExpectedOutput: requestedDestinationAmount,
      quotedMinOutput: requestedDestinationAmount,
    })),
  };
  const token = opaque("world-consent");
  const quote = await createFundingQuoteInTransaction(
    client,
    quoteInput(userId, plan, token),
  );
  const {
    operation: { id: operationId },
  } = await commitFundingOperationInTransaction(
    client,
    commitInput(userId, quote.id, token, plan),
  );
  const segmentId = (
    await client.query(
      "select id from funding_operation_segments where operation_id=$1",
      [operationId],
    )
  ).rows[0].id;
  await ingestFundingObservationInTransaction(client, {
    discoverySource: "polling",
    observation: {
      operationId,
      segmentId,
      kind: "destination_credit",
      networkId: asset.networkId,
      assetId: asset.assetId,
      assetDecimals: 6,
      txHash: opaque("world-credit"),
      eventIndex: "0",
      fromAddress: "router",
      toAddress: wallet,
      rawAmount: "990000",
      observedAt: new Date(),
      ledgerHeight: "103",
      blockHash: opaque("block"),
      finalityStatus: "finalized",
      finalizedAt: new Date(),
    },
  });
  const ready = await reduceFundingOperationInTransaction(client, {
    operationId,
  });
  assert.equal(ready.finalState.status, "ready");
  const credit = (
    await client.query(
      "select id,location_id from balance_reservations where operation_id=$1 and mode='settled_for_consumer'",
      [operationId],
    )
  ).rows[0];
  assert.equal(credit.location_id, locationId);
  assert.ok(base.reservations);
  const competing = {
    ...base,
    reservations: base.reservations.map((r) => ({
      ...r,
      networkId: asset.networkId,
      assetId: asset.assetId,
      locationId,
    })),
  };
  await assert.rejects(
    checkQuoteSourceReservations(client, userId, competing, async (sources) => {
      assert.equal(sources[0].heldRaw, "990000");
      throw Error("held for World");
    }),
    /held for World/,
  );
  const intent = (raw: string) =>
    buildFundingTradeConsumerIntent({
      venueId: "world",
      marketId,
      marketContextId,
      spend: { asset, raw },
    });
  const args = {
    userId,
    link: { operationId, reservationId: credit.id },
    wallet,
    locationId,
    requestId: crypto.randomUUID(),
    intent: intent("1000000"),
  };
  await expectFundingError(
    consumeWorldBuyFunding(client, { ...args, wallet: "other" }),
    "invalid_state_transition",
  );
  await expectFundingError(
    consumeWorldBuyFunding(client, { ...args, intent: intent("990000") }),
    "invalid_state_transition",
  );
  await consumeWorldBuyFunding(client, args);
  await expectFundingError(
    consumeWorldBuyFunding(client, args),
    "invalid_state_transition",
  );
  assert.equal(
    (await fetchFundingOperationForUser(client, { userId, operationId }))
      ?.status,
    "completed",
  );
}

async function testTransactionalPersistenceContracts(): Promise<void> {
  const client = await pool.connect();
  await client.query("begin");
  try {
    const userA = await insertUser(client);
    const userB = await insertUser(client);
    const eventId = opaque("event");
    const venueMarketId = opaque("market");
    const marketId = `polymarket:${venueMarketId}`;
    await client.query(
      `
        insert into unified_events (
          id,
          venue,
          venue_event_id,
          title,
          status,
          end_date
        )
        values ($1, 'polymarket', $2, 'WP6 reservation event', 'ACTIVE', now() + interval '1 day')
      `,
      [eventId, opaque("venue-event")],
    );
    await client.query(
      `
        insert into unified_markets (
          id,
          venue,
          venue_market_id,
          event_id,
          title,
          status,
          market_type
        )
        values ($1, 'polymarket', $2, $3, 'WP6 reservation market', 'ACTIVE', 'binary')
      `,
      [marketId, venueMarketId, eventId],
    );
    const userBPrivyId = `did:privy:wp3-${crypto.randomUUID()}`;
    await client.query("update users set privy_user_id = $2 where id = $1", [
      userB,
      userBPrivyId,
    ]);
    const userBTelegramUserId = `funding-handoff-${crypto.randomUUID()}`;
    await client.query(
      `insert into user_telegram_accounts (
         user_id, privy_user_id, telegram_user_id
       ) values ($1::uuid, $2, $3)`,
      [userB, userBPrivyId, userBTelegramUserId],
    );
    const planA = buildPlan();
    const tokenA = opaque("consent");
    const quoteA = await createFundingQuoteInTransaction(
      client,
      quoteInput(userA, planA, tokenA),
    );
    const inputA = commitInput(userA, quoteA.id, tokenA, planA);
    const committedA = await commitFundingOperationInTransaction(
      client,
      inputA,
    );
    assert.equal(committedA.replayed, false);
    await client.query("set constraints all immediate");
    await client.query("set constraints all deferred");

    const replayA = await commitFundingOperationInTransaction(client, inputA);
    assert.equal(replayA.replayed, true);
    assert.equal(replayA.operation.id, committedA.operation.id);
    await expectFundingError(
      commitFundingOperationInTransaction(client, {
        ...inputA,
        plan: {
          ...planA,
          operation: {
            ...planA.operation,
            placementSnapshot: { changed: true },
          },
        },
      }),
      "idempotency_conflict",
    );
    await expectFundingError(
      commitFundingOperationInTransaction(client, {
        ...inputA,
        userId: userB,
        idempotencyKey: opaque("other-user"),
      }),
      "quote_not_found",
    );
    assert.equal(
      await fetchFundingOperationForUser(client as never, {
        userId: userB,
        operationId: committedA.operation.id,
      }),
      null,
    );

    const basePlanB = buildPlan({
      purpose: "trade_shortfall",
      venueId: "polymarket",
      marketId,
      marketSide: "NO",
      requestedCollateralRaw: "1000000",
    });
    const intendedFunder = "0x00000000000000000000000000000000000000b2";
    const planB = {
      ...basePlanB,
      operation: {
        ...basePlanB.operation,
        venueBindingSnapshot: { accountRef: intendedFunder },
      },
    };
    const marketContextId = String(
      planB.operation.marketContextSnapshot?.marketContextId ?? "",
    );
    assert.ok(marketContextId);
    await client.query(
      `insert into unified_tokens (token_id, venue, market_id, side)
       values ($1, 'polymarket', $2, 'YES')`,
      [marketContextId, marketId],
    );
    await testWorldCredit(client, await insertUser(client), eventId);
    const tokenB = opaque("consent");
    const quoteB = await createFundingQuoteInTransaction(
      client,
      quoteInput(userB, planB, tokenB),
    );
    const committedB = await commitFundingOperationInTransaction(
      client,
      commitInput(userB, quoteB.id, tokenB, planB),
    );
    await client.query("set constraints all immediate");
    await client.query("set constraints all deferred");

    const refundPlan = buildPlan();
    const refundToken = opaque("consent");
    const refundQuote = await createFundingQuoteInTransaction(
      client,
      quoteInput(userA, refundPlan, refundToken),
    );
    const refundOperation = await commitFundingOperationInTransaction(
      client,
      commitInput(userA, refundQuote.id, refundToken, refundPlan),
    );
    await client.query("set constraints all immediate");
    await client.query("set constraints all deferred");

    const historyPlan = buildPlan();
    const historyToken = opaque("consent");
    const historyQuote = await createFundingQuoteInTransaction(
      client,
      quoteInput(userA, historyPlan, historyToken),
    );
    await commitFundingOperationInTransaction(
      client,
      commitInput(userA, historyQuote.id, historyToken, historyPlan),
    );
    const historyStatements: string[] = [];
    const historyDb = {
      query: async (sql: string, values?: readonly unknown[]) => {
        historyStatements.push(sql);
        return client.query(sql, values as unknown[] | undefined);
      },
    };
    const projectedHistory = await listProjectedFundingOperationsForUser(
      historyDb as never,
      { limit: 100, now: new Date(), userId: userA },
    );
    assert.ok(
      projectedHistory.length >= 3,
      "history fixture must exercise a multi-operation page",
    );
    assert.equal(
      historyStatements.length,
      8,
      "ordinary history uses one operation query plus seven batched fact queries",
    );
    assert.match(
      historyStatements[1] ?? "",
      /operation_row\.id = any\(\$1::uuid\[\]\)/u,
      "history projection loads its immutable headers as one set",
    );
    assert.match(
      historyStatements[3] ?? "",
      /step\.operation_id = any\(\$1::uuid\[\]\)/u,
      "history projection loads every action/attempt fact as one set",
    );

    const destinationNow = new Date();
    const destinationInput = {
      userId: userA,
      networkId: ASSET.networkId,
      assetId: ASSET.assetId,
      assetDecimals: ASSET.decimals,
      addressCiphertext: "ciphertext:destination",
      addressLookupHmac: hash("d"),
      lookupKeyVersion: 1,
      validationEvidence: { owned: true },
      policyVersion: 1,
      expiresAt: new Date(destinationNow.getTime() + 60_000),
      now: destinationNow,
    };
    const destination = await registerFundingWithdrawalDestinationInTransaction(
      client,
      destinationInput,
    );
    assert.equal(destination.replayed, false);
    const destinationReplay =
      await registerFundingWithdrawalDestinationInTransaction(client, {
        ...destinationInput,
        addressCiphertext: "ciphertext:randomized-replay",
        validationEvidence: { owned: true, refreshed: true },
        expiresAt: new Date(destinationNow.getTime() + 120_000),
        now: new Date(destinationNow.getTime() + 10_000),
      });
    assert.equal(destinationReplay.replayed, true);
    assert.equal(destinationReplay.destination.id, destination.destination.id);
    assert.equal(
      destinationReplay.destination.addressCiphertext,
      "ciphertext:destination",
    );

    const renewedDestination =
      await registerFundingWithdrawalDestinationInTransaction(client, {
        ...destinationInput,
        addressCiphertext: "ciphertext:renewed-destination",
        validationEvidence: { owned: true, renewed: true },
        expiresAt: new Date(destinationNow.getTime() + 180_000),
        now: new Date(destinationNow.getTime() + 61_000),
      });
    assert.equal(renewedDestination.replayed, false);
    assert.notEqual(
      renewedDestination.destination.id,
      destination.destination.id,
    );
    const supersededDestination =
      await fetchFundingWithdrawalDestinationForUser(client as never, {
        userId: userA,
        destinationId: destination.destination.id,
      });
    assert.equal(supersededDestination?.addressCiphertext, null);
    assert.equal(supersededDestination?.revocationReason, "revalidated");
    assert.equal(
      await fetchFundingWithdrawalDestinationForUser(client as never, {
        userId: userB,
        destinationId: renewedDestination.destination.id,
      }),
      null,
    );
    await expectFundingError(
      revokeFundingWithdrawalDestinationInTransaction(client, {
        userId: userB,
        destinationId: renewedDestination.destination.id,
        reason: "idor-test",
        cryptoShred: true,
      }),
      "operation_not_found",
    );
    const revoked = await revokeFundingWithdrawalDestinationInTransaction(
      client,
      {
        userId: userA,
        destinationId: renewedDestination.destination.id,
        reason: "test_complete",
        cryptoShred: true,
      },
    );
    assert.equal(revoked.addressCiphertext, null);
    assert.equal(revoked.addressLookupHmac, hash("d"));
    await client.query("savepoint destination_ciphertext_restore");
    await assert.rejects(
      client.query(
        `
          update funding_withdrawal_destinations
          set address_ciphertext = 'ciphertext:restored'
          where id = $1
        `,
        [renewedDestination.destination.id],
      ),
    );
    await client.query("rollback to savepoint destination_ciphertext_restore");

    const stepResult = await client.query<{ id: string }>(
      `
        select id
        from funding_operation_steps
        where operation_id = $1 and ordinal = 0
      `,
      [committedA.operation.id],
    );
    const stepId = stepResult.rows[0]?.id;
    assert.ok(stepId);
    const attempt = await startFundingStepAttemptInTransaction(client, {
      operationId: committedA.operation.id,
      stepId,
      canonicalActionFingerprint: hash("b"),
      executorId: "synthetic-executor",
    });
    await expectFundingError(
      startFundingStepAttemptInTransaction(client, {
        operationId: committedA.operation.id,
        stepId,
        canonicalActionFingerprint: hash("b"),
        executorId: "synthetic-executor",
      }),
      "invalid_state_transition",
    );
    const ambiguous = await finishFundingStepAttemptInTransaction(client, {
      attemptId: attempt.id,
      outcome: "ambiguous",
      broadcastMayHaveOccurred: true,
      referenceKind: "transaction",
      receiptRefCiphertext: "ciphertext:tx",
      receiptRefLookupHmac: hash("e"),
      lookupKeyVersion: 1,
      actualCosts: { gasRaw: "100" },
    });
    assert.equal(ambiguous.broadcastMayHaveOccurred, true);
    await expectFundingError(
      startFundingStepAttemptInTransaction(client, {
        operationId: committedA.operation.id,
        stepId,
        canonicalActionFingerprint: hash("b"),
        executorId: "synthetic-executor",
      }),
      "invalid_state_transition",
    );
    await client.query(
      `update funding_operation_steps
          set state = 'submitted'
        where id = $1 and operation_id = $2 and state = 'planned'`,
      [stepId, committedA.operation.id],
    );
    await applyFundingStepReceiptEvidenceInTransaction(client, {
      operationId: committedA.operation.id,
      stepId,
      attemptId: ambiguous.id,
      networkId: ASSET.networkId,
      receipt: {
        status: "finalized",
        actionMatch: true,
        ledgerHeight: "100",
        blockHash: hash("ambiguous-attempt-finalized-block"),
        canonical: true,
        failureCode: null,
        evidence: { transactionHash: opaque("ambiguous-attempt-tx") },
      },
    });

    const succeededStepResult = await client.query<{ id: string }>(
      `
        select id
        from funding_operation_steps
        where operation_id = $1 and ordinal = 0
      `,
      [committedB.operation.id],
    );
    const succeededStepId = succeededStepResult.rows[0]?.id;
    assert.ok(succeededStepId);
    const succeededAttempt = await startFundingStepAttemptInTransaction(
      client,
      {
        operationId: committedB.operation.id,
        stepId: succeededStepId,
        canonicalActionFingerprint: hash("b"),
        executorId: "synthetic-executor",
      },
    );
    await expectFundingError(
      finishFundingStepAttemptInTransaction(client, {
        attemptId: succeededAttempt.id,
        outcome: "succeeded",
        broadcastMayHaveOccurred: true,
        referenceKind: "transaction",
        receiptRefCiphertext: "ciphertext:succeeded-tx",
        receiptRefLookupHmac: hash("1"),
        lookupKeyVersion: 1,
        actualCosts: { gasRaw: "50" },
      }),
      "invalid_state_transition",
    );
    await client.query("savepoint attempt_broadcast_shape");
    await assert.rejects(
      client.query(
        `
          update funding_operation_step_attempts
          set outcome = 'succeeded',
              broadcast_may_have_occurred = true,
              reference_kind = 'transaction',
              receipt_ref_ciphertext = 'ciphertext:succeeded-tx',
              receipt_ref_lookup_hmac = $2,
              lookup_key_version = 1,
              actual_costs = '{"gasRaw":"50"}'::jsonb,
              finished_at = now()
          where id = $1
        `,
        [succeededAttempt.id, hash("1")],
      ),
    );
    await client.query("rollback to savepoint attempt_broadcast_shape");
    await finishFundingStepAttemptInTransaction(client, {
      attemptId: succeededAttempt.id,
      outcome: "succeeded",
      broadcastMayHaveOccurred: false,
      referenceKind: "transaction",
      receiptRefCiphertext: "ciphertext:succeeded-tx",
      receiptRefLookupHmac: hash("1"),
      lookupKeyVersion: 1,
      actualCosts: { gasRaw: "50" },
    });
    await expectFundingError(
      startFundingStepAttemptInTransaction(client, {
        operationId: committedB.operation.id,
        stepId: succeededStepId,
        canonicalActionFingerprint: hash("b"),
        executorId: "synthetic-executor",
      }),
      "invalid_state_transition",
    );
    await client.query(
      `
        update funding_operation_step_attempts
        set receipt_ref_ciphertext = null
        where id = $1
      `,
      [succeededAttempt.id],
    );
    await client.query("savepoint attempt_ciphertext_restore");
    await assert.rejects(
      client.query(
        `
          update funding_operation_step_attempts
          set receipt_ref_ciphertext = 'ciphertext:restored'
          where id = $1
        `,
        [succeededAttempt.id],
      ),
    );
    await client.query("rollback to savepoint attempt_ciphertext_restore");

    const segmentResult = await client.query<{ id: string }>(
      `
        select id
        from funding_operation_segments
        where operation_id = $1
      `,
      [committedA.operation.id],
    );
    const segmentId = segmentResult.rows[0]?.id;
    assert.ok(segmentId);
    const providerRequest = await upsertFundingProviderRequestInTransaction(
      client,
      {
        operationId: committedA.operation.id,
        segmentId,
        requestKind: "initial",
        requestRefCiphertext: "ciphertext:provider-request",
        requestRefLookupHmac: hash("f"),
        rawStatus: "created",
        discoverySource: "synthetic-test",
        lookupKeyVersion: 1,
      },
    );
    assert.equal(providerRequest.replayed, false);
    const providerReplay = await upsertFundingProviderRequestInTransaction(
      client,
      {
        operationId: committedA.operation.id,
        segmentId,
        requestKind: "initial",
        requestRefCiphertext: "ciphertext:provider-request",
        requestRefLookupHmac: hash("f"),
        rawStatus: "pending",
        discoverySource: "synthetic-test",
        lookupKeyVersion: 1,
      },
    );
    assert.equal(providerReplay.id, providerRequest.id);
    assert.equal(providerReplay.replayed, true);
    await expectFundingError(
      upsertFundingProviderRequestInTransaction(client, {
        operationId: committedA.operation.id,
        segmentId,
        requestKind: "initial",
        requestRefCiphertext: "ciphertext:different",
        requestRefLookupHmac: hash("f"),
        rawStatus: "pending",
        discoverySource: "synthetic-test",
        lookupKeyVersion: 1,
      }),
      "idempotency_conflict",
    );
    await client.query("savepoint provider_request_identity");
    await assert.rejects(
      client.query(
        `
          update funding_provider_requests
          set discovery_source = 'rewritten'
          where id = $1
        `,
        [providerRequest.id],
      ),
    );
    await client.query("rollback to savepoint provider_request_identity");

    const routeObservationId = await startFundingRouteObservationInTransaction(
      client,
      {
        userId: userA,
        operationId: committedA.operation.id,
        routeKeyHmac: hash("7"),
        routeKeyVersion: 1,
        providerId: "synthetic",
        adapterVersion: 1,
        amountBand: "test",
        policyRevision: "wp3-test",
      },
    );
    await client.query("savepoint route_observation_shape");
    await assert.rejects(
      client.query(
        `
          update funding_route_observations
          set outcome = 'succeeded'
          where id = $1
        `,
        [routeObservationId],
      ),
    );
    await client.query("rollback to savepoint route_observation_shape");
    await expectFundingError(
      finishFundingRouteObservationInTransaction(client, {
        userId: userB,
        routeObservationId,
        outcome: "succeeded",
        latencyStages: { totalMs: 10 },
        refundObserved: false,
        recoveryRequired: false,
      }),
      "invalid_state_transition",
    );
    await client.query("savepoint route_observation_identity");
    await assert.rejects(
      client.query(
        `
          update funding_route_observations
          set provider_id = 'rewritten'
          where id = $1
        `,
        [routeObservationId],
      ),
    );
    await client.query("rollback to savepoint route_observation_identity");
    await finishFundingRouteObservationInTransaction(client, {
      userId: userA,
      routeObservationId,
      outcome: "succeeded",
      latencyStages: { totalMs: 10 },
      refundObserved: false,
      recoveryRequired: false,
    });
    await expectFundingError(
      finishFundingRouteObservationInTransaction(client, {
        userId: userA,
        routeObservationId,
        outcome: "failed",
        latencyStages: { totalMs: 20 },
        refundObserved: false,
        recoveryRequired: false,
      }),
      "invalid_state_transition",
    );

    const sourceObservation = await ingestFundingObservationInTransaction(
      client,
      {
        discoverySource: "webhook",
        observation: {
          operationId: committedA.operation.id,
          segmentId,
          kind: "source_debit",
          networkId: ASSET.networkId,
          assetId: ASSET.assetId,
          assetDecimals: ASSET.decimals,
          txHash: opaque("source-tx"),
          eventIndex: "0",
          fromAddress: "0xsource",
          toAddress: "0xrouter",
          rawAmount: "1000000",
          observedAt: new Date(),
          ledgerHeight: "100",
          blockHash: opaque("block"),
          finalityStatus: "finalized",
          finalizedAt: new Date(),
        },
      },
    );
    assert.equal(sourceObservation.replayed, false);
    const sourceReplay = await ingestFundingObservationInTransaction(client, {
      discoverySource: "polling",
      observation: {
        operationId: committedA.operation.id,
        segmentId,
        kind: "source_debit",
        networkId: ASSET.networkId,
        assetId: ASSET.assetId,
        assetDecimals: ASSET.decimals,
        txHash: sourceObservation.observation.txHash,
        eventIndex: "0",
        fromAddress: "0xsource",
        toAddress: "0xrouter",
        rawAmount: "1000000",
        observedAt: sourceObservation.observation.observedAt,
        ledgerHeight: "100",
        blockHash: sourceObservation.observation.blockHash,
        finalityStatus: "finalized",
        finalizedAt: sourceObservation.observation.finalizedAt,
      },
    });
    assert.equal(sourceReplay.replayed, true);
    await client.query(
      `
        update funding_observations
        set metadata = metadata || '{"confirmations":12}'::jsonb
        where id = $1
      `,
      [sourceObservation.observation.id],
    );
    await client.query("savepoint observation_finalized_at");
    await assert.rejects(
      client.query(
        `
          update funding_observations
          set finalized_at = finalized_at + interval '1 second'
          where id = $1
        `,
        [sourceObservation.observation.id],
      ),
    );
    await client.query("rollback to savepoint observation_finalized_at");
    await client.query("savepoint observation_metadata");
    await assert.rejects(
      client.query(
        `
          update funding_observations
          set metadata = jsonb_set(
            metadata,
            '{discoverySource}',
            '"polling"'::jsonb
          )
          where id = $1
        `,
        [sourceObservation.observation.id],
      ),
    );
    await client.query("rollback to savepoint observation_metadata");
    await expectFundingError(
      allocateFundingObservationInTransaction(client, {
        operationId: committedB.operation.id,
        segmentId: null,
        kind: "source_debit",
        networkId: ASSET.networkId,
        assetId: ASSET.assetId,
        assetDecimals: ASSET.decimals,
        txHash: sourceObservation.observation.txHash,
        eventIndex: "0",
        fromAddress: "0xsource",
        toAddress: "0xrouter",
        rawAmount: "1000000",
        observedAt: new Date(),
        ledgerHeight: "100",
        blockHash: sourceObservation.observation.blockHash,
        finalityStatus: "finalized",
        finalizedAt: new Date(),
      }),
      "ambiguous_duplicate_observation",
    );
    await expectFundingError(
      allocateFundingObservationInTransaction(client, {
        operationId: committedA.operation.id,
        segmentId,
        kind: "source_debit",
        networkId: ASSET.networkId,
        assetId: ASSET.assetId,
        assetDecimals: 18,
        txHash: sourceObservation.observation.txHash,
        eventIndex: "0",
        fromAddress: "0xsource",
        toAddress: "0xrouter",
        rawAmount: "1000000",
        observedAt: new Date(),
        ledgerHeight: "100",
        blockHash: sourceObservation.observation.blockHash,
        finalityStatus: "finalized",
        finalizedAt: new Date(),
      }),
      "ambiguous_duplicate_observation",
    );
    await expectFundingError(
      allocateFundingObservationInTransaction(client, {
        operationId: committedA.operation.id,
        segmentId,
        kind: "source_debit",
        networkId: ASSET.networkId,
        assetId: "erc20:0x0000000000000000000000000000000000000002",
        assetDecimals: ASSET.decimals,
        txHash: sourceObservation.observation.txHash,
        eventIndex: "0",
        fromAddress: "0xsource",
        toAddress: "0xrouter",
        rawAmount: "1000000",
        observedAt: new Date(),
        ledgerHeight: "100",
        blockHash: sourceObservation.observation.blockHash,
        finalityStatus: "finalized",
        finalizedAt: new Date(),
      }),
      "ambiguous_duplicate_observation",
    );

    await ingestFundingObservationInTransaction(client, {
      discoverySource: "chain_rpc",
      observation: {
        operationId: committedA.operation.id,
        segmentId,
        kind: "source_credit",
        networkId: ASSET.networkId,
        assetId: ASSET.assetId,
        assetDecimals: ASSET.decimals,
        txHash: opaque("source-credit-before-debit"),
        eventIndex: "0",
        fromAddress: "0xsender",
        toAddress: "0xsource",
        rawAmount: "1000000",
        observedAt: new Date(),
        ledgerHeight: "99",
        blockHash: opaque("source-credit-block"),
        finalityStatus: "finalized",
        finalizedAt: new Date(),
      },
    });
    const refundSourceSegmentResult = await client.query<{ id: string }>(
      `
        select id
        from funding_operation_segments
        where operation_id = $1
      `,
      [refundOperation.operation.id],
    );
    const refundSourceSegmentId = refundSourceSegmentResult.rows[0]?.id;
    assert.ok(refundSourceSegmentId);
    await ingestFundingObservationInTransaction(client, {
      discoverySource: "chain_rpc",
      observation: {
        operationId: refundOperation.operation.id,
        segmentId: refundSourceSegmentId,
        kind: "source_credit",
        networkId: ASSET.networkId,
        assetId: ASSET.assetId,
        assetDecimals: ASSET.decimals,
        txHash: opaque("source-credit-only"),
        eventIndex: "0",
        fromAddress: "0xsender",
        toAddress: "0xsource",
        rawAmount: "1000000",
        observedAt: new Date(),
        ledgerHeight: "98",
        blockHash: opaque("source-credit-only-block"),
        finalityStatus: "finalized",
        finalizedAt: new Date(),
      },
    });

    const factsBeforeReducer = await loadFundingAccountValueFacts(
      client as never,
      userA,
    );
    const availability = factsBeforeReducer.availability.find(
      (row) => row.componentId === planA.operation.sourceSnapshot?.componentId,
    );
    assert.equal(availability?.reservedRaw, "0");
    assert.equal(availability?.submittedDebitRaw, "1000000");
    assert.equal(factsBeforeReducer.inTransit.length, 1);
    assert.equal(
      factsBeforeReducer.inTransit[0]?.operationId,
      committedA.operation.id,
    );
    assert.equal(factsBeforeReducer.inTransit[0]?.amount.raw, "1000000");

    const staleComponent: ValuedAssetComponent = {
      componentId: String(planA.operation.sourceSnapshot?.componentId),
      location: {
        kind: "wallet",
        locationId: String(planA.operation.sourceSnapshot?.locationId),
        accountId: userA,
        asset: ASSET,
        details: {},
      },
      amount: money("2000000"),
      category: "cash",
      estimatedUsd: {
        value: "2.000000",
        asOf: new Date().toISOString(),
        priceSource: "test",
        confidence: "high",
        policyId: "test",
      },
      observedAt: new Date(
        sourceObservation.observation.observedAt.getTime() - 1_000,
      ).toISOString(),
      observationFreshness: "fresh",
      observationError: null,
      valuationEligibility: "included",
      executionEligibility: "eligible",
      reasonCodes: [],
    };
    const suppressed = applyFundingSourceDebitSuppression(
      [staleComponent],
      factsBeforeReducer.inTransit,
    );
    assert.equal(suppressed[0]?.amount.raw, "1000000");
    assert.equal(suppressed[0]?.estimatedUsd?.value, "1");

    await client.query("savepoint direct_pusd_account_value");
    await client.query(
      `update funding_operations set version = version + 1,
         support_metadata = support_metadata ||
             jsonb_build_object('preparationKind', 'polymarket_direct_pusd_v1')
       where id = $1`,
      [committedA.operation.id],
    );
    const sourceFact = sourceObservation.observation;
    await allocateFundingObservationInTransaction(client, {
      operationId: committedA.operation.id,
      segmentId: sourceFact.segmentId,
      kind: "venue_readiness",
      networkId: ASSET.networkId,
      assetId: ASSET.assetId,
      assetDecimals: ASSET.decimals,
      txHash: sourceFact.txHash,
      eventIndex: "venue-readiness",
      fromAddress: "0xsender",
      toAddress: "0xvenue",
      rawAmount: "1000000",
      observedAt: sourceFact.observedAt,
      ledgerHeight: sourceFact.ledgerHeight,
      blockHash: sourceFact.blockHash,
      finalityStatus: "finalized",
      finalizedAt: sourceFact.finalizedAt,
      metadata: {},
    });
    const settledDirect = await loadFundingAccountValueFacts(client, userA);
    assert.equal(settledDirect.inTransit.length, 0);
    const directAvailability = settledDirect.availability.find(
      (row) => row.componentId === staleComponent.componentId,
    );
    assert.equal(directAvailability?.submittedDebitRaw, "0");
    assert.equal(directAvailability?.directDebits[0]?.amount.raw, "1000000");
    assert.equal(
      applyFundingSourceDebitSuppression(
        [staleComponent],
        settledDirect.sourceDebits,
      )[0]?.amount.raw,
      "1000000",
      "settled direct pUSD is not in transit, but still suppresses the stale source snapshot",
    );
    await client.query("rollback to savepoint direct_pusd_account_value");

    const sourceReduction = await reduceFundingOperationInTransaction(client, {
      operationId: committedA.operation.id,
    });
    assert.deepEqual(sourceReduction.finalState, {
      status: "in_progress",
      stage: "source_observed",
    });
    const operationAfterSource = await fetchFundingOperationForUser(
      client as never,
      {
        userId: userA,
        operationId: committedA.operation.id,
      },
    );
    assert.equal(operationAfterSource?.requestedSourceAmount?.raw, "1000000");
    assert.equal(operationAfterSource?.actualSourceAmount?.raw, "1000000");
    const segmentAfterSource = await client.query<{
      actual_input: { raw?: string } | null;
      status: string;
    }>(
      `
        select status, actual_input
        from funding_operation_segments
        where id = $1
      `,
      [segmentId],
    );
    assert.equal(segmentAfterSource.rows[0]?.status, "submitted");
    assert.equal(segmentAfterSource.rows[0]?.actual_input?.raw, "1000000");
    await expectFundingError(
      writeFundingOperationLifecycleProjectionCacheInTransaction(client, {
        operationId: committedA.operation.id,
        expectedVersion: Number(operationAfterSource?.version),
        state: {
          status: "in_progress",
          stage: "source_observed",
        },
        actualSourceAmount: money("999999"),
        now: new Date(),
      }),
      "actual_amount_conflict",
    );
    const reservationA = await client.query<{
      id: string;
      state: string;
    }>(
      `
        select id, state
        from balance_reservations
        where operation_id = $1 and mode = 'subtract_available'
      `,
      [committedA.operation.id],
    );
    assert.equal(reservationA.rows[0]?.state, "released");
    await expectFundingError(
      releaseFundingReservationInTransaction(client, {
        reservationId: String(reservationA.rows[0]?.id),
        outcomeReason: "duplicate_release",
      }),
      "invalid_state_transition",
    );

    await ingestFundingObservationInTransaction(client, {
      discoverySource: "chain_rpc",
      observation: {
        operationId: committedA.operation.id,
        segmentId,
        kind: "destination_credit",
        networkId: ASSET.networkId,
        assetId: ASSET.assetId,
        assetDecimals: ASSET.decimals,
        txHash: opaque("destination-tx"),
        eventIndex: "0",
        fromAddress: "0xrouter",
        toAddress: "0xdestination",
        rawAmount: "990000",
        observedAt: new Date(),
        ledgerHeight: "101",
        blockHash: opaque("block"),
        finalityStatus: "finalized",
        finalizedAt: new Date(),
      },
    });
    const completed = await reduceFundingOperationInTransaction(client, {
      operationId: committedA.operation.id,
    });
    assert.deepEqual(completed.finalState, {
      status: "completed",
      stage: "terminal",
    });
    const factsAfterCompletion = await loadFundingAccountValueFacts(
      client as never,
      userA,
    );
    assert.equal(
      factsAfterCompletion.availability.find(
        (row) =>
          row.componentId === planA.operation.sourceSnapshot?.componentId,
      ),
      undefined,
    );
    assert.equal(
      factsAfterCompletion.inTransit.some(
        (row) => row.operationId === committedA.operation.id,
      ),
      false,
    );
    const completedOperation = await fetchFundingOperationForUser(
      client as never,
      {
        userId: userA,
        operationId: committedA.operation.id,
      },
    );
    assert.ok(completedOperation?.completedAt);
    const terminalPatchedAt = new Date(
      completedOperation.completedAt.getTime() + 60_000,
    );
    const terminalMetadataPatch =
      await writeFundingOperationLifecycleProjectionCacheInTransaction(client, {
        operationId: committedA.operation.id,
        expectedVersion: completedOperation.version,
        state: {
          status: "completed",
          stage: "terminal",
        },
        supportMetadataPatch: {
          terminalReconciliationCheckedAt: terminalPatchedAt.toISOString(),
        },
        now: terminalPatchedAt,
      });
    assert.equal(
      terminalMetadataPatch.completedAt?.toISOString(),
      completedOperation.completedAt.toISOString(),
    );
    const segmentAfterDestination = await client.query<{
      actual_output: { raw?: string } | null;
      status: string;
    }>(
      `
        select status, actual_output
        from funding_operation_segments
        where id = $1
      `,
      [segmentId],
    );
    assert.equal(segmentAfterDestination.rows[0]?.status, "succeeded");
    assert.equal(segmentAfterDestination.rows[0]?.actual_output?.raw, "990000");
    await client.query("savepoint segment_actual_output");
    await assert.rejects(
      client.query(
        `
          update funding_operation_segments
          set actual_output = jsonb_set(actual_output, '{raw}', '"1"'::jsonb)
          where id = $1
        `,
        [segmentId],
      ),
    );
    await client.query("rollback to savepoint segment_actual_output");
    await client.query(
      `
        update funding_operation_segments
        set provider_quote_ref_ciphertext = null
        where id = $1
      `,
      [segmentId],
    );
    await client.query("savepoint segment_ciphertext_restore");
    await assert.rejects(
      client.query(
        `
          update funding_operation_segments
          set provider_quote_ref_ciphertext = 'ciphertext:restored'
          where id = $1
        `,
        [segmentId],
      ),
    );
    await client.query("rollback to savepoint segment_ciphertext_restore");

    const syntheticReorgAt = new Date();
    await advanceFundingObservationFinalityInTransaction(client, {
      observationId: sourceObservation.observation.id,
      expectedFinality: "finalized",
      nextFinality: "reorged",
      reorgedAt: syntheticReorgAt,
      metadataPatch: { reason: "synthetic_reorg" },
    });
    await client.query("savepoint observation_reorged_at");
    await assert.rejects(
      client.query(
        `
          update funding_observations
          set reorged_at = reorged_at + interval '1 second'
          where id = $1
        `,
        [sourceObservation.observation.id],
      ),
    );
    await client.query("rollback to savepoint observation_reorged_at");
    const reorgResult = await reduceFundingOperationInTransaction(client, {
      operationId: committedA.operation.id,
    });
    assert.equal(reorgResult.reorgBlockedByTerminalState, false);
    assert.deepEqual(reorgResult.finalState, {
      status: "recovery_required",
      stage: "source_action",
    });

    const refundSegment = await client.query<{ id: string }>(
      `
        select id
        from funding_operation_segments
        where operation_id = $1
      `,
      [refundOperation.operation.id],
    );
    await ingestFundingObservationInTransaction(client, {
      discoverySource: "polling",
      observation: {
        operationId: refundOperation.operation.id,
        segmentId: refundSegment.rows[0]?.id ?? null,
        kind: "refund_credit",
        networkId: ASSET.networkId,
        assetId: ASSET.assetId,
        assetDecimals: ASSET.decimals,
        txHash: opaque("refund-tx"),
        eventIndex: "0",
        fromAddress: "0xrouter",
        toAddress: "0xsource",
        rawAmount: "1000000",
        observedAt: new Date(),
        ledgerHeight: "102",
        blockHash: opaque("block"),
        finalityStatus: "finalized",
        finalizedAt: new Date(),
      },
    });
    const refunded = await reduceFundingOperationInTransaction(client, {
      operationId: refundOperation.operation.id,
    });
    assert.deepEqual(refunded.finalState, {
      status: "refunded",
      stage: "terminal",
    });
    assert.equal(refunded.terminal, true);
    const refundedSegment = await client.query<{ status: string }>(
      `
        select status
        from funding_operation_segments
        where operation_id = $1
      `,
      [refundOperation.operation.id],
    );
    assert.equal(refundedSegment.rows[0]?.status, "refunded");

    const segmentB = await client.query<{ id: string }>(
      `
        select id
        from funding_operation_segments
        where operation_id = $1
      `,
      [committedB.operation.id],
    );
    await ingestFundingObservationInTransaction(client, {
      discoverySource: "venue_api",
      observation: {
        operationId: committedB.operation.id,
        segmentId: segmentB.rows[0]?.id ?? null,
        kind: "destination_credit",
        networkId: ASSET.networkId,
        assetId: ASSET.assetId,
        assetDecimals: ASSET.decimals,
        txHash: opaque("trade-shortfall-destination"),
        eventIndex: "0",
        fromAddress: "0xrouter",
        toAddress: "0xvenue",
        rawAmount: "990000",
        observedAt: new Date(),
        ledgerHeight: "103",
        blockHash: opaque("block"),
        finalityStatus: "finalized",
        finalizedAt: new Date(),
      },
    });
    const readyForConsumer = await reduceFundingOperationInTransaction(client, {
      operationId: committedB.operation.id,
    });
    assert.deepEqual(readyForConsumer.finalState, {
      status: "ready",
      stage: "ready_for_consumer",
    });
    const readySegment = await client.query<{ status: string }>(
      `
        select status
        from funding_operation_segments
        where operation_id = $1
      `,
      [committedB.operation.id],
    );
    assert.equal(readySegment.rows[0]?.status, "succeeded");
    const reservationB = await client.query<{
      expires_at: Date;
      id: string;
      raw_amount: string;
    }>(
      `
        select id, raw_amount, expires_at
        from balance_reservations
        where operation_id = $1 and mode = 'settled_for_consumer'
      `,
      [committedB.operation.id],
    );
    const reservationBRow = reservationB.rows[0];
    assert.ok(reservationBRow);
    const reservationBId = reservationBRow.id;
    assert.equal(reservationBRow.raw_amount, "990000");
    const handoffId = crypto.randomUUID();
    const handoffPlanFingerprint = hash("a");
    const handoffIntent = await client.query<{ id: string }>(
      `insert into telegram_trade_intents (
         telegram_user_id,
         user_id,
         action,
         venue,
         market_id,
         side,
         amount_usd,
         delivery_mode,
         status,
         funding_operation_id,
         funding_reservation_id,
         result,
         expires_at,
         idempotency_key
       )
       values (
         $1, $2, 'buy', 'polymarket', $3, 'YES', 1,
         'app_handoff', 'funding', $4::uuid, $5::uuid, $6::jsonb,
         clock_timestamp() + interval '30 minutes', $7
       )
       returning id::text`,
      [
        userBTelegramUserId,
        userB,
        marketId,
        committedB.operation.id,
        reservationBId,
        JSON.stringify({
          appHandoffExecution: {
            committedAt: new Date().toISOString(),
            handoffId,
            version: 2,
          },
          appHandoffFunding: {
            handoffId,
            operationId: committedB.operation.id,
            version: 2,
          },
          appHandoffFundingReady: {
            handoffId,
            operationId: committedB.operation.id,
            reservationId: reservationBId,
            version: 2,
          },
        }),
        `handoff-funding-consumer:${crypto.randomUUID()}`,
      ],
    );
    const handoffIntentId = handoffIntent.rows[0]?.id;
    assert.ok(handoffIntentId);
    await client.query(
      `insert into telegram_app_handoffs (
         id, trade_intent_id, user_id, telegram_user_id, token_hash, state,
         plan_fingerprint, policy_revision, authority_fingerprint,
         quote_snapshot, plan_snapshot, expires_at, claimed_at,
         claimed_by_user_id, committed_at
       ) values (
         $1::uuid, $2::uuid, $3::uuid, $4, $5, 'committed', $6,
         'policy-funding', $7, '{}'::jsonb, $8::jsonb,
         clock_timestamp() + interval '30 minutes', clock_timestamp(),
         $3::uuid, clock_timestamp()
       )`,
      [
        handoffId,
        handoffIntentId,
        userB,
        userBTelegramUserId,
        hash("b"),
        handoffPlanFingerprint,
        hash("c"),
        JSON.stringify({
          kind: "funding",
          trade: {
            action: "buy",
            amountUsd: 1,
            controllerWalletAddress:
              "0x00000000000000000000000000000000000000b1",
            marketId,
            maxSpendUsd: 1,
            minReceiveShares: null,
            outcomeTokenId: marketContextId,
            venue: "polymarket",
          },
          version: 2,
        }),
      ],
    );
    const consumerIntent = buildFundingTradeConsumerIntent({
      venueId: "polymarket",
      marketId,
      marketContextId,
      spend: { asset: ASSET, raw: "1000000" },
    });
    assert.deepEqual(
      await assertFundingReservationReadyForTrade(client as never, {
        userId: userB,
        link: {
          operationId: committedB.operation.id,
          reservationId: reservationBId,
        },
        intent: consumerIntent,
      }),
      {
        rawAmount: "990000",
        expiresAt: reservationBRow.expires_at,
      },
    );
    await expectFundingError(
      assertFundingReservationReadyForTrade(client as never, {
        userId: userB,
        link: {
          operationId: committedB.operation.id,
          reservationId: reservationBId,
        },
        intent: buildFundingTradeConsumerIntent({
          venueId: "polymarket",
          marketId,
          marketContextId,
          spend: { asset: ASSET, raw: "990000" },
        }),
      }),
      "invalid_state_transition",
    );
    await expectFundingError(
      consumeFundingReservationForLinkedConsumerInTransaction(client, {
        userId: userB,
        reservationId: reservationBId,
        consumer: {
          kind: "execution",
          executionId: crypto.randomUUID(),
        },
        outcomeReason: "unlinked_consumer",
      }),
      "operation_not_found",
    );
    await client.query("savepoint wrong_trade_consumer_scope");
    const wrongConsumer = await client.query<{ id: string }>(
      `
        insert into executions (
          user_id,
          wallet_address,
          venue,
          unified_market_id,
          side,
          tx_signature,
          status,
          funding_operation_id,
          funding_reservation_id
        )
        values ($1, $2, 'limitless', $3, 'SELL', $4, 'confirmed', $5, $6)
        returning id
      `,
      [
        userB,
        "0x00000000000000000000000000000000000000b1",
        opaque("wrong-market"),
        opaque("wrong-consumer"),
        committedB.operation.id,
        reservationBId,
      ],
    );
    await expectFundingError(
      consumeFundingReservationForLinkedConsumerInTransaction(client, {
        userId: userB,
        reservationId: reservationBId,
        consumer: {
          kind: "execution",
          executionId: String(wrongConsumer.rows[0]?.id),
        },
        outcomeReason: "wrong_trade_scope",
      }),
      "operation_not_found",
    );
    await client.query("rollback to savepoint wrong_trade_consumer_scope");
    const tradeExecutionReference = opaque("trade-execution");
    const tradeClaimInput = {
      userId: userB,
      operationId: committedB.operation.id,
      reservationId: reservationBId,
      venueId: "polymarket",
      marketId,
      executionPath: "polymarket_clob",
      idempotencyKey: `polymarket-clob:${tradeExecutionReference}`,
      canonicalFingerprint: hash("t"),
      consumerIntent,
      externalReference: tradeExecutionReference,
    } as const;
    const handoffFundingClaimInput = {
      ...tradeClaimInput,
      assertCurrentScope: async () => true,
      binding: {
        handoffId,
        planFingerprint: handoffPlanFingerprint,
      },
      submission: {
        action: "buy" as const,
        executionKind: "clob" as const,
        marketId,
        outcomeTokenId: marketContextId,
        receiveRaw: "1",
        signer: "0x00000000000000000000000000000000000000b1",
        spendRaw: "1000000",
        venue: "polymarket" as const,
      },
    } as const;
    await assert.rejects(
      claimFundingTradeAttemptInTransaction(client, tradeClaimInput),
      (error: unknown) => {
        assert.ok(error instanceof FundingTradeAttemptError);
        assert.equal(error.code, "sealed_handoff_required");
        return true;
      },
    );
    await client.query("savepoint cancelled_handoff_claim_fence");
    await client.query(
      `update telegram_trade_intents
          set status = 'cancelled'
        where id = $1::uuid`,
      [handoffIntentId],
    );
    await assert.rejects(
      claimFundingTradeAttemptInTransaction(client, tradeClaimInput),
      (error: unknown) => {
        assert.ok(error instanceof FundingTradeAttemptError);
        assert.equal(error.code, "sealed_handoff_required");
        return true;
      },
      "a cancelled sealed handoff must keep its reservation fenced until cleanup",
    );
    await client.query("rollback to savepoint cancelled_handoff_claim_fence");
    await client.query(
      `update telegram_trade_intents
          set status = 'external_handoff',
              error_code = 'external_handoff_required',
              error_message = 'The confirmed Buy continues in the Hunch Mini App.'
        where id = $1::uuid`,
      [handoffIntentId],
    );
    await client.query("savepoint direct_pusd_account_fence");
    await client.query(
      `update funding_operations
          set support_metadata = support_metadata ||
              jsonb_build_object('preparationKind', 'polymarket_direct_pusd_v1'),
              version = version + 1
        where id = $1`,
      [committedB.operation.id],
    );
    const directClaim = { ...tradeClaimInput, allowTelegramAppHandoffV2: true };
    for (const venueAccountRef of [
      undefined,
      "0x0000000000000000000000000000000000009999",
    ]) {
      await assert.rejects(
        claimFundingTradeAttemptInTransaction(client, {
          ...directClaim,
          venueAccountRef,
        }),
        (error: unknown) =>
          error instanceof FundingTradeAttemptError &&
          error.code === "reservation_unavailable",
      );
    }
    assert.equal(
      (
        await claimFundingTradeAttemptInTransaction(client, {
          ...directClaim,
          venueAccountRef: intendedFunder,
        })
      ).claimed,
      true,
    );
    await client.query("rollback to savepoint direct_pusd_account_fence");
    const tradeClaim =
      await claimTelegramAppHandoffV2FundedTradeAttemptInTransaction(
        client,
        handoffFundingClaimInput,
      );
    assert.equal(tradeClaim.claimed, true);
    const intentAtClaim = await client.query<{
      error_code: string | null;
      error_message: string | null;
      status: string;
      submit_started_at: Date | null;
    }>(
      `select error_code, error_message, status, submit_started_at
       from telegram_trade_intents
       where id = $1::uuid`,
      [handoffIntentId],
    );
    assert.equal(intentAtClaim.rows[0]?.status, "executing");
    assert.equal(intentAtClaim.rows[0]?.error_code, null);
    assert.equal(intentAtClaim.rows[0]?.error_message, null);
    assert.ok(
      intentAtClaim.rows[0]?.submit_started_at,
      "the funded handoff claim must close Telegram cancellation before provider submission",
    );
    const replayedTradeClaim =
      await claimTelegramAppHandoffV2FundedTradeAttemptInTransaction(client, {
        ...handoffFundingClaimInput,
        now: new Date(tradeClaim.attempt.claimedAt.getTime() + 1_000),
      });
    assert.equal(replayedTradeClaim.claimed, false);
    assert.equal(replayedTradeClaim.attempt.id, tradeClaim.attempt.id);
    const reclaimedTradeClaim =
      await claimTelegramAppHandoffV2FundedTradeAttemptInTransaction(client, {
        ...handoffFundingClaimInput,
        now: new Date(tradeClaim.attempt.claimLeaseUntil.getTime() + 1),
      });
    assert.equal(reclaimedTradeClaim.claimed, true);
    assert.equal(reclaimedTradeClaim.reason, "reclaimed_before_submission");
    assert.notEqual(
      reclaimedTradeClaim.attempt.claimToken,
      tradeClaim.attempt.claimToken,
    );
    const fundingResolvedAfterExpiry = new Date(
      reservationBRow.expires_at.getTime() + 1_000,
    );
    await client.query("savepoint expired_prebroadcast_claim");
    const expiredPrebroadcastClaim = await reduceFundingOperationInTransaction(
      client,
      {
        operationId: committedB.operation.id,
        now: fundingResolvedAfterExpiry,
      },
    );
    assert.deepEqual(expiredPrebroadcastClaim.finalState, {
      status: "completed",
      stage: "terminal",
    });
    const releasedPrebroadcastReservation = await client.query<{
      state: string;
    }>("select state from balance_reservations where id = $1", [
      reservationBId,
    ]);
    assert.equal(releasedPrebroadcastReservation.rows[0]?.state, "released");
    await client.query("rollback to savepoint expired_prebroadcast_claim");
    const startedTrade =
      await markFundingTradeAttemptSubmissionStartedInTransaction(client, {
        userId: userB,
        operationId: committedB.operation.id,
        reservationId: reservationBId,
        attemptId: tradeClaim.attempt.id,
        claimToken: reclaimedTradeClaim.attempt.claimToken,
      });
    assert.equal(startedTrade.state, "submission_started");
    await client.query("savepoint ambiguous_attempt_survives_expiry");
    const operationBeforeTradeEvidence = await client.query<{
      version: number;
    }>(
      `select version::int as version
         from funding_operations
        where id = $1::uuid`,
      [committedB.operation.id],
    );
    const versionBeforeTradeEvidence =
      operationBeforeTradeEvidence.rows[0]?.version;
    assert.ok(Number.isSafeInteger(versionBeforeTradeEvidence));
    await recordFundingTradeAttemptOutcomeInTransaction(client, {
      userId: userB,
      attemptId: tradeClaim.attempt.id,
      outcome: "ambiguous",
      externalReference: tradeExecutionReference,
      errorCode: "provider_response_unknown",
      broadcastMayHaveOccurred: true,
      operationSupportMetadataPatch: {
        fixtureTradeSubmissionEvidence: { version: 1 },
      },
    });
    const operationAfterTradeEvidence = await client.query<{
      evidence_version: number | null;
      version: number;
    }>(
      `select version::int as version,
              (support_metadata -> 'fixtureTradeSubmissionEvidence' ->> 'version')::int
                as evidence_version
         from funding_operations
        where id = $1::uuid`,
      [committedB.operation.id],
    );
    assert.deepEqual(operationAfterTradeEvidence.rows[0], {
      evidence_version: 1,
      version: (versionBeforeTradeEvidence as number) + 1,
    });
    const retainedAfterExpiry = await reduceFundingOperationInTransaction(
      client,
      {
        operationId: committedB.operation.id,
        now: fundingResolvedAfterExpiry,
      },
    );
    assert.deepEqual(retainedAfterExpiry.finalState, {
      status: "ready",
      stage: "ready_for_consumer",
    });
    const activeAfterExpiry = await client.query<{ state: string }>(
      "select state from balance_reservations where id = $1",
      [reservationBId],
    );
    assert.equal(activeAfterExpiry.rows[0]?.state, "active");
    const lateExecution = await storeExecutionInTransaction(client, {
      userId: userB,
      walletAddress: "0x00000000000000000000000000000000000000b1",
      venue: "polymarket",
      unifiedMarketId: marketId,
      side: "BUY",
      status: "confirmed",
      txSignature: tradeExecutionReference,
      fundingReservation: {
        operationId: committedB.operation.id,
        reservationId: reservationBId,
      },
      fundingTradeAttemptId: tradeClaim.attempt.id,
      fundingResolvedAt: fundingResolvedAfterExpiry,
    });
    assert.equal(lateExecution.funding_operation_id, committedB.operation.id);
    const consumedAfterLateEvidence = await client.query<{
      operation_status: string;
      reservation_state: string;
    }>(
      `select operation.status as operation_status,
              reservation.state as reservation_state
         from funding_operations operation
         join balance_reservations reservation
           on reservation.operation_id = operation.id
        where reservation.id = $1`,
      [reservationBId],
    );
    assert.deepEqual(consumedAfterLateEvidence.rows[0], {
      operation_status: "completed",
      reservation_state: "consumed",
    });
    await client.query(
      "rollback to savepoint ambiguous_attempt_survives_expiry",
    );
    await client.query("savepoint terminal_no_fill_order");
    await storeOrderInTransaction(client, {
      userId: userB,
      walletAddress: "0x00000000000000000000000000000000000000b1",
      venue: "limitless",
      venueOrderId: tradeExecutionReference,
      tokenId: marketContextId,
      side: "BUY",
      orderType: "FOK",
      price: 0.5,
      size: 2,
      status: "expired",
      errorMessage: "Limitless market order was not filled.",
      rawError: null,
    });
    const noFillFundingState = await client.query<{
      attempt_state: string;
      reservation_state: string;
    }>(
      `select trade_attempt.state as attempt_state,
              funding_reservation.state as reservation_state
         from funding_trade_attempts trade_attempt
         join balance_reservations funding_reservation
           on funding_reservation.id = trade_attempt.reservation_id
        where trade_attempt.id = $1::uuid`,
      [tradeClaim.attempt.id],
    );
    assert.deepEqual(noFillFundingState.rows[0], {
      attempt_state: "submission_started",
      reservation_state: "active",
    });
    await client.query("rollback to savepoint terminal_no_fill_order");
    await client.query("savepoint handoff_funding_definitive_failure");
    await recordFundingTradeAttemptOutcomeInTransaction(client, {
      userId: userB,
      attemptId: tradeClaim.attempt.id,
      outcome: "definitive_failure",
      errorCode: "trade_no_fill",
      broadcastMayHaveOccurred: true,
    });
    await releaseFundingReservationForAbandonedTradeInTransaction(client, {
      userId: userB,
      link: {
        operationId: committedB.operation.id,
        reservationId: reservationBId,
      },
      outcomeReason: "trade_no_fill",
      handoffFailure: {
        code: "trade_no_fill",
        message: "The venue did not fill the Buy.",
      },
    });
    const intentAfterDefinitiveFailure = await client.query<{
      error_code: string | null;
      status: string;
    }>(
      `select status, error_code
         from telegram_trade_intents
        where id = $1::uuid`,
      [handoffIntentId],
    );
    assert.deepEqual(intentAfterDefinitiveFailure.rows[0], {
      error_code: "trade_no_fill",
      status: "failed",
    });
    await client.query(
      "rollback to savepoint handoff_funding_definitive_failure",
    );
    await expectFundingError(
      releaseFundingReservationForAbandonedTradeInTransaction(client, {
        userId: userB,
        link: {
          operationId: committedB.operation.id,
          reservationId: reservationBId,
        },
        outcomeReason: "concurrent_cancel",
      }),
      "trade_submission_reconciling",
    );
    await client.query("savepoint funded_handoff_immediate_fill");
    const fundedOrder = await storeOrderInTransaction(client, {
      userId: userB,
      walletAddress: "0x00000000000000000000000000000000000000b1",
      venue: "polymarket",
      venueOrderId: opaque("funded-handoff-order"),
      tokenId: marketContextId,
      side: "BUY",
      orderType: "FOK",
      price: 0.5,
      size: 2,
      status: "filled",
      errorMessage: null,
      rawError: null,
      orderHash: opaque("funded-handoff-order-hash"),
      fundingReservation: {
        operationId: committedB.operation.id,
        reservationId: reservationBId,
      },
      fundingTradeAttemptId: tradeClaim.attempt.id,
      filledAt: fundingResolvedAfterExpiry,
    });
    const filledHandoffIntent = await client.query<{
      order_id: string | null;
      status: string;
      venue_order_id: string | null;
    }>(
      `select order_id::text, status, venue_order_id
         from telegram_trade_intents
        where id = $1::uuid`,
      [handoffIntentId],
    );
    assert.deepEqual(filledHandoffIntent.rows[0], {
      order_id: fundedOrder.order.id,
      status: "filled",
      venue_order_id: fundedOrder.order.venue_order_id,
    });
    await client.query("rollback to savepoint funded_handoff_immediate_fill");
    const executionInput = {
      userId: userB,
      walletAddress: "0x00000000000000000000000000000000000000b1",
      venue: "polymarket",
      unifiedMarketId: marketId,
      side: "BUY",
      status: "confirmed",
      txSignature: tradeExecutionReference,
      fundingReservation: {
        operationId: committedB.operation.id,
        reservationId: reservationBId,
      },
      fundingTradeAttemptId: tradeClaim.attempt.id,
      fundingResolvedAt: fundingResolvedAfterExpiry,
    } as const;
    const execution = await storeExecutionInTransaction(client, executionInput);
    assert.equal(execution.funding_operation_id, committedB.operation.id);
    assert.equal(execution.funding_reservation_id, reservationBId);
    const replayedExecution = await storeExecutionInTransaction(
      client,
      executionInput,
    );
    assert.equal(replayedExecution.id, execution.id);
    const advancedHandoffIntent = await client.query<{
      execution_id: string | null;
      result: unknown;
      status: string;
      venue_order_id: string | null;
    }>(
      `select execution_id::text, result, status, venue_order_id
         from telegram_trade_intents
        where id = $1::uuid`,
      [handoffIntentId],
    );
    assert.equal(advancedHandoffIntent.rows[0]?.status, "submitted");
    assert.equal(advancedHandoffIntent.rows[0]?.execution_id, execution.id);
    assert.equal(
      advancedHandoffIntent.rows[0]?.venue_order_id,
      tradeExecutionReference,
    );
    assert.deepEqual(
      (advancedHandoffIntent.rows[0]?.result as Record<string, unknown>)
        ?.appHandoffTradeExecution,
      {
        attemptId: tradeClaim.attempt.id,
        consumerKind: "execution",
        consumerRef: execution.id,
        externalReference: tradeExecutionReference,
        operationId: committedB.operation.id,
        reservationId: reservationBId,
        state: "accepted",
        version: 2,
      },
      "the shared consumer boundary advances the exact v2 intent with its durable attempt",
    );
    const consumed = await client.query<{
      consumer_kind: string | null;
      consumer_ref: string | null;
      state: string;
    }>(
      `
        select state, consumer_kind, consumer_ref
        from balance_reservations
        where id = $1
      `,
      [reservationBId],
    );
    assert.equal(consumed.rows[0]?.state, "consumed");
    assert.equal(consumed.rows[0]?.consumer_kind, "execution");
    assert.equal(consumed.rows[0]?.consumer_ref, execution.id);
    const consumedOperation = await fetchFundingOperationForUser(
      client as never,
      {
        userId: userB,
        operationId: committedB.operation.id,
      },
    );
    assert.deepEqual(
      {
        stage: consumedOperation?.progressStage,
        status: consumedOperation?.status,
      },
      { stage: "terminal", status: "completed" },
    );
    const sourceReservationsAfterConsumerResolution = await client.query<{
      state: string;
    }>(
      `
        select state
        from balance_reservations
        where operation_id = $1
          and mode <> 'settled_for_consumer'
      `,
      [committedB.operation.id],
    );
    assert.deepEqual(
      sourceReservationsAfterConsumerResolution.rows.map((row) => row.state),
      ["released"],
      "a completed shortfall cannot keep subtracting its pre-route source from later funding plans",
    );

    await client.query(
      `
        update funding_reconciliation_jobs
        set due_at = now() + interval '1 day'
        where operation_id <> $1::uuid
      `,
      [committedB.operation.id],
    );
    const leaseNow = new Date();
    const workerA = await claimFundingReconciliationJobsInTransaction(client, {
      leaseOwner: "worker-a",
      limit: 10,
      leaseSeconds: 5,
      now: leaseNow,
    });
    assert.equal(
      workerA.length,
      1,
      "the lease assertion must only expose this fixture's reconciliation job",
    );
    assert.equal(workerA[0]?.operationId, committedB.operation.id);
    const blockedWorker = await claimFundingReconciliationJobsInTransaction(
      client,
      {
        leaseOwner: "worker-b",
        limit: 10,
        leaseSeconds: 5,
        now: leaseNow,
      },
    );
    assert.equal(blockedWorker.length, 0);

    await wakeFundingReconciliationInTransaction(client, {
      operationId: committedB.operation.id,
      dueAt: leaseNow,
      priority: 10,
    });
    const leaseAfterDuplicateWake = await client.query<{
      count: string;
      lease_token: string | null;
      status: string;
    }>(
      `
        select
          count(*)::text as count,
          min(lease_token::text) as lease_token,
          min(status) as status
        from funding_reconciliation_jobs
        where operation_id = $1
      `,
      [committedB.operation.id],
    );
    assert.equal(leaseAfterDuplicateWake.rows[0]?.count, "1");
    assert.equal(leaseAfterDuplicateWake.rows[0]?.status, "leased");
    assert.equal(
      leaseAfterDuplicateWake.rows[0]?.lease_token,
      workerA[0]?.leaseToken,
    );

    const renewedWorkerA = await renewFundingReconciliationLease(
      client as never,
      {
        jobId: String(workerA[0]?.jobId),
        leaseOwner: "worker-a",
        leaseToken: String(workerA[0]?.leaseToken),
        leaseSeconds: 5,
        now: new Date(leaseNow.getTime() + 1_000),
      },
    );
    assert.ok(
      renewedWorkerA.leaseUntil.getTime() >
        Number(workerA[0]?.leaseUntil.getTime()),
    );
    const stillBlockedAfterOriginalExpiry =
      await claimFundingReconciliationJobsInTransaction(client, {
        leaseOwner: "worker-b",
        limit: 10,
        leaseSeconds: 5,
        now: new Date(
          (workerA[0]?.leaseUntil.getTime() ?? leaseNow.getTime()) + 1,
        ),
      });
    assert.equal(stillBlockedAfterOriginalExpiry.length, 0);

    const workerB = await claimFundingReconciliationJobsInTransaction(client, {
      leaseOwner: "worker-b",
      limit: 10,
      leaseSeconds: 5,
      now: new Date(renewedWorkerA.leaseUntil.getTime() + 1),
    });
    assert.equal(workerB.length, 1);
    assert.equal(workerB[0]?.operationId, committedB.operation.id);
    await wakeFundingReconciliationInTransaction(client, {
      operationId: committedB.operation.id,
      dueAt: leaseNow,
      wakeDuringLease: false,
    });
    const pollerWake = await client.query(
      `select due_at from funding_reconciliation_jobs where operation_id = $1`,
      [committedB.operation.id],
    );
    assert.equal(
      pollerWake.rows[0]?.due_at,
      Infinity,
      "a poller must not self-wake its current lease",
    );
    await wakeFundingReconciliationInTransaction(client, {
      operationId: committedB.operation.id,
      dueAt: leaseNow,
    });
    assert.notEqual(workerB[0]?.leaseToken, workerA[0]?.leaseToken);
    await expectFundingError(
      finishFundingReconciliationLease(client as never, {
        jobId: String(workerA[0]?.jobId),
        leaseOwner: "worker-a",
        leaseToken: String(workerA[0]?.leaseToken),
        result: { kind: "completed" },
      }),
      "lease_lost",
    );
    await finishFundingReconciliationLease(client as never, {
      jobId: String(workerB[0]?.jobId),
      leaseOwner: "worker-b",
      leaseToken: String(workerB[0]?.leaseToken),
      result: {
        kind: "requeue",
        dueAt: new Date(leaseNow.getTime() + 60_000),
      },
      now: leaseNow,
    });
    const preservedWake = await client.query<{ due_at: Date }>(
      `select due_at from funding_reconciliation_jobs where operation_id = $1`,
      [committedB.operation.id],
    );
    assert.equal(
      preservedWake.rows[0]?.due_at.getTime(),
      leaseNow.getTime(),
      "finishing the old lease must not overwrite a report wake with recovery backoff",
    );
    await wakeFundingReconciliationInTransaction(client, {
      operationId: committedB.operation.id,
      dueAt: leaseNow,
    });
    await wakeFundingReconciliationInTransaction(client, {
      operationId: committedB.operation.id,
      dueAt: leaseNow,
    });
    const workerC = await claimFundingReconciliationJobsInTransaction(client, {
      leaseOwner: "worker-c",
      limit: 10,
      leaseSeconds: 5,
      now: leaseNow,
    });
    assert.equal(workerC.length, 1);
    assert.equal(workerC[0]?.attemptCount, 3);
    await finishFundingReconciliationLease(client as never, {
      jobId: String(workerC[0]?.jobId),
      leaseOwner: "worker-c",
      leaseToken: String(workerC[0]?.leaseToken),
      result: { kind: "requeue", dueAt: new Date(leaseNow.getTime() + 60_000) },
      now: leaseNow,
    });
    const idleSchedule = await client.query(
      `select due_at from funding_reconciliation_jobs where operation_id = $1`,
      [committedB.operation.id],
    );
    assert.equal(
      idleSchedule.rows[0]?.due_at.getTime(),
      leaseNow.getTime() + 60_000,
      "without a new wake the normal backoff must remain effective",
    );
    await wakeFundingReconciliationInTransaction(client, {
      operationId: committedB.operation.id,
      dueAt: leaseNow,
    });
    const [finishingWorker] = await claimFundingReconciliationJobsInTransaction(
      client,
      {
        leaseOwner: "finishing-worker",
        limit: 1,
        leaseSeconds: 5,
        now: leaseNow,
      },
    );
    assert.ok(finishingWorker);
    await wakeFundingReconciliationInTransaction(client, {
      operationId: committedB.operation.id,
      dueAt: leaseNow,
    });
    await finishFundingReconciliationLease(client as never, {
      ...finishingWorker,
      result: { kind: "completed" },
      now: leaseNow,
    });
    const wakeAtCompletion = await client.query(
      `select status, completed_at from funding_reconciliation_jobs where operation_id = $1`,
      [committedB.operation.id],
    );
    assert.equal(
      wakeAtCompletion.rows[0]?.status,
      "scheduled",
      "completion must not erase a concurrent external wake",
    );
    assert.equal(wakeAtCompletion.rows[0]?.completed_at, null);
    const [finalWorker] = await claimFundingReconciliationJobsInTransaction(
      client,
      { leaseOwner: "final-worker", limit: 1, leaseSeconds: 5, now: leaseNow },
    );
    assert.ok(finalWorker);
    await finishFundingReconciliationLease(client as never, {
      ...finalWorker,
      result: { kind: "completed" },
      now: leaseNow,
    });
    const finalJob = await client.query(
      `select status from funding_reconciliation_jobs where operation_id = $1`,
      [committedB.operation.id],
    );
    assert.equal(
      finalJob.rows[0]?.status,
      "completed",
      "without a new wake terminal work must stop",
    );

    const routeOnlyUser = await insertUser(client);
    const routeOnlyPlan = buildPlan({
      planKind: "already_available",
      includeStep: false,
    });
    const routeOnlyToken = opaque("consent");
    const routeOnlyQuote = await createFundingQuoteInTransaction(
      client,
      quoteInput(routeOnlyUser, routeOnlyPlan, routeOnlyToken),
    );
    const routeOnlyOperation = await commitFundingOperationInTransaction(
      client,
      commitInput(
        routeOnlyUser,
        routeOnlyQuote.id,
        routeOnlyToken,
        routeOnlyPlan,
      ),
    );
    await startFundingRouteObservationInTransaction(client, {
      userId: routeOnlyUser,
      operationId: routeOnlyOperation.operation.id,
      routeKeyHmac: hash("6"),
      routeKeyVersion: 1,
      providerId: "synthetic",
      adapterVersion: 1,
      amountBand: "deletion-test",
      policyRevision: "wp3-test",
    });
    const routeOnlyDeletion = await AuthService.deleteUser(
      routeOnlyUser,
      client,
    );
    assert.equal(routeOnlyDeletion.disposition, "deactivated");
    assert.equal(routeOnlyDeletion.activeMovement, true);
    assert.equal(routeOnlyDeletion.privyDeletionAllowed, false);
    assert.ok(
      routeOnlyDeletion.protectedReasons.includes("active_funding_movement"),
    );

    const disposableUser = await insertUser(client);
    const hardDeletion = await AuthService.deleteUser(disposableUser, client);
    assert.equal(hardDeletion.disposition, "hard_deleted");
    assert.equal(hardDeletion.activeMovement, false);
    const disposableUserCount = await client.query<{ count: string }>(
      "select count(*)::text as count from users where id = $1",
      [disposableUser],
    );
    assert.equal(disposableUserCount.rows[0]?.count, "0");

    const preparationUser = await insertUser(client);
    await client.query(
      `
        insert into funding_preparation_runs (
          user_id,
          request_fingerprint,
          request_snapshot,
          inspection_revision,
          status,
          expires_at
        )
        values ($1, $2, '{}'::jsonb, $3, 'action_required', now() + interval '1 hour')
      `,
      [preparationUser, hash("p"), "inspection-revision-test"],
    );
    const preparationDeletion = await AuthService.deleteUser(
      preparationUser,
      client,
    );
    assert.equal(preparationDeletion.disposition, "deactivated");
    assert.equal(preparationDeletion.activeMovement, false);
    assert.ok(
      preparationDeletion.protectedReasons.includes("funding_evidence"),
    );

    const retainedDeletion = await AuthService.deleteUser(userB, client);
    assert.equal(retainedDeletion.disposition, "deactivated");
    assert.equal(retainedDeletion.activeMovement, true);
    assert.equal(retainedDeletion.privyDeletionAllowed, false);
    assert.ok(retainedDeletion.protectedReasons.includes("funding_evidence"));
    const retainedUser = await client.query<{
      email: string | null;
      is_active: boolean;
      privy_deletion_pending: boolean;
      privy_user_id: string | null;
    }>(
      `
        select
          email,
          is_active,
          privy_deletion_pending,
          privy_user_id
        from users
        where id = $1
      `,
      [userB],
    );
    assert.equal(retainedUser.rows[0]?.is_active, false);
    assert.equal(retainedUser.rows[0]?.email, null);
    assert.equal(retainedUser.rows[0]?.privy_deletion_pending, true);
    assert.match(String(retainedUser.rows[0]?.privy_user_id), /^did:privy:/);
    await assert.rejects(
      AuthService.resolveExistingUserIdForPrivyLoginWithClient(client, {
        privyUserId: userBPrivyId,
        privyWallets: [],
        telegramAccount: null,
        email: null,
      }),
      /deactivated while retained financial activity/i,
    );
    const retainedOperationCount = await client.query<{ count: string }>(
      `
        select count(*)::text as count
        from funding_operations
        where user_id = $1
      `,
      [userB],
    );
    assert.equal(retainedOperationCount.rows[0]?.count, "1");

    await client.query("savepoint invalid_state");
    await assert.rejects(
      client.query(
        `
          update funding_operations
          set status = 'ready',
              progress_stage = 'routing',
              version = version + 1
          where id = $1
        `,
        [committedB.operation.id],
      ),
    );
    await client.query("rollback to savepoint invalid_state");

    await client.query("savepoint immutable_expiry");
    await assert.rejects(
      client.query(
        `
          update funding_operations
          set expires_at = expires_at + interval '1 minute',
              version = version + 1
          where id = $1
        `,
        [committedB.operation.id],
      ),
      /funding operation expiry is immutable/i,
    );
    await client.query("rollback to savepoint immutable_expiry");

    await client.query("savepoint second_segment");
    await assert.rejects(async () => {
      await client.query(
        `
            insert into funding_operation_segments (
              operation_id,
              ordinal,
              provider_id,
              adapter_id,
              adapter_version,
              segment_kind,
              status,
              source_snapshot,
              destination_target_snapshot,
              quoted_input,
              quoted_expected_output,
              quoted_min_output,
              lookup_key_version,
              quote_expires_at
            )
            values (
              $1, 1, 'synthetic', 'synthetic', 1, 'same_network_swap',
              'planned', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
              '{}'::jsonb, 1, now() + interval '1 hour'
            )
          `,
        [committedB.operation.id],
      );
      await client.query(
        "set constraints funding_operation_segments_shape immediate",
      );
    });
    await client.query("rollback to savepoint second_segment");

    const unknownLegacy = await client.query<{ count: string }>(
      `
        select count(*)::text as count
        from bridge_orders
        where adapter_version is null
          and lower(trim(status)) not in (
            'fulfilled', 'filled', 'completed', 'success', 'confirmed',
            'failed', 'reverted', 'error', 'expired', 'refunded',
            'cancelled', 'canceled'
          )
      `,
    );
    assert.equal(unknownLegacy.rows[0]?.count, "0");
  } finally {
    await client.query("rollback");
    client.release();
  }
}

async function testFundedLimitlessReconciliation(
  scenario: "race" | "delayed" | "legacy-timeout" | "amm",
): Promise<void> {
  const setup = await pool.connect();
  let userId = "";
  let operationId = "";
  let reservationId = "";
  let attemptId = "";
  let attemptClaimToken = "";
  let attemptClaimLeaseUntil = new Date(0);
  let intentId = "";
  let orderId = "";
  let quoteId = "";
  let eventId = "";
  let marketId = "";
  let tokenId = "";
  const clientOrderId = `hunch-${crypto.randomUUID().replaceAll("-", "")}`;
  let retainedSubmission: RetainedLimitlessClobSubmission | undefined;
  try {
    try {
      await setup.query("begin");
      userId = await insertUser(setup);
      eventId = opaque("limitless-lock-event");
      const venueMarketId = opaque("limitless-lock-market");
      marketId = `limitless:${venueMarketId}`;
      const rawTokenId = "123456789012345678901234567890123456789";
      tokenId = `limitless:${rawTokenId}`;
      await setup.query(
        `insert into unified_events (
         id, venue, venue_event_id, title, status, end_date
       ) values ($1, 'limitless', $2, 'Limitless lock event', 'ACTIVE',
                 now() + interval '1 day')`,
        [eventId, opaque("venue-event")],
      );
      await setup.query(
        `insert into unified_markets (
         id, venue, venue_market_id, event_id, title, status, market_type
       ) values ($1, 'limitless', $2, $3, 'Limitless lock market',
                 'ACTIVE', 'binary')`,
        [marketId, venueMarketId, eventId],
      );
      await setup.query(
        `insert into unified_tokens (token_id, venue, market_id, side)
       values ($1, 'limitless', $2, 'YES')`,
        [tokenId, marketId],
      );
      const basePlan = buildPlan({
        purpose: "trade_shortfall",
        venueId: "limitless",
        marketId,
        requestedCollateralRaw: "1000000",
      });
      const plan: FundingCommitPlan = {
        ...basePlan,
        operation: {
          ...basePlan.operation,
          marketContextSnapshot: {
            marketContextId: rawTokenId,
            marketId,
            venueId: "limitless",
            side: "BUY",
            collateralAsset: ASSET,
            requestedCollateralRaw: "1000000",
          },
        },
      };
      const consentToken = opaque("consent");
      const quote = await createFundingQuoteInTransaction(
        setup,
        quoteInput(userId, plan, consentToken),
      );
      quoteId = quote.id;
      const committed = await commitFundingOperationInTransaction(
        setup,
        commitInput(userId, quote.id, consentToken, plan),
      );
      operationId = committed.operation.id;
      const segment = await setup.query<{ id: string }>(
        `select id from funding_operation_segments
        where operation_id = $1 order by ordinal limit 1`,
        [operationId],
      );
      await ingestFundingObservationInTransaction(setup, {
        discoverySource: "venue_api",
        observation: {
          operationId,
          segmentId: segment.rows[0]?.id ?? null,
          kind: "destination_credit",
          networkId: ASSET.networkId,
          assetId: ASSET.assetId,
          assetDecimals: ASSET.decimals,
          txHash: opaque("destination-tx"),
          eventIndex: "0",
          fromAddress: "0xrouter",
          toAddress: "0xvenue",
          rawAmount: "990000",
          observedAt: new Date(),
          ledgerHeight: "1",
          blockHash: opaque("block"),
          finalityStatus: "finalized",
          finalizedAt: new Date(),
        },
      });
      await reduceFundingOperationInTransaction(setup, { operationId });
      const reservation = await setup.query<{ id: string }>(
        `select id from balance_reservations
        where operation_id = $1 and mode = 'settled_for_consumer'`,
        [operationId],
      );
      reservationId = reservation.rows[0]?.id ?? "";
      assert.ok(reservationId);
      const intent = await setup.query<{ id: string }>(
        `insert into telegram_trade_intents (
         telegram_user_id, user_id, action, venue, market_id, side,
         amount_usd, status, expires_at, idempotency_key,
         funding_operation_id, funding_reservation_id
       ) values ($1, $2, 'buy', 'limitless', $3, 'YES', 1,
                 'executing', now() + interval '30 minutes', $4, $5, $6)
       returning id`,
        [
          opaque("telegram-user"),
          userId,
          marketId,
          opaque("intent"),
          operationId,
          reservationId,
        ],
      );
      intentId = intent.rows[0]?.id ?? "";
      const consumerIntent = buildFundingTradeConsumerIntent({
        venueId: "limitless",
        marketId,
        marketContextId: rawTokenId,
        spend: { asset: ASSET, raw: "1000000" },
      });
      const claimInput = {
        userId,
        operationId,
        reservationId,
        venueId: "limitless",
        marketId,
        executionPath: "limitless_clob",
        idempotencyKey: opaque("trade-attempt"),
        canonicalFingerprint: hash("f"),
        consumerIntent,
        externalReference: clientOrderId,
      } as const;
      const missingFeeAllowance = new Error("fee allowance is missing");
      if (scenario === "amm") {
        const ammCall = {
          amountUsdRaw: consumerIntent.spend.raw,
          marketAddress: "0x" + "2".repeat(40),
          marketId,
          signer: "0x" + "3".repeat(40),
          tokenId,
          transactionData: "0x1234",
        };
        const ammClaim = {
          ...claimInput,
          executionPath: "limitless_amm" as const,
          canonicalFingerprint: fundedAmmFingerprint(ammCall),
          externalReference: null,
        };
        const simulationFailure = new Error("preflight failed");
        await assert.rejects(
          claimFundingTradeAttemptInTransaction(setup, {
            ...ammClaim,
            freshSubmissionError: simulationFailure,
          }),
          (error) => error === simulationFailure,
        );
        const amm = await claimFundingTradeAttemptInTransaction(
          setup,
          ammClaim,
        );
        assert.equal(amm.attempt.attemptNumber, 1);
        await markFundingTradeAttemptSubmissionStartedInTransaction(setup, {
          userId,
          operationId,
          reservationId,
          attemptId: amm.attempt.id,
          claimToken: amm.attempt.claimToken,
        });
        const unknownBuy = {
          userId,
          attemptId: amm.attempt.id,
          outcome: "ambiguous" as const,
          broadcastMayHaveOccurred: true,
        };
        await recordFundingTradeAttemptOutcomeInTransaction(setup, unknownBuy);
        const existingBuy = await claimFundingTradeAttemptInTransaction(setup, {
          ...ammClaim,
          freshSubmissionError: simulationFailure,
        });
        assert.equal(existingBuy.claimed, false);
        assert.equal(existingBuy.attempt.state, "ambiguous");
        assert.equal(
          await inspectStalledAmmBuy(setup, operationId, new Date()),
          null,
        );
        const afterExpiry = new Date(Date.now() + 24 * 60 * 60_000);
        assert.equal(
          await inspectStalledAmmBuy(setup, operationId, afterExpiry),
          "limitless_amm_missing_hash",
        );
        await setup.query(
          "update funding_reconciliation_jobs set priority=10000 where operation_id=$1",
          [operationId],
        );
        await setup.query("commit");
        const reconciliation = await runFundingReconciliationBatch(pool, {
          workerId: opaque("stalled-amm"),
          limit: 1,
          now: afterExpiry,
        });
        assert.equal(reconciliation.requeued, 1);
        const schedule = async () =>
          (
            await setup.query(
              "select due_at,last_error_code from funding_reconciliation_jobs where operation_id=$1",
              [operationId],
            )
          ).rows[0];
        const slowJob = await schedule();
        assert.equal(slowJob.last_error_code, "limitless_amm_missing_hash");
        assert.equal(slowJob.due_at.getTime() - afterExpiry.getTime(), 3600000);
        await recordFundingTradeAttemptOutcome(pool, {
          ...unknownBuy,
          externalReference: "0x" + "a".repeat(64),
        });
        assert.ok(
          (await schedule()).due_at <= new Date(),
          "late transaction evidence must wake the worker",
        );
        const rpc = {
          transaction: async () => ({
            chainId: 8453n,
            from: ammCall.signer,
            to: ammCall.marketAddress,
            value: 0n,
            data: ammCall.transactionData,
          }),
          receipt: async () => ({
            succeeded: true,
            blockNumber: 1,
            blockHash: "0x1",
            logs: [],
          }),
        };
        assert.equal(
          await inspectStalledAmmBuy(setup, operationId, afterExpiry, rpc),
          "limitless_amm_receipt_found",
        );
        assert.equal(
          await inspectStalledAmmBuy(setup, operationId, afterExpiry, {
            ...rpc,
            transaction: async () => ({
              ...(await rpc.transaction()),
              data: "0x1235",
            }),
          }),
          "limitless_amm_unverified_reference",
        );
        return;
      }
      await assert.rejects(
        claimFundingTradeAttemptInTransaction(setup, {
          ...claimInput,
          freshSubmissionError: missingFeeAllowance,
        }),
        (error) => error === missingFeeAllowance,
      );
      const claim = await claimFundingTradeAttemptInTransaction(
        setup,
        claimInput,
      );
      assert.equal(claim.attempt.attemptNumber, 1);
      await assert.rejects(
        claimFundingTradeAttemptInTransaction(setup, {
          ...claimInput,
          freshSubmissionError: missingFeeAllowance,
          now: new Date(claim.attempt.claimLeaseUntil.getTime() + 1),
        }),
        (error) => error === missingFeeAllowance,
      );
      await setup.query("savepoint limitless_reclaimed_reference");
      const reclaimed = await claimFundingTradeAttemptInTransaction(setup, {
        ...claimInput,
        externalReference: opaque("fresh-http-request-id"),
        now: new Date(claim.attempt.claimLeaseUntil.getTime() + 1),
      });
      assert.equal(reclaimed.claimed, true);
      assert.equal(reclaimed.attempt.id, claim.attempt.id);
      assert.equal(
        reclaimed.attempt.externalReference,
        clientOrderId,
        "dispatch must reuse durable client ID after a pre-submit lease expires",
      );
      await setup.query("rollback to savepoint limitless_reclaimed_reference");
      await setup.query("release savepoint limitless_reclaimed_reference");
      attemptId = claim.attempt.id;
      attemptClaimToken = claim.attempt.claimToken;
      attemptClaimLeaseUntil = claim.attempt.claimLeaseUntil;
      const signedFields = {
        maker: "0x00000000000000000000000000000000000000b1",
        signer: "0x00000000000000000000000000000000000000b1",
        taker: "0x0000000000000000000000000000000000000000",
        salt: "71",
        tokenId: rawTokenId,
        makerAmount: "1000000",
        takerAmount: "1",
        expiration: "0",
        nonce: "0",
        feeRateBps: scenario === "legacy-timeout" ? "300" : "0",
        side: "0",
        signatureType: "0",
      };
      retainedSubmission = {
        order: signedFields,
        context: buildLimitlessClobSubmissionContext(
          `0x${"2".repeat(40)}`,
          signedFields,
          scenario === "legacy-timeout" ? undefined : `0x${"3".repeat(40)}`,
        ),
      };
      assert.equal(
        await fetchFundingLimitlessClobSubmission(setup, claim.attempt),
        undefined,
      );
      const orderStructHash = limitlessClobOrderStructHash(signedFields);
      assert.ok(orderStructHash);
      assert.notEqual(orderStructHash, retainedSubmission.context.orderHash);
      const recoveryLookup = {
        userId,
        reservationId,
        signer: signedFields.signer,
        orderStructHash,
      };
      assert.equal(
        await findLimitlessFundedRecoveryId(setup, recoveryLookup),
        null,
      );
      await markFundingTradeAttemptSubmissionStartedInTransaction(setup, {
        userId,
        operationId,
        reservationId,
        attemptId,
        claimToken: claim.attempt.claimToken,
        ...(scenario === "legacy-timeout"
          ? {
              limitlessLegacyRecovery: {
                signer: signedFields.signer,
                orderStructHash,
              },
            }
          : { limitlessClobSubmission: retainedSubmission }),
      });
      const replay = await claimFundingTradeAttemptInTransaction(setup, {
        ...claimInput,
        freshSubmissionError: missingFeeAllowance,
      });
      assert.equal(replay.claimed, false);
      assert.equal(replay.attempt.id, claim.attempt.id);
      assert.equal(replay.attempt.state, "submission_started");
      assert.equal(replay.attempt.externalReference, clientOrderId);
      assert.equal(
        await findLimitlessFundedRecoveryId(setup, recoveryLookup),
        `hunch-funded-${attemptId}`,
      );
      for (const mismatch of [
        { userId: crypto.randomUUID() },
        { reservationId: crypto.randomUUID() },
        { signer: `0x${"f".repeat(40)}` },
        { orderStructHash: retainedSubmission.context.orderHash },
      ]) {
        assert.equal(
          await findLimitlessFundedRecoveryId(setup, {
            ...recoveryLookup,
            ...mismatch,
          }),
          null,
        );
      }
      assert.deepEqual(
        await readLimitlessFundedOrderStatus(setup, {
          userId,
          attemptId,
          signer: signedFields.signer,
        }),
        { recoveryState: "pending" },
      );
      assert.deepEqual(
        await readLimitlessFundedOrderStatus(setup, {
          userId,
          attemptId,
          signer: `0x${"f".repeat(40)}`,
        }),
        { recoveryState: "missing" },
      );
      if (scenario === "legacy-timeout") {
        const noteId = crypto.randomUUID();
        const copyId = crypto.randomUUID();
        const instrument = {
          venue: "limitless",
          marketId,
          tokenId,
          outcome: "YES",
          generation: "fixture-legacy",
          expiry: null,
        };
        await setup.query(
          `insert into ai_notes(id,note_key,note_type,title,description,producer_type,producer_run_id,source_kind,source_id,metrics,lineage)
           values($1::uuid,$1::text,'signal','Copy','Fixture','holder_research','fixture','market',$2,'{}','{}')`,
          [noteId, marketId],
        );
        await setup.query(
          `insert into copy_attributions(copier_user_id,source_ai_note_id,idempotency_key,
             payload_hash,prepared_fingerprint,provider_reference,source_snapshot,instrument,submission_started_at)
           values($1,$2,$3,$3,$3,$4,$5,$6,clock_timestamp())`,
          [
            userId,
            noteId,
            copyId,
            `limitless:clob:8453:${clientOrderId}`,
            {
              submission: {
                orderType: "FOK",
                limitlessClob: retainedSubmission,
              },
            },
            instrument,
          ],
        );
        const status = () => getCopyAttributionStatus(setup, userId, copyId);
        assert.equal((await status())?.state, "pending");
        const ambiguous = await recordFundingTradeAttemptOutcomeInTransaction(
          setup,
          {
            userId,
            attemptId,
            outcome: "ambiguous",
            broadcastMayHaveOccurred: true,
            externalReference: clientOrderId,
            errorCode: "limitless_submit_state_unknown",
            now: new Date(Date.now() - 6 * 60_000),
          },
        );
        assert.equal(
          await fetchFundingLimitlessClobSubmission(setup, ambiguous),
          undefined,
        );
        assert.equal((await status())?.state, "pending");
        await proveAmbiguousLimitlessTradeAttemptAbsentInTransaction(setup, {
          userId,
          attemptId,
          clientOrderId,
          expectedClaimToken: ambiguous.claimToken,
          minimumAgeMs: 5 * 60_000,
          operationSupportMetadataPatch: {
            limitlessTradeAbsenceProof: {
              clientOrderId,
              providerStatus: "not_found",
            },
          },
        });
        assert.deepEqual(
          await readLimitlessFundedOrderStatus(setup, {
            userId,
            attemptId,
            signer: signedFields.signer,
          }),
          { recoveryState: "failed" },
        );
        // Historical attempts did not save the new recovery marker.
        await setup.query(
          "update funding_operations set support_metadata=support_metadata-$2::text, version=version+1 where id=$1",
          [operationId, `limitlessLegacyClobRecoveryV1:${attemptId}`],
        );
        const recovered = await status();
        assert.equal(recovered?.state, "failed");
        assert.equal(recovered?.executionStatus, "failed");
        assert.equal(recovered?.purchaseRef, null);
        await setup.query(
          "update copy_attributions set instrument=$2 where idempotency_key=$1",
          [copyId, { ...instrument, marketId: "limitless:other-market" }],
        );
        assert.equal((await status())?.state, "pending");
        return;
      }
      assert.equal(
        await recoverFundingTradeAttemptForOrderInTransaction(setup, {
          userId,
          tokenId,
          venueId: "limitless",
          externalReferences: [clientOrderId],
        }),
        null,
        "provider history must leave a collateral attempt available for exact recovery",
      );
      await setup.query("savepoint limitless_no_order_id");
      const ambiguous = await recordFundingTradeAttemptOutcomeInTransaction(
        setup,
        {
          userId,
          attemptId,
          outcome: "ambiguous",
          broadcastMayHaveOccurred: true,
          externalReference: `0x${"5".repeat(64)}`,
          errorCode: "limitless_order_id_missing",
        },
      );
      assert.equal(ambiguous.externalReference, clientOrderId);
      assert.deepEqual(
        await fetchFundingLimitlessClobSubmission(setup, ambiguous),
        retainedSubmission,
      );
      await setup.query("rollback to savepoint limitless_no_order_id");
      const order = await setup.query<{ id: string }>(
        `insert into orders (
         user_id, wallet_address, venue, venue_order_id, token_id, side,
         order_type, price, size, status, filled_size, error_message, raw_error,
         funding_operation_id, funding_reservation_id
       ) values ($1, $2, 'limitless', $3, $4, 'BUY', 'FOK', null, null,
                 'submitted', 0, null, null, $5, $6)
       returning id`,
        [
          userId,
          "0x00000000000000000000000000000000000000b1",
          clientOrderId,
          tokenId,
          operationId,
          reservationId,
        ],
      );
      orderId = order.rows[0]?.id ?? "";
      assert.ok(intentId && attemptId && orderId);
      await setup.query("commit");
    } finally {
      await setup.query("rollback").catch(() => undefined);
      setup.release();
    }

    if (scenario === "delayed") {
      // Reproduce the submit handler's accepted-DELAYED state. No venue or RPC traffic.
      const acceptedAt = new Date(attemptClaimLeaseUntil.getTime() - 10_000);
      const providerOrderId = opaque("accepted-venue-order");
      await noteFundingLimitlessClobLocator(pool, {
        operationId,
        userId,
        attemptId,
        clientOrderId,
        providerOrderId,
        txHash: null,
      });
      const accepted = await recordFundingTradeAttemptOutcome(pool, {
        userId,
        attemptId,
        externalReference: clientOrderId,
        outcome: "ambiguous",
        broadcastMayHaveOccurred: true,
        now: acceptedAt,
      });
      await yieldLimitlessHistoryObservationLease(pool, accepted, acceptedAt);
      const run = (now: Date, response: "missing" | "conflicting") =>
        runLimitlessTradeAttemptReconciliationBatch(pool, {
          batchSize: 1,
          now,
          leaseSeconds: 30,
          config: {
            apiBase: "https://unused.invalid",
            hmacSecret: "unused",
            hmacTokenId: "unused",
          },
          lookup: async (ids) => {
            assert.deepEqual(ids, [clientOrderId]);
            return new Map([
              [
                clientOrderId,
                response === "missing"
                  ? { kind: "not_found" }
                  : {
                      kind: "found",
                      item: {
                        clientOrderId,
                        orderId: providerOrderId,
                        providerOrderId,
                        payload: {
                          order: { id: "different-nested-order" },
                          execution: { settlementStatus: "DELAYED" },
                        },
                      },
                    },
              ],
            ]);
          },
          readHistoryReceipt: async () => {
            throw new Error("No receipt expected");
          },
          readFreshHistory: async () => {
            throw new Error("No history expected on a new attempt");
          },
        });
      const retryAt = new Date(acceptedAt.getTime() + 3_000);
      const expectObservationLease = async (leaseUntil: Date) => {
        const { rows } = await pool.query(
          `select attempt.claim_lease_until, attempt.state as attempt_state,
          reservation.state as reservation_state, stored_order.status as order_status
          from funding_trade_attempts attempt
          join balance_reservations reservation on reservation.id=attempt.reservation_id
          join orders stored_order on stored_order.id=$2
          where attempt.id=$1`,
          [attemptId, orderId],
        );
        assert.deepEqual(rows[0], {
          claim_lease_until: leaseUntil,
          attempt_state: "ambiguous",
          reservation_state: "active",
          order_status: "submitted",
        });
      };
      assert.deepEqual(await run(acceptedAt, "missing"), {
        claimed: 1,
        requeued: 1,
        found: 0,
        provenAbsent: 0,
        failed: 0,
      });
      await expectObservationLease(retryAt);
      assert.equal(
        (await run(new Date(retryAt.getTime() - 1), "missing")).claimed,
        0,
      );
      assert.deepEqual(await run(retryAt, "conflicting"), {
        claimed: 1,
        requeued: 1,
        found: 0,
        provenAbsent: 0,
        failed: 0,
      });
      await expectObservationLease(new Date(retryAt.getTime() + 30_000));
      return;
    }

    const takeoverNow = new Date(attemptClaimLeaseUntil.getTime() + 1);
    const crashTakeover = await claimLimitlessTradeAttemptForReconciliation(
      pool,
      {
        attemptId,
        leaseSeconds: 30,
        now: takeoverNow,
        userId,
      },
    );
    assert.ok(crashTakeover);
    assert.notEqual(crashTakeover.claimToken, attemptClaimToken);
    assert.equal(crashTakeover.state, "ambiguous");
    assert.equal(crashTakeover.resolvedAt?.getTime(), takeoverNow.getTime());
    assert.deepEqual(
      await fetchFundingLimitlessClobSubmission(pool, crashTakeover),
      retainedSubmission,
    );
    assert.equal(
      await fetchFundingLimitlessClobSubmission(pool, {
        ...crashTakeover,
        externalReference: "different-order",
      }),
      null,
    );

    const mergeClient = await pool.connect();
    try {
      await mergeClient.query("begin");
      await mergeClient.query("savepoint funded_copy_no_fill_projection");
      assert.ok(retainedSubmission);
      const terminalLookup = {
        userId,
        clientOrderId,
        orderHash: retainedSubmission.context.orderHash,
      };
      assert.equal(
        await readLimitlessFundedCopyTerminalStatus(
          mergeClient,
          terminalLookup,
        ),
        null,
      );
      await proveAmbiguousLimitlessFokNoFillInTransaction(mergeClient, {
        userId,
        attemptId,
        clientOrderId,
        expectedClaimToken: crashTakeover.claimToken,
        now: takeoverNow,
      });
      assert.equal(
        await readLimitlessFundedCopyTerminalStatus(
          mergeClient,
          terminalLookup,
        ),
        "no_fill",
      );
      assert.deepEqual(
        await readLimitlessFundedOrderStatus(mergeClient, {
          userId,
          attemptId,
          signer: retainedSubmission.order.signer,
        }),
        { recoveryState: "no_fill" },
      );
      assert.equal(
        await readLimitlessFundedCopyTerminalStatus(mergeClient, {
          ...terminalLookup,
          orderHash: `0x${"f".repeat(64)}`,
        }),
        null,
      );
      assert.equal(
        await readLimitlessFundedCopyTerminalStatus(mergeClient, {
          ...terminalLookup,
          userId: crypto.randomUUID(),
        }),
        null,
      );
      await mergeClient.query(
        "rollback to savepoint funded_copy_no_fill_projection",
      );
      await mergeClient.query("savepoint exact_history_conflict");
      const historyTx = `0x${"b".repeat(64)}`;
      await mergeClient.query(
        `insert into orders (
          user_id,wallet_address,venue,venue_order_id,token_id,side,order_type,status,order_hash,order_payload
        ) values ($1,$2,'limitless',$3,$4,'BUY','FOK','filled',$5,$6::jsonb)`,
        [
          userId,
          retainedSubmission?.order.maker,
          `history:${historyTx}:0:buy-market`,
          tokenId,
          historyTx,
          { clientOrderId },
        ],
      );
      await mergeClient.query(
        "update funding_trade_attempts set resolved_at=$2 where id=$1",
        [attemptId, new Date(takeoverNow.getTime() - 6 * 60_000)],
      );
      await assert.rejects(
        proveAmbiguousLimitlessTradeAttemptAbsentInTransaction(mergeClient, {
          attemptId,
          clientOrderId,
          expectedClaimToken: crashTakeover.claimToken,
          minimumAgeMs: 5 * 60_000,
          now: takeoverNow,
          userId,
        }),
        (error) =>
          error instanceof FundingTradeAttemptError &&
          error.code === "limitless_history_conflict",
      );
      assert.equal(
        (
          await mergeClient.query(
            "select state from funding_trade_attempts where id=$1",
            [attemptId],
          )
        ).rows[0]?.state,
        "ambiguous",
      );
      const historyProviderId = crypto.randomUUID();
      await mergeClient.query(
        "update orders set order_payload=$2::jsonb where venue_order_id=$1 and user_id=$3",
        [
          `history:${historyTx}:0:buy-market`,
          JSON.stringify({ orderId: historyProviderId }),
          userId,
        ],
      );
      await noteFundingLimitlessClobLocator(mergeClient, {
        operationId,
        userId,
        attemptId,
        clientOrderId,
        providerOrderId: historyProviderId,
        txHash: null,
      });
      await assert.rejects(
        proveAmbiguousLimitlessTerminalRejectionInTransaction(mergeClient, {
          attemptId,
          clientOrderId,
          providerOrderId: historyProviderId,
          expectedClaimToken: crashTakeover.claimToken,
          now: takeoverNow,
          userId,
          errorCode: "limitless_exact_status_failed",
        }),
        (error) =>
          error instanceof FundingTradeAttemptError &&
          error.code === "limitless_history_conflict",
      );
      const readObservationLease = async () =>
        (
          await mergeClient.query<{ claim_lease_until: Date; state: string }>(
            "select claim_lease_until,state from funding_trade_attempts where id=$1",
            [attemptId],
          )
        ).rows[0];
      await yieldLimitlessHistoryObservationLease(
        mergeClient,
        { ...crashTakeover, claimToken: attemptClaimToken },
        takeoverNow,
      );
      assert.deepEqual(await readObservationLease(), {
        claim_lease_until: crashTakeover.claimLeaseUntil,
        state: "ambiguous",
      });
      const retryAt = new Date(takeoverNow.getTime() + 3_000);
      await yieldLimitlessHistoryObservationLease(
        mergeClient,
        crashTakeover,
        retryAt,
      );
      await yieldLimitlessHistoryObservationLease(
        mergeClient,
        crashTakeover,
        crashTakeover.claimLeaseUntil,
      );
      assert.deepEqual(await readObservationLease(), {
        claim_lease_until: retryAt,
        state: "ambiguous",
      });
      await mergeClient.query("rollback to savepoint exact_history_conflict");
      await mergeClient.query("update orders set status='open' where id=$1", [
        orderId,
      ]);
      const filledTx = `0x${"6".repeat(64)}`;
      const retainedLocatorTx = `0x${"7".repeat(64)}`;
      assert.ok(retainedSubmission);
      const exactFill = buildLimitlessReconciledOrderStoreInput(
        crashTakeover,
        {
          kind: "found",
          item: {
            clientOrderId,
            orderId: clientOrderId,
            providerOrderId: clientOrderId,
            payload: {
              status: "found",
              orderId: clientOrderId,
              data: {
                order: {
                  order: { status: "filled", signature: "0xnot-retained" },
                  execution: { transactionHash: filledTx },
                },
              },
            },
          },
        },
        new Date(),
        { ...retainedSubmission, locator: { txHash: retainedLocatorTx } },
      );
      assert.ok(exactFill);
      assert.equal(
        (
          await persistLimitlessReconciledOrderInTransaction(
            mergeClient,
            exactFill,
          )
        ).order.id,
        orderId,
      );
      const merged = (
        await mergeClient.query<{
          status: string;
          order_hash: string;
          filled_at: Date;
          order_payload: Record<string, unknown>;
        }>(
          `select status, order_hash, filled_at, order_payload from orders where id=$1`,
          [orderId],
        )
      ).rows[0];
      assert.equal(merged?.status, "filled");
      assert.equal(merged?.order_hash, filledTx);
      assert.ok(merged?.filled_at);
      assert.equal(
        (
          await mergeClient.query(
            "select 1 from limitless_position_projection_jobs where order_id=$1",
            [orderId],
          )
        ).rowCount,
        1,
        "funded status recovery persists repair work in the fill transaction",
      );
      assert.deepEqual(
        await readLimitlessFundedOrderStatus(mergeClient, {
          userId,
          attemptId,
          signer: retainedSubmission.order.signer,
        }),
        { recoveryState: "filled", orderId: clientOrderId },
      );
      const recoveredStructHash = limitlessClobOrderStructHash(
        retainedSubmission.order,
      );
      assert.ok(recoveredStructHash);
      assert.equal(
        await findLimitlessFundedRecoveryId(mergeClient, {
          userId,
          reservationId,
          signer: retainedSubmission.order.signer,
          orderStructHash: recoveredStructHash,
        }),
        `hunch-funded-${attemptId}`,
      );
      assert.deepEqual(
        limitlessClobFrozenContext(merged.order_payload),
        retainedSubmission?.context,
      );
      assert.ok(
        readLimitlessHistoryTxHashes(merged.order_payload).includes(
          retainedLocatorTx,
        ),
      );
      assert.equal(
        JSON.stringify(merged.order_payload).includes("0xnot-retained"),
        false,
      );
    } finally {
      await mergeClient.query("rollback");
      mergeClient.release();
    }

    const immediateAbsenceClient = await pool.connect();
    try {
      await immediateAbsenceClient.query("begin");
      await assert.rejects(
        () =>
          proveAmbiguousLimitlessTradeAttemptAbsentInTransaction(
            immediateAbsenceClient,
            {
              attemptId,
              clientOrderId,
              expectedClaimToken: crashTakeover.claimToken,
              minimumAgeMs: 5 * 60_000,
              userId,
              now: new Date(takeoverNow.getTime() + 1),
            },
          ),
        (error: unknown) =>
          error instanceof FundingTradeAttemptError &&
          error.code === "invalid_state",
      );
    } finally {
      await immediateAbsenceClient.query("rollback").catch(() => undefined);
      immediateAbsenceClient.release();
    }

    const matureNow = new Date(takeoverNow.getTime() + 5 * 60_000);
    const matureTakeover = await claimLimitlessTradeAttemptForReconciliation(
      pool,
      {
        attemptId,
        leaseSeconds: 30,
        now: matureNow,
        userId,
      },
    );
    assert.ok(matureTakeover);
    assert.notEqual(matureTakeover.claimToken, crashTakeover.claimToken);
    assert.equal(matureTakeover.resolvedAt?.getTime(), takeoverNow.getTime());

    for (const terminalStatus of ["rejected", "cancelled"] as const) {
      const terminalClient = await pool.connect();
      try {
        await terminalClient.query("begin");
        await proveAmbiguousLimitlessTerminalRejectionInTransaction(
          terminalClient,
          {
            attemptId,
            clientOrderId,
            errorCode: `limitless_exact_status_${terminalStatus}`,
            expectedClaimToken: matureTakeover.claimToken,
            userId,
            now: matureNow,
          },
        );
        await releaseFundingReservationForAbandonedTradeInTransaction(
          terminalClient,
          {
            userId,
            link: { operationId, reservationId },
            outcomeReason: "trade_rejected",
            now: matureNow,
          },
        );
        const terminalOutcome = await terminalClient.query<{
          attempt_state: string;
          reservation_state: string;
        }>(
          `select trade_attempt.state as attempt_state,
                reservation.state as reservation_state
           from funding_trade_attempts trade_attempt
           join balance_reservations reservation
             on reservation.id = trade_attempt.reservation_id
          where trade_attempt.id = $1`,
          [attemptId],
        );
        assert.deepEqual(terminalOutcome.rows[0], {
          attempt_state: "definitive_failure",
          reservation_state: "released",
        });
      } finally {
        await terminalClient.query("rollback").catch(() => undefined);
        terminalClient.release();
      }
    }

    const matureAbsenceClient = await pool.connect();
    try {
      await matureAbsenceClient.query("begin");
      const operationBeforeAbsenceEvidence = await matureAbsenceClient.query<{
        version: number;
      }>(
        `select version::int as version
           from funding_operations
          where id = $1::uuid`,
        [operationId],
      );
      const versionBeforeAbsenceEvidence =
        operationBeforeAbsenceEvidence.rows[0]?.version;
      assert.ok(Number.isSafeInteger(versionBeforeAbsenceEvidence));
      await proveAmbiguousLimitlessTradeAttemptAbsentInTransaction(
        matureAbsenceClient,
        {
          attemptId,
          clientOrderId,
          expectedClaimToken: matureTakeover.claimToken,
          minimumAgeMs: 5 * 60_000,
          operationSupportMetadataPatch: {
            fixtureExactStatusAbsenceEvidence: { version: 1 },
          },
          userId,
          now: matureNow,
        },
      );
      const operationAfterAbsenceEvidence = await matureAbsenceClient.query<{
        evidence_version: number | null;
        version: number;
      }>(
        `select version::int as version,
                (support_metadata -> 'fixtureExactStatusAbsenceEvidence' ->> 'version')::int
                  as evidence_version
           from funding_operations
          where id = $1::uuid`,
        [operationId],
      );
      assert.deepEqual(operationAfterAbsenceEvidence.rows[0], {
        evidence_version: 1,
        version: (versionBeforeAbsenceEvidence as number) + 1,
      });
      await releaseFundingReservationForAbandonedTradeInTransaction(
        matureAbsenceClient,
        {
          userId,
          link: { operationId, reservationId },
          outcomeReason: "trade_not_accepted",
          now: matureNow,
        },
      );
      const terminalInsideProof = await matureAbsenceClient.query<{
        attempt_state: string;
        reservation_state: string;
      }>(
        `select trade_attempt.state as attempt_state,
              reservation.state as reservation_state
         from funding_trade_attempts trade_attempt
         join balance_reservations reservation
           on reservation.id = trade_attempt.reservation_id
        where trade_attempt.id = $1`,
        [attemptId],
      );
      assert.deepEqual(terminalInsideProof.rows[0], {
        attempt_state: "definitive_failure",
        reservation_state: "released",
      });
    } finally {
      // Keep the mature lease for the takeover race below while proving that a
      // mature exact absence would release atomically.
      await matureAbsenceClient.query("rollback").catch(() => undefined);
      matureAbsenceClient.release();
    }

    const consumerClient = await pool.connect();
    const proofClient = await pool.connect();
    try {
      await consumerClient.query("begin");
      await proofClient.query("begin");
      await consumerClient.query("set local lock_timeout = '5s'");
      await proofClient.query("set local lock_timeout = '5s'");
      const proof = (async () => {
        try {
          await proveAmbiguousLimitlessTradeAttemptAbsentInTransaction(
            proofClient,
            {
              attemptId,
              clientOrderId,
              expectedClaimToken: attemptClaimToken,
              minimumAgeMs: 1,
              userId,
              now: new Date(matureNow.getTime() + 1),
            },
          );
          await releaseFundingReservationForAbandonedTradeInTransaction(
            proofClient,
            {
              userId,
              link: { operationId, reservationId },
              outcomeReason: "trade_not_accepted",
              now: new Date(matureNow.getTime() + 1),
            },
          );
          await proofClient.query("commit");
        } catch (error) {
          await proofClient.query("rollback");
          throw error;
        }
      })();
      const consume = (async () => {
        await consumeFundingReservationForLinkedConsumerInTransaction(
          consumerClient,
          {
            userId,
            reservationId,
            tradeAttemptId: attemptId,
            tradeAttemptReconciliationClaimToken: matureTakeover.claimToken,
            consumer: { kind: "web_order", orderId },
            outcomeReason: "trade_order_recorded",
            now: new Date(matureNow.getTime() + 1),
          },
        );
        await consumerClient.query("commit");
      })();
      const [proofResult, consumeResult] = await Promise.allSettled([
        proof,
        consume,
      ]);
      assert.equal(proofResult.status, "rejected");
      if (proofResult.status === "rejected") {
        assert.ok(proofResult.reason instanceof FundingTradeAttemptError);
        assert.equal(proofResult.reason.code, "invalid_state");
      }
      assert.equal(consumeResult.status, "fulfilled");
      const outcome = await pool.query<{
        attempt_state: string;
        reservation_state: string;
      }>(
        `select trade_attempt.state as attempt_state,
              reservation.state as reservation_state
         from funding_trade_attempts trade_attempt
         join balance_reservations reservation
           on reservation.id = trade_attempt.reservation_id
        where trade_attempt.id = $1`,
        [attemptId],
      );
      assert.deepEqual(outcome.rows[0], {
        attempt_state: "accepted",
        reservation_state: "consumed",
      });
    } finally {
      await consumerClient.query("rollback").catch(() => undefined);
      await proofClient.query("rollback").catch(() => undefined);
      consumerClient.release();
      proofClient.release();
    }
  } finally {
    if (operationId) {
      await pool.query("delete from orders where funding_operation_id = $1", [
        operationId,
      ]);
      await pool.query(
        "delete from telegram_trade_intents where funding_operation_id = $1",
        [operationId],
      );
      await pool.query(
        "delete from funding_trade_attempts where operation_id = $1",
        [operationId],
      );
    }
    if (quoteId && userId) {
      await cleanupCommittedOperation(operationId || null, quoteId, userId);
    }
    if (tokenId) {
      await pool.query("delete from unified_tokens where token_id = $1", [
        tokenId,
      ]);
    }
    if (eventId) {
      await pool.query("delete from unified_events where id = $1", [eventId]);
    }
  }
}

async function testTelegramAppHandoffV2DirectTradeBinding(): Promise<void> {
  const client = await pool.connect();
  await client.query("begin");
  try {
    const userId = await insertUser(client);
    const telegramUserId = `handoff-direct-${crypto.randomUUID()}`;
    const privyUserId = `did:privy:handoff-direct-${crypto.randomUUID()}`;
    await client.query(
      `insert into user_telegram_accounts (
         user_id, privy_user_id, telegram_user_id
       ) values ($1::uuid, $2, $3)`,
      [userId, privyUserId, telegramUserId],
    );
    const eventId = opaque("handoff-direct-event");
    const marketId = `polymarket:${opaque("handoff-direct-market")}`;
    await client.query(
      `insert into unified_events (
         id, venue, venue_event_id, title, status, end_date
       ) values ($1, 'polymarket', $2, 'Direct handoff event', 'ACTIVE', now() + interval '1 day')`,
      [eventId, opaque("handoff-direct-venue-event")],
    );
    await client.query(
      `insert into unified_markets (
         id, venue, venue_market_id, event_id, title, status, market_type
       ) values ($1, 'polymarket', $2, $3, 'Direct handoff market', 'ACTIVE', 'binary')`,
      [marketId, opaque("handoff-direct-venue-market"), eventId],
    );

    const handoffId = crypto.randomUUID();
    const intentId = crypto.randomUUID();
    const fingerprint = hash("d");
    const outcomeTokenId = "123456789";
    const planSnapshot = {
      executionContractVersion: 2,
      kind: "direct_trade",
      trade: {
        action: "buy",
        amountUsd: 5,
        controllerWalletAddress: "0x00000000000000000000000000000000000000d1",
        eventId,
        marketId,
        maxSlippageBps: 500,
        maxSpendUsd: 5.25,
        minReceiveShares: 8,
        outcomeTokenId,
        side: "YES",
        venue: "polymarket",
      },
      version: 2,
    };
    await client.query(
      `insert into telegram_trade_intents (
         id, telegram_user_id, user_id, action, venue, market_id, event_id,
         side, amount_usd, delivery_mode, status, result, expires_at,
         idempotency_key
       ) values (
         $1::uuid, $2, $3::uuid, 'buy', 'polymarket', $4, $5, 'YES', 5,
         'app_handoff', 'external_handoff', $6::jsonb,
         clock_timestamp() + interval '10 minutes', $7
       )`,
      [
        intentId,
        telegramUserId,
        userId,
        marketId,
        eventId,
        JSON.stringify({
          appHandoffExecution: {
            committedAt: new Date().toISOString(),
            handoffId,
            version: 2,
          },
        }),
        `handoff-direct-intent:${crypto.randomUUID()}`,
      ],
    );
    await client.query(
      `insert into telegram_app_handoffs (
         id, trade_intent_id, user_id, telegram_user_id, token_hash, state,
         plan_fingerprint, policy_revision, authority_fingerprint,
         quote_snapshot, plan_snapshot, expires_at, claimed_at,
         claimed_by_user_id, committed_at
       ) values (
         $1::uuid, $2::uuid, $3::uuid, $4, $5, 'committed', $6,
         'policy-direct', $7, '{}'::jsonb, $8::jsonb,
         clock_timestamp() + interval '10 minutes', clock_timestamp(),
         $3::uuid, clock_timestamp()
       )`,
      [
        handoffId,
        intentId,
        userId,
        telegramUserId,
        hash("b"),
        fingerprint,
        hash("a"),
        JSON.stringify(planSnapshot),
      ],
    );
    const handoffProjection = await loadTelegramAppHandoffProjection(
      client as never,
      {
        telegramUserId,
        tradeIntentId: intentId,
        userId,
      },
    );
    assert.equal(
      handoffProjection?.stage,
      "attaching",
      "v2 projection query must parse against the real handoff schema",
    );
    const fundingPlan = buildPlan();
    const fundingConsent = opaque("handoff-projection-consent");
    const fundingQuote = await createFundingQuoteInTransaction(
      client,
      quoteInput(userId, fundingPlan, fundingConsent),
    );
    const fundingOperation = await commitFundingOperationInTransaction(
      client,
      commitInput(userId, fundingQuote.id, fundingConsent, fundingPlan),
    );
    // Deliberately leave a contradictory materialized cache. The Mini App
    // must render the current fact projection instead of treating this cache
    // as the funding lifecycle authority.
    await client.query(
      `update funding_operations
          set status = 'completed',
              progress_stage = 'terminal',
              completed_at = clock_timestamp(),
              version = version + 1
        where id = $1::uuid`,
      [fundingOperation.operation.id],
    );
    await client.query(
      `update telegram_trade_intents
          set funding_operation_id = $1::uuid
        where id = $2::uuid`,
      [fundingOperation.operation.id, intentId],
    );
    const factProjectedHandoff = await loadTelegramAppHandoffProjection(
      client as never,
      {
        telegramUserId,
        tradeIntentId: intentId,
        userId,
      },
    );
    assert.equal(factProjectedHandoff?.stage, "funding");
    assert.deepEqual(factProjectedHandoff?.funding, {
      operationId: fundingOperation.operation.id,
      progressStage: "source_action",
      status: "in_progress",
    });
    const binding = { handoffId, planFingerprint: fingerprint } as const;
    const assertCurrentScope: TelegramAppHandoffV2ScopeAssertion = async (
      sealed,
    ) => {
      assert.notEqual(
        sealed.db,
        client,
        "the scope fence receives a query-only view, not reconnectable PoolClient",
      );
      const scopedIntent = await sealed.db.query<{ id: string }>(
        "select id::text from telegram_trade_intents where id = $1::uuid",
        [sealed.tradeIntentId],
      );
      assert.equal(scopedIntent.rows[0]?.id, sealed.tradeIntentId);
      return true;
    };
    const reconcileKeys = {
      orderHash: `0x${"ab".repeat(32)}`,
      tradeType: "clob" as const,
    };
    const venueOrderId = `handoff-direct-order:${crypto.randomUUID()}`;
    const submission = {
      executionKind: "clob" as const,
      marketId,
      outcomeTokenId,
      receiveRaw: "8000000",
      signer: "0x00000000000000000000000000000000000000d1",
      spendRaw: "5000000",
      venue: "polymarket" as const,
    };
    const recoveryPayload = {
      action: "BUY",
      exchangeAddress: "0x00000000000000000000000000000000000000e1",
      feePolicySnapshot: null,
      kind: "polymarket",
      orderHash: reconcileKeys.orderHash,
      orderPayload: { recovered: true },
      orderType: "FOK",
      positionWalletAddress: submission.signer,
      price: 0.625,
      requiredSpendRaw: submission.spendRaw,
      size: 8,
      tokenId: submission.outcomeTokenId,
    };
    await client.query("savepoint direct_handoff_rejection");
    await claimTelegramAppHandoffV2DirectTradeSubmissionInTransaction(client, {
      assertCurrentScope,
      binding,
      reconcileKeys,
      recoveryPayload,
      submission,
      userId,
    });
    const claimedSnapshot = await client.query<{
      recovery_payload: { orderHash?: string } | null;
    }>(
      `select prepared_snapshot -> 'recoveryPayload' as recovery_payload
         from telegram_trade_intents
        where id = $1::uuid`,
      [intentId],
    );
    assert.equal(
      claimedSnapshot.rows[0]?.recovery_payload?.orderHash,
      reconcileKeys.orderHash,
      "direct handoff records its recovery payload before provider submission",
    );
    assert.equal(
      await claimTelegramAppHandoffV2DirectTradeSubmissionInTransaction(
        client,
        {
          assertCurrentScope,
          binding,
          reconcileKeys,
          recoveryPayload: { ...recoveryPayload, price: 0.99 },
          submission,
          userId,
        },
      ),
      false,
      "exact retries must be distinguishable from the dispatch claim",
    );
    assert.deepEqual(
      (
        await client.query(
          `select prepared_snapshot -> 'recoveryPayload' as recovery_payload from telegram_trade_intents where id=$1`,
          [intentId],
        )
      ).rows[0]?.recovery_payload,
      claimedSnapshot.rows[0]?.recovery_payload,
    );
    await failTelegramAppHandoffV2DirectTradeSubmissionInTransaction(client, {
      binding,
      reason: {
        code: "polymarket_trade_rejected",
        message: "Polymarket rejected the sealed Buy before accepting it.",
      },
      submission,
      userId,
    });
    await failTelegramAppHandoffV2DirectTradeSubmissionInTransaction(client, {
      binding,
      reason: {
        code: "polymarket_trade_rejected",
        message: "Polymarket rejected the sealed Buy before accepting it.",
      },
      submission,
      userId,
    });
    const rejected = await client.query<{
      error_code: string | null;
      status: string;
    }>(
      `select error_code, status
         from telegram_trade_intents
        where id = $1::uuid`,
      [intentId],
    );
    assert.equal(rejected.rows[0]?.status, "failed");
    assert.equal(rejected.rows[0]?.error_code, "polymarket_trade_rejected");
    await client.query("rollback to savepoint direct_handoff_rejection");
    await claimTelegramAppHandoffV2DirectTradeSubmissionInTransaction(client, {
      assertCurrentScope,
      binding,
      reconcileKeys,
      recoveryPayload,
      submission,
      userId,
    });
    const stored = await storeOrderInTransaction(client, {
      userId,
      walletAddress: "0x00000000000000000000000000000000000000d1",
      venue: "polymarket",
      venueOrderId,
      tokenId: outcomeTokenId,
      side: "BUY",
      price: 0.6,
      size: 8,
      status: "matched",
      errorMessage: null,
      rawError: null,
      telegramAppHandoffV2DirectTrade: { ...binding, ...submission },
    });
    const linked = await client.query<{
      order_id: string | null;
      status: string;
      venue_order_id: string | null;
    }>(
      `select order_id::text, status, venue_order_id
         from telegram_trade_intents
        where id = $1::uuid`,
      [intentId],
    );
    assert.equal(linked.rows[0]?.order_id, stored.order.id);
    assert.equal(linked.rows[0]?.status, "filled");
    assert.equal(linked.rows[0]?.venue_order_id, venueOrderId);
    const replay = await storeOrderInTransaction(client, {
      userId,
      walletAddress: "0x00000000000000000000000000000000000000d1",
      venue: "polymarket",
      venueOrderId,
      tokenId: outcomeTokenId,
      side: "BUY",
      price: 0.6,
      size: 8,
      status: "matched",
      errorMessage: null,
      rawError: null,
      telegramAppHandoffV2DirectTrade: { ...binding, ...submission },
    });
    assert.equal(replay.order.id, stored.order.id);
    await assert.rejects(
      claimTelegramAppHandoffV2DirectTradeSubmissionInTransaction(client, {
        assertCurrentScope,
        binding,
        reconcileKeys,
        recoveryPayload,
        submission,
        userId,
      }),
      /intent_changed/u,
    );

    const sellIntentId = crypto.randomUUID();
    const sellHandoffId = crypto.randomUUID();
    const sellFingerprint = hash("c");
    const sellPlanSnapshot = {
      executionContractVersion: 2,
      kind: "direct_trade",
      trade: {
        action: "sell",
        controllerWalletAddress: "0x00000000000000000000000000000000000000d1",
        eventId,
        marketId,
        maxSlippageBps: 500,
        minimumReceiveRaw: "1200000",
        outcomeTokenId,
        sharesRaw: "5000000",
        side: "YES",
        venue: "polymarket",
      },
      version: 2,
    };
    await client.query(
      `insert into telegram_trade_intents (
         id, telegram_user_id, user_id, action, venue, market_id, event_id,
         side, shares_raw, delivery_mode, status, result, expires_at,
         idempotency_key
       ) values (
         $1::uuid, $2, $3::uuid, 'sell', 'polymarket', $4, $5, 'YES',
         '5000000', 'app_handoff', 'external_handoff', $6::jsonb,
         clock_timestamp() + interval '10 minutes', $7
       )`,
      [
        sellIntentId,
        telegramUserId,
        userId,
        marketId,
        eventId,
        JSON.stringify({
          appHandoffExecution: {
            committedAt: new Date().toISOString(),
            handoffId: sellHandoffId,
            kind: "direct_trade",
            version: 2,
          },
        }),
        `handoff-direct-sell:${crypto.randomUUID()}`,
      ],
    );
    await client.query(
      `insert into telegram_app_handoffs (
         id, trade_intent_id, user_id, telegram_user_id, token_hash, state,
         plan_fingerprint, policy_revision, authority_fingerprint,
         quote_snapshot, plan_snapshot, expires_at, claimed_at,
         claimed_by_user_id, committed_at
       ) values (
         $1::uuid, $2::uuid, $3::uuid, $4, $5, 'committed', $6,
         'policy-direct', $7, '{}'::jsonb, $8::jsonb,
         clock_timestamp() + interval '10 minutes', clock_timestamp(),
         $3::uuid, clock_timestamp()
       )`,
      [
        sellHandoffId,
        sellIntentId,
        userId,
        telegramUserId,
        hash("d"),
        sellFingerprint,
        hash("e"),
        JSON.stringify(sellPlanSnapshot),
      ],
    );
    const sellSubmission = {
      action: "sell" as const,
      executionKind: "clob" as const,
      marketId,
      outcomeTokenId,
      receiveRaw: "1200000",
      signer: "0x00000000000000000000000000000000000000d1",
      spendRaw: "5000000",
      venue: "polymarket" as const,
    };
    await assert.rejects(
      claimTelegramAppHandoffV2DirectTradeSubmissionInTransaction(client, {
        assertCurrentScope,
        binding: { handoffId: sellHandoffId, planFingerprint: sellFingerprint },
        reconcileKeys: {
          orderHash: `0x${"ce".repeat(32)}`,
          tradeType: "clob",
        },
        recoveryPayload: {
          kind: "polymarket",
          orderPayload: { rejected: true },
        },
        submission: { ...sellSubmission, spendRaw: "4000000" },
        readSellPositionAvailableRaw: async () => "5000000",
        userId,
      }),
      /order_out_of_scope/u,
      "a sealed Sell must submit the exact reviewed share quantity",
    );
    await claimTelegramAppHandoffV2DirectTradeSubmissionInTransaction(client, {
      assertCurrentScope,
      binding: { handoffId: sellHandoffId, planFingerprint: sellFingerprint },
      reconcileKeys: {
        orderHash: `0x${"cd".repeat(32)}`,
        tradeType: "clob",
      },
      recoveryPayload: {
        kind: "polymarket",
        orderPayload: { recovered: true },
      },
      readSellPositionAvailableRaw: async () => "5000000",
      submission: sellSubmission,
      userId,
    });
    // A prior direct Sell has no order row until its provider call returns.
    // The second claim must still reserve that exact outcome-token debit, or
    // two Mini App tabs could spend the same shares before persistence catches
    // up.
    const competingSellIntentId = crypto.randomUUID();
    const competingSellHandoffId = crypto.randomUUID();
    const competingSellFingerprint = hash("f");
    await client.query(
      `insert into telegram_trade_intents (
         id, telegram_user_id, user_id, action, venue, market_id, event_id,
         side, shares_raw, delivery_mode, status, result, expires_at,
         idempotency_key
       ) values (
         $1::uuid, $2, $3::uuid, 'sell', 'polymarket', $4, $5, 'YES',
         '5000000', 'app_handoff', 'external_handoff', $6::jsonb,
         clock_timestamp() + interval '10 minutes', $7
       )`,
      [
        competingSellIntentId,
        telegramUserId,
        userId,
        marketId,
        eventId,
        JSON.stringify({
          appHandoffExecution: {
            committedAt: new Date().toISOString(),
            handoffId: competingSellHandoffId,
            kind: "direct_trade",
            version: 2,
          },
        }),
        `handoff-direct-sell-competing:${crypto.randomUUID()}`,
      ],
    );
    await client.query(
      `insert into telegram_app_handoffs (
         id, trade_intent_id, user_id, telegram_user_id, token_hash, state,
         plan_fingerprint, policy_revision, authority_fingerprint,
         quote_snapshot, plan_snapshot, expires_at, claimed_at,
         claimed_by_user_id, committed_at
       ) values (
         $1::uuid, $2::uuid, $3::uuid, $4, $5, 'committed', $6,
         'policy-direct', $7, '{}'::jsonb, $8::jsonb,
         clock_timestamp() + interval '10 minutes', clock_timestamp(),
         $3::uuid, clock_timestamp()
       )`,
      [
        competingSellHandoffId,
        competingSellIntentId,
        userId,
        telegramUserId,
        hash("a"),
        competingSellFingerprint,
        hash("b"),
        JSON.stringify(sellPlanSnapshot),
      ],
    );
    await assert.rejects(
      claimTelegramAppHandoffV2DirectTradeSubmissionInTransaction(client, {
        assertCurrentScope,
        binding: {
          handoffId: competingSellHandoffId,
          planFingerprint: competingSellFingerprint,
        },
        reconcileKeys: {
          orderHash: `0x${"cf".repeat(32)}`,
          tradeType: "clob",
        },
        recoveryPayload: { kind: "polymarket", orderPayload: {} },
        readSellPositionAvailableRaw: async () => "5000000",
        submission: sellSubmission,
        userId,
      }),
      /sell_position_unavailable/u,
      "unpersisted direct Sell claims must consume the same position lane",
    );
    // Ordinary order persistence is the durable direct-handoff consumer. It
    // must accept the sealed SELL side exactly as it accepts the existing Buy
    // branch; roll it back so the rejection path below remains independently
    // covered by this same fixture.
    await client.query("savepoint direct_handoff_sell_order");
    const sellStored = await storeOrderInTransaction(client, {
      userId,
      walletAddress: "0x00000000000000000000000000000000000000d1",
      venue: "polymarket",
      venueOrderId: `handoff-direct-sell-order:${crypto.randomUUID()}`,
      tokenId: outcomeTokenId,
      side: "SELL",
      price: 0.24,
      size: 5,
      status: "matched",
      errorMessage: null,
      rawError: null,
      telegramAppHandoffV2DirectTrade: {
        ...binding,
        handoffId: sellHandoffId,
        planFingerprint: sellFingerprint,
        ...sellSubmission,
      },
    });
    assert.equal(sellStored.order.status, "matched");
    const sellLinked = await client.query<{ status: string }>(
      `select status
         from telegram_trade_intents
        where id = $1::uuid`,
      [sellIntentId],
    );
    assert.equal(sellLinked.rows[0]?.status, "filled");
    await client.query("rollback to savepoint direct_handoff_sell_order");
    await failTelegramAppHandoffV2DirectTradeSubmissionInTransaction(client, {
      binding: { handoffId: sellHandoffId, planFingerprint: sellFingerprint },
      reason: { code: "sell_rejected", message: "Sealed Sell was rejected." },
      submission: sellSubmission,
      userId,
    });
    const sellTerminal = await client.query<{ status: string }>(
      `select status from telegram_trade_intents where id = $1::uuid`,
      [sellIntentId],
    );
    assert.equal(sellTerminal.rows[0]?.status, "failed");
    await client.query("savepoint reject_invalid_sell_handoff_state");
    await assert.rejects(
      client.query(
        `update telegram_trade_intents
            set status = 'funding'
          where id = $1::uuid`,
        [sellIntentId],
      ),
      (error: unknown) =>
        error instanceof Error &&
        "constraint" in error &&
        error.constraint === "telegram_trade_intents_delivery_authority_check",
      "Sell cannot enter a funding state",
    );
    await client.query(
      "rollback to savepoint reject_invalid_sell_handoff_state",
    );
  } finally {
    await client.query("rollback");
    client.release();
  }
}

/**
 * A committed v2 direct handoff can be cancelled before its venue boundary.
 * This uses the actual PostgreSQL schema because both the immutable handoff
 * lifecycle and the linked intent cancellation are money-path boundaries.
 */
async function testTelegramAppHandoffV2CommittedCancellationStopsLinkedBuy(): Promise<void> {
  const userId = crypto.randomUUID();
  const handoffId = crypto.randomUUID();
  const intentId = crypto.randomUUID();
  const webFundingPreviewIntentId = crypto.randomUUID();
  const telegramUserId = (
    9_000_000_000_000_000_000n + BigInt(crypto.randomInt(1_000_000))
  ).toString();
  const privyUserId = `did:privy:handoff-cancel-${crypto.randomUUID()}`;
  const eventId = opaque("handoff-cancel-event");
  const marketId = `polymarket:${opaque("handoff-cancel-market")}`;
  const token = `th1_${crypto.randomBytes(32).toString("base64url")}`;
  const client = await pool.connect();
  try {
    await client.query(
      `insert into users (id, email, is_active, is_verified)
       values ($1::uuid, $2, true, true)`,
      [userId, `funding-cancel-${crypto.randomUUID()}@example.com`],
    );
    await client.query(
      `insert into user_telegram_accounts (
         user_id, privy_user_id, telegram_user_id
       ) values ($1::uuid, $2, $3)`,
      [userId, privyUserId, telegramUserId],
    );
    await client.query(
      `insert into unified_events (
         id, venue, venue_event_id, title, status, end_date
       ) values ($1, 'polymarket', $2, 'Cancellation event', 'ACTIVE', now() + interval '1 day')`,
      [eventId, opaque("handoff-cancel-venue-event")],
    );
    await client.query(
      `insert into unified_markets (
         id, venue, venue_market_id, event_id, title, status, market_type
       ) values ($1, 'polymarket', $2, $3, 'Cancellation market', 'ACTIVE', 'binary')`,
      [marketId, opaque("handoff-cancel-venue-market"), eventId],
    );
    await client.query(
      `insert into telegram_trade_intents (
         id, telegram_user_id, user_id, action, venue, market_id, event_id,
         side, amount_usd, delivery_mode, status, result, expires_at,
         idempotency_key
       ) values (
         $1::uuid, $2, $3::uuid, 'buy', 'polymarket', $4, $5, 'YES', 1,
         'app_handoff', 'external_handoff', '{}'::jsonb,
         clock_timestamp() + interval '10 minutes', $6
       )`,
      [
        intentId,
        telegramUserId,
        userId,
        marketId,
        eventId,
        `handoff-cancel-intent:${crypto.randomUUID()}`,
      ],
    );
    await client.query(
      `insert into telegram_trade_intents (
         id, telegram_user_id, user_id, action, venue, market_id, event_id,
         side, amount_usd, delivery_mode, status, result, expires_at,
         idempotency_key
       ) values (
         $1::uuid, $2, $3::uuid, 'buy', 'polymarket', $4, $5, 'YES', 1,
         'app_handoff', 'previewed',
         jsonb_build_object(
           'appHandoffV2', jsonb_build_object('version', 2, 'plan', '{}'::jsonb),
           'fundingState', 'web_funding_plan'
         ),
         clock_timestamp() + interval '10 minutes', $6
       )`,
      [
        webFundingPreviewIntentId,
        telegramUserId,
        userId,
        marketId,
        eventId,
        `handoff-web-funding-preview:${crypto.randomUUID()}`,
      ],
    );
    const confirmedWebFundingPreview = await client.query<{ status: string }>(
      `update telegram_trade_intents
          set status = 'confirming'
        where id = $1::uuid
        returning status`,
      [webFundingPreviewIntentId],
    );
    assert.equal(
      confirmedWebFundingPreview.rows[0]?.status,
      "confirming",
      "a v2 web funding plan must reach its normal Telegram confirmation card",
    );
    await client.query(
      `insert into telegram_app_handoffs (
         id, trade_intent_id, user_id, telegram_user_id, token_hash, state,
         plan_fingerprint, policy_revision, authority_fingerprint,
         quote_snapshot, plan_snapshot, expires_at, claimed_at,
         claimed_by_user_id, committed_at
       ) values (
         $1::uuid, $2::uuid, $3::uuid, $4, $5, 'committed', $6,
         'policy-cancel', $7, '{}'::jsonb, $8::jsonb,
         clock_timestamp() + interval '10 minutes', clock_timestamp(),
         $3::uuid, clock_timestamp()
       )`,
      [
        handoffId,
        intentId,
        userId,
        telegramUserId,
        hashOpaqueToken(token),
        hash("a"),
        hash("b"),
        JSON.stringify({
          executionContractVersion: 2,
          kind: "direct_trade",
          trade: { action: "buy" },
          version: 2,
        }),
      ],
    );
    const cancelled = await cancelTelegramAppHandoff({
      db: pool,
      telegramUserId,
      token,
      userId,
    });
    assert.equal(cancelled.state, "cancelled");
    const intent = await client.query<{ status: string }>(
      `select status from telegram_trade_intents where id = $1::uuid`,
      [intentId],
    );
    assert.equal(
      intent.rows[0]?.status,
      "cancelled",
      "v2 handoff cancellation must stop the future Buy, not only revoke its token",
    );
    assert.equal(
      (
        await resolveTelegramAppHandoff({
          db: pool,
          telegramUserId,
          token,
          userId,
        })
      ).state,
      "cancelled",
      "a cancelled v2 handoff stays observable for Mini App resume",
    );
  } finally {
    await client.query(
      `delete from telegram_app_handoffs where id = $1::uuid`,
      [handoffId],
    );
    await client.query(
      `delete from telegram_trade_intents where id = $1::uuid`,
      [intentId],
    );
    await client.query(
      `delete from telegram_trade_intents where id = $1::uuid`,
      [webFundingPreviewIntentId],
    );
    await client.query(`delete from unified_markets where id = $1`, [marketId]);
    await client.query(`delete from unified_events where id = $1`, [eventId]);
    await client.query(
      `delete from user_telegram_accounts where user_id = $1::uuid`,
      [userId],
    );
    await client.query(`delete from users where id = $1::uuid`, [userId]);
    client.release();
  }
}

await testConcurrentPreparationRunReplay();
console.log(
  "[funding-persistence-integration-tests] ok concurrent preparation replay, report idempotency, and reconcile",
);
await testSubmittedPreparationRunSelfHealing();
console.log(
  "[funding-persistence-integration-tests] ok submitted preparation read and replay self-healing",
);
await testConcurrentCommitReplay();
console.log(
  "[funding-persistence-integration-tests] ok concurrent exact replay",
);
await testPersistedQuoteSurvivesStatelessCommitBoundary();
console.log(
  "[funding-persistence-integration-tests] ok persisted quote survives stateless commit boundary",
);
await testExpiredQuoteCannotCommit();
console.log(
  "[funding-persistence-integration-tests] ok expired quote cannot commit",
);
await testQuoteCannotExpireDuringCurrentFactsCheck();
console.log(
  "[funding-persistence-integration-tests] ok quote expiry is rechecked after current facts",
);
await testAtomicRollbackAfterPartialInsert();
console.log(
  "[funding-persistence-integration-tests] ok atomic rollback after partial insert",
);
await testPollingFailureHonorsTerminalTimeout();
console.log(
  "[funding-persistence-integration-tests] ok polling failure honors terminal timeout",
);
await testClientReferencesKeepActiveReceiptPolling();
await testRecentBroadcastRecoveryUsesActiveReceiptCadence();
console.log(
  "[funding-persistence-integration-tests] ok recent Base, Polygon, and Solana broadcasts retain a bounded active receipt cadence during automatic recovery",
);
await testFinalizedBroadcastDoesNotHideUnbroadcastActionWait();
console.log(
  "[funding-persistence-integration-tests] ok finalized upstream broadcasts do not hide untouched dependent actions",
);
await testLateCanonicalFailureRearmsRetryAndKeepsReorgWatch();
console.log(
  "[funding-persistence-integration-tests] ok late canonical failure exits automatic recovery, re-arms only the retry, and remains reorg-watched through action expiry",
);
await testUnresolvedExternalHandoffReorgBecomesManualReview();
console.log(
  "[funding-persistence-integration-tests] ok unresolved external-handoff receipt reorg becomes bounded manual review",
);
await testReconciliationBatchClaimsOnlyRunnableWave();
console.log(
  "[funding-persistence-integration-tests] ok reconciliation batch claims bounded concurrent waves without reclaiming its own requeues",
);
await testOlderFailedAttemptCannotRearmNewerBroadcast();
console.log(
  "[funding-persistence-integration-tests] ok an older failed attempt cannot rearm a newer broadcast, while a reorg still stops it",
);
await testPartialRelayReceiptSettlement();
await testPartialRelayReceiptSettlement("server_closed_solana");
await testPartialRelayReceiptSettlement("server_closed_embedded");
await testPartialRelayReceiptSettlement("client_cancelled");
await testOwnedRouteCompetitionQueryParses();
console.log(
  "[funding-persistence-integration-tests] ok owned-route competition query parses",
);
await testAutomaticRecoveryAcceptsLateDestinationEvidence();
console.log(
  "[funding-persistence-integration-tests] ok automatic recovery accepts late owned-destination evidence idempotently",
);
await testHistoricalReadyAndUnexposedRecoveryRoutesDoNotBlockDestinationObservation();
console.log(
  "[funding-persistence-integration-tests] ok historical ready and unexposed recovery routes do not block destination observation",
);
await testActionWaitUsesIdleReconciliationWithoutExternalPolling();
console.log(
  "[funding-persistence-integration-tests] ok action wait skips external polling, uses idle cadence, wakes on report, and mixed work remains active",
);
await testExpiredUnbroadcastActionWaitCancelsSafely();
await testExpiredUnbroadcastActionWaitCancelsSafely(true);
await testExpiredUnbroadcastActionWaitCancelsSafely(true, "started");
await testExpiredUnbroadcastActionWaitCancelsSafely(true, "ambiguous");
console.log(
  "[funding-persistence-integration-tests] ok expired unbroadcast action wait cancels and releases reservations without external polling",
);
await testDepositWalletHandoffKeepsItsOwnActionTtl();
await testExistingSafeHandoffCommitsAndGatesRoute();
await testExistingSafeHandoffCommitsAndGatesRoute(false, false, false, true);
await testExistingSafeHandoffCommitsAndGatesRoute(true);
await testExistingSafeHandoffCommitsAndGatesRoute(true, true);
await testExistingSafeHandoffCommitsAndGatesRoute(true, true, true);
console.log(
  "[funding-persistence-integration-tests] ok Deposit Wallet handoff keeps its own action TTL",
);
await testSourceReservationEvidenceLifetime();
await testCanonicalFailureAndReorgRetryAdmission();
await testDeadLetterPublishesManualRecovery();
await testDeadLetterPublishesManualRecovery(true);
await testConcurrentSourceReservationExclusion();
await testConcurrentSourceReservationExclusion(true);
await testAliasedPhysicalSourceReservation();
await testSolanaSigningContextOnRealAttemptSchema();
await testSolanaSigningContextOnRealAttemptSchema(true);
console.log(
  "[funding-persistence-integration-tests] ok concurrent source reservation exclusion",
);
await testDirectIngressWithDeferredPreparationCommit();
console.log(
  "[funding-persistence-integration-tests] ok direct ingress with deferred preparation commit",
);
await testCompositePreparationAndRelayCommit();
await testCompositePreparationAndRelayCommit(true);
await testCompositePreparationAndRelayCommit(false, true);
console.log(
  "[funding-persistence-integration-tests] ok composite venue preparation plus Relay commit",
);
await testTerminalFundingMergeLifecycle();
console.log(
  "[funding-persistence-integration-tests] ok terminal funding merge lifecycle",
);
await testTransactionalPersistenceContracts();
console.log(
  "[funding-persistence-integration-tests] ok ownership, evidence, accounting, reducer, and leases",
);
await testFundedLimitlessReconciliation("amm");
console.log(
  "[funding-persistence-integration-tests] ok AMM preflight, expired buy backoff and late evidence wake",
);
await testFundedLimitlessReconciliation("delayed");
console.log(
  "[funding-persistence-integration-tests] ok accepted Limitless DELAYED accelerates the exact read without releasing funding",
);
await testFundedLimitlessReconciliation("legacy-timeout");
console.log(
  "[funding-persistence-integration-tests] ok funded legacy timeout recovery and historical Copy status",
);
await testFundedLimitlessReconciliation("race");
console.log(
  "[funding-persistence-integration-tests] ok funded trade consume versus absence-proof race has one authoritative outcome",
);
await testTelegramAppHandoffV2DirectTradeBinding();
console.log(
  "[funding-persistence-integration-tests] ok v2 direct handoff claim and atomic order binding",
);
await testTelegramAppHandoffV2CommittedCancellationStopsLinkedBuy();
console.log(
  "[funding-persistence-integration-tests] ok committed v2 handoff cancellation stops its linked future Buy",
);
async function testPolymarketEvidenceOnlyOrphanRecovery(): Promise<void> {
  const setup = await pool.connect();
  let userId = "",
    quoteId = "",
    operationId = "",
    eventId = "",
    marketId = "";
  try {
    await setup.query("begin");
    userId = await insertUser(setup);
    eventId = opaque("orphan-event");
    const venueMarketId = opaque("orphan-market");
    marketId = `polymarket:${venueMarketId}`;
    await setup.query(
      `insert into unified_events (id, venue, venue_event_id, title, status) values ($1, 'polymarket', $2, 'Orphan fixture', 'ACTIVE')`,
      [eventId, opaque("event")],
    );
    await setup.query(
      `insert into unified_markets (id, venue, venue_market_id, event_id, title, status, market_type) values ($1, 'polymarket', $2, $3, 'Orphan fixture', 'ACTIVE', 'binary')`,
      [marketId, venueMarketId, eventId],
    );
    const owner = "0x00000000000000000000000000000000000000b1",
      tokenId =
        "50862799703982327636174441241062907649998751737045006653560124656563256528691";
    const base = buildPlan({
      purpose: "trade_shortfall",
      venueId: "polymarket",
      marketId,
      planKind: "already_available",
      includeStep: false,
    });
    const plan = {
      ...base,
      operation: {
        ...base.operation,
        destinationTargetSnapshot: {
          location: { details: { address: owner } },
        },
        walletExecutionSnapshot: { address: owner },
        marketContextSnapshot: {
          marketContextId: tokenId,
          marketId,
          venueId: "polymarket",
          side: "BUY",
          collateralAsset: ASSET,
          requestedCollateralRaw: "1049962",
        },
      },
    };
    const consent = opaque("consent");
    const quote = await createFundingQuoteInTransaction(
      setup,
      quoteInput(userId, plan, consent),
    );
    quoteId = quote.id;
    const committed = await commitFundingOperationInTransaction(
      setup,
      commitInput(userId, quoteId, consent, plan),
    );
    operationId = committed.operation.id;
    const reservation = await setup.query<{ id: string }>(
      `insert into balance_reservations (user_id, operation_id, component_id, location_id, network_id, asset_id, asset_decimals, raw_amount, mode, expires_at)
      values ($1, $2, 'owned-orphan-component', 'owned-orphan-location', $3, $4, 6, '1049962', 'settled_for_consumer', now() - interval '1 minute') returning id`,
      [userId, operationId, ASSET.networkId, ASSET.assetId],
    );
    const reservationId = reservation.rows[0]?.id;
    assert.ok(reservationId);
    const intent = buildFundingTradeConsumerIntent({
      venueId: "polymarket",
      marketId,
      marketContextId: tokenId,
      spend: money("1049962"),
    });
    const reference = `0x${crypto.randomBytes(32).toString("hex")}`;
    await setup.query(
      `insert into funding_trade_attempts (user_id, operation_id, reservation_id, attempt_number, venue_id, market_id, execution_path, idempotency_key, canonical_fingerprint, consumer_intent, consumer_intent_fingerprint,
      state, broadcast_may_have_occurred, external_reference, claim_lease_until)
      values ($1, $2, $3, 1, 'polymarket', $4, 'polymarket_clob', $5, $6, $7::jsonb, $8, 'submission_started', true, $9, now() - interval '1 minute')`,
      [
        userId,
        operationId,
        reservationId,
        marketId,
        opaque("attempt"),
        hash("e"),
        JSON.stringify(intent),
        intent.fingerprint,
        reference,
      ],
    );
    await setup.query("commit");
    const claims = (
      await Promise.all([
        claimAmbiguousPolymarketTradeAttemptsForReconciliation(pool),
        claimAmbiguousPolymarketTradeAttemptsForReconciliation(pool),
      ])
    )
      .flat()
      .filter((attempt) => attempt.operationId === operationId);
    assert.equal(
      claims.length,
      1,
      "one worker holds the exact historical attempt",
    );
    const attempt = claims[0];
    assert.ok(attempt);
    const orderInput = {
      fundingRecoveryMode: "explicit_only" as const,
      userId,
      walletAddress: owner,
      signerAddress: owner,
      venue: "polymarket",
      venueOrderId: reference,
      orderHash: reference,
      tokenId,
      side: "BUY",
      price: 0.5,
      size: 2,
      status: "unconfirmed",
      errorMessage: null,
      rawError: null,
    };
    await assert.rejects(
      () =>
        tx(pool, async (client) => {
          const stored = await storeOrderInTransaction(client, orderInput);
          await attachRecoveredPolymarketAttemptOrderInTransaction(client, {
            attempt: { ...attempt, claimToken: crypto.randomUUID() },
            orderId: stored.order.id,
          });
        }),
      /lease changed/,
    );
    assert.equal(
      (await pool.query("select id from orders where user_id = $1", [userId]))
        .rows.length,
      0,
      "stale evidence worker rolls back its order too",
    );
    await assert.rejects(
      () =>
        tx(pool, async (client) => {
          const stored = await storeOrderInTransaction(client, {
            ...orderInput,
            walletAddress: "0x00000000000000000000000000000000000000b2",
          });
          await attachRecoveredPolymarketAttemptOrderInTransaction(client, {
            attempt,
            orderId: stored.order.id,
          });
        }),
      /immutable funding destination/,
    );
    await tx(pool, async (client) => {
      const stored = await storeOrderInTransaction(client, orderInput);
      await attachRecoveredPolymarketAttemptOrderInTransaction(client, {
        attempt,
        orderId: stored.order.id,
      });
    });
    const observed = await pool.query<{
      state: string;
      consumer_kind: string | null;
      status: string;
    }>(
      `select reservation_row.state, reservation_row.consumer_kind, operation_row.status
      from balance_reservations reservation_row join funding_operations operation_row on operation_row.id = reservation_row.operation_id where reservation_row.id = $1`,
      [reservationId],
    );
    assert.equal(
      observed.rows[0]?.state,
      "active",
      "expired-but-active reservation is not consumed by status-only repair",
    );
    assert.equal(observed.rows[0]?.consumer_kind, null);
    assert.equal(observed.rows[0]?.status, "completed");
    const accepted = await pool.query<{ state: string; consumer_kind: string }>(
      "select state, consumer_kind from funding_trade_attempts where id = $1",
      [attempt.id],
    );
    assert.equal(accepted.rows[0]?.state, "accepted");
    assert.equal(accepted.rows[0]?.consumer_kind, "web_order");
    assert.equal(
      (
        await pool.query("select id from positions where user_id = $1", [
          userId,
        ])
      ).rows.length,
      0,
      "CLOB acceptance does not invent fills or positions",
    );
    console.log(
      "[funding-persistence-integration-tests] ok exact Polymarket orphan lease, atomic rollback, owner fence, and evidence-only expired-reservation recovery",
    );
  } finally {
    await setup.query("rollback").catch(() => undefined);
    setup.release();
    if (userId) {
      await pool.query("delete from orders where user_id = $1", [userId]);
      await pool.query(
        "delete from funding_trade_attempts where user_id = $1",
        [userId],
      );
      await cleanupCommittedOperation(operationId || null, quoteId, userId);
    }
    if (marketId)
      await pool.query("delete from unified_markets where id = $1", [marketId]);
    if (eventId)
      await pool.query("delete from unified_events where id = $1", [eventId]);
  }
}
await testPolymarketEvidenceOnlyOrphanRecovery();
console.log("[funding-persistence-integration-tests] complete");
