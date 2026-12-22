import { tx, type Pool, type PoolClient } from "@hunch/infra";

import type { JsonValue } from "../domain/types.js";
import { isRecord } from "../../lib/type-guards.js";
import { fetchLimitlessHistoryReceiptLocators } from "../../repos/limitless-history-receipt-locators.js";
import {
  appendLimitlessObservedLocatorSql,
  readLimitlessObservedLocator,
  type LimitlessHistoryObservation,
} from "../../repos/limitless-observed-locator.js";
import {
  lockLimitlessFokScope,
  readOtherPendingLimitlessFok,
} from "../../repos/limitless-fok-submit-fence.js";
import {
  limitlessClobOrderStructHash,
  type RetainedLimitlessClobSubmission,
} from "../../services/limitless-clob-evidence-identity.js";
import { legacyEvidencePollingPausedSql } from "../legacy/evidence-polling-control.js";
import { wakeFundingReconciliationInTransaction } from "./funding-operation-repository.js";
import {
  deriveFundingLifecycle,
  type FundingLifecycleProjection,
} from "../lifecycle/funding-lifecycle-projector.js";
import { loadFundingLifecycleFactsForOperationInTransaction } from "../lifecycle/funding-lifecycle-facts-repository.js";
import {
  sameFundingTradeConsumerIntent,
  storedFundingTradeConsumerIntentFromRow,
  type FundingTradeConsumerIntent,
} from "./funding-trade-consumer-intent.js";

export type FundingTradeExecutionPath =
  | "polymarket_clob"
  | "limitless_clob"
  | "limitless_amm"
  | "kalshi_dflow";

export type FundingTradeAttemptState =
  | "claimed"
  | "submission_started"
  | "accepted"
  | "ambiguous"
  | "definitive_failure";

export type FundingTradeAttempt = Readonly<{
  id: string;
  userId: string;
  operationId: string;
  reservationId: string;
  attemptNumber: number;
  venueId: string;
  marketId: string;
  executionPath: FundingTradeExecutionPath;
  idempotencyKey: string;
  canonicalFingerprint: string;
  consumerIntent: FundingTradeConsumerIntent;
  state: FundingTradeAttemptState;
  broadcastMayHaveOccurred: boolean;
  externalReference: string | null;
  errorCode: string | null;
  claimToken: string;
  claimLeaseUntil: Date;
  consumerKind: string | null;
  consumerRef: string | null;
  claimedAt: Date;
  resolvedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}>;

type FundingTradeAttemptRow = Readonly<{
  id: string;
  user_id: string;
  operation_id: string;
  reservation_id: string;
  attempt_number: number;
  venue_id: string;
  market_id: string;
  execution_path: FundingTradeExecutionPath;
  idempotency_key: string;
  canonical_fingerprint: string;
  consumer_intent: FundingTradeConsumerIntent;
  consumer_intent_fingerprint: string;
  state: FundingTradeAttemptState;
  broadcast_may_have_occurred: boolean;
  external_reference: string | null;
  error_code: string | null;
  claim_token: string;
  claim_lease_until: Date;
  consumer_kind: string | null;
  consumer_ref: string | null;
  claimed_at: Date;
  resolved_at: Date | null;
  created_at: Date;
  updated_at: Date;
}>;

type FundingTradeReservationScopeRow = Readonly<{
  operation_id: string;
  reservation_id: string;
  expires_at: Date;
  reservation_state: string;
  purpose: string;
  venue_id: string | null;
  market_id: string | null;
  raw_amount: string;
  network_id: string;
  asset_id: string;
  asset_decimals: number;
  market_context_snapshot: unknown;
  requested_destination_amount: unknown;
  preparation_kind: string | null;
  venue_account_ref: string | null;
}>;

const ATTEMPT_COLUMNS = `
  id, user_id, operation_id, reservation_id, attempt_number, venue_id,
  market_id, execution_path, idempotency_key, canonical_fingerprint, state,
  consumer_intent, consumer_intent_fingerprint,
  broadcast_may_have_occurred, external_reference, error_code, consumer_kind,
  consumer_ref, claim_token, claim_lease_until, claimed_at, resolved_at,
  created_at, updated_at
`;

function mapAttempt(row: FundingTradeAttemptRow): FundingTradeAttempt {
  return {
    id: row.id,
    userId: row.user_id,
    operationId: row.operation_id,
    reservationId: row.reservation_id,
    attemptNumber: row.attempt_number,
    venueId: row.venue_id,
    marketId: row.market_id,
    executionPath: row.execution_path,
    idempotencyKey: row.idempotency_key,
    canonicalFingerprint: row.canonical_fingerprint,
    consumerIntent: row.consumer_intent,
    state: row.state,
    broadcastMayHaveOccurred: row.broadcast_may_have_occurred,
    externalReference: row.external_reference,
    errorCode: row.error_code,
    claimToken: row.claim_token,
    claimLeaseUntil: row.claim_lease_until,
    consumerKind: row.consumer_kind,
    consumerRef: row.consumer_ref,
    claimedAt: row.claimed_at,
    resolvedAt: row.resolved_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class FundingTradeAttemptError extends Error {
  constructor(
    readonly code:
      | "attempt_conflict"
      | "attempt_not_found"
      | "invalid_state"
      | "limitless_history_conflict"
      | "sealed_handoff_required"
      | "reservation_unavailable",
    message: string,
  ) {
    super(message);
    this.name = "FundingTradeAttemptError";
  }
}

/**
 * A v2 Mini App funded Buy has one additional durable boundary: its handoff
 * claim sets the linked Telegram intent to `executing` before a venue request.
 * Do not let an ordinary web consumer bypass that boundary simply by omitting
 * the optional handoff fields from its request. The fence deliberately stays
 * in place after cancellation/terminalization until normal reservation
 * cleanup releases the row: otherwise a stale caller could submit in the gap.
 */
async function assertTelegramAppHandoffV2FundingClaimBoundary(
  client: Pick<PoolClient, "query">,
  input: Readonly<{
    allowTelegramAppHandoffV2?: boolean;
    operationId: string;
    reservationId: string;
    userId: string;
  }>,
): Promise<void> {
  const result = await client.query<{ id: string }>(
    `select intent.id::text as id
       from telegram_trade_intents intent
      where intent.user_id = $1::uuid
        and intent.funding_operation_id = $2::uuid
        and intent.funding_reservation_id = $3::uuid
        and intent.action = 'buy'
        and intent.delivery_mode = 'app_handoff'
        and intent.result -> 'appHandoffExecution' ->> 'version' = '2'
        and (
          intent.result -> 'appHandoffExecution' ->> 'kind' = 'funding'
          or (
            intent.result -> 'appHandoffExecution' ->> 'kind' is null
            and intent.result -> 'appHandoffFunding' ->> 'version' = '2'
            and intent.result -> 'appHandoffFunding' ->> 'operationId'
              = intent.funding_operation_id::text
            and intent.result -> 'appHandoffFunding' ->> 'handoffId'
              = intent.result -> 'appHandoffExecution' ->> 'handoffId'
          )
        )
      for update`,
    [input.userId, input.operationId, input.reservationId],
  );
  if (!result.rows[0] || input.allowTelegramAppHandoffV2) return;
  throw new FundingTradeAttemptError(
    "sealed_handoff_required",
    "funding reservation requires its sealed Telegram Mini App handoff binding",
  );
}

async function loadReservationForUpdate(
  client: Pick<PoolClient, "query">,
  input: Readonly<{
    userId: string;
    operationId: string;
    reservationId: string;
  }>,
): Promise<FundingTradeReservationScopeRow> {
  const operation = await client.query<{ id: string }>(
    `
      select id
      from funding_operations
      where id = $1 and user_id = $2
      for update
    `,
    [input.operationId, input.userId],
  );
  if (!operation.rows[0]) {
    throw new FundingTradeAttemptError(
      "reservation_unavailable",
      "funding operation is not linked to authenticated user",
    );
  }
  const result = await client.query<FundingTradeReservationScopeRow>(
    `
      select
        operation.id as operation_id,
        reservation.id as reservation_id,
        reservation.expires_at,
        reservation.state as reservation_state,
        operation.purpose,
        operation.venue_id,
        operation.market_id,
        reservation.raw_amount,
        reservation.network_id,
        reservation.asset_id,
        reservation.asset_decimals,
        operation.market_context_snapshot,
        operation.requested_destination_amount,
        operation.support_metadata ->> 'preparationKind' as preparation_kind,
        operation.venue_binding_snapshot ->> 'accountRef' as venue_account_ref
      from balance_reservations reservation
      join funding_operations operation
        on operation.id = reservation.operation_id
       and operation.user_id = reservation.user_id
      where reservation.id = $1
        and reservation.operation_id = $2
        and reservation.user_id = $3
        and reservation.mode = 'settled_for_consumer'
      for update of reservation
    `,
    [input.reservationId, input.operationId, input.userId],
  );
  const row = result.rows[0];
  if (!row) {
    throw new FundingTradeAttemptError(
      "reservation_unavailable",
      "settled funding reservation is not linked to authenticated user",
    );
  }
  return row;
}

function assertReservationScope(
  row: FundingTradeReservationScopeRow,
  lifecycle: FundingLifecycleProjection,
  input: Readonly<{
    venueId: string;
    marketId: string;
    consumerIntent: FundingTradeConsumerIntent;
    now: Date;
  }>,
): void {
  if (
    lifecycle.status !== "ready" ||
    lifecycle.progressStage !== "ready_for_consumer" ||
    row.purpose !== "trade_shortfall" ||
    row.reservation_state !== "active" ||
    row.expires_at.getTime() <= input.now.getTime() ||
    row.venue_id !== input.venueId ||
    row.market_id !== input.marketId
  ) {
    throw new FundingTradeAttemptError(
      "reservation_unavailable",
      "funding reservation is not ready for this exact trade",
    );
  }
  const expectedIntent = storedFundingTradeConsumerIntentFromRow(row);
  if (
    !expectedIntent ||
    !sameFundingTradeConsumerIntent(expectedIntent, input.consumerIntent)
  ) {
    throw new FundingTradeAttemptError(
      "reservation_unavailable",
      "funding reservation does not match this exact normalized trade spend",
    );
  }
}

async function projectedFundingLifecycleForTradeAttemptInTransaction(
  client: Pick<PoolClient, "query">,
  input: Readonly<{ operationId: string; now: Date }>,
): Promise<FundingLifecycleProjection> {
  const facts = await loadFundingLifecycleFactsForOperationInTransaction(
    client,
    {
      operationId: input.operationId,
      now: input.now,
    },
  );
  if (!facts) {
    throw new FundingTradeAttemptError(
      "reservation_unavailable",
      "funding operation disappeared before trade claim",
    );
  }
  return deriveFundingLifecycle(facts);
}

async function fetchAttemptForUpdate(
  client: Pick<PoolClient, "query">,
  input: Readonly<{ attemptId: string; userId: string }>,
): Promise<FundingTradeAttempt> {
  const result = await client.query<FundingTradeAttemptRow>(
    `
      select ${ATTEMPT_COLUMNS}
      from funding_trade_attempts
      where id = $1 and user_id = $2
      for update
    `,
    [input.attemptId, input.userId],
  );
  const row = result.rows[0];
  if (!row) {
    throw new FundingTradeAttemptError(
      "attempt_not_found",
      "funding trade attempt was not found",
    );
  }
  return mapAttempt(row);
}

async function lockFundingOperationForAttempt(
  client: Pick<PoolClient, "query">,
  input: Readonly<{ attemptId: string; userId: string }>,
): Promise<string> {
  const identity = await client.query<{
    operation_id: string;
    reservation_id: string;
  }>(
    `select operation_id, reservation_id
       from funding_trade_attempts
      where id = $1 and user_id = $2`,
    [input.attemptId, input.userId],
  );
  const operationId = identity.rows[0]?.operation_id;
  const reservationId = identity.rows[0]?.reservation_id;
  if (!operationId || !reservationId) {
    throw new FundingTradeAttemptError(
      "attempt_not_found",
      "funding trade attempt was not found",
    );
  }
  // A sealed funded handoff claims intent -> operation. Outcome paths use the
  // same order so a concurrent retry cannot deadlock terminalization.
  await client.query(
    `select intent.id
       from telegram_trade_intents intent
      where intent.user_id = $1
        and intent.funding_operation_id = $2
      order by intent.id
      for update`,
    [input.userId, operationId],
  );
  const locked = await client.query<{ id: string }>(
    `select id
       from funding_operations
      where id = $1 and user_id = $2
      for update`,
    [operationId, input.userId],
  );
  if (!locked.rows[0]) {
    throw new FundingTradeAttemptError(
      "invalid_state",
      "funding operation disappeared before trade outcome recording",
    );
  }
  const reservation = await client.query<{ id: string }>(
    `select id
       from balance_reservations
      where id = $1 and operation_id = $2 and user_id = $3
      for update`,
    [reservationId, operationId, input.userId],
  );
  if (!reservation.rows[0]) {
    throw new FundingTradeAttemptError(
      "invalid_state",
      "funding reservation disappeared before trade outcome recording",
    );
  }
  return operationId;
}

/**
 * Trade-submission evidence is a durable operation fact.  The immutable-plan
 * trigger deliberately requires every operation mutation to advance its
 * revision, including metadata-only evidence writes.  Keep that rule in one
 * helper so submit and exact-status reconciliation cannot drift apart.
 */
async function appendFundingOperationEvidenceInTransaction(
  client: Pick<PoolClient, "query">,
  input: Readonly<{
    operationId: string;
    supportMetadataPatch: Readonly<Record<string, JsonValue>>;
    userId: string;
  }>,
): Promise<void> {
  const result = await client.query(
    `update funding_operations
        set support_metadata = support_metadata || $3::jsonb,
            updated_at = clock_timestamp(),
            version = version + 1
      where id = $1 and user_id = $2`,
    [input.operationId, input.userId, input.supportMetadataPatch],
  );
  if (result.rowCount !== 1) {
    throw new FundingTradeAttemptError(
      "invalid_state",
      "funding operation disappeared while recording trade evidence",
    );
  }
}

function limitlessSubmissionKey(attemptId: string): string {
  return `limitlessClobSubmissionV1:${attemptId}`;
}

// Recovery identity alone does not give a legacy order collateral-fill semantics.
function limitlessLegacyRecoveryKey(attemptId: string): string {
  return `limitlessLegacyClobRecoveryV1:${attemptId}`;
}

export async function wasLimitlessLegacyFundedCopyProvenAbsent(
  db: Pick<Pool, "query">,
  input: {
    userId: string;
    clientOrderId: string;
    marketId: string;
    tokenId: string;
  },
): Promise<boolean> {
  const { rows } = await db.query(
    `select attempt_row.id
       from funding_trade_attempts attempt_row
       join funding_operations operation_row
         on operation_row.id=attempt_row.operation_id and operation_row.user_id=attempt_row.user_id
       where attempt_row.user_id=$1 and attempt_row.venue_id='limitless'
         and attempt_row.execution_path='limitless_clob' and attempt_row.external_reference=$2
         and attempt_row.market_id=$3 and attempt_row.consumer_intent->>'marketContextId'=$4
         and attempt_row.consumer_intent->>'side'='BUY'
         and attempt_row.state='definitive_failure' and attempt_row.broadcast_may_have_occurred
         and attempt_row.error_code='limitless_exact_status_not_found'
         and operation_row.support_metadata #>> '{limitlessTradeAbsenceProof,clientOrderId}'=$2
         and operation_row.support_metadata #>> '{limitlessTradeAbsenceProof,providerStatus}'='not_found'
         and operation_row.support_metadata -> concat('limitlessClobSubmissionV1:',attempt_row.id) is null
       limit 2`,
    [input.userId, input.clientOrderId, input.marketId, input.tokenId],
  );
  return rows.length === 1;
}

/** A Copy can surface the funding worker's terminal observation without
 * independently polling the venue. The retained economic identity must match. */
export async function readLimitlessFundedCopyTerminalStatus(
  db: Pick<Pool, "query">,
  input: { userId: string; clientOrderId: string; orderHash: string },
): Promise<"no_fill" | "failed" | null> {
  const { rows } = await db.query<{ error_code: string | null }>(
    `select attempt_row.error_code from funding_trade_attempts attempt_row
      join funding_operations operation_row on operation_row.id=attempt_row.operation_id
        and operation_row.user_id=attempt_row.user_id
      cross join lateral (select operation_row.support_metadata
        -> concat('limitlessClobSubmissionV1:',attempt_row.id) as saved) evidence_row
      where attempt_row.venue_id='limitless' and attempt_row.external_reference=$2
        and attempt_row.user_id=$1 and attempt_row.execution_path='limitless_clob'
        and attempt_row.state='definitive_failure' and attempt_row.broadcast_may_have_occurred
        and evidence_row.saved->>'clientOrderId'=$2
        and evidence_row.saved #>> '{submission,context,orderHash}'=$3
        and (evidence_row.saved #> '{submission,context}') ? 'collateralFeeModule'
      limit 1`,
    [input.userId, input.clientOrderId, input.orderHash],
  );
  const code = rows[0]?.error_code;
  if (code === "trade_no_fill") return "no_fill";
  if (
    code &&
    /^limitless_exact_status_(?:not_found|rejected|failed|cancelled|canceled|expired)$/u.test(
      code,
    )
  )
    return "failed";
  return null;
}

/** Find the durable dispatch fence by the original signed fields, regardless
 * of changes to the exchange domain metadata. */
export async function findLimitlessFundedRecoveryId(
  db: Pick<Pool, "query">,
  input: {
    userId: string;
    signer: string;
    reservationId: string;
    orderStructHash: string;
  },
): Promise<string | null> {
  const { rows } = await db.query<{
    id: string;
    signed_fields: unknown;
    legacy_struct_hash: string | null;
  }>(
    `select attempt_row.id, evidence_row.saved #> '{submission,order}' as signed_fields,
         case when evidence_row.saved is null then evidence_row.legacy->>'orderStructHash' end as legacy_struct_hash
       from funding_trade_attempts attempt_row
       join funding_operations operation_row
         on operation_row.id=attempt_row.operation_id and operation_row.user_id=attempt_row.user_id
       cross join lateral (select operation_row.support_metadata
         -> concat('limitlessClobSubmissionV1:',attempt_row.id) as saved,
         operation_row.support_metadata -> concat('limitlessLegacyClobRecoveryV1:',attempt_row.id) as legacy) evidence_row
       where attempt_row.reservation_id=$1 and attempt_row.user_id=$2
         and attempt_row.venue_id='limitless'
         and attempt_row.execution_path='limitless_clob'
         and attempt_row.broadcast_may_have_occurred
         and lower(case when evidence_row.saved is null then evidence_row.legacy->>'signer'
                   else evidence_row.saved #>> '{submission,order,signer}' end)=lower($3::text)`,
    [input.reservationId, input.userId, input.signer],
  );
  const matches = rows.filter(
    (row) =>
      (isRecord(row.signed_fields)
        ? limitlessClobOrderStructHash(row.signed_fields)
        : row.legacy_struct_hash) === input.orderStructHash.toLowerCase(),
  );
  const match = matches.length === 1 ? matches[0] : null;
  return match ? `hunch-funded-${match.id}` : null;
}

/** Status-only view of the exact attempt even after acceptance replaces its
 * external reference with the venue order ID. Never expose the frozen order. */
export async function readLimitlessFundedOrderStatus(
  db: Pick<Pool, "query">,
  input: { userId: string; signer: string; attemptId: string },
): Promise<{
  recoveryState: "pending" | "filled" | "no_fill" | "failed" | "missing";
  orderId?: string;
}> {
  const { rows } = await db.query<{
    state: FundingTradeAttemptState;
    error_code: string | null;
    filled_order_id: string | null;
  }>(
    `select attempt_row.state, attempt_row.error_code, order_row.venue_order_id as filled_order_id
       from funding_trade_attempts attempt_row
       join funding_operations operation_row on operation_row.id=attempt_row.operation_id and operation_row.user_id=attempt_row.user_id
       left join orders order_row on order_row.funding_trade_attempt_id=attempt_row.id
         and order_row.user_id=attempt_row.user_id and order_row.venue='limitless' and order_row.status='filled'
       where attempt_row.id=$1 and attempt_row.user_id=$2 and attempt_row.execution_path='limitless_clob'
         and lower(case when operation_row.support_metadata -> $3::text is null
           then operation_row.support_metadata #>> array[$5::text,'signer']
           else operation_row.support_metadata #>> array[$3::text,'submission','order','signer']
         end)=lower($4::text)
       limit 2`,
    [
      input.attemptId,
      input.userId,
      limitlessSubmissionKey(input.attemptId),
      input.signer,
      limitlessLegacyRecoveryKey(input.attemptId),
    ],
  );
  const [row] = rows;
  if (!row) return { recoveryState: "missing" };
  if (rows.length === 1 && row.state === "accepted" && row.filled_order_id)
    return { recoveryState: "filled", orderId: row.filled_order_id };
  if (row.state === "definitive_failure")
    return {
      recoveryState: row.error_code === "trade_no_fill" ? "no_fill" : "failed",
    };
  return { recoveryState: "pending" };
}

/** Load the frozen pre-dispatch proof for this exact attempt, never current
 * market configuration or signed fields echoed by the provider. */
export async function fetchFundingLimitlessClobSubmission(
  db: Pick<Pool, "query">,
  attempt: Pick<
    FundingTradeAttempt,
    "id" | "operationId" | "userId" | "externalReference"
  >,
): Promise<unknown> {
  const { rows } = await db.query<{ evidence: unknown }>(
    `select support_metadata -> $3::text as evidence
       from funding_operations where id = $1 and user_id = $2`,
    [attempt.operationId, attempt.userId, limitlessSubmissionKey(attempt.id)],
  );
  const evidence = rows[0]?.evidence;
  if (evidence == null) return undefined;
  return isRecord(evidence) &&
    evidence.clientOrderId === attempt.externalReference
    ? isRecord(evidence.submission) && isRecord(evidence.locator)
      ? { ...evidence.submission, locator: evidence.locator }
      : (evidence.submission ?? null)
    : null;
}

/** Record an observed locator once under the original immutable dispatch ID. */
export async function noteFundingLimitlessClobLocator(
  db: Pick<Pool, "query">,
  input: {
    operationId: string;
    userId: string;
    attemptId: string;
    clientOrderId: string;
    providerOrderId: string | null;
    txHash: string | null;
    history?: LimitlessHistoryObservation;
  },
): Promise<void> {
  const savedLocator = "support_metadata #> array[$3::text,'locator']";
  const updatedLocator = appendLimitlessObservedLocatorSql(
    savedLocator,
    "$5::text",
    "$6::text",
    "$7::jsonb",
  );
  await db.query(
    `update funding_operations set support_metadata=jsonb_set(
    support_metadata,array[$3::text,'locator'],${updatedLocator}),
    version=version+1, updated_at=clock_timestamp()
    where id=$1 and user_id=$2 and support_metadata #>> array[$3::text,'clientOrderId']=$4
      and (${savedLocator}) is distinct from ${updatedLocator}
      and ($5::text is null or coalesce(support_metadata #>> array[$3::text,'locator','providerOrderId'],$5)=$5)`,
    [
      input.operationId,
      input.userId,
      limitlessSubmissionKey(input.attemptId),
      input.clientOrderId,
      input.providerOrderId,
      input.txHash,
      input.history ? JSON.stringify(input.history) : null,
    ],
  );
}

async function assertNoLimitlessCollateralHistory(
  client: Pick<PoolClient, "query">,
  attempt: FundingTradeAttempt,
  exactProviderOrderId?: string | null,
  checkedHashes: readonly string[] = [],
): Promise<void> {
  const retained = await fetchFundingLimitlessClobSubmission(client, attempt);
  if (
    !isRecord(retained) ||
    !isRecord(retained.context) ||
    !Object.hasOwn(retained.context, "collateralFeeModule") ||
    !isRecord(retained.order)
  )
    return;
  const observed = readLimitlessObservedLocator(retained.locator);
  const knownProviderOrderId = observed.providerOrderId;
  if (
    observed.overflow ||
    (!exactProviderOrderId &&
      (observed.exactIdentityUnresolved ||
        (knownProviderOrderId && observed.hashes.length === 0))) ||
    observed.hashes.some((hash) => !checkedHashes.includes(hash))
  )
    throw new FundingTradeAttemptError(
      "limitless_history_conflict",
      "Limitless receipt candidates changed before release",
    );
  if (
    knownProviderOrderId &&
    exactProviderOrderId &&
    knownProviderOrderId !== exactProviderOrderId
  )
    throw new FundingTradeAttemptError(
      "limitless_history_conflict",
      "Limitless provider order identity changed",
    );
  const locators = await fetchLimitlessHistoryReceiptLocators(client, {
    userId: attempt.userId,
    walletAddress:
      typeof retained.order.maker === "string" ? retained.order.maker : null,
    tokenId: attempt.consumerIntent.marketContextId,
    side: "BUY",
    clientOrderId: attempt.externalReference,
    providerOrderId: knownProviderOrderId ?? exactProviderOrderId,
  });
  if (locators.length)
    throw new FundingTradeAttemptError(
      "limitless_history_conflict",
      "Limitless status conflicts with exact local settlement history",
    );
}

export async function claimFundingTradeAttemptInTransaction(
  client: Pick<PoolClient, "query">,
  input: Readonly<{
    userId: string;
    operationId: string;
    reservationId: string;
    venueId: string;
    marketId: string;
    executionPath: FundingTradeExecutionPath;
    idempotencyKey: string;
    canonicalFingerprint: string;
    consumerIntent: FundingTradeConsumerIntent;
    externalReference?: string | null;
    /** Server-derived from the order actually being sent to the venue. */
    venueAccountRef?: string;
    /** Only the exact v2 handoff claimer may consume a bound reservation. */
    allowTelegramAppHandoffV2?: boolean;
    /** A failed fresh-order preflight may only observe an existing submission. */
    freshSubmissionError?: Error;
    now?: Date;
  }>,
): Promise<
  Readonly<{
    claimed: boolean;
    attempt: FundingTradeAttempt;
    reason:
      | "claimed"
      | "reclaimed_before_submission"
      | "replay_requires_reconciliation";
  }>
> {
  const now = input.now ?? new Date();
  // The exact Mini App claimer already locks its handoff/intent before it
  // reaches this common path. Lock a linked intent first here as well, so an
  // ordinary request cannot take operation → intent while an exact request
  // takes intent → operation.
  await assertTelegramAppHandoffV2FundingClaimBoundary(client, input);
  const scope = await loadReservationForUpdate(client, input);
  if (
    scope.preparation_kind === "polymarket_direct_pusd_v1" &&
    (input.venueId !== "polymarket" ||
      input.executionPath !== "polymarket_clob" ||
      !input.venueAccountRef ||
      !scope.venue_account_ref ||
      input.venueAccountRef.toLowerCase() !==
        scope.venue_account_ref.toLowerCase())
  ) {
    throw new FundingTradeAttemptError(
      "reservation_unavailable",
      "direct pUSD funding is bound to the selected Polymarket Deposit Wallet",
    );
  }

  const activeResult = await client.query<FundingTradeAttemptRow>(
    `
        select ${ATTEMPT_COLUMNS}
        from funding_trade_attempts
        where reservation_id = $1
          and state in ('claimed', 'submission_started', 'ambiguous')
        order by attempt_number desc
        limit 1
        for update
      `,
    [input.reservationId],
  );
  const activeRow = activeResult.rows[0];
  if (activeRow) {
    const active = mapAttempt(activeRow);
    if (
      active.userId === input.userId &&
      active.operationId === input.operationId &&
      active.venueId === input.venueId &&
      active.marketId === input.marketId &&
      active.executionPath === input.executionPath &&
      active.idempotencyKey === input.idempotencyKey &&
      active.canonicalFingerprint === input.canonicalFingerprint &&
      sameFundingTradeConsumerIntent(
        active.consumerIntent,
        input.consumerIntent,
      )
    ) {
      if (input.freshSubmissionError && active.state === "claimed") {
        throw input.freshSubmissionError;
      }
      if (
        active.state === "claimed" &&
        active.claimLeaseUntil.getTime() <= now.getTime()
      ) {
        const reclaimed = await client.query<FundingTradeAttemptRow>(
          `
            update funding_trade_attempts
            set claim_token = gen_random_uuid(),
                claim_lease_until = $2::timestamptz + interval '15 seconds',
                updated_at = $2::timestamptz
            where id = $1 and state = 'claimed'
            returning ${ATTEMPT_COLUMNS}
          `,
          [active.id, now],
        );
        const reclaimedRow = reclaimed.rows[0];
        if (!reclaimedRow) {
          throw new FundingTradeAttemptError(
            "invalid_state",
            "funding trade attempt could not be reclaimed",
          );
        }
        return {
          claimed: true,
          attempt: mapAttempt(reclaimedRow),
          reason: "reclaimed_before_submission",
        };
      }
      return {
        claimed: false,
        attempt: active,
        reason: "replay_requires_reconciliation",
      };
    }
    throw new FundingTradeAttemptError(
      "attempt_conflict",
      "funding reservation already has an unresolved trade attempt",
    );
  }

  if (input.freshSubmissionError) throw input.freshSubmissionError;

  assertReservationScope(
    scope,
    await projectedFundingLifecycleForTradeAttemptInTransaction(client, {
      operationId: input.operationId,
      now,
    }),
    {
      venueId: input.venueId,
      marketId: input.marketId,
      consumerIntent: input.consumerIntent,
      now,
    },
  );

  const replayResult = await client.query<FundingTradeAttemptRow>(
    `
        select ${ATTEMPT_COLUMNS}
        from funding_trade_attempts
        where user_id = $1 and idempotency_key = $2
        limit 1
        for update
      `,
    [input.userId, input.idempotencyKey],
  );
  const replayRow = replayResult.rows[0];
  if (replayRow) {
    const replay = mapAttempt(replayRow);
    if (
      replay.operationId === input.operationId &&
      replay.reservationId === input.reservationId &&
      replay.venueId === input.venueId &&
      replay.marketId === input.marketId &&
      replay.executionPath === input.executionPath &&
      replay.canonicalFingerprint === input.canonicalFingerprint &&
      sameFundingTradeConsumerIntent(
        replay.consumerIntent,
        input.consumerIntent,
      )
    ) {
      return {
        claimed: false,
        attempt: replay,
        reason: "replay_requires_reconciliation",
      };
    }
    throw new FundingTradeAttemptError(
      "attempt_conflict",
      "trade idempotency key is already bound to another attempt",
    );
  }

  const numberResult = await client.query<{ attempt_number: number }>(
    `
        select coalesce(max(attempt_number), 0)::integer + 1 as attempt_number
        from funding_trade_attempts
        where reservation_id = $1
      `,
    [input.reservationId],
  );
  const attemptNumber = numberResult.rows[0]?.attempt_number ?? 1;
  const inserted = await client.query<FundingTradeAttemptRow>(
    `
        insert into funding_trade_attempts (
          user_id, operation_id, reservation_id, attempt_number, venue_id,
          market_id, execution_path, idempotency_key, canonical_fingerprint,
          consumer_intent, consumer_intent_fingerprint,
          external_reference, broadcast_may_have_occurred, claim_lease_until,
          claimed_at
        )
        values (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $13,
          $14::timestamptz + interval '15 seconds', $14::timestamptz
        )
        returning ${ATTEMPT_COLUMNS}
      `,
    [
      input.userId,
      input.operationId,
      input.reservationId,
      attemptNumber,
      input.venueId,
      input.marketId,
      input.executionPath,
      input.idempotencyKey,
      input.canonicalFingerprint,
      input.consumerIntent,
      input.consumerIntent.fingerprint,
      input.externalReference?.trim() || null,
      false,
      now,
    ],
  );
  const row = inserted.rows[0];
  if (!row) throw new Error("funding trade attempt insert returned no row");
  return {
    claimed: true,
    attempt: mapAttempt(row),
    reason: "claimed",
  };
}

export async function claimFundingTradeAttempt(
  pool: Pool,
  input: Parameters<typeof claimFundingTradeAttemptInTransaction>[1],
): ReturnType<typeof claimFundingTradeAttemptInTransaction> {
  return tx(pool, (client) =>
    claimFundingTradeAttemptInTransaction(client, input),
  );
}

export async function markFundingTradeAttemptSubmissionStartedInTransaction(
  client: Pick<PoolClient, "query">,
  input: Readonly<{
    userId: string;
    operationId: string;
    reservationId: string;
    attemptId: string;
    claimToken: string;
    limitlessClobSubmission?: RetainedLimitlessClobSubmission;
    limitlessLegacyRecovery?: { signer: string; orderStructHash: string };
    now?: Date;
  }>,
): Promise<FundingTradeAttempt> {
  const now = input.now ?? new Date();
  const operation = await client.query<{ id: string }>(
    `
        select id
        from funding_operations
        where id = $1 and user_id = $2
        for update
      `,
    [input.operationId, input.userId],
  );
  if (!operation.rows[0]) {
    throw new FundingTradeAttemptError(
      "invalid_state",
      "funding operation disappeared before trade submission",
    );
  }
  const lifecycle = await projectedFundingLifecycleForTradeAttemptInTransaction(
    client,
    { operationId: input.operationId, now },
  );
  if (
    lifecycle.status !== "ready" ||
    lifecycle.progressStage !== "ready_for_consumer"
  ) {
    throw new FundingTradeAttemptError(
      "invalid_state",
      "trade submission claim is no longer ready",
    );
  }
  const result = await client.query<FundingTradeAttemptRow>(
    `
        update funding_trade_attempts attempt
        set state = 'submission_started',
            broadcast_may_have_occurred = true,
            updated_at = $6
        from balance_reservations reservation, funding_operations operation
        where attempt.id = $1
          and attempt.user_id = $2
          and attempt.operation_id = $3
          and attempt.reservation_id = $4
          and attempt.claim_token = $5::uuid
          and attempt.state = 'claimed'
          and attempt.claim_lease_until > $6
          and reservation.id = attempt.reservation_id
          and reservation.user_id = attempt.user_id
          and reservation.operation_id = attempt.operation_id
          and reservation.state = 'active'
          and reservation.expires_at > $6
          and operation.id = attempt.operation_id
          and operation.user_id = attempt.user_id
        returning attempt.*
      `,
    [
      input.attemptId,
      input.userId,
      input.operationId,
      input.reservationId,
      input.claimToken,
      now,
    ],
  );
  const row = result.rows[0];
  if (!row) {
    throw new FundingTradeAttemptError(
      "invalid_state",
      "trade submission claim was cancelled, superseded, or is no longer ready",
    );
  }
  if (!input.limitlessClobSubmission && !input.limitlessLegacyRecovery)
    return mapAttempt(row);
  const clientOrderId = row.external_reference;
  if (
    row.execution_path !== "limitless_clob" ||
    !clientOrderId ||
    (input.limitlessClobSubmission && input.limitlessLegacyRecovery)
  )
    throw new FundingTradeAttemptError(
      "invalid_state",
      "Limitless submission identity is unavailable",
    );
  if (input.limitlessClobSubmission) {
    if (
      input.limitlessClobSubmission.context.collateralFeeModule &&
      input.limitlessClobSubmission.order.takerAmount === "1"
    ) {
      const scope = {
        userId: input.userId,
        walletAddress: input.limitlessClobSubmission.order.maker,
        tokenId: input.limitlessClobSubmission.order.tokenId,
        side: "BUY" as const,
        clientOrderId,
      };
      await lockLimitlessFokScope(client, scope);
      if (await readOtherPendingLimitlessFok(client, scope))
        throw new FundingTradeAttemptError(
          "attempt_conflict",
          "A prior Limitless FOK is still being reconciled",
        );
    }
    await appendFundingOperationEvidenceInTransaction(client, {
      operationId: input.operationId,
      userId: input.userId,
      supportMetadataPatch: {
        [limitlessSubmissionKey(row.id)]: {
          clientOrderId,
          submission: input.limitlessClobSubmission,
        },
      },
    });
  } else if (input.limitlessLegacyRecovery) {
    await appendFundingOperationEvidenceInTransaction(client, {
      operationId: input.operationId,
      userId: input.userId,
      supportMetadataPatch: {
        [limitlessLegacyRecoveryKey(row.id)]: input.limitlessLegacyRecovery,
      },
    });
  }
  return mapAttempt(row);
}

export async function markFundingTradeAttemptSubmissionStarted(
  pool: Pool,
  input: Parameters<
    typeof markFundingTradeAttemptSubmissionStartedInTransaction
  >[1],
): Promise<FundingTradeAttempt> {
  return tx(pool, (client) =>
    markFundingTradeAttemptSubmissionStartedInTransaction(client, input),
  );
}

export async function recordFundingTradeAttemptOutcomeInTransaction(
  client: Pick<PoolClient, "query">,
  input: Readonly<{
    userId: string;
    attemptId: string;
    outcome: "ambiguous" | "definitive_failure";
    externalReference?: string | null;
    errorCode?: string | null;
    broadcastMayHaveOccurred: boolean;
    operationSupportMetadataPatch?: Readonly<Record<string, JsonValue>>;
    now?: Date;
  }>,
): Promise<FundingTradeAttempt> {
  const appendOperationEvidence = async (operationId: string) => {
    if (input.operationSupportMetadataPatch === undefined) return;
    await appendFundingOperationEvidenceInTransaction(client, {
      operationId,
      supportMetadataPatch: input.operationSupportMetadataPatch,
      userId: input.userId,
    });
  };
  await lockFundingOperationForAttempt(client, input);
  const attempt = await fetchAttemptForUpdate(client, input);
  if (attempt.state === input.outcome) {
    if (input.externalReference?.trim() && attempt.externalReference === null) {
      const enriched = await client.query<FundingTradeAttemptRow>(
        `
          update funding_trade_attempts
          set external_reference = $3,
              error_code = coalesce($4, error_code),
              updated_at = $5
          where id = $1 and user_id = $2 and state = $6
          returning ${ATTEMPT_COLUMNS}
        `,
        [
          input.attemptId,
          input.userId,
          input.externalReference.trim(),
          input.errorCode ?? null,
          input.now ?? new Date(),
          input.outcome,
        ],
      );
      const enrichedRow = enriched.rows[0];
      if (enrichedRow) {
        const enrichedAttempt = mapAttempt(enrichedRow);
        if (
          enrichedAttempt.executionPath === "limitless_amm" &&
          enrichedAttempt.state === "ambiguous"
        ) {
          await wakeFundingReconciliationInTransaction(client, {
            operationId: enrichedAttempt.operationId,
            wakeDuringLease: true,
          });
        }
        await appendOperationEvidence(enrichedAttempt.operationId);
        return enrichedAttempt;
      }
    }
    await appendOperationEvidence(attempt.operationId);
    return attempt;
  }
  if (attempt.state !== "claimed" && attempt.state !== "submission_started") {
    throw new FundingTradeAttemptError(
      "invalid_state",
      "funding trade attempt is already resolved",
    );
  }
  if (input.outcome === "ambiguous" && !input.broadcastMayHaveOccurred) {
    throw new FundingTradeAttemptError(
      "invalid_state",
      "ambiguous trade attempt must preserve possible broadcast",
    );
  }
  if (input.outcome === "ambiguous" && attempt.state !== "submission_started") {
    throw new FundingTradeAttemptError(
      "invalid_state",
      "trade submission must start before its outcome can be ambiguous",
    );
  }
  const result = await client.query<FundingTradeAttemptRow>(
    `
      update funding_trade_attempts
      set state = $3,
          broadcast_may_have_occurred = $4,
          external_reference = case
            when execution_path = 'limitless_clob' and $3 = 'ambiguous'
              then coalesce(external_reference, $5)
            else coalesce($5, external_reference)
          end,
          error_code = $6,
          resolved_at = $7,
          updated_at = $7
      where id = $1
        and user_id = $2
        and state in ('claimed', 'submission_started')
      returning ${ATTEMPT_COLUMNS}
    `,
    [
      input.attemptId,
      input.userId,
      input.outcome,
      input.broadcastMayHaveOccurred,
      input.externalReference?.trim() || null,
      input.errorCode ?? null,
      input.now ?? new Date(),
    ],
  );
  const row = result.rows[0];
  if (!row) {
    throw new FundingTradeAttemptError(
      "invalid_state",
      "funding trade attempt is not awaiting an outcome",
    );
  }
  const recordedAttempt = mapAttempt(row);
  if (
    recordedAttempt.executionPath === "limitless_amm" &&
    attempt.claimLeaseUntil <= (input.now ?? new Date())
  ) {
    await wakeFundingReconciliationInTransaction(client, {
      operationId: recordedAttempt.operationId,
      wakeDuringLease: true,
    });
  }
  await appendOperationEvidence(recordedAttempt.operationId);
  return recordedAttempt;
}

export async function recordFundingTradeAttemptOutcome(
  pool: Pool,
  input: Parameters<typeof recordFundingTradeAttemptOutcomeInTransaction>[1],
): Promise<FundingTradeAttempt> {
  return tx(pool, (client) =>
    recordFundingTradeAttemptOutcomeInTransaction(client, input),
  );
}

/**
 * Lease ambiguous Limitless CLOB attempts for exact-key reconciliation. The
 * initial candidate read is deliberately unlocked; each candidate is then
 * rechecked while holding the canonical intent -> operation -> reservation ->
 * attempt lock chain. Provider I/O must happen only after these transactions
 * have committed.
 */
export async function claimAmbiguousLimitlessTradeAttemptsForReconciliation(
  pool: Pool,
  input: Readonly<{
    batchSize: number;
    leaseSeconds: number;
    now?: Date;
  }>,
): Promise<readonly FundingTradeAttempt[]> {
  const now = input.now ?? new Date();
  const batchSize = Math.max(1, Math.min(50, Math.trunc(input.batchSize)));
  const leaseSeconds = Math.max(
    5,
    Math.min(300, Math.trunc(input.leaseSeconds)),
  );
  const candidates = await pool.query<{ id: string; user_id: string }>(
    `select id, user_id
       from funding_trade_attempts
      where execution_path = 'limitless_clob'
        and state in ('submission_started', 'ambiguous')
        and broadcast_may_have_occurred = true
        and external_reference is not null
        and (state = 'submission_started' or resolved_at is not null)
        and claim_lease_until <= $1
      order by claim_lease_until, resolved_at, id
      limit $2`,
    [now, batchSize],
  );
  const claimed: FundingTradeAttempt[] = [];
  for (const candidate of candidates.rows) {
    const attempt = await claimLimitlessTradeAttemptForReconciliation(pool, {
      attemptId: candidate.id,
      userId: candidate.user_id,
      leaseSeconds,
      now,
    }).catch(() => null);
    if (attempt) claimed.push(attempt);
  }
  return claimed;
}

/** Move an owned observation lease earlier, never release the trade reservation. */
export async function yieldLimitlessHistoryObservationLease(
  db: Pick<Pool, "query">,
  attempt: FundingTradeAttempt,
  retryAt: Date,
): Promise<void> {
  await db.query(
    `update funding_trade_attempts set claim_lease_until=$4
    where id=$1 and user_id=$2 and claim_token=$3::uuid and state='ambiguous' and claim_lease_until>$4`,
    [attempt.id, attempt.userId, attempt.claimToken, retryAt],
  );
}

/** Evidence-only leases. Empty CLOB lookups must never close these attempts. */
export async function claimAmbiguousPolymarketTradeAttemptsForReconciliation(
  pool: Pool,
  now = new Date(),
): Promise<readonly FundingTradeAttempt[]> {
  const candidates = await pool.query<{ id: string; user_id: string }>(
    `select attempt.id, attempt.user_id from funding_trade_attempts attempt
      where attempt.execution_path = 'polymarket_clob' and attempt.state in ('submission_started', 'ambiguous')
        and attempt.broadcast_may_have_occurred and attempt.external_reference ~ '^0x[0-9a-fA-F]{64}$'
        and attempt.claim_lease_until <= $1
        and not exists (select 1 from funding_operations operation_row
          where operation_row.id = attempt.operation_id and operation_row.user_id = attempt.user_id
            and ${legacyEvidencePollingPausedSql("operation_row.support_metadata", "attempt.id", "polymarket_orphan_attempt")})
        and not exists (select 1 from orders stored_order where stored_order.user_id = attempt.user_id
          and stored_order.venue = 'polymarket' and stored_order.funding_trade_attempt_id = attempt.id)
      order by attempt.claim_lease_until, attempt.id limit 4`,
    [now],
  );
  const claimed: FundingTradeAttempt[] = [];
  for (const candidate of candidates.rows) {
    const leased = await tx(pool, async (client) => {
      await lockFundingOperationForAttempt(client, {
        attemptId: candidate.id,
        userId: candidate.user_id,
      });
      const current = await fetchAttemptForUpdate(client, {
        attemptId: candidate.id,
        userId: candidate.user_id,
      });
      if (
        current.executionPath !== "polymarket_clob" ||
        !["submission_started", "ambiguous"].includes(current.state) ||
        !current.broadcastMayHaveOccurred ||
        !current.externalReference ||
        current.claimLeaseUntil > now
      )
        return null;
      const result = await client.query<FundingTradeAttemptRow>(
        `update funding_trade_attempts set claim_token = gen_random_uuid(), claim_lease_until = $3::timestamptz + interval '5 minutes', updated_at = $3
          where id = $1 and user_id = $2 and state in ('submission_started', 'ambiguous') and claim_lease_until <= $3
            and not exists (select 1 from funding_operations operation_row
              where operation_row.id = funding_trade_attempts.operation_id and operation_row.user_id = funding_trade_attempts.user_id
                and ${legacyEvidencePollingPausedSql("operation_row.support_metadata", "funding_trade_attempts.id", "polymarket_orphan_attempt")})
          returning ${ATTEMPT_COLUMNS}`,
        [candidate.id, candidate.user_id, now],
      );
      return result.rows[0] ? mapAttempt(result.rows[0]) : null;
    });
    if (leased) claimed.push(leased);
  }
  return claimed;
}

/** Link positive exact-key evidence without reviving or re-locking an expired Buy. */
export async function attachRecoveredPolymarketAttemptOrderInTransaction(
  client: PoolClient,
  input: { attempt: FundingTradeAttempt; orderId: string },
): Promise<void> {
  const expected = input.attempt;
  await lockFundingOperationForAttempt(client, {
    attemptId: expected.id,
    userId: expected.userId,
  });
  const current = await fetchAttemptForUpdate(client, {
    attemptId: expected.id,
    userId: expected.userId,
  });
  if (current.state === "accepted" && current.consumerRef === input.orderId)
    return;
  if (
    current.executionPath !== "polymarket_clob" ||
    !["submission_started", "ambiguous"].includes(current.state) ||
    current.claimToken !== expected.claimToken ||
    !current.externalReference ||
    current.externalReference !== expected.externalReference ||
    current.claimLeaseUntil.getTime() <= Date.now()
  )
    throw new FundingTradeAttemptError(
      "invalid_state",
      "Polymarket evidence lease changed",
    );
  const linked = await client.query<{ id: string }>(
    `update orders stored_order set funding_operation_id = $2, funding_reservation_id = $3, funding_trade_attempt_id = $4
        from funding_operations operation_row
        where stored_order.id = $1 and stored_order.user_id = $5 and stored_order.venue = 'polymarket'
          and stored_order.side = 'BUY' and stored_order.order_hash = $6
          and operation_row.id = $2 and operation_row.user_id = $5
          and lower(stored_order.wallet_address) = lower(operation_row.destination_target_snapshot #>> '{location,details,address}')
          and stored_order.token_id = operation_row.market_context_snapshot ->> 'marketContextId'
          and (stored_order.funding_operation_id is null or stored_order.funding_operation_id = $2)
          and (stored_order.funding_reservation_id is null or stored_order.funding_reservation_id = $3)
          and (stored_order.funding_trade_attempt_id is null or stored_order.funding_trade_attempt_id = $4)
        returning stored_order.id`,
    [
      input.orderId,
      current.operationId,
      current.reservationId,
      current.id,
      current.userId,
      current.externalReference,
    ],
  );
  if (linked.rowCount !== 1)
    throw new FundingTradeAttemptError(
      "attempt_conflict",
      "Polymarket order does not match its immutable funding destination",
    );
  await acceptFundingTradeAttemptInTransaction(client, {
    userId: current.userId,
    operationId: current.operationId,
    reservationId: current.reservationId,
    attemptId: current.id,
    expectedReconciliationClaimToken: current.claimToken,
    externalReference: current.externalReference,
    consumerKind: "web_order",
    consumerRef: input.orderId,
  });
  // Intentionally do not consume/reopen released reservations, prepare a
  // replacement trade, or credit positions from this status-only observation.
}

export async function claimLimitlessTradeAttemptForReconciliation(
  pool: Pool,
  input: Readonly<{
    attemptId: string;
    leaseSeconds: number;
    now?: Date;
    userId: string;
  }>,
): Promise<FundingTradeAttempt | null> {
  const now = input.now ?? new Date();
  const leaseSeconds = Math.max(
    5,
    Math.min(300, Math.trunc(input.leaseSeconds)),
  );
  return tx(pool, async (client) => {
    await lockFundingOperationForAttempt(client, input);
    const current = await fetchAttemptForUpdate(client, input);
    if (
      current.executionPath !== "limitless_clob" ||
      !["submission_started", "ambiguous"].includes(current.state) ||
      !current.broadcastMayHaveOccurred ||
      !current.externalReference ||
      (current.state === "ambiguous" && current.resolvedAt === null) ||
      current.claimLeaseUntil.getTime() > now.getTime()
    ) {
      return null;
    }
    const leased = await client.query<FundingTradeAttemptRow>(
      `update funding_trade_attempts
          set state = 'ambiguous',
              claim_token = gen_random_uuid(),
              claim_lease_until = $3::timestamptz
                                + ($4::int * interval '1 second'),
              resolved_at = coalesce(resolved_at, $3),
              error_code = case
                when state = 'submission_started'
                  then 'limitless_exact_status_reconciliation_started'
                else error_code
              end,
              updated_at = $3
        where id = $1
          and user_id = $2
          and state in ('submission_started', 'ambiguous')
          and claim_lease_until <= $3
        returning ${ATTEMPT_COLUMNS}`,
      [input.attemptId, input.userId, now, leaseSeconds],
    );
    return leased.rows[0] ? mapAttempt(leased.rows[0]) : null;
  });
}

/**
 * Resolve only a Limitless CLOB ambiguity for which the venue's exact
 * clientOrderId lookup authoritatively returned not_found after an age fence.
 * Generic outcome recording intentionally cannot move ambiguous attempts to a
 * terminal state.
 */
export async function proveAmbiguousLimitlessTradeAttemptAbsentInTransaction(
  client: Pick<PoolClient, "query">,
  input: Readonly<{
    attemptId: string;
    clientOrderId: string;
    expectedClaimToken: string;
    minimumAgeMs: number;
    negativeCheckedHashes?: readonly string[];
    now?: Date;
    operationSupportMetadataPatch?: Readonly<Record<string, JsonValue>>;
    userId: string;
  }>,
): Promise<FundingTradeAttempt> {
  const now = input.now ?? new Date();
  const operationId = await lockFundingOperationForAttempt(client, input);
  const attempt = await fetchAttemptForUpdate(client, input);
  if (
    attempt.operationId !== operationId ||
    attempt.executionPath !== "limitless_clob" ||
    attempt.state !== "ambiguous" ||
    attempt.externalReference !== input.clientOrderId.trim() ||
    attempt.claimToken !== input.expectedClaimToken ||
    attempt.claimLeaseUntil.getTime() <= now.getTime() ||
    attempt.resolvedAt === null ||
    !Number.isSafeInteger(input.minimumAgeMs) ||
    input.minimumAgeMs <= 0 ||
    now.getTime() - attempt.resolvedAt.getTime() < input.minimumAgeMs
  ) {
    throw new FundingTradeAttemptError(
      "invalid_state",
      "Limitless absence proof does not match an aged ambiguous trade attempt",
    );
  }
  await assertNoLimitlessCollateralHistory(
    client,
    attempt,
    null,
    input.negativeCheckedHashes,
  );
  const resolved = await client.query<FundingTradeAttemptRow>(
    `update funding_trade_attempts
        set state = 'definitive_failure',
            error_code = 'limitless_exact_status_not_found',
            resolved_at = $3,
            updated_at = $3
      where id = $1
        and user_id = $2
        and state = 'ambiguous'
        and claim_token = $4::uuid
        and claim_lease_until > clock_timestamp()
      returning ${ATTEMPT_COLUMNS}`,
    [input.attemptId, input.userId, now, input.expectedClaimToken],
  );
  const row = resolved.rows[0];
  if (!row) {
    throw new FundingTradeAttemptError(
      "invalid_state",
      "Limitless ambiguous trade attempt changed before absence resolution",
    );
  }
  if (input.operationSupportMetadataPatch !== undefined) {
    await appendFundingOperationEvidenceInTransaction(client, {
      operationId,
      supportMetadataPatch: input.operationSupportMetadataPatch,
      userId: input.userId,
    });
  }
  return mapAttempt(row);
}

export async function proveAmbiguousLimitlessFokNoFillInTransaction(
  client: Pick<PoolClient, "query">,
  input: Readonly<{
    attemptId: string;
    clientOrderId: string;
    expectedClaimToken: string;
    now?: Date;
    providerOrderId?: string | null;
    negativeCheckedHashes?: readonly string[];
    userId: string;
  }>,
): Promise<FundingTradeAttempt> {
  const now = input.now ?? new Date();
  const operationId = await lockFundingOperationForAttempt(client, input);
  const attempt = await fetchAttemptForUpdate(client, input);
  if (
    attempt.operationId !== operationId ||
    attempt.executionPath !== "limitless_clob" ||
    attempt.state !== "ambiguous" ||
    attempt.externalReference !== input.clientOrderId.trim() ||
    attempt.claimToken !== input.expectedClaimToken ||
    attempt.claimLeaseUntil.getTime() <= now.getTime()
  ) {
    throw new FundingTradeAttemptError(
      "invalid_state",
      "Limitless no-fill proof does not match an ambiguous trade attempt",
    );
  }
  await assertNoLimitlessCollateralHistory(
    client,
    attempt,
    input.providerOrderId,
    input.negativeCheckedHashes,
  );
  const resolved = await client.query<FundingTradeAttemptRow>(
    `update funding_trade_attempts
        set state = 'definitive_failure',
            error_code = 'trade_no_fill',
            resolved_at = $3,
            updated_at = $3
      where id = $1
        and user_id = $2
        and state = 'ambiguous'
        and claim_token = $4::uuid
        and claim_lease_until > clock_timestamp()
      returning ${ATTEMPT_COLUMNS}`,
    [input.attemptId, input.userId, now, input.expectedClaimToken],
  );
  const row = resolved.rows[0];
  if (!row) {
    throw new FundingTradeAttemptError(
      "invalid_state",
      "Limitless ambiguous trade attempt changed before no-fill resolution",
    );
  }
  return mapAttempt(row);
}

export async function proveAmbiguousLimitlessTerminalRejectionInTransaction(
  client: Pick<PoolClient, "query">,
  input: Readonly<{
    attemptId: string;
    clientOrderId: string;
    errorCode: string;
    expectedClaimToken: string;
    now?: Date;
    providerOrderId?: string | null;
    negativeCheckedHashes?: readonly string[];
    userId: string;
  }>,
): Promise<FundingTradeAttempt> {
  const now = input.now ?? new Date();
  const normalizedErrorCode = input.errorCode.trim();
  if (
    !/^limitless_exact_status_(?:rejected|failed|cancelled|canceled|expired)$/u.test(
      normalizedErrorCode,
    )
  ) {
    throw new FundingTradeAttemptError(
      "invalid_state",
      "Limitless terminal rejection proof has an invalid status",
    );
  }
  const operationId = await lockFundingOperationForAttempt(client, input);
  const attempt = await fetchAttemptForUpdate(client, input);
  if (
    attempt.operationId !== operationId ||
    attempt.executionPath !== "limitless_clob" ||
    attempt.state !== "ambiguous" ||
    attempt.externalReference !== input.clientOrderId.trim() ||
    attempt.claimToken !== input.expectedClaimToken ||
    attempt.claimLeaseUntil.getTime() <= now.getTime()
  ) {
    throw new FundingTradeAttemptError(
      "invalid_state",
      "Limitless terminal rejection does not match a leased ambiguous trade attempt",
    );
  }
  await assertNoLimitlessCollateralHistory(
    client,
    attempt,
    input.providerOrderId,
    input.negativeCheckedHashes,
  );
  const resolved = await client.query<FundingTradeAttemptRow>(
    `update funding_trade_attempts
        set state = 'definitive_failure',
            error_code = $3,
            resolved_at = $4,
            updated_at = $4
      where id = $1
        and user_id = $2
        and state = 'ambiguous'
        and claim_token = $5::uuid
        and claim_lease_until > clock_timestamp()
      returning ${ATTEMPT_COLUMNS}`,
    [
      input.attemptId,
      input.userId,
      normalizedErrorCode,
      now,
      input.expectedClaimToken,
    ],
  );
  const row = resolved.rows[0];
  if (!row) {
    throw new FundingTradeAttemptError(
      "invalid_state",
      "Limitless ambiguous trade attempt changed before terminal rejection resolution",
    );
  }
  return mapAttempt(row);
}

export async function acceptFundingTradeAttemptInTransaction(
  client: Pick<PoolClient, "query">,
  input: Readonly<{
    userId: string;
    operationId: string;
    reservationId: string;
    attemptId?: string | null;
    expectedReconciliationClaimToken?: string | null;
    externalReference: string;
    consumerKind: "web_order" | "execution" | "telegram_trade_intent";
    consumerRef: string;
    now?: Date;
  }>,
): Promise<FundingTradeAttempt> {
  const result = await client.query<FundingTradeAttemptRow>(
    `
      select ${ATTEMPT_COLUMNS}
      from funding_trade_attempts
      where user_id = $1
        and operation_id = $2
        and reservation_id = $3
        and ($4::uuid is null or id = $4)
        and (
          $5::uuid is null
          or (claim_token = $5::uuid and claim_lease_until > clock_timestamp())
        )
        and state in (
          'claimed',
          'submission_started',
          'ambiguous',
          'accepted'
        )
      order by attempt_number desc
      limit 1
      for update
    `,
    [
      input.userId,
      input.operationId,
      input.reservationId,
      input.attemptId ?? null,
      input.expectedReconciliationClaimToken ?? null,
    ],
  );
  const row = result.rows[0];
  if (!row) {
    throw new FundingTradeAttemptError(
      "attempt_not_found",
      "funding reservation has no claim for this trade",
    );
  }
  const attempt = mapAttempt(row);
  if (attempt.state === "accepted") {
    if (
      attempt.externalReference === input.externalReference &&
      attempt.consumerKind === input.consumerKind &&
      attempt.consumerRef === input.consumerRef
    ) {
      return attempt;
    }
    throw new FundingTradeAttemptError(
      "attempt_conflict",
      "funding trade attempt is already linked to another consumer",
    );
  }
  const accepted = await client.query<FundingTradeAttemptRow>(
    `
      update funding_trade_attempts
      set state = 'accepted',
          broadcast_may_have_occurred = true,
          external_reference = $4,
          consumer_kind = $5,
          consumer_ref = $6,
          error_code = null,
          resolved_at = $7,
          updated_at = $7
      where id = $1
        and user_id = $2
        and reservation_id = $3
        and state in ('claimed', 'submission_started', 'ambiguous')
        and (
          $8::uuid is null
          or (claim_token = $8::uuid and claim_lease_until > clock_timestamp())
        )
      returning ${ATTEMPT_COLUMNS}
    `,
    [
      attempt.id,
      input.userId,
      input.reservationId,
      input.externalReference,
      input.consumerKind,
      input.consumerRef,
      input.now ?? new Date(),
      input.expectedReconciliationClaimToken ?? null,
    ],
  );
  const acceptedRow = accepted.rows[0];
  if (!acceptedRow) {
    throw new FundingTradeAttemptError(
      "invalid_state",
      "funding trade attempt could not be accepted",
    );
  }
  const acceptedAttempt = mapAttempt(acceptedRow);
  if (
    acceptedAttempt.executionPath === "limitless_amm" &&
    acceptedAttempt.claimLeaseUntil <= (input.now ?? new Date())
  ) {
    await wakeFundingReconciliationInTransaction(client, {
      operationId: acceptedAttempt.operationId,
      wakeDuringLease: true,
    });
  }
  return acceptedAttempt;
}

export async function hasUnresolvedFundingTradeAttemptInTransaction(
  client: Pick<PoolClient, "query">,
  input: Readonly<{
    userId: string;
    operationId: string;
    reservationId: string;
  }>,
): Promise<boolean> {
  const result = await client.query<{ unresolved: boolean }>(
    `
      select exists (
        select 1
        from funding_trade_attempts
        where user_id = $1
          and operation_id = $2
          and reservation_id = $3
          and state in ('submission_started', 'ambiguous')
      ) as unresolved
    `,
    [input.userId, input.operationId, input.reservationId],
  );
  return result.rows[0]?.unresolved === true;
}

export async function recoverFundingTradeAttemptForOrderInTransaction(
  client: Pick<PoolClient, "query">,
  input: Readonly<{
    userId: string;
    venueId: string;
    tokenId: string;
    externalReferences: readonly string[];
  }>,
): Promise<Readonly<{
  attemptId: string;
  operationId: string;
  reservationId: string;
}> | null> {
  const references = [
    ...new Set(
      input.externalReferences
        .map((reference) => reference.trim())
        .filter((reference) => reference.length >= 8),
    ),
  ];
  if (references.length === 0) return null;
  const candidates = await client.query<{
    id: string;
    operation_id: string;
    reservation_id: string;
  }>(
    `
      select attempt.id, attempt.operation_id, attempt.reservation_id
      from funding_trade_attempts attempt
      where attempt.user_id = $1
        and attempt.venue_id = $2
        and attempt.state in (
          'claimed',
          'submission_started',
          'ambiguous'
        )
        and (exists (
          select 1
          from unified_tokens token
          where token.market_id = attempt.market_id
            and token.venue = attempt.venue_id
            and token.token_id = $3
        ) or (attempt.venue_id = 'polymarket'
          and attempt.consumer_intent->>'marketContextId' = $3
          and attempt.consumer_intent->>'marketId' = attempt.market_id
          and attempt.consumer_intent->>'venueId' = attempt.venue_id))
        and (
          attempt.external_reference = any($4::text[])
          or (
            attempt.execution_path = 'polymarket_clob'
            and attempt.idempotency_key = any(
              select 'polymarket-clob:' || reference
              from unnest($4::text[]) as reference
            )
          )
        )
      order by attempt.claimed_at, attempt.id
      limit 2
    `,
    [input.userId, input.venueId, input.tokenId, references],
  );
  if (candidates.rows.length > 1) {
    throw new FundingTradeAttemptError(
      "attempt_conflict",
      "external order matches multiple unresolved funding trade attempts",
    );
  }
  const candidate = candidates.rows[0];
  if (!candidate) return null;
  await client.query(
    `select intent.id
       from telegram_trade_intents intent
      where intent.user_id = $1
        and intent.funding_operation_id = $2
      order by intent.id
      for update`,
    [input.userId, candidate.operation_id],
  );
  const operation = await client.query<{ id: string }>(
    `select id
       from funding_operations
      where id = $1
        and user_id = $2
      for update`,
    [candidate.operation_id, input.userId],
  );
  if (!operation.rows[0]) return null;
  if (
    input.venueId === "limitless" &&
    (
      await client.query<{ frozen: boolean }>(
        `select support_metadata ? $3::text as frozen
         from funding_operations where id = $1 and user_id = $2`,
        [
          candidate.operation_id,
          input.userId,
          limitlessSubmissionKey(candidate.id),
        ],
      )
    ).rows[0]?.frozen
  ) {
    // History can appear before exact status. It may keep its own row, but
    // cannot consume this attempt before the status worker attaches proof.
    return null;
  }
  const reservation = await client.query<{ id: string }>(
    `select id
       from balance_reservations
      where id = $1
        and operation_id = $2
        and user_id = $3
        and state = 'active'
      for update`,
    [candidate.reservation_id, candidate.operation_id, input.userId],
  );
  if (!reservation.rows[0]) return null;
  const attempt = await client.query<{ id: string }>(
    `select attempt.id
       from funding_trade_attempts attempt
      where attempt.id = $1
        and attempt.user_id = $2
        and attempt.operation_id = $3
        and attempt.reservation_id = $4
        and attempt.venue_id = $5
        and attempt.state in (
          'claimed',
          'submission_started',
          'ambiguous'
        )
        and (exists (
          select 1
          from unified_tokens token
          where token.market_id = attempt.market_id
            and token.venue = attempt.venue_id
            and token.token_id = $6
        ) or (attempt.venue_id = 'polymarket'
          and attempt.consumer_intent->>'marketContextId' = $6
          and attempt.consumer_intent->>'marketId' = attempt.market_id
          and attempt.consumer_intent->>'venueId' = attempt.venue_id))
        and (
          attempt.external_reference = any($7::text[])
          or (
            attempt.execution_path = 'polymarket_clob'
            and attempt.idempotency_key = any(
              select 'polymarket-clob:' || reference
              from unnest($7::text[]) as reference
            )
          )
        )
      for update
    `,
    [
      candidate.id,
      input.userId,
      candidate.operation_id,
      candidate.reservation_id,
      input.venueId,
      input.tokenId,
      references,
    ],
  );
  if (!attempt.rows[0]) return null;
  return {
    attemptId: candidate.id,
    operationId: candidate.operation_id,
    reservationId: candidate.reservation_id,
  };
}
