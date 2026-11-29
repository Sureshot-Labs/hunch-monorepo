#!/usr/bin/env tsx

import assert from "node:assert/strict";
import { Interface } from "ethers";

import type { VenueAccountBinding } from "../../domain/types.js";
import {
  buildRedemptionPositionFacts,
  externalRedemptionApproval,
  REDEMPTION_POSITION_REQUIRED_CHECKS,
  type RedemptionRuntimeEvidence,
} from "../../position-actions/redemption-runtime-facts.js";
import { OwnerBoundPositionActionExecutor } from "../../preparation/position-action-executor.js";
import { preparedPositionActionFromStoredOperation } from "../../position-actions/position-action-replay.js";
import type { StoredPositionAction } from "../../position-actions/position-action-repository.js";

const NOW = new Date("2026-07-24T12:00:00.000Z");
const EXPIRES = "2026-07-24T12:01:00.000Z";
const USER_ID = "10000000-0000-4000-8000-000000000001";
const POSITION_ID = "20000000-0000-4000-8000-000000000002";
const CTF = "0x0000000000000000000000000000000000000011";
const OWNER = "0x0000000000000000000000000000000000000022";
const TARGET = "0x0000000000000000000000000000000000000033";

function binding(venueId: "limitless" | "polymarket"): VenueAccountBinding {
  const networkId = venueId === "polymarket" ? "evm:137" : "evm:8453";
  return {
    bindingId: `binding_${venueId}_owner_12345678`,
    venueId,
    controllerWalletId: `wallet_${venueId}_owner_12345678`,
    executionWalletId: `wallet_${venueId}_owner_12345678`,
    accountRef: OWNER,
    settlementLocation: {
      kind: "venue_account",
      locationId: `location_${venueId}_owner_12345678`,
      accountId: USER_ID,
      asset: {
        networkId,
        assetId: "0x0000000000000000000000000000000000000044",
        decimals: 6,
      },
      details: { venueId, address: OWNER },
    },
    signingMode: "web_client",
  };
}

function evidence(
  venueId: "limitless" | "polymarket",
  overrides: Partial<RedemptionRuntimeEvidence> = {},
): RedemptionRuntimeEvidence {
  const ownerBinding = binding(venueId);
  const topology =
    overrides.topology ??
    (venueId === "polymarket" ? "signer" : "external_eoa");
  const topologySupported =
    overrides.topologySupported ??
    (venueId === "polymarket"
      ? ["signer", "deposit_wallet", "safe_1_1", "magic_proxy"].includes(
          topology,
        )
      : ["internal_eoa", "external_eoa"].includes(topology));
  const externalHandoff =
    overrides.externalHandoff ??
    (venueId === "polymarket" && topology !== "signer"
      ? {
          handoffKind: "polymarket_proxy_execute",
          payload: { topology, funder: OWNER },
        }
      : null);
  return {
    conditionalTokensAddress: CTF,
    expiresAt: EXPIRES,
    observedAt: NOW.toISOString(),
    operatorApproved: true,
    ownerBinding,
    ownerMatchesBinding: true,
    plan: {
      ok: true,
      venue: venueId,
      chainId: venueId === "polymarket" ? 137 : 8453,
      redeemable: true,
      reason: "ready",
      reasonMessage: null,
      targetAddress: TARGET,
      data: "0x1234",
      payoutTokenAddress: "0x0000000000000000000000000000000000000055",
      expectedPayoutRaw: "1000000",
      yesBalanceRaw: "1000000",
      noBalanceRaw: "0",
      conditionResolved: true,
      resolvedOutcome: "YES",
      resolvedOutcomePct: 10_000,
    },
    positionRef: POSITION_ID,
    topology,
    topologySupported,
    unsupportedTopologyReason:
      overrides.unsupportedTopologyReason ??
      (topology === "safe_unsupported"
        ? "unsupported_safe_threshold"
        : "unsupported_wallet_topology"),
    externalHandoff,
    venueId,
    walletInternal: false,
    ...overrides,
  };
}

async function prepare(evidenceInput: RedemptionRuntimeEvidence) {
  const facts = buildRedemptionPositionFacts(evidenceInput);
  const executor = new OwnerBoundPositionActionExecutor(
    "redemption-runtime-test-v1",
    REDEMPTION_POSITION_REQUIRED_CHECKS,
    async () => facts,
    async () => ({
      status: "reconcile_required",
      submissionFingerprint: null,
      reasonCodes: ["operation_reconcile_required"],
    }),
    () => NOW,
  );
  const input = {
    accountId: USER_ID,
    action: "redeem" as const,
    venueId: evidenceInput.venueId,
    positionRef: POSITION_ID,
    ownerBindingId: evidenceInput.ownerBinding.bindingId,
  };
  const inspected = await executor.inspect(input);
  const actions = await executor.prepare({
    ...input,
    actionOperationId: "position_action_runtime_test_12345678",
    expectedInspectionRevision: inspected.inspectionRevision,
  });
  return { actions, facts, inspected };
}

async function test(name: string, run: () => Promise<void>) {
  await run();
  console.log(`[position-action-runtime-facts-tests] ok ${name}`);
}

await test("Limitless redemption materializes one exact owner transaction", async () => {
  const result = await prepare(evidence("limitless"));
  assert.equal(result.inspected.ready, false);
  assert.deepEqual(result.inspected.reasonCodes, ["position_action_required"]);
  assert.equal(result.actions.length, 1);
  const action = result.actions[0];
  assert.equal(action?.kind, "evm_transaction");
  if (action?.kind !== "evm_transaction") throw new Error("wrong action kind");
  assert.equal(action.senderWalletId, binding("limitless").executionWalletId);
  assert.equal(action.to, TARGET);
  assert.equal(action.data, "0x1234");
});

await test("Polymarket Safe keeps approval and redemption inside owner proxy", async () => {
  const approval = new Interface([
    "function setApprovalForAll(address operator,bool approved)",
  ]);
  const result = await prepare(
    evidence("polymarket", {
      topology: "safe_1_1",
      operatorApproved: false,
      plan: {
        ...evidence("polymarket").plan,
        operatorApprovalAddress: TARGET,
        targetAddress: "0x0000000000000000000000000000000000000066",
      },
    }),
  );
  assert.equal(result.actions.length, 1);
  for (const action of result.actions) {
    assert.equal(action.kind, "external_handoff");
    if (action.kind !== "external_handoff") continue;
    assert.equal(action.handoffKind, "polymarket_proxy_execute");
    assert.equal(action.actorWalletId, binding("polymarket").executionWalletId);
    assert.equal(action.payload.funder, OWNER);
  }
  const redemptionAction = result.actions[0];
  if (redemptionAction?.kind !== "external_handoff") {
    throw new Error("approval did not use owner proxy");
  }
  const calls = redemptionAction.payload.calls;
  assert.ok(Array.isArray(calls));
  assert.equal(calls.length, 2);
  const first = calls[0] as { data?: string; target?: string };
  assert.equal(first.target, CTF);
  const decoded = approval.decodeFunctionData(
    "setApprovalForAll",
    first.data ?? "0x",
  );
  assert.equal(decoded[0], TARGET);
  assert.equal(decoded[1], true);
  assert.equal(
    (calls[1] as { target?: string }).target,
    "0x0000000000000000000000000000000000000066",
  );
});

await test("internal Polymarket signer batches approval and redemption once", async () => {
  const result = await prepare(
    evidence("polymarket", {
      operatorApproved: false,
      walletInternal: true,
      plan: {
        ...evidence("polymarket").plan,
        operatorApprovalAddress: TARGET,
        targetAddress: "0x0000000000000000000000000000000000000066",
      },
    }),
  );
  assert.equal(result.actions.length, 1);
  const action = result.actions[0];
  assert.equal(action?.kind, "evm_transaction_batch");
  if (action?.kind !== "evm_transaction_batch") {
    throw new Error("redemption did not use one atomic batch");
  }
  assert.equal(action.calls.length, 2);
  assert.equal(action.calls[0]?.to, CTF);
  assert.equal(
    action.calls[1]?.to,
    "0x0000000000000000000000000000000000000066",
  );
  assert.notEqual(action.calls[0]?.actionId, action.calls[1]?.actionId);
});

await test("external approval is a single owner-bound call, separate from redeem", async () => {
  for (const venue of ["limitless", "polymarket"] as const) {
    const runtime = evidence(venue, {
      operatorApproved: false,
      plan: { ...evidence(venue).plan, operatorApprovalAddress: TARGET },
    });
    const legacy = await prepare(runtime);
    assert.equal(legacy.actions[0]?.kind, "evm_transaction_batch");
    const approval = externalRedemptionApproval({
      readiness: legacy.inspected,
      evidence: runtime,
      controllerWalletRef: USER_ID,
    });
    assert.ok(approval);
    assert.equal(approval.action.to, CTF);
    assert.equal(
      approval.action.senderWalletId,
      runtime.ownerBinding.executionWalletId,
    );
    assert.equal(approval.action.valueRaw, "0");
    assert.equal(approval.controllerWalletRef, USER_ID);
    const approvalAbi = new Interface([
      "function setApprovalForAll(address,bool)",
    ]);
    assert.deepEqual(
      Array.from(
        approvalAbi.decodeFunctionData(
          "setApprovalForAll",
          approval.action.data,
        ),
      ),
      [TARGET, true],
    );
    const ready = await prepare({ ...runtime, operatorApproved: true });
    assert.equal(ready.actions[0]?.kind, "evm_transaction");
    assert.equal(
      externalRedemptionApproval({
        readiness: ready.inspected,
        evidence: { ...runtime, operatorApproved: true },
        controllerWalletRef: USER_ID,
      }),
      undefined,
    );
    for (const disallowed of [
      { ...runtime, walletInternal: true },
      {
        ...runtime,
        externalHandoff: { handoffKind: "provider_handoff", payload: {} },
      },
    ]) {
      assert.equal(
        externalRedemptionApproval({
          readiness: legacy.inspected,
          evidence: disallowed,
          controllerWalletRef: USER_ID,
        }),
        undefined,
      );
    }
    assert.equal(
      externalRedemptionApproval({
        readiness: {
          ...legacy.inspected,
          reasonCodes: ["preparation_evidence_stale"],
        },
        evidence: runtime,
        controllerWalletRef: USER_ID,
      }),
      undefined,
    );
  }
});

await test("unsupported topology and RPC uncertainty are fail-closed", async () => {
  const facts = buildRedemptionPositionFacts(
    evidence("polymarket", {
      topology: "safe_unsupported",
      plan: {
        ...evidence("polymarket").plan,
        redeemable: false,
        reason: "preflight_unavailable",
        reasonMessage: "RPC unavailable",
        targetAddress: null,
        data: null,
        conditionResolved: null,
      },
    }),
  );
  const byId = new Map(facts.checks.map((check) => [check.checkId, check]));
  assert.equal(byId.get("topology_supported")?.status, "unavailable");
  assert.equal(
    byId.get("topology_supported")?.reasonCode,
    "unsupported_safe_threshold",
  );
  assert.equal(byId.get("rpc_fresh")?.status, "unavailable");
  assert.equal(byId.get("canonical_redemption_plan")?.actions.length, 0);
});

await test("idempotent replay returns the stored action and wallet binding", async () => {
  const storedActionId = "action_stored_replay_12345678";
  const operation: StoredPositionAction = {
    id: "30000000-0000-4000-8000-000000000003",
    userId: USER_ID,
    marketId: null,
    venueId: "limitless",
    action: "redeem",
    positionRef: POSITION_ID,
    ownerBindingId: binding("limitless").bindingId,
    ownerAddress: OWNER,
    executionWalletId: binding("limitless").executionWalletId,
    executionAddress: OWNER,
    executionMode: "web_client",
    inspectionRevision: "inspection_stored_replay_12345678",
    actionDigest: "a".repeat(64),
    idempotencyKey: "idempotency_stored_replay_12345678",
    status: "awaiting_user",
    planSnapshot: {},
    evidenceSnapshot: {},
    normalizedActions: [
      {
        kind: "evm_transaction",
        actionId: storedActionId,
        networkId: "evm:8453",
        senderWalletId: binding("limitless").executionWalletId,
        to: TARGET,
        data: "0x1234",
        valueRaw: "0",
        gasLimitRaw: null,
      },
    ],
    postconditions: [],
    submissionFingerprint: null,
    broadcastMayHaveOccurred: false,
    receiptStatus: "unobserved",
    receiptObservedAt: null,
    postconditionStatus: "pending",
    lastErrorCode: null,
    submittedAt: null,
    completedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
  };
  const replay = preparedPositionActionFromStoredOperation(operation);
  assert.equal(replay.replayed, true);
  assert.equal(replay.controllerWalletRef, operation.executionWalletId);
  assert.equal(replay.actions[0]?.actionId, storedActionId);
});

console.log("[position-action-runtime-facts-tests] complete");
