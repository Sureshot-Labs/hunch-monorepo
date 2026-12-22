import { tx, type Pool, type PoolClient } from "@hunch/infra";
import { recordWithdrawalCompletionNotification } from "./withdrawal-completion-notification.js";
import { closeExpiredSafeFundingPreparationsInTransaction } from "../execution/safe-funding-submission.js";
import { closeExpiredEmbeddedFundingPreparationsInTransaction } from "../execution/embedded-funding-submission.js";
import { closeExpiredSolanaPreparationsInTransaction } from "../execution/solana-preparation.js";
import { POLYMARKET_DIRECT_PUSD_RECOVERY_MS } from "../preparation/polymarket-direct-pusd.js";

import type {
  FundingOperationState,
  SegmentStatus,
} from "../domain/transitions.js";
import { parseMoneyJson } from "../domain/money-json.js";
import type { JsonValue } from "../domain/types.js";
import { canonicalAssetId, sameAsset } from "../domain/asset-identity.js";
import {
  deriveFundingLifecycle,
  verifiedFundingPreparationContributionRaw,
  type FundingLifecycleActionReceipt,
  type FundingLifecycleFacts,
  type FundingLifecycleProjection,
} from "../lifecycle/funding-lifecycle-projector.js";
import { loadFundingLifecycleFactsForOperationInTransaction } from "../lifecycle/funding-lifecycle-facts-repository.js";
import { fundingReservationHoldSql } from "../persistence/source-reservation-hold.js";
import { DELEGATED_PROVIDER_REPLAY_MS } from "../execution/delegated-funding-recovery-policy.js";
import {
  isPolymarketDepositRouterProfileId,
  TELEGRAM_RELAY_EVM_FUNDING_PROFILE_IDS,
} from "../execution/delegated-funding-profile-ids.js";
import { isDirectWithdrawalExecutionKind } from "../execution/direct-withdrawal-transfer.js";
import {
  FUNDING_EVIDENCE_REPAIR_REVISION,
  fundingEvidenceRepairCompatibleSql,
  initialFundingEvidenceRepairState,
  intrinsicFundingReceiptSourceKeys,
  parseFundingEvidenceRepairState,
  sanitizeFundingEvidenceRepairProbe,
  type FundingEvidenceRepairProbe,
  type FundingEvidenceRepairState,
  type FundingReceiptPollOptions,
} from "./funding-evidence-repair-state.js";
import { canonicalJsonEqual } from "../persistence/canonical.js";
import { inspectStalledAmmBuy } from "./limitless-amm-evidence.js";
import { loadFundingEvidenceRepairSnapshot } from "../persistence/funding-evidence-repair-repository.js";
import {
  assertFundingEvidenceRepairFence,
  fundingEvidenceRepairTime,
  isFundingEvidenceRepairFenceLost,
  withFundingEvidenceRepairFence,
} from "./funding-evidence-repair-fence.js";
import {
  claimFundingReconciliationJobs,
  fetchFundingOperationForWorkerInTransaction,
  finishFundingReconciliationLease as finishFundingReconciliationLeaseRaw,
  listFundingObservationsForOperation,
  releaseFundingReservationInTransaction,
  renewFundingReconciliationLease,
  writeFundingOperationLifecycleProjectionCacheInTransaction,
  writeFundingSegmentProjectionCacheInTransaction,
  writeFundingOperationSupportFactsInTransaction,
  type FundingObservationRow,
  type FundingOperationRow,
  FundingPersistenceError,
  type FundingReconciliationLease,
  type FundingRecoveryMode,
} from "../persistence/funding-operation-repository.js";
import {
  failTelegramAppHandoffV2FundedIntentWithoutConsumerInTransaction,
  recordSafeFundingActionCancellationsInTransaction,
  writeFundingActionProjectionCachesInTransaction,
} from "../persistence/funding-evidence-repository.js";

type JsonRecord = Readonly<Record<string, JsonValue>>;

export type FundingReductionResult = Readonly<{
  operationId: string;
  initialState: FundingOperationState;
  finalState: FundingOperationState;
  appliedTransitions: readonly FundingOperationState[];
  terminal: boolean;
  reorgBlockedByTerminalState: boolean;
  recoveryMode: FundingRecoveryMode | null;
  /** The generic evidence window elapsed before its decision was persisted. */
  reconciliationEvidenceTimedOut: boolean;
  /** A durable automatic-evidence recovery decision already exists. */
  automaticRecoveryRecorded: boolean;
}>;

type StoredReservationRow = {
  id: string;
  mode: "subtract_available" | "advisory_destination" | "settled_for_consumer";
  state: "active" | "consumed" | "released";
};

type StoredFundingSegmentRow = {
  id: string;
  ordinal: number;
  status: SegmentStatus;
  quoted_input: JsonRecord;
  quoted_min_output: JsonRecord;
};

function broadcastReceiptIsUnresolved(
  status: FundingLifecycleActionReceipt["status"] | null,
): boolean {
  if (status === null) return true;
  switch (status) {
    case "pending":
    case "confirmed":
    case "reorged":
      return true;
    case "finalized":
    case "failed":
    case "mismatch":
      return false;
  }
}

function isCanonicalFinal(observation: FundingObservationRow): boolean {
  return observation.canonical && observation.finalityStatus === "finalized";
}

function hasFinalObservation(
  observations: readonly FundingObservationRow[],
  kind: FundingObservationRow["kind"],
): boolean {
  return observations.some(
    (observation) => observation.kind === kind && isCanonicalFinal(observation),
  );
}

function operationState(operation: FundingOperationRow): FundingOperationState {
  return {
    status: operation.status,
    stage: operation.progressStage,
  };
}

function destinationRequiresPreparation(
  operation: FundingOperationRow,
): boolean {
  const preparation = operation.destinationTargetSnapshot.preparation;
  return (
    (preparation != null && preparation !== "none") ||
    operation.supportMetadata.containsVenuePreparation === true
  );
}

const DESTINATION_CREDIT_KINDS = new Set<FundingObservationRow["kind"]>([
  "destination_credit",
]);

function sumObservationAmount(
  observations: readonly FundingObservationRow[],
  kinds: ReadonlySet<FundingObservationRow["kind"]>,
  requested: JsonRecord | null,
): JsonRecord | null {
  const selected = observations.filter(
    (observation) =>
      kinds.has(observation.kind) && isCanonicalFinal(observation),
  );
  if (selected.length === 0) return null;
  const networkIds = new Set(
    selected.map((observation) => observation.networkId),
  );
  const assetKeys = new Set(
    selected.map((observation) =>
      canonicalAssetId({
        networkId: observation.networkId,
        assetId: observation.assetId,
        decimals: observation.assetDecimals,
      }),
    ),
  );
  const assetDecimals = new Set(
    selected.map((observation) => observation.assetDecimals),
  );
  if (
    networkIds.size !== 1 ||
    assetKeys.size !== 1 ||
    assetDecimals.size !== 1
  ) {
    return null;
  }
  const requestedMoney = parseMoneyJson(requested);
  const first = selected[0];
  if (
    !first ||
    !requestedMoney ||
    !sameAsset(requestedMoney.asset, {
      networkId: first.networkId,
      assetId: first.assetId,
      decimals: first.assetDecimals,
    })
  ) {
    return null;
  }
  const raw = selected
    .reduce((total, observation) => total + BigInt(observation.rawAmount), 0n)
    .toString();
  return {
    asset: requestedMoney.asset,
    raw,
  };
}

// A routed ingress credit and the later source debit describe two lifecycle
// points of the same funds. Once a debit exists it is the authoritative amount
// that entered the route; adding the earlier wallet credit would count the
// transfer twice and can conflict with the amount already frozen by an earlier
// reducer pass.
function effectiveSourceAmount(
  observations: readonly FundingObservationRow[],
  requested: JsonRecord | null,
): JsonRecord | null {
  return (
    sumObservationAmount(observations, new Set(["source_debit"]), requested) ??
    sumObservationAmount(observations, new Set(["source_credit"]), requested)
  );
}

function moneyMeetsOrExceeds(
  actual: JsonRecord | null,
  expected: JsonRecord | null,
): boolean {
  const actualMoney = parseMoneyJson(actual);
  const expectedMoney = parseMoneyJson(expected);
  return Boolean(
    actualMoney &&
    expectedMoney &&
    sameAsset(actualMoney.asset, expectedMoney.asset) &&
    BigInt(actualMoney.raw) >= BigInt(expectedMoney.raw),
  );
}

async function releaseSourceReservationsAfterEvidence(
  client: Pick<PoolClient, "query">,
  operationId: string,
  observations: readonly FundingObservationRow[],
  reason: string,
  now: Date,
): Promise<void> {
  const segmentIds = [
    ...new Set(
      observations
        .filter(
          (observation) =>
            observation.segmentId != null &&
            isCanonicalFinal(observation) &&
            (
              ["source_debit", "destination_credit", "refund_credit"] as const
            ).includes(
              observation.kind as
                | "source_debit"
                | "destination_credit"
                | "refund_credit",
            ),
        )
        .flatMap((observation) =>
          observation.segmentId ? [observation.segmentId] : [],
        ),
    ),
  ];
  if (segmentIds.length === 0) return;
  const { rows } = await client.query<StoredReservationRow>(
    `
      select reservation.id, reservation.mode, reservation.state
      from balance_reservations reservation
      where reservation.operation_id = $1
        and reservation.segment_id = any($2::uuid[])
        and reservation.mode = 'subtract_available'
        and reservation.state = 'active'
      for update of reservation
    `,
    [operationId, segmentIds],
  );
  for (const reservation of rows) {
    await releaseFundingReservationInTransaction(client, {
      reservationId: reservation.id,
      outcomeReason: reason,
      now,
    });
  }
}

async function releaseVenuePreparationReservationsAfterReadiness(
  client: Pick<PoolClient, "query">,
  operationId: string,
  now: Date,
): Promise<void> {
  const { rows } = await client.query<{ id: string }>(
    `
      select id
      from balance_reservations
      where operation_id = $1
        and segment_id is null
        and mode = 'subtract_available'
        and state = 'active'
      for update
    `,
    [operationId],
  );
  for (const row of rows) {
    await releaseFundingReservationInTransaction(client, {
      reservationId: row.id,
      outcomeReason: "venue_readiness_finalized",
      now,
    });
  }
}

async function releaseUnusedStoppedStepReservations(
  client: Pick<PoolClient, "query">,
  operationId: string,
  facts: FundingLifecycleFacts,
  lifecycle: FundingLifecycleProjection,
  now: Date,
): Promise<void> {
  const actionStateById = new Map(
    lifecycle.actions.map((action) => [action.actionId, action.state]),
  );
  // A source reservation can be released only when its own route leg stopped
  // before any finalized money evidence. `step.state` used to approximate this
  // decision; attempt/receipt facts and the projector are the canonical view.
  const stoppedSegmentIds = [
    ...new Set(
      facts.actions.flatMap((action) => {
        if (action.routeLegId === null) return [];
        const state = actionStateById.get(action.actionId);
        const receiptMismatched = action.attempts.some(
          (attempt) => attempt.receipt?.status === "mismatch",
        );
        return state === "failed" || state === "cancelled" || receiptMismatched
          ? [action.routeLegId]
          : [];
      }),
    ),
  ];
  const { rows } = await client.query<{ id: string }>(
    `
      select reservation.id
      from balance_reservations reservation
      where reservation.operation_id = $1
        and reservation.state = 'active'
        and reservation.mode = 'subtract_available'
        and reservation.segment_id is not null
        and (
          reservation.segment_id = any($2::uuid[])
          or not ${fundingReservationHoldSql("reservation")}
        )
        and not exists (
          select 1
          from funding_observations observation
          where observation.operation_id = reservation.operation_id
            and observation.segment_id = reservation.segment_id
            and observation.kind in (
              'source_debit',
              'source_credit',
              'destination_credit',
              'refund_credit'
            )
            and observation.canonical
            and observation.finality_status = 'finalized'
        )
      for update of reservation
    `,
    [operationId, stoppedSegmentIds],
  );
  for (const row of rows) {
    await releaseFundingReservationInTransaction(client, {
      reservationId: row.id,
      outcomeReason: "source_leg_stopped_before_financial_evidence",
      now,
    });
  }
}

async function releaseTerminalReservations(
  client: Pick<PoolClient, "query">,
  operationId: string,
  terminalStatus: FundingOperationRow["status"],
  now: Date,
): Promise<void> {
  const { rows } = await client.query<{ id: string }>(
    `
      select id
      from balance_reservations
      where operation_id = $1
        and state = 'active'
        and mode <> 'settled_for_consumer'
      for update
    `,
    [operationId],
  );
  for (const row of rows) {
    await releaseFundingReservationInTransaction(client, {
      reservationId: row.id,
      outcomeReason: `operation_${terminalStatus}`,
      now,
    });
  }
}

async function ensureSettledConsumerReservation(
  client: PoolClient,
  operation: FundingOperationRow,
  now: Date,
): Promise<void> {
  if (operation.purpose !== "trade_shortfall") return;
  const continuationOfOperationId =
    typeof operation.supportMetadata.continuationOfOperationId === "string"
      ? operation.supportMetadata.continuationOfOperationId
      : null;
  if (continuationOfOperationId) {
    const parentOperation = await client.query<{
      id: string;
      version: number;
    }>(
      `select id, version
         from funding_operations
        where id = $1::uuid
          and user_id = $2::uuid
        for update`,
      [continuationOfOperationId, operation.userId],
    );
    const parent = parentOperation.rows[0];
    if (!parent) {
      throw new Error("trade shortfall continuation parent is missing");
    }
    const parentFacts =
      await loadFundingLifecycleFactsForOperationInTransaction(client, {
        operationId: parent.id,
        now,
        reconciliationEvidenceTimeoutMs:
          DEFAULT_FUNDING_RECONCILIATION_TERMINAL_TIMEOUT_MS,
      });
    if (!parentFacts) {
      throw new Error("trade shortfall continuation parent facts are missing");
    }
    const parentLifecycle = deriveFundingLifecycle(parentFacts);
    const parentIsReady =
      parentLifecycle.status === "ready" &&
      parentLifecycle.progressStage === "ready_for_consumer";
    const parentIsTerminal = parentLifecycle.safety.terminal;
    if (!parentIsReady && !parentIsTerminal) {
      throw new Error("trade shortfall continuation parent is not consumable");
    }
    if (parentIsReady) {
      const parentReservations = await client.query<{ id: string }>(
        `select id
           from balance_reservations
          where operation_id = $1::uuid
            and user_id = $2::uuid
            and mode = 'settled_for_consumer'
            and state = 'active'
          for update`,
        [continuationOfOperationId, operation.userId],
      );
      if (parentReservations.rows.length === 0) {
        throw new Error(
          "trade shortfall continuation parent has no ready balance",
        );
      }
      if (parentReservations.rows.length !== 1) {
        throw new Error(
          "trade shortfall continuation parent has multiple ready balances",
        );
      }
      const reservation = parentReservations.rows[0];
      if (!reservation) {
        throw new Error(
          "trade shortfall continuation parent ready balance is missing",
        );
      }
      await releaseFundingReservationInTransaction(client, {
        reservationId: reservation.id,
        outcomeReason:
          "trade_shortfall_continuation_consumed_parent_ready_balance",
        now,
      });
      await writeFundingOperationSupportFactsInTransaction(client, {
        operationId: parent.id,
        expectedVersion: parent.version,
        supportMetadataPatch: {
          consumerResolution: "consumed_by_continuation",
          consumerResolvedAt: now.toISOString(),
          consumerResolutionReason: "continuation_ready",
          continuationOperationId: operation.id,
        },
        now,
      });
      await reduceFundingOperationInTransaction(client, {
        operationId: parent.id,
        now,
      });
      await client.query(
        `update telegram_funding_authorization_reservations
            set status = 'settled',
                resolved_at = $2,
                resolution_evidence = resolution_evidence || jsonb_build_object(
                  'operationStatus', 'completed',
                  'operationId', $1::text,
                  'reason', 'consumed_by_continuation',
                  'continuationOperationId', $3::text
                ),
                updated_at = $2
          where funding_operation_id = $1::uuid
            and status = 'reserved'`,
        [parent.id, now, operation.id],
      );
    }
  }
  const destination = parseMoneyJson(
    operation.actualDestinationAmount ?? operation.requestedDestinationAmount,
  );
  if (!destination || destination.raw === "0") return;
  const componentId =
    typeof operation.destinationTargetSnapshot.componentId === "string"
      ? operation.destinationTargetSnapshot.componentId
      : `funding-destination:${operation.id}`;
  const worldLocation =
    operation.venueId === "world"
      ? operation.destinationTargetSnapshot.location
      : null;
  const locationId =
    worldLocation &&
    typeof worldLocation === "object" &&
    "locationId" in worldLocation &&
    typeof worldLocation.locationId === "string"
      ? worldLocation.locationId
      : typeof operation.destinationTargetSnapshot.locationId === "string"
        ? operation.destinationTargetSnapshot.locationId
        : `funding-destination:${operation.id}`;
  await client.query(
    `
      insert into balance_reservations (
        user_id,
        operation_id,
        component_id,
        location_id,
        network_id,
        asset_id,
        asset_decimals,
        raw_amount,
        mode,
        expires_at
      )
      values (
        $1, $2, $3, $4, $5, $6, $7, $8, 'settled_for_consumer',
        $9::timestamptz + interval '30 minutes'
      )
      on conflict (operation_id, component_id, mode) do nothing
    `,
    [
      operation.userId,
      operation.id,
      componentId,
      locationId,
      destination.asset.networkId,
      destination.asset.assetId,
      destination.asset.decimals,
      destination.raw,
      now,
    ],
  );
}

async function expireSettledConsumerReservation(
  client: Pick<PoolClient, "query">,
  operation: FundingOperationRow,
  lifecycle: FundingLifecycleProjection,
  now: Date,
): Promise<FundingOperationRow | null> {
  if (
    lifecycle.status !== "completed" &&
    (lifecycle.status !== "ready" ||
      lifecycle.progressStage !== "ready_for_consumer")
  ) {
    return null;
  }
  const result = await client.query<{ id: string }>(
    `
      select id
      from balance_reservations
      where operation_id = $1
        and mode = 'settled_for_consumer'
        and state = 'active'
        and expires_at <= $2
        and not exists (
          select 1
          from funding_trade_attempts trade_attempt
          where trade_attempt.reservation_id = balance_reservations.id
            and (
              trade_attempt.state in ('submission_started', 'ambiguous')
              or trade_attempt.broadcast_may_have_occurred
            )
        )
      order by id
      for update
    `,
    [operation.id, now],
  );
  if (result.rows.length === 0) return null;
  if (result.rows.length !== 1) {
    throw new Error(
      `funding operation ${operation.id} has ambiguous expired consumer reservations`,
    );
  }
  const reservation = result.rows[0];
  if (!reservation) return null;
  await failTelegramAppHandoffV2FundedIntentWithoutConsumerInTransaction(
    client,
    {
      code: "funding_reservation_expired",
      message:
        "Prepared funding was not used before its Buy reservation expired.",
      operationId: operation.id,
      userId: operation.userId,
    },
  );
  await releaseFundingReservationInTransaction(client, {
    reservationId: reservation.id,
    outcomeReason: "consumer_reservation_expired",
    now,
  });
  const facts = await loadFundingLifecycleFactsForOperationInTransaction(
    client,
    {
      operationId: operation.id,
      now,
      reconciliationEvidenceTimeoutMs:
        DEFAULT_FUNDING_RECONCILIATION_TERMINAL_TIMEOUT_MS,
    },
  );
  if (!facts) {
    throw new Error(
      `funding operation ${operation.id} disappeared after expiry`,
    );
  }
  const projected = deriveFundingLifecycle(facts);
  return writeFundingOperationLifecycleProjectionCacheInTransaction(client, {
    operationId: operation.id,
    expectedVersion: operation.version,
    state: {
      status: projected.status,
      stage: projected.progressStage,
    },
    recoveryMode: projected.recoveryMode,
    supportMetadataPatch: {
      consumerResolution: "released_to_venue_cash",
      consumerResolvedAt: now.toISOString(),
      consumerResolutionReason: "reservation_expired",
    },
    now,
  });
}

async function preflightSettledConsumerReservationExpiry(
  client: PoolClient,
  operationId: string,
  now: Date,
): Promise<Readonly<{
  expired: FundingOperationRow | null;
  initial: FundingOperationRow;
}> | null> {
  const candidate = await client.query<{
    expiry_candidate: boolean;
  }>(
    `select exists (
              select 1
              from balance_reservations reservation
              where reservation.operation_id = operation.id
                and reservation.mode = 'settled_for_consumer'
                and reservation.state = 'active'
                and reservation.expires_at <= $2
                and not exists (
                  select 1
                  from funding_trade_attempts trade_attempt
                  where trade_attempt.reservation_id = reservation.id
                    and (
                      trade_attempt.state in ('submission_started', 'ambiguous')
                      or trade_attempt.broadcast_may_have_occurred
                    )
                )
            ) as expiry_candidate
       from funding_operations operation
      where operation.id = $1`,
    [operationId, now],
  );
  const candidateRow = candidate.rows[0];
  if (!candidateRow?.expiry_candidate) {
    return null;
  }
  const beforeLockFacts =
    await loadFundingLifecycleFactsForOperationInTransaction(client, {
      operationId,
      now,
      reconciliationEvidenceTimeoutMs:
        DEFAULT_FUNDING_RECONCILIATION_TERMINAL_TIMEOUT_MS,
    });
  if (!beforeLockFacts) return null;
  const beforeLockLifecycle = deriveFundingLifecycle(beforeLockFacts);
  if (
    beforeLockLifecycle.status !== "completed" &&
    (beforeLockLifecycle.status !== "ready" ||
      beforeLockLifecycle.progressStage !== "ready_for_consumer")
  ) {
    return null;
  }

  // The exact handoff claim owns intent -> operation -> reservation. Expiry
  // must use the same order; locking the operation first can deadlock a claim
  // that already owns the intent and is waiting for that operation.
  await client.query(
    `select intent.id
       from telegram_trade_intents intent
      where intent.funding_operation_id = $1
      order by intent.id
      for update`,
    [operationId],
  );
  const initial = await fetchFundingOperationForWorkerInTransaction(
    client,
    operationId,
  );
  if (!initial) {
    throw new Error(`funding operation ${operationId} not found`);
  }
  const facts = await loadFundingLifecycleFactsForOperationInTransaction(
    client,
    {
      operationId,
      now,
      reconciliationEvidenceTimeoutMs:
        DEFAULT_FUNDING_RECONCILIATION_TERMINAL_TIMEOUT_MS,
    },
  );
  if (!facts) return null;
  const lifecycle = deriveFundingLifecycle(facts);
  if (lifecycle.status === "completed") {
    // Terminal source evidence does not itself consume a Buy reservation.
    // Release only an expired reservation with no unresolved trade attempt,
    // then continue full reduction (including corrected actual amounts).
    const released = await expireSettledConsumerReservation(
      client,
      initial,
      lifecycle,
      now,
    );
    return { initial: released ?? initial, expired: null };
  }
  if (
    lifecycle.status !== "ready" ||
    lifecycle.progressStage !== "ready_for_consumer"
  ) {
    return null;
  }
  return {
    initial,
    expired: await expireSettledConsumerReservation(
      client,
      initial,
      lifecycle,
      now,
    ),
  };
}

async function reduceFundingSegmentsInTransaction(
  client: Pick<PoolClient, "query">,
  input: Readonly<{
    operationId: string;
    observations: readonly FundingObservationRow[];
    lifecycle: FundingLifecycleProjection;
    now: Date;
  }>,
): Promise<readonly StoredFundingSegmentRow[]> {
  const { rows } = await client.query<StoredFundingSegmentRow>(
    `
      select id, ordinal, status, quoted_input, quoted_min_output
      from funding_operation_segments
      where operation_id = $1
      order by ordinal
      for update
    `,
    [input.operationId],
  );
  const lifecycleSegmentById = new Map(
    input.lifecycle.segments.map((segment) => [segment.routeLegId, segment]),
  );
  for (const segment of rows) {
    const observations = input.observations.filter(
      (observation) => observation.segmentId === segment.id,
    );
    const actualInput = effectiveSourceAmount(
      observations,
      segment.quoted_input,
    );
    const actualOutput = sumObservationAmount(
      observations,
      new Set(["destination_credit"]),
      segment.quoted_min_output,
    );
    const lifecycleSegment = lifecycleSegmentById.get(segment.id);
    if (!lifecycleSegment) {
      throw new Error(`funding lifecycle is missing route leg ${segment.id}`);
    }
    const target = lifecycleSegment.status;
    const inputIsFinal =
      moneyMeetsOrExceeds(actualInput, segment.quoted_input) ||
      target === "succeeded" ||
      target === "refunded" ||
      target === "failed";
    await writeFundingSegmentProjectionCacheInTransaction(client, {
      operationId: input.operationId,
      segmentId: segment.id,
      status: target,
      actualInput: inputIsFinal && actualInput ? actualInput : undefined,
      actualOutput:
        target === "succeeded" && actualOutput ? actualOutput : undefined,
      now: input.now,
    });
  }
  return rows;
}

export async function reduceFundingOperationInTransaction(
  client: PoolClient,
  input: Readonly<{ operationId: string; now?: Date }>,
): Promise<FundingReductionResult> {
  await assertFundingEvidenceRepairFence(client, input.operationId);
  const now = input.now ?? new Date();
  const expiryPreflight = await preflightSettledConsumerReservationExpiry(
    client,
    input.operationId,
    now,
  );
  const initial =
    expiryPreflight?.initial ??
    (await fetchFundingOperationForWorkerInTransaction(
      client,
      input.operationId,
    ));
  if (!initial) {
    throw new Error(`funding operation ${input.operationId} not found`);
  }
  // This is a diagnostic/cache snapshot only. The lifecycle target below is
  // derived without reading the previous status/stage as an input.
  const initialState = operationState(initial);
  const observations = await listFundingObservationsForOperation(
    client,
    input.operationId,
  );
  const lifecycleFacts =
    await loadFundingLifecycleFactsForOperationInTransaction(client, {
      operationId: initial.id,
      now,
      reconciliationEvidenceTimeoutMs:
        DEFAULT_FUNDING_RECONCILIATION_TERMINAL_TIMEOUT_MS,
    });
  if (!lifecycleFacts) {
    throw new Error(
      `funding operation ${input.operationId} has no lifecycle facts`,
    );
  }
  const lifecycle = deriveFundingLifecycle(lifecycleFacts);
  const expired = expiryPreflight?.expired ?? null;
  if (expired) {
    // Expiry released the consumer reservation and wrote a presentation cache.
    // Reload the facts so the worker's next decision remains tied to the
    // durable release, never to that cache write's returned row.
    const expiredFacts =
      await loadFundingLifecycleFactsForOperationInTransaction(client, {
        operationId: expired.id,
        now,
        reconciliationEvidenceTimeoutMs:
          DEFAULT_FUNDING_RECONCILIATION_TERMINAL_TIMEOUT_MS,
      });
    if (!expiredFacts) {
      throw new Error(
        `funding operation ${expired.id} disappeared after reservation expiry`,
      );
    }
    const expiredLifecycle = deriveFundingLifecycle(expiredFacts);
    const finalState = {
      status: expiredLifecycle.status,
      stage: expiredLifecycle.progressStage,
    } satisfies FundingOperationState;
    return {
      operationId: expired.id,
      initialState,
      finalState,
      appliedTransitions: [finalState],
      terminal: expiredLifecycle.safety.terminal,
      reorgBlockedByTerminalState: false,
      recoveryMode: expiredLifecycle.recoveryMode,
      reconciliationEvidenceTimedOut:
        expiredLifecycle.safety.reconciliationEvidenceTimedOut,
      automaticRecoveryRecorded: expiredFacts.automaticRecovery !== null,
    };
  }
  await reduceFundingSegmentsInTransaction(client, {
    operationId: initial.id,
    observations,
    lifecycle,
    now,
  });
  await writeFundingActionProjectionCachesInTransaction(client, lifecycle, now);
  const target = {
    status: lifecycle.status,
    stage: lifecycle.progressStage,
  } satisfies FundingOperationState;
  const routedDestinationAmount = sumObservationAmount(
    observations,
    DESTINATION_CREDIT_KINDS,
    initial.requestedDestinationAmount,
  );
  // The consumer reserves the whole confirmed contribution, not just Relay.
  // Recompute from evidence on every reduction; never add to a cached total.
  const partial = lifecycle.partialSettledDestination;
  const actualDestinationAmount: JsonRecord | null = partial
    ? {
        asset: {
          networkId: partial.networkId,
          assetId: partial.assetId,
          decimals: partial.decimals,
        },
        raw: partial.raw,
      }
    : routedDestinationAmount == null
      ? null
      : {
          ...routedDestinationAmount,
          raw: (
            BigInt(String(routedDestinationAmount.raw)) +
            verifiedFundingPreparationContributionRaw(lifecycleFacts)
          ).toString(),
        };
  const directWithdrawalCompleted =
    initial.purpose === "withdrawal" &&
    isDirectWithdrawalExecutionKind(
      initial.supportMetadata.withdrawalExecutionKind,
    ) &&
    actualDestinationAmount != null;
  const actualSourceAmount = directWithdrawalCompleted
    ? initial.requestedSourceAmount
    : effectiveSourceAmount(observations, initial.requestedSourceAmount);
  const sourceObserved =
    hasFinalObservation(observations, "source_debit") ||
    hasFinalObservation(observations, "source_credit");
  const destinationObserved = hasFinalObservation(
    observations,
    "destination_credit",
  );
  const refundObserved = hasFinalObservation(observations, "refund_credit");
  const venueReady = hasFinalObservation(observations, "venue_readiness");
  const sourceLegsFinal = lifecycleFacts.plan.routeLegs.every((routeLeg) => {
    const actualInput = lifecycle.segments.find(
      (segment) => segment.routeLegId === routeLeg.routeLegId,
    )?.actualInput;
    return (
      actualInput !== null &&
      actualInput !== undefined &&
      sameAsset(
        {
          networkId: actualInput.networkId,
          assetId: actualInput.assetId,
          decimals: actualInput.decimals,
        },
        {
          networkId: routeLeg.requestedSource.networkId,
          assetId: routeLeg.requestedSource.assetId,
          decimals: routeLeg.requestedSource.decimals,
        },
      ) &&
      BigInt(actualInput.raw) >= BigInt(routeLeg.requestedSource.raw)
    );
  });
  const recordActualSource =
    actualSourceAmount != null &&
    (sourceLegsFinal ||
      ["completed", "refunded", "failed", "cancelled"].includes(target.status));
  const recordActualDestination =
    actualDestinationAmount != null &&
    [
      "destination_observed",
      "venue_preparation",
      "ready_for_consumer",
      "terminal",
    ].includes(target.stage);
  const stateChanged =
    initialState.status !== target.status ||
    initialState.stage !== target.stage;
  const operation =
    await writeFundingOperationLifecycleProjectionCacheInTransaction(client, {
      operationId: initial.id,
      expectedVersion: initial.version,
      state: target,
      actualSourceAmount: recordActualSource ? actualSourceAmount : undefined,
      actualDestinationAmount: recordActualDestination
        ? actualDestinationAmount
        : undefined,
      errorCode: lifecycle.errorCode,
      recoveryMode: lifecycle.recoveryMode,
      supportMetadataPatch:
        lifecycleFacts.manualRecovery !== null &&
        ["ready", "completed", "refunded"].includes(target.status)
          ? { lifecycleManualRecovery: null }
          : undefined,
      now,
    });
  const appliedTransitions = stateChanged ? [target] : [];
  // A fresh completion emits output; reading/reducing old terminal rows does
  // not replay historical notifications. The unique key also fences reorgs.
  if (stateChanged && target.status === "completed") {
    await recordWithdrawalCompletionNotification(
      client,
      operation,
      observations,
    );
  }

  if (sourceObserved || destinationObserved || refundObserved) {
    await releaseSourceReservationsAfterEvidence(
      client,
      operation.id,
      observations,
      refundObserved
        ? "refund_finalized"
        : destinationObserved
          ? "destination_finalized"
          : "source_debit_finalized",
      now,
    );
  }
  if (venueReady && destinationRequiresPreparation(operation)) {
    await releaseVenuePreparationReservationsAfterReadiness(
      client,
      operation.id,
      now,
    );
  }
  // `target` is the lifecycle decision made from this transaction's fact
  // snapshot. Do not read the operation cache we just materialized above to
  // decide reservation side effects.
  if (target.status === "ready") {
    await ensureSettledConsumerReservation(client, operation, now);
  }
  if (target.status === "recovery_required") {
    await releaseUnusedStoppedStepReservations(
      client,
      operation.id,
      lifecycleFacts,
      lifecycle,
      now,
    );
  }
  if (
    ["completed", "refunded", "failed", "cancelled"].includes(target.status)
  ) {
    await releaseTerminalReservations(client, operation.id, target.status, now);
  }
  if (target.status === "completed" || target.status === "refunded") {
    await client.query(
      `update telegram_funding_authorization_reservations
          set status = case when $2 = 'refunded' then 'refunded' else 'settled' end,
              resolved_at = $3,
              resolution_evidence = resolution_evidence || jsonb_build_object(
                'operationStatus', $2::text,
                'operationId', $1::text
              ),
              updated_at = $3
        where funding_operation_id = $1::uuid
          and (
            status = 'reserved'
            or ($2 = 'refunded' and status = 'cleaned')
          )`,
      [operation.id, target.status, now],
    );
  }
  if (target.status === "failed" || target.status === "cancelled") {
    // A terminal route cannot retain an allowance lane or rolling-cap slot.
    // A direct reservation belongs to this operation; a cleanup_required row
    // belongs to its zero-allowance cleanup child. Both are safe to release
    // once that exact operation is terminal: neither can still broadcast.
    await client.query(
      `update telegram_funding_authorization_reservations reservation
          set status = 'released',
              resolved_at = $2,
              resolution_evidence = resolution_evidence || jsonb_build_object(
                'operationStatus', $3::text,
                'operationId', $1::text,
                'reason', case
                  when reservation.cleanup_operation_id = $1::uuid
                    then 'cleanup_terminal_without_allowance_change'
                  else 'terminal_without_source_debit'
                end
              ),
              updated_at = $2
        where (
                reservation.funding_operation_id = $1::uuid
                and reservation.status = 'reserved'
              )
           or (
                reservation.cleanup_operation_id = $1::uuid
                and reservation.status = 'cleanup_required'
              )`,
      [operation.id, now, target.status],
    );
  }

  return {
    operationId: operation.id,
    initialState,
    finalState: target,
    appliedTransitions,
    terminal: ["completed", "refunded", "failed", "cancelled"].includes(
      target.status,
    ),
    reorgBlockedByTerminalState: false,
    recoveryMode: lifecycle.recoveryMode,
    reconciliationEvidenceTimedOut:
      lifecycle.safety.reconciliationEvidenceTimedOut,
    automaticRecoveryRecorded: lifecycleFacts.automaticRecovery !== null,
  };
}

export async function reduceFundingOperation(
  pool: Pool,
  input: Readonly<{ operationId: string; now?: Date }>,
): Promise<FundingReductionResult> {
  return tx(pool, (client) =>
    reduceFundingOperationInTransaction(client, input),
  );
}

export type FundingReconciliationBatchOptions = Readonly<{
  workerId: string;
  concurrency?: number;
  limit?: number;
  leaseSeconds?: number;
  retryDelayMs?: number;
  pollDelayMs?: number;
  idlePollDelayMs?: number;
  recoveryPollDelayMs?: number;
  maxAttempts?: number;
  terminalTimeoutMs?: number;
  now?: Date;
  /** Production worker only: evidence-only sweep of expired stopped jobs. */
  recoverStopped?: boolean;
  providerPoll?: (
    operationId: string,
    now: Date,
  ) => Promise<Readonly<{ requestsPolled: number }>>;
  receiptPoll?: (
    operationId: string,
    now: Date,
    options?: FundingReceiptPollOptions,
  ) => Promise<
    Readonly<{
      receiptsPolled: number;
      sourceProbes?: Readonly<Record<string, FundingEvidenceRepairProbe>>;
      dynamicSources?: boolean;
    }>
  >;
  postconditionPoll?: (
    operationId: string,
    now: Date,
  ) => Promise<Readonly<{ postconditionsPolled: number }>>;
  destinationPoll?: (
    operationId: string,
    now: Date,
  ) => Promise<
    Readonly<{
      destinationsPolled: number;
      destinationSatisfied: boolean;
    }>
  >;
}>;

export type FundingReconciliationBatchResult = Readonly<{
  claimed: number;
  completed: number;
  requeued: number;
  failed: number;
  deadLettered: number;
  operationIds: readonly string[];
}>;

const RECONCILIATION_ACTIVE_STATUSES = new Set<FundingOperationState["status"]>(
  ["in_progress", "reconcile_required"],
);
export const DEFAULT_FUNDING_RECONCILIATION_TERMINAL_TIMEOUT_MS = 90_000;
// After both the reservation and AMM claim have expired, the funding route
// cannot produce a missing buy hash. Late evidence wakes the job immediately.
const STALLED_AMM_RECHECK_MS = 60 * 60_000;
// Receipt application and the operation reducer run in separate durable
// passes. Give the reducer two ordinary polls to consume already-finalized
// action evidence, but never suppress a genuinely missing postcondition.
export const FUNDING_RECONCILIATION_EVIDENCE_REDUCTION_GRACE_MS = 30_000;
export const FUNDING_RECONCILIATION_TIMEOUT_ERROR_CODE =
  "reconciliation_evidence_timeout";
export const TERMINAL_REFUND_REORG_UNRESOLVED_ERROR_CODE =
  "terminal_refund_reorg_unresolved";
export const FUNDING_RECEIPT_REORG_UNRESOLVED_ERROR_CODE =
  "funding_receipt_reorg_unresolved";

export type FundingReconciliationDisposition =
  | "complete"
  | "requeue"
  | "recovery_required";

type FundingReconciliationActiveWindow = Readonly<{
  startedAt: Date;
  initialAttemptCount: number;
}>;

export function fundingReconciliationTerminalTimeoutReached(
  input: Readonly<{
    reconciliationStartedAt: Date;
    now: Date;
    terminalTimeoutMs: number;
  }>,
): boolean {
  return (
    input.now.getTime() - input.reconciliationStartedAt.getTime() >=
    input.terminalTimeoutMs
  );
}

export function fundingReconciliationDisposition(
  input: Readonly<{
    canonicalFinalizedStepEvidencePendingReduction?: boolean;
    state: FundingOperationState;
    recoveryMode?: FundingRecoveryMode | null;
    reconciliationEvidenceTimedOut?: boolean;
    automaticRecoveryRecorded?: boolean;
    reductionCompleted: boolean;
    reconciliationStartedAt: Date | null;
    now: Date;
    terminalTimeoutMs: number;
  }>,
): FundingReconciliationDisposition {
  if (input.reductionCompleted) {
    return "complete";
  }
  if (input.state.status === "recovery_required") {
    // The projector sees an elapsed generic deadline before this worker has
    // made that recovery decision durable. Persist it once; later polls use
    // the durable fact and the normal automatic-recovery cadence.
    if (
      input.reconciliationEvidenceTimedOut === true &&
      input.automaticRecoveryRecorded !== true
    ) {
      return "recovery_required";
    }
    return input.recoveryMode === "automatic_evidence" ? "requeue" : "complete";
  }
  // The timeout protects a missing-evidence wait. It must not turn already
  // canonical, finalized action evidence into a recovery incident merely
  // because the reducer has not consumed it on this pass yet. This is only a
  // bounded reducer-lag grace period: destination/readiness evidence still
  // has to arrive or the ordinary timeout becomes visible.
  if (
    input.canonicalFinalizedStepEvidencePendingReduction &&
    (input.reconciliationStartedAt == null ||
      !fundingReconciliationTerminalTimeoutReached({
        reconciliationStartedAt: input.reconciliationStartedAt,
        now: input.now,
        terminalTimeoutMs:
          input.terminalTimeoutMs +
          FUNDING_RECONCILIATION_EVIDENCE_REDUCTION_GRACE_MS,
      }))
  ) {
    return "requeue";
  }
  if (!RECONCILIATION_ACTIVE_STATUSES.has(input.state.status)) {
    return "requeue";
  }
  return input.reconciliationStartedAt != null &&
    fundingReconciliationTerminalTimeoutReached({
      reconciliationStartedAt: input.reconciliationStartedAt,
      now: input.now,
      terminalTimeoutMs: input.terminalTimeoutMs,
    })
    ? "recovery_required"
    : "requeue";
}

function storedFundingReconciliationActiveWindow(
  supportMetadata: Readonly<Record<string, JsonValue>>,
  attemptCount: number,
  now: Date,
): FundingReconciliationActiveWindow | null {
  const startedAtValue = supportMetadata.reconciliationActiveSince;
  const initialAttemptCount =
    supportMetadata.reconciliationActiveAttemptBaseline;
  if (
    typeof startedAtValue !== "string" ||
    typeof initialAttemptCount !== "number" ||
    !Number.isInteger(initialAttemptCount) ||
    initialAttemptCount < 0 ||
    initialAttemptCount > attemptCount
  ) {
    return null;
  }
  const startedAt = new Date(startedAtValue);
  return Number.isFinite(startedAt.getTime()) &&
    startedAt.getTime() <= now.getTime()
    ? { startedAt, initialAttemptCount }
    : null;
}

export async function fundingReconciliationWaitState(
  client: Pick<PoolClient, "query">,
  operationId: string,
  broadcastEvidenceWindowMs = DEFAULT_FUNDING_RECONCILIATION_TERMINAL_TIMEOUT_MS,
  now = new Date(),
): Promise<
  Readonly<{
    awaitingProviderReference: boolean;
    awaitingUnbroadcastActionReport: boolean;
    broadcastEvidenceActiveUntil: Date | null;
    providerReferenceRecoveryAt: Date | null;
  }>
> {
  const facts = await loadFundingLifecycleFactsForOperationInTransaction(
    client,
    {
      operationId,
      now,
      reconciliationEvidenceTimeoutMs:
        DEFAULT_FUNDING_RECONCILIATION_TERMINAL_TIMEOUT_MS,
    },
  );
  if (!facts) {
    return {
      awaitingProviderReference: false,
      awaitingUnbroadcastActionReport: false,
      broadcastEvidenceActiveUntil: null,
      providerReferenceRecoveryAt: null,
    };
  }

  const lifecycle = deriveFundingLifecycle(facts);
  const actionStateById = new Map(
    lifecycle.actions.map((action) => [action.actionId, action.state]),
  );
  const attempts = facts.actions.flatMap((action) =>
    action.attempts.map((attempt) => ({ action, attempt })),
  );
  const unresolvedBroadcasts = attempts.filter(
    ({ attempt }) =>
      attempt.broadcastMayHaveOccurred &&
      broadcastReceiptIsUnresolved(attempt.receipt?.status ?? null),
  );
  const providerReferenceAttempts = attempts.filter(
    ({ action, attempt }) =>
      // Only these executors own an idempotent provider replay lease. A
      // client Privy reference is resolved by read-only receipt polling and
      // must not inherit the five-minute replay delay.
      (isPolymarketDepositRouterProfileId(action.executorId) ||
        TELEGRAM_RELAY_EVM_FUNDING_PROFILE_IDS.includes(action.executorId)) &&
      actionStateById.get(action.actionId) === "reconcile_required" &&
      attempt.outcome === "ambiguous" &&
      attempt.broadcastMayHaveOccurred &&
      attempt.referenceKind === "provider_receipt",
  );
  // A just-started client attempt is also an interactive evidence wait, not
  // an old recovery incident. This deadline only controls polling; it does
  // not assert a broadcast or permit another submission.
  const activeEvidenceAttempts = attempts.filter(
    (entry) =>
      unresolvedBroadcasts.includes(entry) ||
      entry.attempt.outcome === "started",
  );
  const broadcastEvidenceActiveUntil =
    activeEvidenceAttempts.reduce<Date | null>((latest, { attempt }) => {
      const deadline = new Date(
        attempt.startedAt.getTime() + broadcastEvidenceWindowMs,
      );
      return latest === null || deadline.getTime() > latest.getTime()
        ? deadline
        : latest;
    }, null);
  // One delegated lane must not postpone receipt checks for another lane.
  const hasOtherUnresolvedBroadcast = unresolvedBroadcasts.some(
    (entry) => !providerReferenceAttempts.includes(entry),
  );
  const providerReferenceRecoveryAt = hasOtherUnresolvedBroadcast
    ? null
    : providerReferenceAttempts.reduce<Date | null>((earliest, { attempt }) => {
        const recoveryAt = new Date(
          attempt.updatedAt.getTime() + DELEGATED_PROVIDER_REPLAY_MS,
        );
        return earliest === null || recoveryAt.getTime() < earliest.getTime()
          ? recoveryAt
          : earliest;
      }, null);

  return {
    awaitingProviderReference: providerReferenceAttempts.length > 0,
    awaitingUnbroadcastActionReport:
      lifecycle.actions.some(
        (action) =>
          action.state === "planned" || action.state === "action_required",
      ) &&
      !lifecycle.actions.some((action) =>
        ["submitted", "reconcile_required", "recovery_required"].includes(
          action.state,
        ),
      ) &&
      unresolvedBroadcasts.length === 0 &&
      !attempts.some(
        ({ action, attempt }) =>
          action.directPusdChainRecovery &&
          attempt.outcome === "started" &&
          now.getTime() - attempt.startedAt.getTime() <
            POLYMARKET_DIRECT_PUSD_RECOVERY_MS,
      ),
    broadcastEvidenceActiveUntil,
    providerReferenceRecoveryAt,
  };
}

async function hasCanonicalFinalizedStepEvidencePendingReduction(
  pool: Pool,
  operationId: string,
  now: Date,
): Promise<boolean> {
  const facts = await loadFundingLifecycleFactsForOperationInTransaction(pool, {
    operationId,
    now,
  });
  if (!facts || facts.actions.length === 0) return false;
  const lifecycle = deriveFundingLifecycle(facts);
  // This is a worker wake-up hint, never an admission decision. Require both
  // the projector's current success result and a canonical finalized receipt
  // for every action, which is the former SQL condition without stale caches.
  return lifecycle.actions.every((projection) => {
    const action = facts.actions.find(
      (candidate) => candidate.actionId === projection.actionId,
    );
    return (
      projection.state === "succeeded" &&
      action?.attempts.some(
        (attempt) =>
          attempt.receipt?.status === "finalized" &&
          attempt.receipt.canonical &&
          attempt.receipt.actionMatched === true,
      ) === true
    );
  });
}

async function awaitingUnbroadcastActionReport(
  client: Pick<PoolClient, "query">,
  operationId: string,
  now = new Date(),
): Promise<boolean> {
  return (
    await fundingReconciliationWaitState(client, operationId, undefined, now)
  ).awaitingUnbroadcastActionReport;
}

async function unbroadcastActionExpiresAt(
  client: Pick<PoolClient, "query">,
  operationId: string,
  now = new Date(),
): Promise<Date | null> {
  const facts = await loadFundingLifecycleFactsForOperationInTransaction(
    client,
    {
      operationId,
      now,
      reconciliationEvidenceTimeoutMs:
        DEFAULT_FUNDING_RECONCILIATION_TERMINAL_TIMEOUT_MS,
    },
  );
  if (!facts) return null;
  const actionStateById = new Map(
    deriveFundingLifecycle(facts).actions.map((action) => [
      action.actionId,
      action.state,
    ]),
  );
  const actionable = facts.actions.filter((action) => {
    const state = actionStateById.get(action.actionId);
    return state === "planned" || state === "action_required";
  });
  if (
    actionable.length === 0 ||
    actionable.some((action) => action.expiresAt === null)
  ) {
    return null;
  }
  const firstExpiry = actionable[0]?.expiresAt;
  if (!firstExpiry) return null;
  return actionable.reduce<Date>((latest, action) => {
    const expiresAt = action.expiresAt;
    return expiresAt !== null && expiresAt.getTime() > latest.getTime()
      ? expiresAt
      : latest;
  }, firstExpiry);
}

async function synchronizeFundingReconciliationActiveWindow(
  pool: Pool,
  input: Readonly<{
    operationId: string;
    attemptCount: number;
    now: Date;
    terminalTimeoutMs: number;
  }>,
): Promise<FundingReconciliationActiveWindow | null> {
  return tx(pool, async (client) => {
    await assertFundingEvidenceRepairFence(client, input.operationId);
    const operation = await fetchFundingOperationForWorkerInTransaction(
      client,
      input.operationId,
    );
    if (!operation) {
      return null;
    }
    const facts = await loadFundingLifecycleFactsForOperationInTransaction(
      client,
      {
        operationId: operation.id,
        now: input.now,
        reconciliationEvidenceTimeoutMs:
          DEFAULT_FUNDING_RECONCILIATION_TERMINAL_TIMEOUT_MS,
      },
    );
    if (!facts) return null;
    const lifecycle = deriveFundingLifecycle(facts);
    const genericTimeoutAwaitingEscalation =
      lifecycle.safety.reconciliationEvidenceTimedOut &&
      facts.automaticRecovery === null;
    const activeStatus =
      RECONCILIATION_ACTIVE_STATUSES.has(lifecycle.status) ||
      genericTimeoutAwaitingEscalation;
    const waitState = activeStatus
      ? await fundingReconciliationWaitState(
          client,
          operation.id,
          undefined,
          input.now,
        )
      : null;
    // The delegated executor owns recovery of its durable provider reference.
    // Starting the generic evidence timeout before that reference resolves can
    // strand the attempt before its recovery lease becomes eligible.
    if (
      !activeStatus ||
      waitState?.awaitingUnbroadcastActionReport ||
      waitState?.awaitingProviderReference ||
      lifecycle.safety.awaitingProviderReceipt
    ) {
      const hasStoredWindow =
        operation.supportMetadata.reconciliationActiveSince != null ||
        operation.supportMetadata.reconciliationActiveAttemptBaseline != null;
      if (hasStoredWindow) {
        await writeFundingOperationSupportFactsInTransaction(client, {
          operationId: operation.id,
          expectedVersion: operation.version,
          supportMetadataPatch: {
            reconciliationActiveSince: null,
            reconciliationActiveAttemptBaseline: null,
            reconciliationEvidenceDeadline: null,
          },
          now: input.now,
        });
      }
      return null;
    }
    const stored = storedFundingReconciliationActiveWindow(
      operation.supportMetadata,
      input.attemptCount,
      input.now,
    );
    const activeWindow =
      stored ??
      ({
        startedAt: input.now,
        initialAttemptCount: Math.max(0, input.attemptCount - 1),
      } satisfies FundingReconciliationActiveWindow);
    const storedDeadline =
      operation.supportMetadata.reconciliationEvidenceDeadline;
    const hasStoredDeadline =
      typeof storedDeadline === "string" &&
      Number.isFinite(new Date(storedDeadline).getTime());
    if (!stored || !hasStoredDeadline) {
      await writeFundingOperationSupportFactsInTransaction(client, {
        operationId: operation.id,
        expectedVersion: operation.version,
        supportMetadataPatch: {
          reconciliationActiveSince: activeWindow.startedAt.toISOString(),
          reconciliationActiveAttemptBaseline: activeWindow.initialAttemptCount,
          reconciliationEvidenceDeadline: new Date(
            activeWindow.startedAt.getTime() + input.terminalTimeoutMs,
          ).toISOString(),
        },
        now: input.now,
      });
    }
    return activeWindow;
  });
}

function summarizeError(error: unknown): Readonly<{
  code: string;
  summary: string;
}> {
  const fundingError = error as Partial<FundingPersistenceError>;
  return {
    code:
      typeof fundingError.code === "string"
        ? fundingError.code
        : "funding_reconciliation_failed",
    summary: error instanceof Error ? error.message : String(error),
  };
}

const NON_TRANSIENT_RECONCILIATION_ERROR_CODES = new Set([
  "actual_amount_conflict",
  "ambiguous_duplicate_observation",
  "idempotency_conflict",
  "invalid_operation_state",
  "invalid_segment_transition",
  "invalid_state_transition",
  "quote_mismatch",
  "trade_submission_reconciling",
]);

export function fundingReconciliationErrorIsNonTransient(
  error: unknown,
): boolean {
  if (!error || typeof error !== "object") return false;
  const detail = error as Readonly<{
    code?: unknown;
    retryable?: unknown;
    transient?: unknown;
  }>;
  if (detail.retryable === false || detail.transient === false) return true;
  return (
    typeof detail.code === "string" &&
    NON_TRANSIENT_RECONCILIATION_ERROR_CODES.has(detail.code)
  );
}

export function fundingReconciliationPollDelayMs(
  state: FundingOperationState,
  input: Readonly<{
    activePollDelayMs: number;
    broadcastEvidenceActiveUntil?: Date | null;
    idlePollDelayMs: number;
    now?: Date;
    recoveryMode?: FundingRecoveryMode | null;
    recoveryPollDelayMs?: number;
    awaitingUnbroadcastActionReport?: boolean;
  }>,
): number {
  if (state.status === "recovery_required") {
    if (
      input.recoveryMode === "automatic_evidence" &&
      input.broadcastEvidenceActiveUntil != null &&
      input.broadcastEvidenceActiveUntil.getTime() >
        (input.now ?? new Date()).getTime()
    ) {
      return input.activePollDelayMs;
    }
    return input.recoveryPollDelayMs ?? 60_000;
  }
  if (input.awaitingUnbroadcastActionReport) {
    return input.idlePollDelayMs;
  }
  return state.status === "in_progress" || state.status === "reconcile_required"
    ? input.activePollDelayMs
    : input.idlePollDelayMs;
}

export async function pollFundingReconciliationEvidence(
  input: Readonly<{
    operationId: string;
    state: FundingOperationState;
    recoveryMode?: FundingRecoveryMode | null;
    recentFailedReceiptWatch?: boolean;
    terminalReceiptWatch?: boolean;
    terminalRelayRefundWatch?: boolean;
    awaitingUnbroadcastActionReport?: boolean;
    now: Date;
    providerPoll?: FundingReconciliationBatchOptions["providerPoll"];
    receiptPoll?: FundingReconciliationBatchOptions["receiptPoll"];
    postconditionPoll?: FundingReconciliationBatchOptions["postconditionPoll"];
    destinationPoll?: FundingReconciliationBatchOptions["destinationPoll"];
  }>,
): Promise<Readonly<{ terminalReceiptPollFailed: boolean }>> {
  const terminalReceiptWatch = input.terminalReceiptWatch === true;
  const receiptWatch =
    terminalReceiptWatch || input.recentFailedReceiptWatch === true;
  const terminalRelayRefundWatch = input.terminalRelayRefundWatch === true;
  if (
    input.awaitingUnbroadcastActionReport &&
    !receiptWatch &&
    !(
      input.state.status === "recovery_required" &&
      input.recoveryMode === "automatic_evidence"
    )
  )
    return { terminalReceiptPollFailed: false };
  if (
    input.state.status === "recovery_required" &&
    input.recoveryMode !== "automatic_evidence" &&
    !receiptWatch
  ) {
    return { terminalReceiptPollFailed: false };
  }
  let terminalReceiptPollFailed = false;
  if (receiptWatch) {
    try {
      await input.receiptPoll?.(input.operationId, input.now);
    } catch {
      terminalReceiptPollFailed = true;
      // A receipt RPC/integrity failure must not consume the bounded local
      // canonical refund watch. Continue to the authoritative chain scan.
    }
  } else {
    await input.receiptPoll?.(input.operationId, input.now);
  }
  if (input.state.status === "awaiting_user") {
    return { terminalReceiptPollFailed };
  }
  // A terminal refund remains under a bounded canonical watch. Refresh Relay
  // first so a replacement refund transaction hash revealed after a reorg is
  // available to the exact owned-transfer scanner in this same poll wave.
  // Provider availability must not gate the local canonical scan: otherwise a
  // Relay outage could consume the whole watch without observing a chain reorg.
  // This refresh is therefore best-effort for terminal evidence only.
  if (terminalRelayRefundWatch) {
    try {
      await input.providerPoll?.(input.operationId, input.now);
    } catch {
      // Continue to the authoritative local refund scan and bounded reduction.
    }
  }
  const [, destination] = await Promise.all([
    input.postconditionPoll?.(input.operationId, input.now),
    input.destinationPoll?.(input.operationId, input.now),
  ]);
  if (
    !RECONCILIATION_ACTIVE_STATUSES.has(input.state.status) &&
    !(
      input.state.status === "recovery_required" &&
      input.recoveryMode === "automatic_evidence"
    )
  ) {
    return { terminalReceiptPollFailed };
  }
  // Finalized source receipts plus the exact owned-destination balance delta
  // are authoritative completion evidence. Provider status is only needed
  // while that destination evidence is still absent.
  if (!terminalRelayRefundWatch && !destination?.destinationSatisfied) {
    await input.providerPoll?.(input.operationId, input.now);
  }
  return { terminalReceiptPollFailed };
}

async function loadFundingOperationState(
  pool: Pool,
  operationId: string,
  now: Date,
  broadcastEvidenceWindowMs = DEFAULT_FUNDING_RECONCILIATION_TERMINAL_TIMEOUT_MS,
): Promise<
  Readonly<{
    state: FundingOperationState;
    recoveryMode: FundingRecoveryMode | null;
    recentFailedReceiptWatch: boolean;
    terminalReceiptWatch: boolean;
    terminalRelayRefundWatch: boolean;
    awaitingProviderReference: boolean;
    awaitingUnbroadcastActionReport: boolean;
    broadcastEvidenceActiveUntil: Date | null;
    providerReferenceRecoveryAt: Date | null;
    unbroadcastActionExpiresAt: Date | null;
  }>
> {
  return tx(pool, async (client) => {
    await assertFundingEvidenceRepairFence(client, operationId);
    const operation = await fetchFundingOperationForWorkerInTransaction(
      client,
      operationId,
    );
    if (!operation) {
      throw new Error(`funding operation ${operationId} was not found`);
    }
    const waitState = await fundingReconciliationWaitState(
      client,
      operation.id,
      broadcastEvidenceWindowMs,
      now,
    );
    const facts = await loadFundingLifecycleFactsForOperationInTransaction(
      client,
      {
        operationId: operation.id,
        now,
        reconciliationEvidenceTimeoutMs: broadcastEvidenceWindowMs,
      },
    );
    if (!facts) {
      throw new Error(
        `funding operation ${operationId} has no lifecycle facts`,
      );
    }
    const lifecycle = deriveFundingLifecycle(facts);
    const terminalEvidenceWatch = await client.query<{ watching: boolean }>(
      `select (
             exists (
               select 1
               from funding_operation_steps step
               join funding_operation_step_attempts attempt
                 on attempt.step_id = step.id
               where step.operation_id = $1::uuid
                 and attempt.broadcast_may_have_occurred
                 and attempt.receipt_ref_ciphertext is not null
                 and attempt.receipt_ref_lookup_hmac is not null
                 and attempt.lookup_key_version is not null
             )
             or exists (
               select 1
               from funding_observations refund
               where refund.operation_id = $1::uuid
                 and refund.kind = 'refund_credit'
                 and (
                   (
                     refund.finality_status = 'finalized'
                     and refund.canonical
                     and refund.finalized_at >=
                           $2::timestamptz - interval '15 minutes'
                   )
                   or (
                     refund.finality_status = 'reorged'
                     and not refund.canonical
                     and refund.reorged_at >=
                           $2::timestamptz - interval '15 minutes'
                   )
                 )
             )
           ) as watching`,
      [operation.id, now],
    );
    const terminalRelayRefundWatch = await client.query<{ watching: boolean }>(
      `select exists (
         select 1
           from funding_observations refund
          where refund.operation_id = $1::uuid
            and refund.kind = 'refund_credit'
            and (
              (
                refund.finality_status = 'finalized'
                and refund.canonical
                and refund.finalized_at >= $2::timestamptz - interval '15 minutes'
              )
              or (
                refund.finality_status = 'reorged'
                and not refund.canonical
                and refund.reorged_at >= $2::timestamptz - interval '15 minutes'
              )
            )
       ) as watching`,
      [operation.id, now],
    );
    const recentFailedReceiptWatch = await client.query<{ watching: boolean }>(
      `select exists (
         select 1
         from funding_operation_steps step
         join funding_step_receipt_observations receipt
           on receipt.step_id = step.id
         where step.operation_id = $1::uuid
           and receipt.status = 'failed'
           and receipt.canonical
           and receipt.evidence ->> 'failureFinalized' = 'true'
           and receipt.finalized_at >
                 $2::timestamptz - interval '15 minutes'
       ) as watching`,
      [operation.id, now],
    );
    return {
      state: {
        status: lifecycle.status,
        stage: lifecycle.progressStage,
      },
      recoveryMode: lifecycle.recoveryMode,
      recentFailedReceiptWatch:
        recentFailedReceiptWatch.rows[0]?.watching === true,
      terminalReceiptWatch:
        terminalEvidenceWatch.rows[0]?.watching === true ||
        isDirectWithdrawalExecutionKind(
          operation.supportMetadata.withdrawalExecutionKind,
        ),
      terminalRelayRefundWatch:
        terminalRelayRefundWatch.rows[0]?.watching === true,
      awaitingProviderReference: waitState.awaitingProviderReference,
      awaitingUnbroadcastActionReport:
        waitState.awaitingUnbroadcastActionReport,
      broadcastEvidenceActiveUntil: waitState.broadcastEvidenceActiveUntil,
      providerReferenceRecoveryAt: waitState.providerReferenceRecoveryAt,
      unbroadcastActionExpiresAt: await unbroadcastActionExpiresAt(
        client,
        operation.id,
        now,
      ),
    };
  });
}

export async function expireUnbroadcastActionWait(
  pool: Pool,
  input: Readonly<{ operationId: string; now: Date }>,
): Promise<boolean> {
  return tx(pool, async (client) => {
    await assertFundingEvidenceRepairFence(client, input.operationId);
    const operation = await fetchFundingOperationForWorkerInTransaction(
      client,
      input.operationId,
    );
    const facts = operation
      ? await loadFundingLifecycleFactsForOperationInTransaction(client, {
          operationId: operation.id,
          now: input.now,
          reconciliationEvidenceTimeoutMs:
            DEFAULT_FUNDING_RECONCILIATION_TERMINAL_TIMEOUT_MS,
        })
      : null;
    const lifecycle = facts ? deriveFundingLifecycle(facts) : null;
    if (
      !operation ||
      !lifecycle ||
      lifecycle.safety.terminal ||
      !(await awaitingUnbroadcastActionReport(client, operation.id, input.now))
    ) {
      return false;
    }
    const actionExpiresAt = await unbroadcastActionExpiresAt(
      client,
      operation.id,
      input.now,
    );
    if (!actionExpiresAt || actionExpiresAt.getTime() > input.now.getTime()) {
      return false;
    }
    const cancellationFacts =
      await recordSafeFundingActionCancellationsInTransaction(client, {
        operationId: operation.id,
        now: input.now,
      });
    if (cancellationFacts.unsafeStepIds.length > 0) {
      return false;
    }
    await writeFundingOperationSupportFactsInTransaction(client, {
      operationId: operation.id,
      expectedVersion: operation.version,
      supportMetadataPatch: {
        actionWaitExpiredAt: input.now.toISOString(),
        terminalReason: "unbroadcast_action_expired",
      },
      now: input.now,
    });
    const reduction = await reduceFundingOperationInTransaction(client, {
      operationId: operation.id,
      now: input.now,
    });
    if (
      reduction.finalState.status !== "cancelled" ||
      reduction.finalState.stage !== "terminal"
    ) {
      throw new Error(
        `expired unbroadcast funding operation ${operation.id} did not cancel`,
      );
    }
    return true;
  });
}

async function markFundingOperationRecoveryRequiredInTransaction(
  client: PoolClient,
  input: Readonly<{
    operationId: string;
    errorCode: string;
    recoveryMode: FundingRecoveryMode;
    now: Date;
  }>,
): Promise<boolean> {
  await assertFundingEvidenceRepairFence(client, input.operationId);
  let operation = await fetchFundingOperationForWorkerInTransaction(
    client,
    input.operationId,
  );
  if (!operation) {
    return false;
  }
  if (input.recoveryMode === "manual_review") {
    // A manual escalation is a durable typed fact. It is deliberately not
    // inferred from, or written through, the previous public cache state.
    operation = await writeFundingOperationSupportFactsInTransaction(client, {
      operationId: operation.id,
      expectedVersion: operation.version,
      supportMetadataPatch: {
        lifecycleManualRecovery: {
          code: input.errorCode,
          requestedAt: input.now.toISOString(),
        },
        reconciliationRecoveryRequiredAt: input.now.toISOString(),
        reconciliationRecoveryReason: input.errorCode,
      },
      now: input.now,
    });
  } else {
    // Record the elapsed automatic-evidence window as a durable fact before
    // refreshing the projection cache. The generic active window is only a
    // timer for an in-progress reconciliation; it must be clearable without
    // making an already-escalated operation appear active again.
    operation = await writeFundingOperationSupportFactsInTransaction(client, {
      operationId: operation.id,
      expectedVersion: operation.version,
      supportMetadataPatch: {
        lifecycleAutomaticRecovery: {
          code: input.errorCode,
          requestedAt: input.now.toISOString(),
        },
      },
      now: input.now,
    });
  }
  const facts = await loadFundingLifecycleFactsForOperationInTransaction(
    client,
    {
      operationId: operation.id,
      now: input.now,
      reconciliationEvidenceTimeoutMs:
        DEFAULT_FUNDING_RECONCILIATION_TERMINAL_TIMEOUT_MS,
    },
  );
  if (!facts) return false;
  const lifecycle = deriveFundingLifecycle(facts);
  if (lifecycle.status !== "recovery_required") {
    if (lifecycle.safety.terminal) {
      // The incident cannot override a proven settlement. Still materialize
      // that settlement before stopping the lease: otherwise the public cache
      // and reservation accounting can remain at the previous recovery state.
      // Restrict this to terminal outcomes; escalation must not resume a Buy.
      await reduceFundingOperationInTransaction(client, {
        operationId: operation.id,
        now: input.now,
      });
    }
    return false;
  }
  await writeFundingActionProjectionCachesInTransaction(
    client,
    lifecycle,
    input.now,
  );
  await writeFundingOperationLifecycleProjectionCacheInTransaction(client, {
    operationId: operation.id,
    expectedVersion: operation.version,
    state: {
      status: lifecycle.status,
      stage: lifecycle.progressStage,
    },
    recoveryMode: lifecycle.recoveryMode,
    errorCode: input.errorCode,
    supportMetadataPatch: undefined,
    now: input.now,
  });
  return true;
}

async function markFundingOperationRecoveryRequired(
  pool: Pool,
  input: Parameters<
    typeof markFundingOperationRecoveryRequiredInTransaction
  >[1],
): Promise<boolean> {
  return tx(pool, (client) =>
    markFundingOperationRecoveryRequiredInTransaction(client, input),
  );
}

/** Stopping automatic work and publishing its incident are one leased effect. */
async function finishFundingReconciliationLease(
  pool: Pool,
  input: Parameters<typeof finishFundingReconciliationLeaseRaw>[1],
): Promise<void> {
  await tx(pool, async (client) => {
    const job = await client.query<{ operation_id: string }>(
      `select operation_id from funding_reconciliation_jobs where id = $1`,
      [input.jobId],
    );
    const operationId = job.rows[0]?.operation_id;
    if (operationId)
      await assertFundingEvidenceRepairFence(client, operationId);
    const now = fundingEvidenceRepairTime(input.now);
    if (
      operationId &&
      input.result.kind === "error" &&
      input.result.deadLetter === true
    ) {
      await markFundingOperationRecoveryRequiredInTransaction(client, {
        operationId,
        errorCode: input.result.errorCode,
        recoveryMode: "manual_review",
        now,
      });
    }
    // A lost lease rolls back the incident fact as well as the job update.
    await finishFundingReconciliationLeaseRaw(client, { ...input, now });
  });
}

async function processLease(
  pool: Pool,
  lease: FundingReconciliationLease,
  options: Required<
    Pick<
      FundingReconciliationBatchOptions,
      | "maxAttempts"
      | "pollDelayMs"
      | "idlePollDelayMs"
      | "recoveryPollDelayMs"
      | "retryDelayMs"
      | "terminalTimeoutMs"
    >
  > &
    Readonly<{ now: Date }>,
  providerPoll?: FundingReconciliationBatchOptions["providerPoll"],
  receiptPoll?: FundingReconciliationBatchOptions["receiptPoll"],
  postconditionPoll?: FundingReconciliationBatchOptions["postconditionPoll"],
  destinationPoll?: FundingReconciliationBatchOptions["destinationPoll"],
  evidenceRepairClock?: Readonly<{ now?: Date; leaseSeconds?: number }>,
): Promise<"completed" | "requeued" | "failed" | "dead_lettered"> {
  let ordinaryFence:
    | Parameters<typeof withFundingEvidenceRepairFence>[0]
    | null = null;
  const releaseSupersededLease = async (authorityUnavailable = false) => {
    const now = evidenceRepairClock?.now ?? new Date();
    try {
      await finishFundingReconciliationLeaseRaw(pool, {
        jobId: lease.jobId,
        leaseOwner: lease.leaseOwner,
        leaseToken: lease.leaseToken,
        now,
        result: authorityUnavailable
          ? {
              kind: "error",
              dueAt: new Date(now.getTime() + options.retryDelayMs),
              errorCode: "funding_observation_authority_unavailable",
              errorSummary:
                "Observation authority is unavailable; no financial projection was changed",
            }
          : { kind: "requeue", dueAt: now },
      });
    } catch (error) {
      if (
        !(
          error instanceof FundingPersistenceError &&
          error.code === "lease_lost"
        )
      )
        throw error;
    }
    return "failed" as const;
  };
  try {
    const repairHeader = await pool.query<{
      status: string;
      recovery_mode: string | null;
      support_metadata: JsonRecord;
      consent_stopped: boolean;
    }>(
      `select operation_row.status, operation_row.recovery_mode, operation_row.support_metadata,
       (operation_row.expires_at <= $2 or (
         exists (select 1 from funding_operation_steps action_row where action_row.operation_id=operation_row.id)
         and not exists (select 1 from funding_operation_steps action_row
           where action_row.operation_id=operation_row.id
             and (action_row.action_expires_at is null or action_row.action_expires_at > $2))
       )) as consent_stopped
       from funding_operations operation_row where operation_row.id=$1`,
      [lease.operationId, options.now],
    );
    const repairRow = repairHeader.rows[0];
    const repair = parseFundingEvidenceRepairState(
      repairRow?.support_metadata.evidenceRepairV1,
    );
    if (
      repairRow &&
      "evidenceRepairV1" in repairRow.support_metadata &&
      !repair
    )
      return "failed";
    const nonterminal =
      repairRow !== undefined &&
      !["completed", "refunded", "failed", "cancelled"].includes(
        repairRow.status,
      );
    // A claimed late-evidence wake is already addressed work. Do not send a
    // stopped legacy operation through the manual-review/housekeeping gate just
    // because it predates the repair envelope. Unscheduled legacy rows are not
    // selected here; the background sweep remains bounded and unchanged.
    const awakenedLegacyStopped =
      !repair &&
      nonterminal &&
      (typeof repairRow.support_metadata.evidenceOnlyRecoveryAt === "string" ||
        (repairRow.consent_stopped &&
          repairRow.recovery_mode === "manual_review"));
    if (
      (repair &&
        (repair.generation > repair.processedGeneration || nonterminal)) ||
      awakenedLegacyStopped
    ) {
      try {
        return await processFundingEvidenceRepairLease(pool, lease, {
          ...options,
          // processLease has a batch-time snapshot for ordinary lifecycle
          // decisions. Only the caller's explicit test clock may freeze lease
          // renewal/completion after potentially slow receipt/provider I/O.
          now: evidenceRepairClock?.now,
          leaseSeconds: evidenceRepairClock?.leaseSeconds,
          workerId: lease.leaseOwner,
          providerPoll,
          receiptPoll,
          postconditionPoll,
          destinationPoll,
        });
      } catch (error) {
        if (
          error instanceof FundingPersistenceError &&
          error.code === "lease_lost"
        ) {
          const supersededAt = evidenceRepairClock?.now ?? new Date();
          try {
            // A new generation may invalidate acquisition while this worker
            // still owns the queue lease. Release only that valid lease so the
            // newer explicit request is not delayed behind its old timeout.
            await finishFundingReconciliationLeaseRaw(pool, {
              ...lease,
              now: supersededAt,
              result: { kind: "requeue", dueAt: supersededAt },
            });
          } catch (finishError) {
            if (
              !(
                finishError instanceof FundingPersistenceError &&
                finishError.code === "lease_lost"
              )
            )
              throw finishError;
          }
          return "failed";
        }
        const failedAt = evidenceRepairClock?.now ?? new Date();
        try {
          await finishFundingReconciliationLeaseRaw(pool, {
            ...lease,
            now: failedAt,
            result: {
              kind: "error",
              deadLetter: true,
              dueAt: new Date(failedAt.getTime() + options.recoveryPollDelayMs),
              errorCode: fundingEvidenceRepairErrorCode(error),
              errorSummary:
                "Evidence-only repair is unavailable; no transaction was sent",
            },
          });
        } catch (finishError) {
          if (
            !(
              finishError instanceof FundingPersistenceError &&
              finishError.code === "lease_lost"
            )
          )
            throw finishError;
        }
        return "failed";
      }
    }
    ordinaryFence = {
      ...lease,
      generation: repair?.generation ?? null,
      now: () => evidenceRepairClock?.now ?? new Date(),
    };
    // Ordinary terminal watches retain their cadence, but they still observe a
    // specific repair generation (or its absence) across external acquisition.
    return await withFundingEvidenceRepairFence(
      ordinaryFence,
      async (): Promise<
        "completed" | "requeued" | "failed" | "dead_lettered"
      > => {
        await tx(pool, async (client) => {
          await assertFundingEvidenceRepairFence(client, lease.operationId);
          const operation = await fetchFundingOperationForWorkerInTransaction(
            client,
            lease.operationId,
          );
          const safeClosed = operation
            ? await closeExpiredSafeFundingPreparationsInTransaction(
                client,
                operation.id,
                options.now,
              )
            : false;
          const embeddedClosed = operation
            ? await closeExpiredEmbeddedFundingPreparationsInTransaction(
                client,
                operation.id,
                options.now,
              )
            : false;
          const solanaClosed = operation
            ? await closeExpiredSolanaPreparationsInTransaction(
                client,
                operation.id,
                options.now,
              )
            : false;
          if (operation && (safeClosed || embeddedClosed || solanaClosed)) {
            // A closed, never-admitted attempt is definitive cancellation evidence.
            // Existing reduction detaches the old Buy and frees its reservations.
            await reduceFundingOperationInTransaction(client, {
              operationId: operation.id,
              now: options.now,
            });
          }
        });
        let operationBeforePoll = await loadFundingOperationState(
          pool,
          lease.operationId,
          options.now,
          options.terminalTimeoutMs,
        );
        if (
          operationBeforePoll.awaitingUnbroadcastActionReport &&
          operationBeforePoll.unbroadcastActionExpiresAt !== null &&
          operationBeforePoll.unbroadcastActionExpiresAt.getTime() <=
            options.now.getTime() &&
          (await expireUnbroadcastActionWait(pool, {
            operationId: lease.operationId,
            now: options.now,
          }))
        ) {
          if (operationBeforePoll.recentFailedReceiptWatch) {
            // Expiry releases an unused retry, but the earlier canonical failure
            // remains under its bounded deep-reorg watch. Reload the now-terminal
            // operation and keep this job alive until that watch ends.
            operationBeforePoll = await loadFundingOperationState(
              pool,
              lease.operationId,
              options.now,
              options.terminalTimeoutMs,
            );
          } else {
            await finishFundingReconciliationLease(pool, {
              jobId: lease.jobId,
              leaseOwner: lease.leaseOwner,
              leaseToken: lease.leaseToken,
              result: { kind: "completed" },
              now: options.now,
            });
            return "completed";
          }
        }
        const pollEvidence = await pollFundingReconciliationEvidence({
          operationId: lease.operationId,
          state: operationBeforePoll.state,
          recoveryMode: operationBeforePoll.recoveryMode,
          recentFailedReceiptWatch:
            operationBeforePoll.recentFailedReceiptWatch,
          terminalReceiptWatch: operationBeforePoll.terminalReceiptWatch,
          terminalRelayRefundWatch:
            operationBeforePoll.terminalRelayRefundWatch,
          awaitingUnbroadcastActionReport:
            operationBeforePoll.awaitingUnbroadcastActionReport,
          now: options.now,
          providerPoll,
          receiptPoll,
          postconditionPoll,
          destinationPoll,
        });
        if (pollEvidence.terminalReceiptPollFailed) {
          const terminalReceiptVerificationWindow = await pool.query<{
            expired: boolean;
          }>(
            `select exists (
                 select 1
                   from funding_operation_steps step
                   join funding_step_receipt_observations receipt
                     on receipt.step_id = step.id
                  where step.operation_id = $1::uuid
                    and receipt.status in ('finalized', 'failed')
                    and receipt.canonical
                    and receipt.finalized_at <=
                          $2::timestamptz - interval '15 minutes'
               )
               and not exists (
                 select 1
                   from funding_operation_steps step
                   join funding_step_receipt_observations receipt
                     on receipt.step_id = step.id
                  where step.operation_id = $1::uuid
                    and receipt.status in ('finalized', 'failed')
                    and receipt.canonical
                    and receipt.finalized_at >
                          $2::timestamptz - interval '15 minutes'
               ) as expired`,
            [lease.operationId, options.now],
          );
          const deadLetter =
            terminalReceiptVerificationWindow.rows[0]?.expired === true;
          await finishFundingReconciliationLease(pool, {
            jobId: lease.jobId,
            leaseOwner: lease.leaseOwner,
            leaseToken: lease.leaseToken,
            result: {
              kind: "error",
              dueAt: new Date(options.now.getTime() + options.retryDelayMs),
              errorCode: "terminal_relay_receipt_verification_unavailable",
              errorSummary:
                "terminal action receipt canonicality verification was unavailable",
              deadLetter,
            },
            now: options.now,
          });
          return deadLetter ? "dead_lettered" : "requeued";
        }
        const reduction = await reduceFundingOperation(pool, {
          operationId: lease.operationId,
          now: options.now,
        });
        const unresolvedReceiptReorg = await pool.query<{ incident: boolean }>(
          `select exists (
         select 1
           from funding_step_receipt_observations receipt
           join funding_operation_step_attempts receipt_attempt
             on receipt_attempt.id = receipt.attempt_id
          where receipt.operation_id = $1::uuid
            and receipt.status = 'reorged'
            and receipt_attempt.actual_costs ->> 'retryableAfterReorg'
                  is distinct from 'true'
            and receipt.reorged_at <=
                  $2::timestamptz - interval '15 minutes'
       ) as incident`,
          [lease.operationId, options.now],
        );
        if (unresolvedReceiptReorg.rows[0]?.incident === true) {
          await finishFundingReconciliationLease(pool, {
            jobId: lease.jobId,
            leaseOwner: lease.leaseOwner,
            leaseToken: lease.leaseToken,
            result: {
              kind: "error",
              dueAt: options.now,
              errorCode: FUNDING_RECEIPT_REORG_UNRESOLVED_ERROR_CODE,
              errorSummary:
                "funding action receipt reorg remained unresolved after its canonical watch window",
              deadLetter: true,
            },
            now: options.now,
          });
          return "dead_lettered";
        }
        const actionReceiptReorgWatch = reduction.terminal
          ? await pool.query<{ watching: boolean }>(
              `select exists (
             select 1
               from funding_operation_steps step
               join funding_step_receipt_observations receipt
                 on receipt.step_id = step.id
              where step.operation_id = $1::uuid
                and receipt.status in ('finalized', 'failed')
                and receipt.finalized_at > $2::timestamptz - interval '15 minutes'
             union all
             select 1
               from funding_observations refund
              where refund.operation_id = $1::uuid
                and refund.kind = 'refund_credit'
                and (
                  (
                    refund.finality_status = 'finalized'
                    and refund.canonical
                    and refund.finalized_at >
                          $2::timestamptz - interval '15 minutes'
                  )
                  or (
                    refund.finality_status = 'reorged'
                    and not refund.canonical
                    and refund.reorged_at >
                          $2::timestamptz - interval '15 minutes'
                  )
                )
           ) as watching`,
              [lease.operationId, options.now],
            )
          : null;
        const reductionCompleted =
          reduction.terminal &&
          !reduction.reorgBlockedByTerminalState &&
          actionReceiptReorgWatch?.rows[0]?.watching !== true;
        const canonicalFinalizedStepEvidencePendingReduction =
          reductionCompleted
            ? false
            : await hasCanonicalFinalizedStepEvidencePendingReduction(
                pool,
                lease.operationId,
                options.now,
              );
        // A reorged refund is a money-movement incident, not a property of the
        // materialized operation cache.  The projector deliberately reopens its
        // public cache to recovery_required as soon as the canonical credit is
        // lost.  Keep the bounded watch/dead-letter decision anchored in the
        // reorged refund fact, otherwise that correct cache update would turn the
        // final scan into an unbounded retry loop.
        const terminalRefundReorgIncident = await pool.query<{
          incident: boolean;
        }>(
          `select exists (
               select 1
                 from funding_observations reorged_refund
                where reorged_refund.operation_id = $1::uuid
                  and reorged_refund.kind = 'refund_credit'
                  and reorged_refund.finality_status = 'reorged'
                  and not reorged_refund.canonical
                  and reorged_refund.reorged_at <=
                        $2::timestamptz - interval '15 minutes'
                  and not exists (
                    select 1
                      from funding_observations replacement_refund
                     where replacement_refund.operation_id =
                             reorged_refund.operation_id
                       and replacement_refund.id <> reorged_refund.id
                       and replacement_refund.kind = 'refund_credit'
                       and replacement_refund.segment_id is not distinct from
                             reorged_refund.segment_id
                       and replacement_refund.network_id =
                             reorged_refund.network_id
                       and replacement_refund.asset_id =
                             reorged_refund.asset_id
                       and replacement_refund.asset_decimals =
                             reorged_refund.asset_decimals
                       and replacement_refund.raw_amount =
                             reorged_refund.raw_amount
                       and replacement_refund.metadata ->>
                             'replacementForRefundObservationId' =
                             reorged_refund.id::text
                       and replacement_refund.observed_at >=
                             reorged_refund.reorged_at
                       and (
                         (
                           replacement_refund.finality_status = 'finalized'
                           and replacement_refund.canonical
                         )
                         or (
                           replacement_refund.finality_status = 'reorged'
                           and not replacement_refund.canonical
                         )
                       )
                  )
             ) as incident`,
          [lease.operationId, options.now],
        );
        if (terminalRefundReorgIncident.rows[0]?.incident === true) {
          await finishFundingReconciliationLease(pool, {
            jobId: lease.jobId,
            leaseOwner: lease.leaseOwner,
            leaseToken: lease.leaseToken,
            result: {
              kind: "error",
              dueAt: options.now,
              errorCode: TERMINAL_REFUND_REORG_UNRESOLVED_ERROR_CODE,
              errorSummary:
                "terminal Relay refund reorg remained unresolved after its canonical recovery window",
              deadLetter: true,
            },
            now: options.now,
          });
          return "dead_lettered";
        }
        const activeWindow = reductionCompleted
          ? null
          : await synchronizeFundingReconciliationActiveWindow(pool, {
              operationId: lease.operationId,
              attemptCount: lease.attemptCount,
              now: options.now,
              terminalTimeoutMs: options.terminalTimeoutMs,
            });
        const disposition = fundingReconciliationDisposition({
          canonicalFinalizedStepEvidencePendingReduction,
          state: reduction.finalState,
          recoveryMode: reduction.recoveryMode,
          reconciliationEvidenceTimedOut:
            reduction.reconciliationEvidenceTimedOut,
          automaticRecoveryRecorded: reduction.automaticRecoveryRecorded,
          reductionCompleted,
          reconciliationStartedAt: activeWindow?.startedAt ?? null,
          now: options.now,
          terminalTimeoutMs: options.terminalTimeoutMs,
        });
        // A receipt lookup can resolve the provider reference in this very pass.
        // Do not schedule from its stale pre-poll replay lease after new evidence.
        const schedulingWaitState = await fundingReconciliationWaitState(
          pool,
          lease.operationId,
          options.terminalTimeoutMs,
          options.now,
        );
        const providerReferenceDueAt =
          schedulingWaitState.awaitingProviderReference &&
          schedulingWaitState.providerReferenceRecoveryAt
            ? new Date(
                Math.max(
                  schedulingWaitState.providerReferenceRecoveryAt.getTime(),
                  options.now.getTime() + options.pollDelayMs,
                ),
              )
            : null;
        if (disposition === "complete") {
          await finishFundingReconciliationLease(pool, {
            jobId: lease.jobId,
            leaseOwner: lease.leaseOwner,
            leaseToken: lease.leaseToken,
            result: { kind: "completed" },
            now: options.now,
          });
          return "completed";
        }
        if (disposition === "recovery_required") {
          await markFundingOperationRecoveryRequired(pool, {
            operationId: lease.operationId,
            errorCode: FUNDING_RECONCILIATION_TIMEOUT_ERROR_CODE,
            recoveryMode: "automatic_evidence",
            now: options.now,
          });
          await finishFundingReconciliationLease(pool, {
            jobId: lease.jobId,
            leaseOwner: lease.leaseOwner,
            leaseToken: lease.leaseToken,
            result: {
              kind: "requeue",
              dueAt:
                providerReferenceDueAt ??
                new Date(
                  options.now.getTime() +
                    fundingReconciliationPollDelayMs(
                      {
                        status: "recovery_required",
                        stage: reduction.finalState.stage,
                      },
                      {
                        activePollDelayMs: options.pollDelayMs,
                        broadcastEvidenceActiveUntil:
                          schedulingWaitState.broadcastEvidenceActiveUntil,
                        idlePollDelayMs: options.idlePollDelayMs,
                        now: options.now,
                        recoveryMode: "automatic_evidence",
                        recoveryPollDelayMs: options.recoveryPollDelayMs,
                      },
                    ),
                ),
            },
            now: options.now,
          });
          return "requeued";
        }
        // A planned but unused source action can outlive a finalized credit.
        // It cannot supply the order hash after the consumer lease expires.
        if (
          reduction.finalState.status === "ready" &&
          reduction.finalState.stage === "ready_for_consumer" &&
          !schedulingWaitState.awaitingProviderReference &&
          (!schedulingWaitState.broadcastEvidenceActiveUntil ||
            schedulingWaitState.broadcastEvidenceActiveUntil <= options.now)
        ) {
          const evidence = await inspectStalledAmmBuy(
            pool,
            lease.operationId,
            options.now,
          );
          if (evidence) {
            await finishFundingReconciliationLease(pool, {
              jobId: lease.jobId,
              leaseOwner: lease.leaseOwner,
              leaseToken: lease.leaseToken,
              result: {
                kind: "error",
                errorCode: evidence,
                errorSummary:
                  "Expired Limitless AMM buy requires order verification. Do not retry.",
                dueAt: new Date(options.now.getTime() + STALLED_AMM_RECHECK_MS),
              },
              now: options.now,
            });
            return "requeued";
          }
        }
        await finishFundingReconciliationLease(pool, {
          jobId: lease.jobId,
          leaseOwner: lease.leaseOwner,
          leaseToken: lease.leaseToken,
          result: {
            kind: "requeue",
            dueAt:
              providerReferenceDueAt !== null
                ? providerReferenceDueAt
                : new Date(
                    options.now.getTime() +
                      fundingReconciliationPollDelayMs(reduction.finalState, {
                        activePollDelayMs: options.pollDelayMs,
                        broadcastEvidenceActiveUntil:
                          schedulingWaitState.broadcastEvidenceActiveUntil,
                        idlePollDelayMs: options.idlePollDelayMs,
                        now: options.now,
                        recoveryMode: reduction.recoveryMode,
                        recoveryPollDelayMs: options.recoveryPollDelayMs,
                        awaitingUnbroadcastActionReport:
                          schedulingWaitState.awaitingUnbroadcastActionReport,
                      }),
                  ),
          },
          now: options.now,
        });
        return "requeued";
      },
    );
  } catch (error) {
    if (
      isFundingEvidenceRepairFenceLost(error) ||
      (error instanceof FundingPersistenceError && error.code === "lease_lost")
    )
      return releaseSupersededLease();
    // A failed header read never established authority over operation facts.
    // Only release the still-owned job, at the existing technical retry cadence.
    if (!ordinaryFence) return releaseSupersededLease(true);
    const recover = async (): Promise<
      "completed" | "requeued" | "failed" | "dead_lettered"
    > => {
      const detail = summarizeError(error);
      const activeWindow = await synchronizeFundingReconciliationActiveWindow(
        pool,
        {
          operationId: lease.operationId,
          attemptCount: lease.attemptCount,
          now: options.now,
          terminalTimeoutMs: options.terminalTimeoutMs,
        },
      );
      const terminalTimeoutReached =
        activeWindow != null &&
        fundingReconciliationTerminalTimeoutReached({
          reconciliationStartedAt: activeWindow.startedAt,
          now: options.now,
          terminalTimeoutMs: options.terminalTimeoutMs,
        });
      const timeoutRecoveryRequired = terminalTimeoutReached
        ? await markFundingOperationRecoveryRequired(pool, {
            operationId: lease.operationId,
            errorCode: FUNDING_RECONCILIATION_TIMEOUT_ERROR_CODE,
            recoveryMode: "automatic_evidence",
            now: options.now,
          })
        : false;
      if (timeoutRecoveryRequired) {
        await finishFundingReconciliationLease(pool, {
          jobId: lease.jobId,
          leaseOwner: lease.leaseOwner,
          leaseToken: lease.leaseToken,
          result: {
            kind: "requeue",
            dueAt: new Date(
              options.now.getTime() + options.recoveryPollDelayMs,
            ),
          },
          now: options.now,
        });
        return "requeued";
      }
      const maximumActiveAttemptsReached =
        activeWindow != null &&
        lease.attemptCount - activeWindow.initialAttemptCount >=
          options.maxAttempts;
      const deadLetter =
        maximumActiveAttemptsReached &&
        !timeoutRecoveryRequired &&
        fundingReconciliationErrorIsNonTransient(error);
      await finishFundingReconciliationLease(pool, {
        jobId: lease.jobId,
        leaseOwner: lease.leaseOwner,
        leaseToken: lease.leaseToken,
        result: {
          kind: "error",
          dueAt: new Date(options.now.getTime() + options.retryDelayMs),
          errorCode: detail.code,
          errorSummary: detail.summary,
          deadLetter,
        },
        now: options.now,
      });
      return deadLetter ? "dead_lettered" : "failed";
    };
    try {
      return await withFundingEvidenceRepairFence(ordinaryFence, recover);
    } catch (recoveryError) {
      if (
        isFundingEvidenceRepairFenceLost(recoveryError) ||
        (recoveryError instanceof FundingPersistenceError &&
          recoveryError.code === "lease_lost")
      )
        return releaseSupersededLease();
      throw recoveryError;
    }
  }
}

/** Persist only known internal codes, never provider messages/URLs/references. */
export function fundingEvidenceRepairErrorCode(error: unknown): string {
  if (error instanceof FundingPersistenceError)
    return `evidence_repair_${error.code}`;
  if (error instanceof AggregateError) {
    for (const nested of error.errors) {
      const code = fundingEvidenceRepairErrorCode(nested);
      if (code !== "evidence_repair_failed") return code;
    }
  }
  return "evidence_repair_failed";
}

type EvidenceRepairLease = Readonly<{
  jobId: string;
  operationId: string;
  leaseOwner: string;
  leaseToken: string;
}>;

async function lockFundingEvidenceRepairLease(
  client: PoolClient,
  lease: EvidenceRepairLease,
  now: Date,
): Promise<void> {
  // Keep the existing intent -> operation -> job lock order. In particular,
  // explicit requests and late evidence must not deadlock the stopping worker.
  await client.query(
    `select id from telegram_trade_intents where funding_operation_id=$1 order by id for update`,
    [lease.operationId],
  );
  await client.query(
    `select id from funding_operations where id=$1 for update`,
    [lease.operationId],
  );
  const owned = await client.query(
    `select id from funding_reconciliation_jobs where id=$1 and status='leased'
       and lease_owner=$2 and lease_token=$3 and lease_until>$4 for update`,
    [lease.jobId, lease.leaseOwner, lease.leaseToken, now],
  );
  if (owned.rowCount !== 1)
    throw new FundingPersistenceError(
      "lease_lost",
      "evidence repair lease is no longer owned",
    );
}

/** Observation/accounting only. There are deliberately no executor/consumer callbacks. */
async function processFundingEvidenceRepairLease(
  pool: Pool,
  lease: EvidenceRepairLease,
  options: FundingReconciliationBatchOptions,
): Promise<"completed" | "requeued" | "failed"> {
  const now = options.now ?? new Date();
  const currentTime = () => options.now ?? new Date();
  const receiptPoll = options.receiptPoll;
  const providerPoll = options.providerPoll;
  const postconditionPoll = options.postconditionPoll;
  const destinationPoll = options.destinationPoll;
  if (!receiptPoll) {
    await finishFundingReconciliationLeaseRaw(pool, {
      ...lease,
      now,
      result: {
        kind: "requeue",
        dueAt: new Date(now.getTime() + (options.retryDelayMs ?? 30_000)),
      },
    });
    return "requeued";
  }
  const started = await tx(pool, async (client) => {
    await lockFundingEvidenceRepairLease(client, lease, now);
    const snapshot = await loadFundingEvidenceRepairSnapshot(
      client,
      lease.operationId,
      now,
    );
    if (snapshot && !snapshot.compatible)
      throw new FundingPersistenceError(
        "lease_lost",
        "repair generation format changed",
      );
    if (!snapshot?.stopped)
      throw new FundingPersistenceError(
        "invalid_state_transition",
        "evidence-only repair requires stopped consent",
      );
    const previous = snapshot.repair ?? initialFundingEvidenceRepairState();
    const requested = previous.generation > previous.processedGeneration;
    const meaningful =
      requested ||
      previous.inputDigest !== snapshot.inputDigest ||
      previous.evaluatorRevision !== FUNDING_EVIDENCE_REPAIR_REVISION;
    const generation =
      meaningful && !requested ? previous.generation + 1 : previous.generation;
    const active = meaningful
      ? { ...previous, generation, state: "requested" as const }
      : previous;
    if (!snapshot.evidenceOnly || meaningful) {
      const operation = await fetchFundingOperationForWorkerInTransaction(
        client,
        lease.operationId,
      );
      if (!operation)
        throw new FundingPersistenceError(
          "operation_not_found",
          "repair operation disappeared",
        );
      await writeFundingOperationSupportFactsInTransaction(client, {
        operationId: operation.id,
        expectedVersion: operation.version,
        now,
        supportMetadataPatch: {
          ...(!snapshot.evidenceOnly
            ? { evidenceOnlyRecoveryAt: now.toISOString() }
            : {}),
          evidenceRepairV1: JSON.parse(JSON.stringify(active)) as JsonRecord,
        },
      });
    }
    if (meaningful)
      await client.query(
        `update funding_reconciliation_jobs set attempt_count=attempt_count+1 where id=$1`,
        [lease.jobId],
      );
    return {
      snapshot,
      previous,
      generation,
      meaningful,
      skipSourceKeys: intrinsicFundingReceiptSourceKeys(previous),
    };
  });
  let failed = false;
  let canonicalUnavailable = false;
  let dynamicSources = false;
  let sourceProbes: Readonly<Record<string, FundingEvidenceRepairProbe>> = {};
  const poll = async (
    stage: "receipt" | "provider" | "postcondition" | "destination",
    work: () => Promise<unknown>,
  ) => {
    await renewFundingReconciliationLease(pool, {
      ...lease,
      now: currentTime(),
      leaseSeconds: options.leaseSeconds ?? 30,
    });
    try {
      await withFundingEvidenceRepairFence(
        { ...lease, generation: started.generation, now: currentTime },
        work,
      );
    } catch (error) {
      if (isFundingEvidenceRepairFenceLost(error))
        throw new FundingPersistenceError(
          "lease_lost",
          "evidence acquisition apply fence was lost",
        );
      if (
        error instanceof FundingPersistenceError &&
        error.code === "lease_lost"
      )
        throw error;
      failed = true;
      if (stage !== "provider") canonicalUnavailable = true;
    }
  };
  await poll("receipt", async () => {
    const result = await receiptPoll(lease.operationId, currentTime(), {
      skipSourceKeys: started.skipSourceKeys,
      skipUnchanged: true,
    });
    sourceProbes = Object.fromEntries(
      Object.entries(result.sourceProbes ?? {}).flatMap(([key, value]) => {
        const probe = sanitizeFundingEvidenceRepairProbe(value);
        return /^[a-f0-9]{64}$/.test(key) && probe ? [[key, probe]] : [];
      }),
    );
    dynamicSources = result.dynamicSources ?? result.receiptsPolled > 0;
  });
  // Acquisition is dependency-specific. A known immutable source mismatch is
  // skipped, but pending/provider/destination/refund evidence remains observable.
  let acquired = await loadFundingEvidenceRepairSnapshot(
    pool,
    lease.operationId,
    currentTime(),
  );
  if (!acquired)
    throw new FundingPersistenceError(
      "operation_not_found",
      "repair operation disappeared",
    );
  if (acquired.providerNeeded && providerPoll)
    await poll("provider", () =>
      providerPoll(lease.operationId, currentTime()),
    );
  if (acquired.postconditionNeeded && postconditionPoll)
    await poll("postcondition", () =>
      postconditionPoll(lease.operationId, currentTime()),
    );
  if (acquired.destinationNeeded && destinationPoll)
    await poll("destination", () =>
      destinationPoll(lease.operationId, currentTime()),
    );
  // Keep standalone/direct ingress observers for the first explicit pass even
  // without a provider request; absent facts never become proof of no transfer.
  if (
    (started.meaningful ||
      started.previous.reason === "verification_unavailable") &&
    !acquired.destinationNeeded &&
    destinationPoll
  )
    await poll("destination", () =>
      destinationPoll(lease.operationId, currentTime()),
    );
  if (
    (started.meaningful ||
      started.previous.reason === "verification_unavailable") &&
    !acquired.postconditionNeeded &&
    postconditionPoll
  )
    await poll("postcondition", () =>
      postconditionPoll(lease.operationId, currentTime()),
    );
  return tx(pool, async (client) => {
    const finishedAt = currentTime();
    await lockFundingEvidenceRepairLease(client, lease, finishedAt);
    acquired = await loadFundingEvidenceRepairSnapshot(
      client,
      lease.operationId,
      finishedAt,
    );
    if (!acquired)
      throw new FundingPersistenceError(
        "operation_not_found",
        "repair operation disappeared",
      );
    if (!acquired.compatible)
      throw new FundingPersistenceError(
        "lease_lost",
        "repair generation format changed",
      );
    const latest = acquired.repair ?? initialFundingEvidenceRepairState();
    if (latest.generation !== started.generation) {
      await finishFundingReconciliationLeaseRaw(client, {
        ...lease,
        now: finishedAt,
        result: { kind: "requeue", dueAt: finishedAt },
      });
      return "requeued";
    }
    const changed = acquired.inputDigest !== started.snapshot.inputDigest;
    let terminal = false;
    if (
      !canonicalUnavailable &&
      (started.meaningful ||
        changed ||
        (latest.reason === "verification_unavailable" && !failed))
    ) {
      const reduction = await reduceFundingOperationInTransaction(client, {
        operationId: lease.operationId,
        now: finishedAt,
      });
      terminal = reduction.terminal;
      const reduced = await loadFundingEvidenceRepairSnapshot(
        client,
        lease.operationId,
        finishedAt,
      );
      if (!reduced)
        throw new FundingPersistenceError(
          "operation_not_found",
          "repair operation disappeared",
        );
      acquired = reduced;
    }
    const newRetryWindow =
      changed || started.meaningful || latest.retryStartedAt === null;
    const retryStartedAt = failed
      ? newRetryWindow
        ? finishedAt.toISOString()
        : latest.retryStartedAt
      : null;
    const proposedRetryCount = failed
      ? newRetryWindow
        ? 1
        : latest.retryCount + 1
      : 0;
    const technicalRetry =
      failed &&
      retryStartedAt !== null &&
      proposedRetryCount < (options.maxAttempts ?? 20) &&
      finishedAt.getTime() - Date.parse(retryStartedAt) <
        (options.terminalTimeoutMs ??
          DEFAULT_FUNDING_RECONCILIATION_TERMINAL_TIMEOUT_MS);
    const retryCount =
      failed &&
      !technicalRetry &&
      !newRetryWindow &&
      latest.state === "waiting_evidence"
        ? latest.retryCount
        : proposedRetryCount;
    const probes = { ...latest.sourceProbes, ...sourceProbes };
    const next: FundingEvidenceRepairState = {
      ...latest,
      evaluatorRevision: FUNDING_EVIDENCE_REPAIR_REVISION,
      state: technicalRetry ? "technical_retry" : "waiting_evidence",
      processedGeneration: started.generation,
      inputDigest: acquired.inputDigest,
      reason: failed
        ? "verification_unavailable"
        : changed || started.meaningful
          ? "new_evidence"
          : "unchanged_evidence",
      sourceProbes: probes,
      lastProbe: Object.values(sourceProbes).at(-1) ?? latest.lastProbe,
      retryStartedAt,
      retryCount,
    };
    // No version churn on unchanged acquisition. 'new_evidence' describes the
    // last meaningful pass, not a reason to write another housekeeping version.
    if (
      !changed &&
      !started.meaningful &&
      !failed &&
      latest.reason === "new_evidence"
    )
      (next as { reason: FundingEvidenceRepairState["reason"] }).reason =
        latest.reason;
    if (!canonicalJsonEqual(latest, next)) {
      const operation = await fetchFundingOperationForWorkerInTransaction(
        client,
        lease.operationId,
      );
      if (!operation)
        throw new FundingPersistenceError(
          "operation_not_found",
          "repair operation disappeared",
        );
      await writeFundingOperationSupportFactsInTransaction(client, {
        operationId: operation.id,
        expectedVersion: operation.version,
        now: finishedAt,
        supportMetadataPatch: {
          evidenceRepairV1: JSON.parse(JSON.stringify(next)) as JsonRecord,
        },
      });
    }
    const dynamic =
      dynamicSources ||
      failed ||
      acquired.providerNeeded ||
      acquired.destinationNeeded ||
      acquired.postconditionNeeded;
    await finishFundingReconciliationLeaseRaw(client, {
      ...lease,
      now: finishedAt,
      result: terminal
        ? {
            kind: "requeue",
            dueAt: new Date(
              finishedAt.getTime() + (options.pollDelayMs ?? 15_000),
            ),
          }
        : {
            kind: "error",
            deadLetter: true,
            dueAt: dynamic
              ? new Date(
                  finishedAt.getTime() +
                    (technicalRetry
                      ? (options.retryDelayMs ?? 30_000)
                      : (options.recoveryPollDelayMs ?? 60_000)),
                )
              : "infinity",
            errorCode: failed
              ? "evidence_repair_poll_unavailable"
              : "evidence_repair_unresolved",
            errorSummary:
              "Evidence-only repair is waiting for relevant evidence; no transaction was sent",
          },
    });
    return terminal ? "requeued" : failed ? "failed" : "completed";
  });
}

/** No executor/consumer callbacks: this can only refresh evidence and accounting.
 * Expired action consent cannot be revived by a repaired source receipt. */
export async function recoverStoppedFundingOperations(
  pool: Pool,
  options: FundingReconciliationBatchOptions,
): Promise<number> {
  // Without a canonical receipt verifier, old persisted facts are insufficient.
  if (!options.receiptPoll) return 0;
  const now = options.now ?? new Date();
  const claimed = await tx(pool, async (client) => {
    const cursor = await client.query<{ last_operation_id: string | null }>(
      `select last_operation_id from funding_recovery_scan_cursor
       where cursor_name='stopped_evidence_v1' for update`,
    );
    if (!cursor.rows[0]) throw new Error("funding recovery cursor missing");
    const page = await client.query<{ id: string }>(
      `select id from funding_operations where id > coalesce($1::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
       order by id limit 100`,
      [cursor.rows[0].last_operation_id],
    );
    const result = await client.query<{
      id: string;
      operation_id: string;
      lease_token: string;
    }>(
      `with source_page as materialized (
       select id, expires_at, status, support_metadata from funding_operations
        where status not in ('completed','refunded','failed','cancelled')
          and id=any($3::uuid[])
          and ${fundingEvidenceRepairCompatibleSql("funding_operations")}
          and (support_metadata ? 'evidenceRepairV1'
            or updated_at < $1::timestamptz - interval '5 minutes')
     ), repair_candidate as (
       select repair_job.id
         from source_page
         join funding_reconciliation_jobs repair_job
           on repair_job.operation_id = source_page.id
        where (source_page.expires_at <= $1 or (
          exists (select 1 from funding_operation_steps repair_step
                   where repair_step.operation_id=source_page.id)
          and not exists (select 1 from funding_operation_steps repair_step
                   where repair_step.operation_id=source_page.id
                     and (repair_step.action_expires_at is null or repair_step.action_expires_at > $1))
        ))
          and (source_page.status='recovery_required' or source_page.expires_at <= $1
            or exists (select 1 from balance_reservations repair_reservation
              where repair_reservation.operation_id=source_page.id
                and repair_reservation.mode='settled_for_consumer'
                and repair_reservation.state='active'
                and repair_reservation.expires_at <= $1))
          and repair_job.status in ('completed','dead_letter')
          and (case when source_page.support_metadata ? 'evidenceRepairV1'
            then repair_job.due_at <= $1 or
              source_page.support_metadata->'evidenceRepairV1'->>'evaluatorRevision' is distinct from $4::text
            else repair_job.updated_at < $1::timestamptz - interval '5 minutes' end)
        order by source_page.id
        for update of repair_job skip locked
        limit 1
     )
     update funding_reconciliation_jobs repair_job
        set status='leased', due_at='infinity'::timestamptz,
            lease_owner=$2, lease_token=gen_random_uuid(),
            lease_until=$1::timestamptz + interval '2 minutes',
            completed_at=null
       from repair_candidate
      where repair_job.id=repair_candidate.id
      returning repair_job.id, repair_job.operation_id, repair_job.lease_token`,
      [
        now,
        options.workerId,
        page.rows.map((row) => row.id),
        FUNDING_EVIDENCE_REPAIR_REVISION,
      ],
    );
    await client.query(
      `update funding_recovery_scan_cursor
      set last_operation_id=$1, updated_at=$2 where cursor_name='stopped_evidence_v1'`,
      [result.rows[0]?.operation_id ?? page.rows.at(-1)?.id ?? null, now],
    );
    return result;
  });
  const job = claimed.rows[0];
  if (!job) return 0;
  try {
    await processFundingEvidenceRepairLease(
      pool,
      {
        jobId: job.id,
        operationId: job.operation_id,
        leaseOwner: options.workerId,
        leaseToken: job.lease_token,
      },
      options,
    );
  } catch (error) {
    if (
      error instanceof FundingPersistenceError &&
      error.code === "lease_lost"
    ) {
      const supersededAt = options.now ?? new Date();
      try {
        await finishFundingReconciliationLeaseRaw(pool, {
          jobId: job.id,
          leaseOwner: options.workerId,
          leaseToken: job.lease_token,
          now: supersededAt,
          result: { kind: "requeue", dueAt: supersededAt },
        });
      } catch (finishError) {
        if (
          !(
            finishError instanceof FundingPersistenceError &&
            finishError.code === "lease_lost"
          )
        )
          throw finishError;
      }
      return 1;
    }
    await finishFundingReconciliationLeaseRaw(pool, {
      jobId: job.id,
      leaseOwner: options.workerId,
      leaseToken: job.lease_token,
      now: options.now ?? new Date(),
      result: {
        kind: "error",
        deadLetter: true,
        dueAt: new Date(
          now.getTime() + (options.recoveryPollDelayMs ?? 60_000),
        ),
        errorCode: fundingEvidenceRepairErrorCode(error),
        errorSummary:
          "Evidence-only repair is unavailable; no transaction was sent",
      },
    });
  }
  return 1;
}

export async function runFundingReconciliationBatch(
  pool: Pool,
  options: FundingReconciliationBatchOptions,
): Promise<FundingReconciliationBatchResult> {
  const requestedLimit = options.limit ?? 25;
  const limit = Number.isFinite(requestedLimit)
    ? Math.max(1, Math.min(100, Math.trunc(requestedLimit)))
    : 25;
  await releaseExpiredUnusedSourceReservations(pool, limit);
  const requestedConcurrency = options.concurrency ?? 4;
  const concurrency = Math.max(
    1,
    Math.min(
      limit,
      Number.isFinite(requestedConcurrency)
        ? Math.trunc(requestedConcurrency)
        : 4,
    ),
  );
  const counts = {
    completed: 0,
    requeued: 0,
    failed: 0,
    deadLettered: 0,
  };
  const claimedLeases: FundingReconciliationLease[] = [];
  const processedOperationIds: string[] = [];
  while (claimedLeases.length < limit) {
    const now = options.now ?? new Date();
    const leases = await claimFundingReconciliationJobs(pool, {
      excludeOperationIds: processedOperationIds,
      leaseOwner: options.workerId,
      limit: Math.min(concurrency, limit - claimedLeases.length),
      leaseSeconds: options.leaseSeconds ?? 30,
      now,
    });
    if (leases.length === 0) break;
    claimedLeases.push(...leases);
    processedOperationIds.push(...leases.map((lease) => lease.operationId));
    const outcomes = await Promise.all(
      leases.map((lease) =>
        processLease(
          pool,
          lease,
          {
            maxAttempts: options.maxAttempts ?? 20,
            pollDelayMs: options.pollDelayMs ?? 15_000,
            idlePollDelayMs: options.idlePollDelayMs ?? 15_000,
            recoveryPollDelayMs: options.recoveryPollDelayMs ?? 60_000,
            retryDelayMs: options.retryDelayMs ?? 30_000,
            terminalTimeoutMs:
              options.terminalTimeoutMs ??
              DEFAULT_FUNDING_RECONCILIATION_TERMINAL_TIMEOUT_MS,
            now,
          },
          options.providerPoll,
          options.receiptPoll,
          options.postconditionPoll,
          options.destinationPoll,
          { now: options.now, leaseSeconds: options.leaseSeconds },
        ),
      ),
    );
    for (const outcome of outcomes) {
      if (outcome === "dead_lettered") counts.deadLettered += 1;
      else counts[outcome] += 1;
    }
  }
  if (options.recoverStopped)
    await recoverStoppedFundingOperations(pool, options);
  return {
    claimed: claimedLeases.length,
    ...counts,
    operationIds: claimedLeases.map((lease) => lease.operationId),
  };
}

/** A stopped/manual-review job may never run again after its unused source
 * reservation expires. Materialize the same no-hold decision as availability,
 * without reopening the operation, polling Relay, or reviving its consumer.
 */
export async function releaseExpiredUnusedSourceReservations(
  pool: Pool,
  limit = 25,
): Promise<number> {
  const eligible = `reservation.state = 'active'
    and reservation.mode = 'subtract_available'
    and reservation.expires_at <= now()
    and not ${fundingReservationHoldSql("reservation")}
    and not exists (
      select 1 from funding_observations observation_row
      where observation_row.operation_id = reservation.operation_id
        and observation_row.segment_id is not distinct from reservation.segment_id
        and observation_row.canonical
        and observation_row.finality_status = 'finalized'
        and observation_row.kind in ('source_debit', 'source_credit', 'destination_credit', 'refund_credit')
    )`;
  return tx(pool, async (client) => {
    const candidates = await client.query<{ id: string }>(
      `select operation_row.id
       from funding_operations operation_row
       where exists (
         select 1 from balance_reservations reservation
         where reservation.operation_id = operation_row.id
           and ${eligible}
       )
       order by operation_row.id
       limit $1
       for update of operation_row skip locked`,
      [
        Number.isFinite(limit)
          ? Math.max(1, Math.min(100, Math.trunc(limit)))
          : 25,
      ],
    );
    let released = 0;
    for (const operation of candidates.rows) {
      // Recheck AFTER locking the operation: an attempt admitted just before
      // expiry may have committed while the candidate query was waiting.
      const reservations = await client.query<{ id: string }>(
        `select reservation.id from balance_reservations reservation
         where reservation.operation_id = $1
           and ${eligible}
         for update of reservation`,
        [operation.id],
      );
      for (const reservation of reservations.rows) {
        await releaseFundingReservationInTransaction(client, {
          reservationId: reservation.id,
          outcomeReason: "expired_unused_source_reservation",
          now: new Date(),
        });
        released += 1;
      }
    }
    return released;
  });
}
