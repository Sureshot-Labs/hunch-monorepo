// @api-integration
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { ethers } from "ethers";
import { AuthService, type UserWallet } from "../../../auth.js";
import { stableWalletOpaqueId } from "../../../account-value/canonical.js";
import { createIntegrationTestPool } from "../../../test-database-target.js";
import { resolveLimitlessPositionContract } from "../../../services/limitless-protocol-config.js";
import { FundingPlanningRuntime } from "../../planner/runtime-service.js";
import type { PreparationResult } from "../../domain/contracts.js";
import {
  needsManualSellApprovalRecovery,
  type PreparationReceiptReader,
} from "../../preparation/approval-receipt.js";
import type { NormalizedAction } from "../../domain/types.js";
import {
  admitFundingPreparationAction,
  beginEmbeddedPreparationDispatch,
  createOrReplayFundingPreparationRun,
  fetchFundingPreparationRun,
  reportFundingPreparationAction,
  resolveFundingPreparationRun,
  type FundingPreparationRun,
} from "../../persistence/funding-preparation-run-repository.js";

const schema = `preparation_test_${randomUUID().replaceAll("-", "")}`;
const db = await createIntegrationTestPool({
  max: 2,
  options: `-c search_path=${schema},public`,
});
const originalWalletLoader = AuthService.getUserWallets;
const userId = randomUUID();
const controllerId = randomUUID();
const owner = "0x1111111111111111111111111111111111111111";
const token = "0x2222222222222222222222222222222222222222";
const spender = "0x3333333333333333333333333333333333333333";
const hash = `0x${"ab".repeat(32)}`;
const iface = new ethers.Interface([
  "function approve(address spender,uint256 amount)",
  "event Approval(address indexed owner,address indexed spender,uint256 value)",
  "function setApprovalForAll(address operator,bool approved)",
  "event ApprovalForAll(address indexed account,address indexed operator,bool approved)",
]);
const data = iface.encodeFunctionData("approve", [spender, 99n]);
const event = iface.encodeEventLog("Approval", [owner, spender, 99n]);
const receipt = {
  succeeded: true,
  blockNumber: 1,
  blockHash: hash,
  canonicalBlockHash: hash,
  confirmations: 100,
  logs: [{ address: token, data: event.data, topics: event.topics }],
};
const transaction = { chainId: 8453n, from: owner, to: token, data, value: 0n };
let outcome: "success" | "failure" | "unknown" = "success";
let unknownReference: string | null = null;
let inspectionFails = false;
let inspectionStatus: PreparationResult["status"] = "ready";
let inspections = 0;
let observedOperator: string | null = null;
let observedOwner = owner;
let observedContract = resolveLimitlessPositionContract().toLowerCase();
const reader: PreparationReceiptReader = async (_, reference) => {
  if (outcome === "unknown" || reference === unknownReference)
    throw new Error("RPC timeout");
  return {
    transaction,
    receipt: {
      ...receipt,
      succeeded: outcome === "success",
      logs: outcome === "success" ? receipt.logs : [],
    },
  };
};
const runtime = new FundingPlanningRuntime(db, {
  preparationReceiptReader: reader,
});
Object.defineProperty(runtime, "preparationRuntime", {
  value: {
    inspectBindingOption: async (
      input: {
        controllerWalletRef: string;
        purpose: PreparationResult["purpose"];
      },
      options: { forceFresh: boolean },
    ): Promise<PreparationResult> => {
      inspections++;
      assert.equal(input.controllerWalletRef, controllerId);
      assert.equal(options.forceFresh, true);
      if (inspectionFails) throw new Error("current readiness unavailable");
      const walletId = stableWalletOpaqueId({
        walletType: "ethereum",
        networkId: "evm:8453",
        address: observedOwner,
      });
      return {
        status: inspectionStatus,
        purpose: input.purpose,
        executionMode: "privy_authorization",
        binding: {
          bindingId: "binding_limitless_recovery_fixture",
          venueId: "limitless",
          accountRef: observedOwner,
          controllerWalletId: walletId,
          executionWalletId: walletId,
          signingMode: "privy_authorization",
          settlementLocation: {
            kind: "venue_account",
            locationId: "location_limitless_recovery_fixture",
            accountId: userId,
            asset: { networkId: "evm:8453", assetId: token, decimals: 6 },
            details: {},
          },
        },
        safeLabel: "Limitless fixture",
        marketClass: "clob",
        readinessClass: "internal_managed",
        topology: "internal_eoa",
        inspectionRevision: "inspection_limitless_recovery_fixture",
        inspectedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        requiredActions: [],
        postconditions: [],
        reasonCodes: [],
        evidence: {
          checks: [],
          facts: {
            operatorApprovalContract: observedContract,
            approvedOperators: observedOperator ? [observedOperator] : [],
          },
        },
      };
    },
  },
});
AuthService.getUserWallets = async () => [
  {
    id: controllerId,
    walletType: "ethereum",
    isVerified: true,
    isInternalWallet: true,
    walletAddress: owner,
  } as UserWallet,
];
async function create(count = 1, submittedCount = count) {
  const run = await createOrReplayFundingPreparationRun(db, {
    userId,
    request: {
      venueBindingOptionId: `binding_${randomUUID()}`,
      purpose: "buy",
      marketContextId: null,
      marketClass: "clob",
      positionActionRef: null,
      controllerWalletRef: null,
      expectedInspectionRevision: randomUUID(),
    },
    expiresAt: new Date(Date.now() + 60_000),
    materialize: async (runId) => ({
      controllerWalletRef: controllerId,
      actions: Array.from({ length: count }, (_, ordinal) => ({
        kind: "evm_transaction" as const,
        actionId: `approval_${runId}_${ordinal}`,
        networkId: "evm:8453",
        senderWalletId: stableWalletOpaqueId({
          walletType: "ethereum",
          networkId: "evm:8453",
          address: owner,
        }),
        to: token,
        data,
        valueRaw: "0",
        gasLimitRaw: null,
      })),
    }),
  });
  let result = run;
  for (const attempt of run.actions.slice(0, submittedCount)) {
    result = await reportFundingPreparationAction(db, {
      userId,
      runId: run.runId,
      actionId: attempt.actionId,
      report: {
        outcome: "submitted",
        transactionReference:
          attempt.ordinal === 0 ? hash : `0x${"cd".repeat(32)}`,
        networkFeeRaw: null,
      },
    });
  }
  return result;
}
async function read(run: FundingPreparationRun) {
  const result = await runtime.preparationRun(userId, run.runId);
  assert.ok(result);
  return result;
}
function actionAt(run: FundingPreparationRun, ordinal = 0) {
  const action = run.actions[ordinal];
  assert.ok(action);
  return action;
}
let createdSchema = false;
try {
  const version = await db.query("show server_version_num");
  assert.equal(
    Math.floor(Number(version.rows[0].server_version_num) / 10_000),
    16,
  );
  await db.query(`create schema ${schema}`);
  createdSchema = true;
  await db.query(`create table users (id uuid primary key);
    create function funding_touch_updated_at() returns trigger language plpgsql as $$ begin new.updated_at = now(); return new; end $$`);
  await db.query(
    await readFile(
      new URL(
        "../../../../../../packages/db/migrations/0193_funding_preparation_runs.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  await db.query("insert into users (id) values ($1)", [userId]);
  const legacy = await create(1, 0);
  await reportFundingPreparationAction(db, {
    userId,
    runId: legacy.runId,
    actionId: actionAt(legacy).actionId,
    report: {
      outcome: "failed",
      transactionReference: null,
      networkFeeRaw: null,
    },
  });
  const pendingBeforeMigration = await create();
  const oldSuccess = await create();
  await resolveFundingPreparationRun(db, {
    userId,
    runId: oldSuccess.runId,
    succeeded: true,
    expectedActions: oldSuccess.actions,
  });
  await db.query(
    await readFile(
      new URL(
        "../../../../../../packages/db/migrations/0256_preparation_approval_receipt_failure.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  assert.equal(
    (await fetchFundingPreparationRun(db, { userId, runId: legacy.runId }))
      ?.status,
    "failed",
  );
  assert.equal(
    (await fetchFundingPreparationRun(db, { userId, runId: oldSuccess.runId }))
      ?.status,
    "succeeded",
    "migration preserves the current production legacy shape",
  );

  const resolved = await read(pendingBeforeMigration);
  assert.equal(resolved.status, "succeeded");
  assert.equal(
    inspections,
    1,
    "receipt success refreshes exact readiness before returning",
  );
  // The worker and API own separate in-memory inspection caches. A terminal
  // journal read must refresh this API instance, not only the worker's cache.
  let terminalReceiptReads = 0;
  const apiRuntime = new FundingPlanningRuntime(db, {
    preparationReceiptReader: async () => {
      terminalReceiptReads++;
      throw new Error("terminal reads must not re-read receipt or submit");
    },
  });
  let apiReady = false;
  Object.defineProperty(apiRuntime, "preparationRuntime", {
    value: {
      inspectBindingOption: async (
        input: { controllerWalletRef: string },
        options: { forceFresh?: boolean } = {},
      ) => {
        assert.equal(input.controllerWalletRef, controllerId);
        if (options.forceFresh) apiReady = true;
        return { status: apiReady ? "ready" : "setup_required" };
      },
    },
  });
  const exactRequest = {
    ...resolved.request,
    controllerWalletRef: controllerId,
  };
  assert.equal(
    (await apiRuntime.inspectPreparation(userId, exactRequest)).status,
    "setup_required",
  );
  await apiRuntime.preparationRun(userId, resolved.runId);
  assert.equal(
    (await apiRuntime.inspectPreparation(userId, exactRequest)).status,
    "ready",
    "GET after worker success must refresh API-local pre-approval readiness",
  );
  apiReady = false;
  await apiRuntime.reconcilePreparationRun(userId, resolved.runId);
  assert.equal(
    apiReady,
    true,
    "explicit reconcile refreshes terminal success too",
  );
  assert.equal(terminalReceiptReads, 0);
  await read(resolved);
  assert.equal(
    inspections,
    2,
    "terminal read refreshes readiness without re-approving",
  );
  for (const fails of [false, true]) {
    inspectionStatus = "unavailable";
    inspectionFails = fails;
    assert.equal(
      (await read(await create())).status,
      "succeeded",
      "market readiness/RPC cannot undo approval receipt success",
    );
  }
  inspectionFails = false;
  inspectionStatus = "ready";
  outcome = "failure";
  const failedRun = await create(2, 1);
  const before = inspections;
  const failed = await read(failedRun);
  assert.equal(failed.status, "failed");
  assert.ok(failed.resolvedAt);
  assert.equal(failed.actions[0]?.broadcastMayHaveOccurred, true);
  assert.equal(failed.actions[0]?.transactionReference, hash);
  assert.deepEqual(failed.actions[0]?.report, failedRun.actions[0]?.report);
  assert.equal(
    failed.actions[1]?.state,
    "action_required",
    "never fabricate a sibling broadcast",
  );
  assert.equal(
    inspections,
    before,
    "failed receipt cannot be replaced by current ready allowance",
  );
  assert.equal(
    (await runtime.reconcilePreparationRun(userId, failed.runId))?.status,
    "failed",
  );
  const preserved = await db.query(
    "select receipt_evidence from funding_preparation_action_attempts where action_id=$1",
    [actionAt(failed).actionId],
  );
  assert.equal(preserved.rows[0].receipt_evidence.failureFinalized, true);
  assert.equal(
    (
      await reportFundingPreparationAction(db, {
        userId,
        runId: failed.runId,
        actionId: actionAt(failed).actionId,
        report: {
          outcome: "submitted",
          transactionReference: hash,
          networkFeeRaw: null,
        },
      })
    ).status,
    "failed",
    "same report is replayable after receipt resolution",
  );
  await reportFundingPreparationAction(db, {
    userId,
    runId: failed.runId,
    actionId: actionAt(failed, 1).actionId,
    report: {
      outcome: "cancelled",
      transactionReference: null,
      networkFeeRaw: null,
    },
  });
  assert.equal(
    (await runtime.reconcilePreparationRun(userId, failed.runId))?.status,
    "failed",
    "late unsubmitted sibling report cannot resurrect a proven failure as ready",
  );

  const mixed = await create(2);
  unknownReference = actionAt(mixed, 1).transactionReference;
  const stillPending = await read(mixed);
  assert.equal(stillPending.status, "submitted");
  assert.equal(stillPending.actions[0]?.state, "failed");
  assert.equal(stillPending.actions[1]?.state, "submitted");
  assert.equal(
    stillPending.resolvedAt,
    null,
    "unknown sibling remains tracked",
  );
  unknownReference = null;
  outcome = "success";
  const finishedMixed = await read(stillPending);
  assert.equal(finishedMixed.status, "failed");
  assert.equal(finishedMixed.actions[1]?.state, "succeeded");

  outcome = "unknown";
  const approvalData = iface.encodeFunctionData("setApprovalForAll", [
    spender,
    true,
  ]);
  const approvalEvent = iface.encodeEventLog("ApprovalForAll", [
    owner,
    spender,
    true,
  ]);
  const originalSell = await createOrReplayFundingPreparationRun(db, {
    userId,
    admissionProtocolVersion: 1,
    request: {
      venueBindingOptionId: `binding_${randomUUID()}`,
      purpose: "sell",
      marketContextId: null,
      marketClass: "clob",
      positionActionRef: null,
      controllerWalletRef: controllerId,
      expectedInspectionRevision: randomUUID(),
    },
    expiresAt: new Date(Date.now() + 60_000),
    materialize: async (runId) => ({
      controllerWalletRef: controllerId,
      actions: [
        {
          kind: "evm_transaction",
          actionId: `approval_${runId}`,
          networkId: "evm:8453",
          senderWalletId: stableWalletOpaqueId({
            walletType: "ethereum",
            networkId: "evm:8453",
            address: owner,
          }),
          to: token,
          data: approvalData,
          valueRaw: "0",
          gasLimitRaw: null,
        },
      ],
    }),
  });
  const actionId = actionAt(originalSell).actionId;
  const requestKey = "a".repeat(32);
  const admission = {
    userId,
    runId: originalSell.runId,
    actionId,
    requestKey,
    inspectionRevision: originalSell.inspectionRevision,
    controllerWalletRef: controllerId,
    executionMode: "web_client" as const,
    signer: owner,
  };
  assert.equal(
    (await admitFundingPreparationAction(db, admission)).admitted,
    true,
  );
  const report = (transactionReference: string | null) =>
    reportFundingPreparationAction(db, {
      userId,
      runId: originalSell.runId,
      actionId,
      report: {
        outcome: transactionReference ? "submitted" : "ambiguous",
        transactionReference,
        networkFeeRaw: null,
        admissionKey: requestKey,
      },
    });
  await report(null);
  await db.query(
    "update funding_preparation_runs set expires_at=now()-interval '1 day' where id=$1",
    [originalSell.runId],
  );
  const beforePassive = inspections;
  const stalled = await read(originalSell);
  assert.equal(needsManualSellApprovalRecovery(stalled), true);
  assert.equal(
    (await runtime.reconcilePreparationRun(userId, originalSell.runId))?.status,
    "ambiguous",
  );
  assert.equal(
    inspections,
    beforePassive,
    "neither passive read nor explicit polling refreshes missing receipt evidence",
  );
  assert.equal(
    (await admitFundingPreparationAction(db, admission)).admitted,
    false,
  );
  assert.equal(needsManualSellApprovalRecovery(await report(hash)), false);
  const lateRuntime = new FundingPlanningRuntime(db, {
    preparationReceiptReader: async (_chain, reference) => {
      assert.equal(reference, hash);
      return {
        transaction: { ...transaction, data: approvalData },
        receipt: {
          ...receipt,
          logs: [
            {
              address: token,
              data: approvalEvent.data,
              topics: approvalEvent.topics,
            },
          ],
        },
      };
    },
  });
  Object.defineProperty(lateRuntime, "preparationRuntime", {
    value: Reflect.get(runtime, "preparationRuntime"),
  });
  assert.equal(
    (await lateRuntime.reconcilePreparationRun(userId, originalSell.runId))
      ?.status,
    "succeeded",
  );
  const unknown = await create();
  await db.query(
    "update funding_preparation_runs set expires_at = now() - interval '1 day' where id=$1",
    [unknown.runId],
  );
  assert.equal(
    (await read(unknown)).status,
    "submitted",
    "expiry cannot release an unknown broadcast",
  );
  await assert.rejects(
    db.query(
      "update funding_preparation_action_attempts set state='failed', resolved_at=now() where action_id=$1",
      [actionAt(unknown).actionId],
    ),
    /check constraint/,
  );
  await assert.rejects(
    resolveFundingPreparationRun(db, {
      userId: randomUUID(),
      runId: unknown.runId,
      succeeded: true,
    }),
    /not found/,
  );
  const unchanged = await resolveFundingPreparationRun(db, {
    userId,
    runId: unknown.runId,
    approvalOutcomes: [
      {
        actionId: actionAt(unknown).actionId,
        status: "failed",
        evidence: preserved.rows[0].receipt_evidence,
      },
    ],
    expectedActions: unknown.actions.map((a) => ({
      ...a,
      actionFingerprint: "changed",
    })),
  });
  assert.equal(
    unchanged.status,
    "submitted",
    "stale expected action snapshot cannot resolve a newer attempt",
  );
  await assert.rejects(
    resolveFundingPreparationRun(db, {
      userId,
      runId: unknown.runId,
      expectedActions: unknown.actions,
      approvalOutcomes: [
        {
          actionId: actionAt(unknown).actionId,
          status: "failed",
          evidence: {
            ...preserved.rows[0].receipt_evidence,
            transactionReference: `0x${"ef".repeat(32)}`,
          },
        },
      ],
    }),
    /does not match/,
  );
  assert.equal((await read(unknown)).status, "submitted");
  const replacementRequest = {
    venueBindingOptionId: `binding_${randomUUID()}`,
    purpose: "sell" as const,
    marketContextId: "limitless:37249",
    marketClass: "clob",
    positionActionRef: randomUUID(),
    controllerWalletRef: controllerId,
    expectedInspectionRevision: randomUUID(),
  };
  const replacementAction = (runId: string, operator = spender) => ({
    actionId: `operator_${runId}`,
    kind: "evm_transaction" as const,
    networkId: "evm:8453",
    senderWalletId: stableWalletOpaqueId({
      walletType: "ethereum",
      networkId: "evm:8453",
      address: owner,
    }),
    to: resolveLimitlessPositionContract(),
    data: iface.encodeFunctionData("setApprovalForAll", [operator, true]),
    valueRaw: "0",
    gasLimitRaw: null,
  });
  const materialize = async (runId: string) => ({
    controllerWalletRef: controllerId,
    actions: [replacementAction(runId)],
  });
  const start = {
    userId,
    request: replacementRequest,
    admissionProtocolVersion: 1 as const,
    expiresAt: new Date(Date.now() + 60_000),
    materialize,
  };
  const seedAmbiguousOperator = async (input: typeof start) => {
    const old = await createOrReplayFundingPreparationRun(db, input);
    const action = actionAt(old);
    await admitFundingPreparationAction(db, {
      userId,
      runId: old.runId,
      actionId: action.actionId,
      requestKey,
      inspectionRevision: old.inspectionRevision,
      controllerWalletRef: controllerId,
      executionMode: "privy_authorization",
      signer: owner,
    });
    const reserved = await read(old);
    const grant =
      reserved.request.executionJournal?.admissions[action.actionId];
    assert.ok(grant);
    await beginEmbeddedPreparationDispatch(db, {
      userId,
      runId: old.runId,
      actionId: action.actionId,
      admissionId: grant.id,
      validate: () => {},
    });
    const describeReport = (reference: string | null) =>
      reportFundingPreparationAction(db, {
        userId,
        runId: old.runId,
        actionId: action.actionId,
        report: {
          outcome: reference ? "submitted" : "ambiguous",
          transactionReference: reference,
          networkFeeRaw: null,
          admissionKey: requestKey,
        },
      });
    await describeReport(null);
    return { old, action, grant, describeReport };
  };
  const { old, action, grant, describeReport } =
    await seedAmbiguousOperator(start);
  observedOperator = spender;
  assert.equal(
    (await read(old)).readinessSource,
    "limitless_operator_approval",
    "current approval unlocks before expiry",
  );
  observedOperator = null;
  const replace = { ...start, replaceApprovalRunId: old.runId };
  await assert.rejects(
    createOrReplayFundingPreparationRun(db, replace),
    /cannot be replaced/,
  );
  await db.query(
    "update funding_preparation_runs set expires_at=now()-interval '1 minute' where id=$1",
    [old.runId],
  );
  assert.equal((await read(old)).readinessSource, undefined);
  inspectionFails = true;
  assert.equal((await read(old)).readinessSource, undefined);
  inspectionFails = false;
  observedOperator = token;
  assert.equal(
    (await read(old)).readinessSource,
    undefined,
    "different operator does not unlock",
  );
  observedOperator = spender;
  observedOwner = token;
  assert.equal(
    (await read(old)).readinessSource,
    undefined,
    "different owner does not unlock",
  );
  observedOwner = owner;
  observedContract = token;
  assert.equal(
    (await read(old)).readinessSource,
    undefined,
    "different contract does not unlock",
  );
  observedContract = resolveLimitlessPositionContract().toLowerCase();
  inspectionStatus = "setup_required";
  assert.equal((await read(old)).readinessSource, undefined);
  inspectionStatus = "ready";
  assert.equal(
    (await read(old)).readinessSource,
    "limitless_operator_approval",
  );
  assert.equal(
    (
      await runtime.reconcilePreparationRun(userId, old.runId, {
        observeCurrentApproval: true,
      })
    )?.readinessSource,
    "limitless_operator_approval",
  );
  const beforeReceiptOnly = inspections;
  assert.equal(
    (await runtime.reconcilePreparationRun(userId, old.runId))?.status,
    "ambiguous",
  );
  assert.equal(
    inspections,
    beforeReceiptOnly,
    "the finance worker does not refresh ephemeral UI readiness",
  );
  const historicalApproval = await fetchFundingPreparationRun(db, {
    userId,
    runId: old.runId,
  });
  assert.equal(historicalApproval?.status, "ambiguous");
  assert.equal(historicalApproval?.actions[0]?.transactionReference, null);
  observedOperator = null;
  assert.equal(
    (await read(old)).readinessSource,
    undefined,
    "a revoked approval no longer unlocks",
  );
  assert.equal(
    (await createOrReplayFundingPreparationRun(db, start)).runId,
    old.runId,
  );
  const sellFeeAction = (runId: string): NormalizedAction => ({
    kind: "evm_transaction",
    actionId: `sell_fee_${runId}`,
    networkId: "evm:8453",
    senderWalletId: controllerId,
    valueRaw: "0",
    gasLimitRaw: null,
    to: token,
    data: iface.encodeFunctionData("approve", [spender, 5_000_000n]),
    limitlessFeeMarketSlug: "exact-fee-market",
  });
  const feeStart = {
    ...start,
    request: { ...start.request, positionActionRef: randomUUID() },
  };
  const { old: originalOperatorRun } = await seedAmbiguousOperator(feeStart);
  const feeSetup = {
    ...feeStart,
    request: {
      ...feeStart.request,
      expectedInspectionRevision: "inspection_sell_fee_missing",
      limitlessTakerSellFeePreparationVersion: 1 as const,
    },
    materialize: async (runId: string) => ({
      controllerWalletRef: controllerId,
      actions: [sellFeeAction(runId)],
    }),
  };
  assert.equal(
    (
      await createOrReplayFundingPreparationRun(db, {
        ...feeSetup,
        verifyCurrentLimitlessSellOperatorApproval: async () => false,
      })
    ).runId,
    originalOperatorRun.runId,
  );
  await assert.rejects(
    createOrReplayFundingPreparationRun(db, {
      ...feeSetup,
      materialize: start.materialize,
      verifyCurrentLimitlessSellOperatorApproval: async () => true,
    }),
    /permissions changed/,
  );
  const feeRun = await createOrReplayFundingPreparationRun(db, {
    ...feeSetup,
    verifyCurrentLimitlessSellOperatorApproval: async (run) => {
      assert.equal(run.runId, originalOperatorRun.runId);
      return true;
    },
  });
  assert.notEqual(feeRun.runId, originalOperatorRun.runId);
  assert.deepEqual(
    feeRun.actions.map((attempt) => attempt.action),
    [sellFeeAction(feeRun.runId)],
  );
  const retainedOld = await fetchFundingPreparationRun(db, {
    userId,
    runId: originalOperatorRun.runId,
  });
  assert.equal(retainedOld?.status, "ambiguous");
  assert.equal(retainedOld?.request.retiredForApprovalReplacement, true);

  const retryStart = {
    ...start,
    request: { ...replacementRequest, positionActionRef: randomUUID() },
  };
  const neverDispatched = await createOrReplayFundingPreparationRun(
    db,
    retryStart,
  );
  const retryAction = actionAt(neverDispatched);
  const retryAdmission = {
    userId,
    runId: neverDispatched.runId,
    actionId: retryAction.actionId,
    requestKey,
    inspectionRevision: neverDispatched.inspectionRevision,
    controllerWalletRef: controllerId,
    executionMode: "privy_authorization" as const,
    signer: owner,
  };
  assert.equal(
    (await admitFundingPreparationAction(db, retryAdmission)).admitted,
    true,
  );
  const closed = await reportFundingPreparationAction(db, {
    userId,
    runId: neverDispatched.runId,
    actionId: retryAction.actionId,
    report: {
      outcome: "ambiguous",
      transactionReference: null,
      networkFeeRaw: null,
      admissionKey: requestKey,
    },
  });
  assert.equal(closed.status, "cancelled");
  assert.equal(closed.actions[0]?.broadcastMayHaveOccurred, false);
  assert.equal(closed.actions[0]?.report?.serverDispatchNotStarted, true);
  const renewed = await createOrReplayFundingPreparationRun(db, retryStart);
  assert.notEqual(renewed.runId, neverDispatched.runId);
  assert.equal(renewed.status, "action_required");
  assert.equal(
    (await admitFundingPreparationAction(db, retryAdmission)).admitted,
    false,
  );
  assert.equal(
    (await createOrReplayFundingPreparationRun(db, retryStart)).runId,
    renewed.runId,
  );
  await assert.rejects(
    createOrReplayFundingPreparationRun(db, {
      ...replace,
      request: { ...replacementRequest, controllerWalletRef: randomUUID() },
    }),
    /cannot be replaced/,
  );
  await assert.rejects(
    createOrReplayFundingPreparationRun(db, {
      ...replace,
      request: { ...replacementRequest, marketContextId: "limitless:474186" },
    }),
    /cannot be replaced/,
  );
  await assert.rejects(
    createOrReplayFundingPreparationRun(db, {
      ...replace,
      materialize: async (runId) => ({
        controllerWalletRef: controllerId,
        actions: [replacementAction(runId, token)],
      }),
    }),
    /cannot be replaced/,
  );
  assert.equal(
    (await read(old)).status,
    "ambiguous",
    "changed operator rolls back both changes",
  );
  let materializations = 0;
  const confirmed = {
    ...replace,
    materialize: async (
      runId: string,
      renewal?: { forceFresh: true; controllerWalletRef: string | null },
    ) => {
      materializations++;
      assert.deepEqual(renewal, {
        forceFresh: true,
        controllerWalletRef: controllerId,
      });
      return materialize(runId);
    },
  };
  const [replacement, sameReplacement] = await Promise.all([
    createOrReplayFundingPreparationRun(db, confirmed),
    createOrReplayFundingPreparationRun(db, confirmed),
  ]);
  assert.equal(materializations, 1);
  assert.equal(sameReplacement.runId, replacement.runId);
  assert.notEqual(replacement.runId, old.runId);
  assert.equal(replacement.request.replacesApprovalRunId, old.runId);
  assert.equal(replacement.status, "action_required");
  assert.equal(actionAt(replacement).broadcastMayHaveOccurred, false);
  const retired = await read(old);
  assert.equal(retired.request.retiredForApprovalReplacement, true);
  assert.equal(
    retired.status,
    "ambiguous",
    "replacement is not proof of non-broadcast",
  );
  assert.equal(
    retired.resolvedAt,
    null,
    "account deletion still sees the uncertain broadcast",
  );
  assert.equal(
    (await createOrReplayFundingPreparationRun(db, replace)).runId,
    replacement.runId,
  );
  const late = await describeReport(hash);
  assert.equal(late.status, "submitted");
  const storedLate = await fetchFundingPreparationRun(db, {
    userId,
    runId: old.runId,
  });
  assert.ok(storedLate);
  assert.equal(actionAt(storedLate).transactionReference, hash);
  await assert.rejects(
    beginEmbeddedPreparationDispatch(db, {
      userId,
      runId: old.runId,
      actionId: action.actionId,
      admissionId: grant.id,
      validate: () => {},
    }),
    /not another send/,
  );
  const actionPlan = replacementAction(old.runId);
  const approvalLog = iface.encodeEventLog("ApprovalForAll", [
    owner,
    spender,
    true,
  ]);
  const retiredReceiptRuntime = new FundingPlanningRuntime(db, {
    preparationReceiptReader: async (network, reference) => {
      assert.equal(network, "evm:8453");
      assert.equal(reference, hash);
      return {
        transaction: {
          ...transaction,
          to: actionPlan.to,
          data: actionPlan.data,
        },
        receipt: {
          ...receipt,
          logs: [{ address: actionPlan.to, ...approvalLog }],
        },
      };
    },
  });
  Object.defineProperty(retiredReceiptRuntime, "preparationRuntime", {
    value: {
      inspectBindingOption: async () => ({
        status: "ready",
        requiredActions: [],
      }),
    },
  });
  const finalOld = await retiredReceiptRuntime.reconcilePreparationRun(
    userId,
    old.runId,
  );
  assert.equal(
    finalOld?.status,
    "succeeded",
    "the old receipt is still attributable",
  );
  assert.equal(
    (await read(replacement)).status,
    "action_required",
    "old evidence does not dispatch or alter the successor",
  );
  console.log(
    "[preparation-approval-recovery] PostgreSQL 16 migration, cached readiness, failure/unknown, sibling, replay and ownership checks passed",
  );
} finally {
  AuthService.getUserWallets = originalWalletLoader;
  if (createdSchema) await db.query(`drop schema ${schema} cascade`);
  await db.end();
}
