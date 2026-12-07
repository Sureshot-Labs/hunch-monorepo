import { tx, type Pool, type PoolClient } from "@hunch/infra";
import { assertFundingEvidenceRepairFence } from "../reconciliation/funding-evidence-repair-fence.js";

import { isRecord } from "../../lib/type-guards.js";
import type { PolymarketFundingPlan } from "../../services/polymarket-funding-router.js";
import type {
  AssetRef,
  JsonValue,
  VenueAccountBinding,
} from "../domain/types.js";
import {
  allocateFundingObservationInTransaction,
  FundingPersistenceError,
} from "../persistence/funding-operation-repository.js";
import { loadFundingLifecycleFactsForOperationInTransaction } from "../lifecycle/funding-lifecycle-facts-repository.js";
import { deriveFundingLifecycle } from "../lifecycle/funding-lifecycle-projector.js";
import { reduceFundingOperationInTransaction } from "../reconciliation/funding-reducer.js";
import type { FundingTransactionReferenceCodec } from "../execution/transaction-reference-codec.js";
import {
  verifyPolymarketFundingPostconditions,
  type PolymarketFundingObservation,
} from "./polymarket-funding-followup.js";
import type { FundingPostconditionDriver } from "./postcondition-driver.js";
import { isRawAmount } from "../domain/raw-amount.js";
import { polymarketClobCollateralIsVisible } from "./polymarket-clob-collateral.js";
import {
  POLYMARKET_DIRECT_PUSD,
  isPositiveUint256,
} from "./polymarket-direct-pusd.js";

type JsonRecord = Readonly<Record<string, JsonValue>>;
type PolymarketFundingRuntimeObserver = (
  input: Readonly<{
    userId: string;
    signerAddress: string;
    depositWallet: string;
    directTransfer?: boolean;
    receiptBlockRaw?: string;
  }>,
) => Promise<PolymarketFundingObservation | null>;

type PolymarketFundingPostconditionPlan =
  | PolymarketFundingPlan
  | Readonly<{
      directTransfer: true;
      depositWallet: string;
      controllerAddress: string;
      totalAmountRaw: string;
      minimumReadyRaw: string;
    }>;

export type PolymarketFundingPostconditionTarget = Readonly<{
  operationId: string;
  planKind: "venue_preparation" | "direct_external_handoff" | "composite_route";
  userId: string;
  stepId: string;
  attemptId: string;
  /** Compatibility payload for injected tests; projection is fact-derived. */
  stepState?: "submitted" | "succeeded" | "recovery_required";
  binding: VenueAccountBinding;
  plan: PolymarketFundingPostconditionPlan;
  before: PolymarketFundingObservation | null;
  destinationAsset: AssetRef;
  signerAddress: string;
  receiptRefCiphertext: string;
  receiptRefLookupHmac: string;
  lookupKeyVersion: number;
  ledgerHeight: string | null;
  blockHash: string | null;
  finalizedAt: Date;
  attributedPusdRaw: string;
  receiptTransactionHash?: string;
  directTransferEventIndex?: string;
}>;

function stringField(
  record: Readonly<Record<string, unknown>>,
  key: string,
): string {
  const value = record[key];
  if (typeof value !== "string" || !value.trim()) {
    throw new FundingPersistenceError(
      "quote_mismatch",
      `Polymarket funding evidence lacks ${key}`,
    );
  }
  return value;
}

function nullableStringField(
  record: Readonly<Record<string, unknown>>,
  key: string,
): string | null {
  const value = record[key];
  if (value === null) return null;
  return stringField(record, key);
}

function parseFundingPlan(value: unknown): PolymarketFundingPlan {
  if (!isRecord(value)) {
    throw new FundingPersistenceError(
      "quote_mismatch",
      "Polymarket funding plan is not an object",
    );
  }
  return {
    depositWallet: stringField(value, "depositWallet"),
    routerAddress: stringField(value, "routerAddress"),
    routerNonce: stringField(value, "routerNonce"),
    requiredRaw: stringField(value, "requiredRaw"),
    depositAvailableRaw: stringField(value, "depositAvailableRaw"),
    totalAmountRaw: stringField(value, "totalAmountRaw"),
    pUsdAmountRaw: stringField(value, "pUsdAmountRaw"),
    signerUsdceAmountRaw: stringField(value, "signerUsdceAmountRaw"),
    usdceAmountRaw: stringField(value, "usdceAmountRaw"),
    calldata: stringField(value, "calldata"),
  };
}

function parseDirectPlan(
  metadata: JsonRecord,
): PolymarketFundingPostconditionPlan {
  const plan = metadata.fundingPlan;
  if (
    !isRecord(plan) ||
    !isPositiveUint256(plan.totalAmountRaw) ||
    !isPositiveUint256(metadata.minimumReadyRaw) ||
    BigInt(metadata.minimumReadyRaw) < BigInt(plan.totalAmountRaw)
  ) {
    throw new FundingPersistenceError(
      "quote_mismatch",
      "Invalid direct pUSD funding evidence",
    );
  }
  return {
    directTransfer: true,
    depositWallet: stringField(plan, "depositWallet"),
    totalAmountRaw: plan.totalAmountRaw,
    minimumReadyRaw: metadata.minimumReadyRaw,
    controllerAddress: stringField(metadata, "depositControllerAddress"),
  };
}

function parseBefore(value: unknown): PolymarketFundingObservation {
  if (!isRecord(value)) {
    throw new FundingPersistenceError(
      "quote_mismatch",
      "Polymarket funding pre-state is not an object",
    );
  }
  return {
    routerNonceRaw: nullableStringField(value, "routerNonceRaw"),
    depositPusdRaw: nullableStringField(value, "depositPusdRaw"),
    clobPusdRaw: nullableStringField(value, "clobPusdRaw"),
    observedAt: stringField(value, "observedAt"),
  };
}

function parseAsset(value: unknown): AssetRef {
  if (
    !isRecord(value) ||
    typeof value.networkId !== "string" ||
    typeof value.assetId !== "string" ||
    typeof value.decimals !== "number"
  ) {
    throw new FundingPersistenceError(
      "quote_mismatch",
      "Polymarket funding destination asset is invalid",
    );
  }
  return {
    networkId: value.networkId,
    assetId: value.assetId,
    decimals: value.decimals,
  };
}

function parseBinding(value: unknown): VenueAccountBinding {
  if (
    !isRecord(value) ||
    !isRecord(value.settlementLocation) ||
    !isRecord(value.settlementLocation.asset) ||
    !isRecord(value.settlementLocation.details)
  ) {
    throw new FundingPersistenceError(
      "quote_mismatch",
      "Polymarket funding venue binding is invalid",
    );
  }
  const signingMode = stringField(value, "signingMode");
  if (
    signingMode !== "web_client" &&
    signingMode !== "privy_authorization" &&
    signingMode !== "privy_delegated"
  ) {
    throw new FundingPersistenceError(
      "quote_mismatch",
      "Polymarket funding venue signing mode is invalid",
    );
  }
  return {
    bindingId: stringField(value, "bindingId"),
    venueId: stringField(value, "venueId"),
    controllerWalletId: stringField(value, "controllerWalletId"),
    executionWalletId: stringField(value, "executionWalletId"),
    accountRef: stringField(value, "accountRef"),
    settlementLocation: {
      kind: stringField(value.settlementLocation, "kind"),
      locationId: stringField(value.settlementLocation, "locationId"),
      accountId: stringField(value.settlementLocation, "accountId"),
      asset: parseAsset(value.settlementLocation.asset),
      details: value.settlementLocation.details as JsonRecord,
    },
    signingMode,
  };
}

async function loadTarget(
  db: Pick<PoolClient, "query">,
  operationId: string,
  now: Date,
): Promise<PolymarketFundingPostconditionTarget | null> {
  const { rows } = await db.query<{
    operation_id: string;
    plan_kind: PolymarketFundingPostconditionTarget["planKind"];
    user_id: string;
    step_id: string;
    attempt_id: string;
    venue_binding_snapshot: JsonRecord;
    requested_destination_amount: JsonRecord;
    support_metadata: JsonRecord;
    action_validation_result: JsonRecord;
    receipt_ref_ciphertext: string;
    receipt_ref_lookup_hmac: string;
    lookup_key_version: number;
    ledger_height: string | null;
    block_hash: string | null;
    finalized_at: Date;
    attributed_pusd_raw: string;
    receipt_transaction_hash: string | null;
    direct_transfer_event_index: string | null;
  }>(
    `
      select
        operation.id as operation_id,
        operation.plan_kind,
        operation.user_id,
        step.id as step_id,
        attempt.id as attempt_id,
        operation.venue_binding_snapshot,
        operation.requested_destination_amount,
        operation.support_metadata,
        step.action_validation_result,
        attempt.receipt_ref_ciphertext,
        attempt.receipt_ref_lookup_hmac,
        attempt.lookup_key_version,
        receipt.ledger_height,
        receipt.block_hash,
        receipt.finalized_at,
        receipt.evidence ->> 'attributedDestinationRaw' as attributed_pusd_raw,
        receipt.evidence ->> 'transactionHash' as receipt_transaction_hash,
        receipt.evidence #>> '{destinationCreditTransfers,0,eventIndex}' as direct_transfer_event_index
      from funding_operations operation
      join funding_operation_steps step
        on step.operation_id = operation.id
       and step.step_kind = 'venue_preparation'
      join funding_operation_step_attempts attempt
        on attempt.step_id = step.id
       and attempt.outcome in ('submitted', 'ambiguous')
       and attempt.broadcast_may_have_occurred
      join funding_step_receipt_observations receipt
        on receipt.attempt_id = attempt.id
       and receipt.status = 'finalized'
       and receipt.action_match
       and receipt.canonical
       and receipt.finalized_at is not null
       and receipt.evidence ->> 'attributedDestinationRaw'
         = operation.support_metadata->'fundingPlan'->>'totalAmountRaw'
      where operation.id = $1
        and operation.plan_kind in (
          'venue_preparation',
          'direct_external_handoff',
          'composite_route'
        )
        and (
          operation.support_metadata->>'preparationKind' = 'polymarket_funding_router'
          or (
            operation.plan_kind = 'venue_preparation'
            and operation.support_metadata->>'preparationKind' = $2
          )
        )
        and not exists (
          select 1
          from funding_observations observation
          where observation.operation_id = operation.id
            and observation.kind = 'venue_readiness'
            and observation.canonical
            and observation.finality_status = 'finalized'
        )
      order by attempt.attempt_number desc
      limit 1
    `,
    [operationId, POLYMARKET_DIRECT_PUSD],
  );
  const row = rows[0];
  if (!row) return null;
  const facts = await loadFundingLifecycleFactsForOperationInTransaction(db, {
    operationId: row.operation_id,
    now,
  });
  if (!facts || deriveFundingLifecycle(facts).safety.terminal) return null;
  const metadata = row.support_metadata;
  const direct = metadata.preparationKind === POLYMARKET_DIRECT_PUSD;
  const requested = row.requested_destination_amount;
  return {
    operationId: row.operation_id,
    planKind: row.plan_kind,
    userId: row.user_id,
    stepId: row.step_id,
    attemptId: row.attempt_id,
    binding: parseBinding(
      row.plan_kind === "direct_external_handoff"
        ? metadata.venueBinding
        : row.venue_binding_snapshot,
    ),
    plan: direct
      ? parseDirectPlan(metadata)
      : parseFundingPlan(metadata.fundingPlan),
    before: direct ? null : parseBefore(metadata.before),
    destinationAsset: parseAsset(requested.asset),
    signerAddress: stringField(row.action_validation_result, "signerAddress"),
    receiptRefCiphertext: row.receipt_ref_ciphertext,
    receiptRefLookupHmac: row.receipt_ref_lookup_hmac,
    lookupKeyVersion: row.lookup_key_version,
    ledgerHeight: row.ledger_height,
    blockHash: row.block_hash,
    finalizedAt: row.finalized_at,
    attributedPusdRaw: row.attributed_pusd_raw,
    ...(row.receipt_transaction_hash
      ? { receiptTransactionHash: row.receipt_transaction_hash }
      : {}),
    ...(isRawAmount(row.direct_transfer_event_index)
      ? { directTransferEventIndex: row.direct_transfer_event_index }
      : {}),
  };
}

async function persistSatisfiedPostcondition(
  client: PoolClient,
  input: Readonly<{
    target: PolymarketFundingPostconditionTarget;
    transactionHash: string;
    after: PolymarketFundingObservation;
    expectedDepositPusdRaw: string;
    checks: Readonly<Record<string, boolean>>;
    now: Date;
  }>,
): Promise<void> {
  await assertFundingEvidenceRepairFence(client, input.target.operationId);
  // The receipt was inspected outside this transaction. Lock and re-derive
  // before making its postcondition durable so an old inspection cannot add
  // evidence after a concurrent terminal decision.
  const locked = await client.query<{ id: string }>(
    `select id
       from funding_operations
      where id = $1
      for update`,
    [input.target.operationId],
  );
  if (!locked.rows[0]) return;
  if ("directTransfer" in input.target.plan) {
    // The receipt writer takes the same operation lock. Never apply the
    // result of the RPC/CLOB read if the receipt was replaced meanwhile.
    const stillCurrent = await client.query<{ found: boolean }>(
      `select true as found
         from funding_step_receipt_observations
        where operation_id = $1 and attempt_id = $2 and step_id = $3
          and status = 'finalized' and canonical and action_match
          and ledger_height = $4 and block_hash = $5
          and evidence ->> 'transactionHash' = $6`,
      [
        input.target.operationId,
        input.target.attemptId,
        input.target.stepId,
        input.target.ledgerHeight,
        input.target.blockHash,
        input.transactionHash,
      ],
    );
    if (!stillCurrent.rows[0]?.found) return;
  }
  const currentFacts = await loadFundingLifecycleFactsForOperationInTransaction(
    client,
    { operationId: input.target.operationId, now: input.now },
  );
  if (!currentFacts || deriveFundingLifecycle(currentFacts).safety.terminal) {
    return;
  }
  const observationBase = {
    operationId: input.target.operationId,
    segmentId: null,
    networkId: input.target.destinationAsset.networkId,
    assetId: input.target.destinationAsset.assetId,
    assetDecimals: input.target.destinationAsset.decimals,
    txHash: input.transactionHash,
    fromAddress: input.target.signerAddress,
    toAddress: input.target.plan.depositWallet,
    rawAmount: input.target.plan.totalAmountRaw,
    observedAt: new Date(input.after.observedAt),
    ledgerHeight: input.target.ledgerHeight,
    blockHash: input.target.blockHash,
    finalityStatus: "finalized" as const,
    finalizedAt: input.target.finalizedAt,
  };
  await allocateFundingObservationInTransaction(client, {
    ...observationBase,
    kind: "venue_readiness",
    eventIndex: "venue-readiness",
    metadata: {
      receiptAttemptId: input.target.attemptId,
      expectedDepositPusdRaw: input.expectedDepositPusdRaw,
      routerNonceBefore: input.target.before?.routerNonceRaw ?? null,
      routerNonceAfter: input.after.routerNonceRaw,
      depositPusdAfter: input.after.depositPusdRaw,
      clobPusdAfter: input.after.clobPusdRaw,
      checks: input.checks,
    },
  });
  if ("directTransfer" in input.target.plan) {
    const eventIndex = input.target.directTransferEventIndex;
    if (!isRawAmount(eventIndex))
      throw new FundingPersistenceError(
        "quote_mismatch",
        "Missing direct pUSD Transfer event",
      );
    // Attribute the source debit to the canonical Transfer log. This releases
    // the source hold without counting the same internal credit as a deposit.
    await allocateFundingObservationInTransaction(client, {
      ...observationBase,
      kind: "source_debit",
      eventIndex,
      metadata: {
        receiptAttemptId: input.target.attemptId,
        directPolymarketFunding: true,
      },
    });
  }
  if (input.target.planKind === "direct_external_handoff") {
    await allocateFundingObservationInTransaction(client, {
      ...observationBase,
      kind: "destination_credit",
      eventIndex: "converted-destination-credit",
      metadata: {
        completionKind: "committed_venue_preparation",
        receiptAttemptId: input.target.attemptId,
        sourceAssetConverted: true,
        expectedDepositPusdRaw: input.expectedDepositPusdRaw,
      },
    });
  }
  // `venue_readiness` is the fact. The reducer derives `succeeded` for this
  // preparation action and writes all state caches from one projection.
  await reduceFundingOperationInTransaction(client, {
    operationId: input.target.operationId,
    now: input.now,
  });
}

export class PolymarketFundingPostconditionDriver implements FundingPostconditionDriver {
  readonly driverId = "polymarket_funding_router_postcondition_v1";

  constructor(
    private readonly codec: Pick<
      FundingTransactionReferenceCodec,
      "decrypt" | "fingerprint" | "keyVersion"
    >,
    private readonly dependencies: Readonly<{
      loadTarget?: typeof loadTarget;
      observe?: PolymarketFundingRuntimeObserver;
      persistSatisfied?: (
        pool: Pool,
        input: Readonly<{
          target: PolymarketFundingPostconditionTarget;
          transactionHash: string;
          after: PolymarketFundingObservation;
          expectedDepositPusdRaw: string;
          checks: Readonly<Record<string, boolean>>;
          now: Date;
        }>,
      ) => Promise<void>;
    }> = {},
  ) {}

  async pollOperation(
    pool: Pool,
    operationId: string,
    now = new Date(),
  ): Promise<Readonly<{ postconditionsPolled: number }>> {
    const target = await (this.dependencies.loadTarget ?? loadTarget)(
      pool,
      operationId,
      now,
    );
    if (!target) return { postconditionsPolled: 0 };
    if (target.lookupKeyVersion !== this.codec.keyVersion) {
      throw new FundingPersistenceError(
        "quote_invalidated",
        "Polymarket receipt key version is unavailable",
      );
    }
    const storedReference = this.codec.decrypt(target.receiptRefCiphertext);
    if (
      this.codec.fingerprint(storedReference) !== target.receiptRefLookupHmac
    ) {
      throw new FundingPersistenceError(
        "quote_mismatch",
        "Polymarket receipt reference integrity check failed",
      );
    }
    if (!this.dependencies.observe) {
      throw new Error("Polymarket funding observer is unavailable");
    }
    const plan = target.plan;
    const direct = "directTransfer" in plan;
    const transactionHash = direct
      ? target.receiptTransactionHash
      : storedReference;
    if (
      !transactionHash ||
      (direct &&
        (!/^0x[0-9a-f]{64}$/.test(transactionHash) ||
          transactionHash !== storedReference.toLowerCase() ||
          !isRawAmount(target.ledgerHeight) ||
          !isRawAmount(target.directTransferEventIndex)))
    ) {
      throw new FundingPersistenceError(
        "quote_mismatch",
        "Invalid direct pUSD receipt reference",
      );
    }
    const after = await this.dependencies.observe({
      userId: target.userId,
      signerAddress: direct ? plan.controllerAddress : target.signerAddress,
      depositWallet: plan.depositWallet,
      ...(direct && target.ledgerHeight
        ? { directTransfer: true, receiptBlockRaw: target.ledgerHeight }
        : {}),
    });
    const result = direct
      ? directPusdReadiness(target, plan, after)
      : target.before &&
        verifyPolymarketFundingPostconditions({
          after,
          before: target.before,
          binding: target.binding,
          canonicalRouterAddress: plan.routerAddress,
          plan,
          receipt: "success",
          attributedPusdRaw: target.attributedPusdRaw,
        });
    if (
      result?.status === "satisfied" &&
      result.expectedDepositPusdRaw &&
      after
    ) {
      const satisfiedInput = {
        target,
        transactionHash,
        after,
        expectedDepositPusdRaw: result.expectedDepositPusdRaw,
        checks: result.checks,
        now,
      };
      if (this.dependencies.persistSatisfied) {
        await this.dependencies.persistSatisfied(pool, satisfiedInput);
      } else {
        await tx(pool, (client) =>
          persistSatisfiedPostcondition(client, satisfiedInput),
        );
      }
    }
    return { postconditionsPolled: 1 };
  }
}

function directPusdReadiness(
  target: PolymarketFundingPostconditionTarget,
  plan: Extract<PolymarketFundingPostconditionPlan, { directTransfer: true }>,
  after: PolymarketFundingObservation | null,
) {
  const expected = BigInt(plan.minimumReadyRaw);
  const covers = (value: string | null | undefined) =>
    isRawAmount(value) && BigInt(value) >= expected;
  const checks = {
    exactPusdAttributed: target.attributedPusdRaw === plan.totalAmountRaw,
    targetBalanceObserved: covers(after?.depositPusdRaw),
    clobVisible: polymarketClobCollateralIsVisible({
      classified: {
        collateralVisible: isRawAmount(after?.clobPusdRaw),
        safeBalanceRaw: after?.clobPusdRaw ?? null,
      },
      observedWalletBalanceRaw: after?.depositPusdRaw ?? null,
      signatureType: 3,
      walletDeployed: true,
      walletTopology: "deposit_wallet",
    }),
    observedAfterReceipt:
      !!after && Date.parse(after.observedAt) >= target.finalizedAt.getTime(),
  };
  return {
    status: Object.values(checks).every(Boolean) ? "satisfied" : "unavailable",
    expectedDepositPusdRaw: plan.minimumReadyRaw,
    checks,
  };
}
