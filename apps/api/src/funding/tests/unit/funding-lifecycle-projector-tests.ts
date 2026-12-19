#!/usr/bin/env tsx

import assert from "node:assert/strict";
import {
  actionIsClientRelayApproval,
  actionIsSafeInternalHandoff,
} from "../../lifecycle/funding-lifecycle-facts-repository.js";

import {
  deriveFundingLifecycle,
  deriveFundingLifecycleBeforeActionBroadcast,
  type FundingLifecycleActionAttempt,
  type FundingLifecycleActionFact,
  type FundingLifecycleFacts,
  type FundingLifecycleTransferEvidence,
} from "../../lifecycle/funding-lifecycle-projector.js";

const now = new Date("2026-09-03T10:00:00.000Z");
for (const kind of [
  "owned_safe_controller_transfer",
  "owned_deposit_controller_transfer",
  "owned_wallet_controller_transfer",
]) {
  const row = {
    step_kind: "transaction" as const,
    executor_id: "wallet_profile_evm_v1",
    action_validation_result: {
      validatorId: "polymarket_funding_router_v1",
      kind,
    },
  };
  assert.equal(actionIsSafeInternalHandoff(row), true);
  assert.equal(
    actionIsSafeInternalHandoff({ ...row, executor_id: "untrusted_executor" }),
    false,
  );
  assert.equal(
    actionIsSafeInternalHandoff({
      ...row,
      action_validation_result: {
        ...row.action_validation_result,
        validatorId: "untrusted_validator",
      },
    }),
    false,
  );
}
const destination = {
  networkId: "evm:8453",
  assetId: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  decimals: 6,
  raw: "1000000",
} as const;

function attempt(
  overrides: Partial<FundingLifecycleActionAttempt> = {},
): FundingLifecycleActionAttempt {
  return {
    attemptNumber: 1,
    outcome: "started",
    broadcastMayHaveOccurred: false,
    referenceKind: null,
    retryableAfterFailure: false,
    startedAt: now,
    updatedAt: now,
    receipt: null,
    ...overrides,
  };
}

function action(
  actionId: string,
  overrides: Partial<FundingLifecycleActionFact> = {},
): FundingLifecycleActionFact {
  return {
    actionId,
    ordinal: 0,
    executorId: "test-executor",
    routeLegId: null,
    dependsOnActionId: null,
    activation: "immediate",
    expiresAt: new Date(now.getTime() + 60_000),
    independentLane: true,
    mayMoveMoney: true,
    safeInternalHandoff: false,
    requiresSourceDebitEvidence: false,
    requiresVenueReadiness: false,
    attempts: [],
    ...overrides,
  };
}

function routeLeg(
  routeLegId: string,
  overrides: Partial<FundingLifecycleFacts["plan"]["routeLegs"][number]> = {},
): FundingLifecycleFacts["plan"]["routeLegs"][number] {
  return {
    routeLegId,
    requestedSource: destination,
    minimumDestination: destination,
    ...overrides,
  };
}

function transfer(
  kind: FundingLifecycleTransferEvidence["kind"],
  overrides: Partial<FundingLifecycleTransferEvidence> = {},
): FundingLifecycleTransferEvidence {
  return {
    kind,
    routeLegId: null,
    money: destination,
    finality: "finalized",
    canonical: true,
    observedAt: now,
    reorgedAt: null,
    replacementForTransferId: null,
    ...overrides,
    transferId:
      overrides.transferId ?? `${kind}:${overrides.routeLegId ?? "default"}`,
  };
}

function facts(
  overrides: Partial<FundingLifecycleFacts> = {},
): FundingLifecycleFacts {
  return {
    plan: {
      initialState: {
        status: "awaiting_user",
        progressStage: "source_action",
      },
      requestedDestination: destination,
      routeLegs: [],
      completionEvidence: "destination_credit",
    },
    actions: [action("first")],
    transfers: [],
    reservations: [{ mode: "subtract_available", state: "active" }],
    consumer: {
      required: true,
      completed: false,
      unresolved: false,
    },
    receive: null,
    now,
    ...overrides,
  };
}

{
  // Two Relay legs delivered cash. In the last leg the wallet approved the
  // deposit, but the quote expired before the deposit was ever started.
  const pinnedApproval = {
    kind: "evm_transaction",
    valueRaw: "0",
    data: `0x095ea7b3${"0".repeat(128)}`,
  };
  const approvalRow = {
    step_kind: "transaction" as const,
    action_kind: "evm_transaction",
    executor_id: "wallet_profile_evm_v1",
    action_validation_result: {
      validatorId: "relay_evm_action_v1",
      relayStepKind: "approve",
      action: pinnedApproval,
    },
  };
  const clientRelayApproval = actionIsClientRelayApproval(approvalRow);
  assert.equal(clientRelayApproval, true);
  for (const row of [
    { ...approvalRow, action_kind: "evm_transaction_batch" },
    { ...approvalRow, executor_id: "delegated_executor" },
    ...[
      { validatorId: "relay_evm_atomic_batch_v1" },
      { relayStepKind: "deposit" },
      { action: { ...pinnedApproval, valueRaw: "1" } },
      { action: { ...pinnedApproval, data: "0xe8017952" } },
    ].map((overrides) => ({
      ...approvalRow,
      action_validation_result: {
        ...approvalRow.action_validation_result,
        ...overrides,
      },
    })),
  ]) {
    assert.equal(actionIsClientRelayApproval(row), false);
  }
  const finalized = attempt({
    outcome: "submitted",
    broadcastMayHaveOccurred: true,
    referenceKind: "transaction",
    receipt: {
      status: "finalized",
      canonical: true,
      actionMatched: true,
      failureFinalized: false,
    },
  });
  const paidLegs = ["first-paid", "second-paid"];
  const approval = action("relay-approval", {
    ordinal: 2,
    routeLegId: "expired",
    executorId: "wallet_profile_evm_v1",
    clientRelayApproval,
    expiresAt: new Date(now.getTime() - 1),
    attempts: [finalized],
  });
  const deposit = action("relay-deposit", {
    ordinal: 3,
    routeLegId: "expired",
    executorId: approval.executorId,
    dependsOnActionId: approval.actionId,
    expiresAt: approval.expiresAt,
  });
  const partial = facts({
    plan: {
      ...facts().plan,
      requestedDestination: { ...destination, raw: "3000000" },
      routeLegs: [...paidLegs, "expired"].map((leg) => routeLeg(leg)),
    },
    actions: [
      ...paidLegs.map((leg, ordinal) =>
        action(leg, { ordinal, routeLegId: leg, attempts: [finalized] }),
      ),
      approval,
      deposit,
    ],
    transfers: paidLegs.map((leg) =>
      transfer("destination_credit", { routeLegId: leg }),
    ),
  });
  const projection = deriveFundingLifecycle(partial);
  assert.equal(projection.status, "failed");
  assert.equal(projection.progressStage, "terminal");
  assert.equal(projection.errorCode, "funding_partial_settled");
  assert.deepEqual(projection.partialSettledDestination, {
    ...destination,
    raw: "2000000",
  });
  assert.equal(projection.safety.requiresWorker, false);
  assert.equal(projection.safety.consumerMayRemainLinked, false);
  assert.equal(projection.safety.retryAllowed, false);

  const paidActions = partial.actions.slice(0, 2);
  for (const actions of [
    [{ ...approval, clientRelayApproval: undefined }, deposit],
    [{ ...approval, attempts: [{ ...finalized, receipt: null }] }, deposit],
    [
      {
        ...approval,
        attempts: [finalized, attempt({ attemptNumber: 2 })],
      },
      deposit,
    ],
    [approval, { ...deposit, expiresAt: new Date(now.getTime() + 1) }],
    [approval, { ...deposit, dependsOnActionId: null }],
    [approval, { ...deposit, attempts: [attempt()] }],
    [
      approval,
      {
        ...deposit,
        attempts: [
          attempt({ outcome: "ambiguous", broadcastMayHaveOccurred: true }),
        ],
      },
    ],
  ]) {
    const unsafe = deriveFundingLifecycle({
      ...partial,
      actions: [...paidActions, ...actions],
    });
    assert.equal(unsafe.safety.terminal, false);
    assert.equal(unsafe.partialSettledDestination, undefined);
  }
  for (const unsafeFacts of [
    { ...partial, consumer: { ...partial.consumer, unresolved: true } },
    {
      ...partial,
      transfers: [
        ...partial.transfers,
        transfer("source_debit", { routeLegId: "expired" }),
      ],
    },
  ]) {
    assert.equal(deriveFundingLifecycle(unsafeFacts).safety.terminal, false);
  }
}

{
  const expired = facts({
    now: new Date(now.getTime() + 120_000),
    actions: [
      action("expired-signed-send", {
        attempts: [
          attempt({
            outcome: "ambiguous",
            broadcastMayHaveOccurred: true,
            referenceKind: "signature",
            receipt: {
              status: "failed",
              canonical: true,
              actionMatched: true,
              failureFinalized: true,
            },
          }),
        ],
      }),
    ],
  });
  const closed = deriveFundingLifecycle(expired);
  assert.equal(closed.status, "failed");
  assert.equal(closed.safety.reservationsMayRelease, true);
  assert.equal(closed.safety.requiresWorker, false);
  const receiving = deriveFundingLifecycle({
    ...expired,
    receive: {
      open: true,
      expiresAt: new Date(expired.now.getTime() + 60_000),
    },
  });
  assert.equal(receiving.status, "awaiting_external_funds");
  assert.equal(receiving.safety.terminal, false);
  assert.equal(receiving.safety.reservationsMayRelease, false);
  assert.equal(
    deriveFundingLifecycle({ ...expired, now }).safety.terminal,
    false,
  );
  const expiredAction = expired.actions[0];
  assert.ok(expiredAction);
  const pendingRetry = deriveFundingLifecycle({
    ...expired,
    actions: [
      {
        ...expiredAction,
        attempts: [...expiredAction.attempts, attempt({ attemptNumber: 2 })],
      },
    ],
  });
  assert.equal(pendingRetry.safety.terminal, false);
  for (const unsafe of [
    { ...expired, transfers: [transfer("source_debit")] },
    { ...expired, consumer: { ...expired.consumer, unresolved: true } },
    {
      ...expired,
      actions: [
        action("unknown", {
          attempts: [
            attempt({
              outcome: "ambiguous",
              broadcastMayHaveOccurred: true,
              referenceKind: "signature",
            }),
          ],
        }),
      ],
    },
  ])
    assert.equal(deriveFundingLifecycle(unsafe).safety.terminal, false);
}

{
  const pending = action("exposed-direct-pusd-transfer", {
    executorId: "wallet_profile_evm_v1",
    directPusdChainRecovery: true,
    attempts: [attempt()],
  });
  const waiting = deriveFundingLifecycle(facts({ actions: [pending] }));
  assert.equal(waiting.safety.cancelAllowed, false);
  assert.equal(waiting.safety.reservationsMayRelease, false);
  const rejected = deriveFundingLifecycle(
    facts({
      actions: [{ ...pending, attempts: [attempt({ outcome: "cancelled" })] }],
    }),
  );
  assert.equal(rejected.status, "cancelled");
  assert.equal(rejected.safety.reservationsMayRelease, true);
}

{
  const pending = action("solana-sign-only", {
    executorId: "wallet_profile_svm_v1",
    attempts: [attempt()],
  });
  const active = deriveFundingLifecycle(facts({ actions: [pending] }));
  assert.equal(active.recoveryMode, "automatic_evidence");
  assert.equal(active.safety.cancelAllowed, false);
  const timedOut = deriveFundingLifecycle(
    facts({
      actions: [pending],
      now: new Date(now.getTime() + 15 * 60_000),
    }),
  );
  assert.equal(timedOut.recoveryMode, "manual_review");
  assert.equal(timedOut.errorCode, "funding_client_report_timeout");
  assert.equal(timedOut.safety.reservationsMayRelease, false);
  assert.equal(timedOut.safety.cancelAllowed, false);
  assert.equal(timedOut.safety.retryAllowed, false);
  const alreadyRecovering = deriveFundingLifecycle(
    facts({
      actions: [pending],
      now: new Date(now.getTime() + 15 * 60_000),
      automaticRecovery: {
        code: "reconciliation_evidence_timeout",
        requestedAt: now,
      },
    }),
  );
  assert.equal(alreadyRecovering.recoveryMode, "manual_review");
  const evm = deriveFundingLifecycle(
    facts({
      actions: [{ ...pending, executorId: "wallet_profile_evm_v1" }],
      now: new Date(now.getTime() + 15 * 60_000),
    }),
  );
  assert.equal(evm.recoveryMode, "automatic_evidence");
  const lateReport = deriveFundingLifecycle(
    facts({
      actions: [{ ...pending, attempts: [attempt({ outcome: "failed" })] }],
      now: new Date(now.getTime() + 16 * 60_000),
    }),
  );
  assert.equal(lateReport.status, "failed");
  assert.equal(lateReport.safety.reservationsMayRelease, true);
  const referenced = deriveFundingLifecycle(
    facts({
      actions: [
        {
          ...pending,
          attempts: [
            attempt({
              outcome: "ambiguous",
              referenceKind: "signature",
              broadcastMayHaveOccurred: true,
            }),
          ],
        },
      ],
      now: new Date(now.getTime() + 16 * 60_000),
    }),
  );
  assert.notEqual(referenced.errorCode, "funding_client_report_timeout");
  assert.equal(referenced.safety.reservationsMayRelease, false);
}

{
  const projection = deriveFundingLifecycle(
    facts({
      actions: [
        action("wallet-send", {
          attempts: [
            attempt({
              outcome: "ambiguous",
              broadcastMayHaveOccurred: true,
              clientExecutionFailed: true,
            }),
          ],
        }),
      ],
    }),
  );
  assert.equal(projection.errorCode, "funding_wallet_submission_unknown");
  assert.equal(projection.safety.terminal, false);
  assert.equal(projection.safety.retryAllowed, false);
  assert.equal(projection.safety.reservationsMayRelease, false);
}

{
  const projection = deriveFundingLifecycle(
    facts({
      manualRecovery: {
        code: "terminal_relay_receipt_verification_unavailable",
        requestedAt: now,
      },
      actions: [
        action("source-debit-observer-stopped", {
          requiresSourceDebitEvidence: true,
          attempts: [attempt({ outcome: "succeeded" })],
        }),
        action("must-not-resume", { ordinal: 1 }),
      ],
    }),
  );
  assert.equal(projection.status, "recovery_required");
  assert.equal(projection.recoveryMode, "manual_review");
  assert.equal(
    projection.errorCode,
    "terminal_relay_receipt_verification_unavailable",
  );
  assert.equal(
    projection.actions.some((entry) => entry.actionable),
    false,
  );
}

{
  const shortReturn = deriveFundingLifecycle(
    facts({
      actions: [],
      transfers: [transfer("refund_credit", { partialRefund: true })],
    }),
  );
  assert.equal(shortReturn.status, "recovery_required");
  assert.equal(shortReturn.recoveryMode, "manual_review");
  assert.equal(shortReturn.safety.reservationsMayRelease, false);
}

{
  const partialRefund = facts({
    actions: [],
    plan: {
      ...facts().plan,
      routeLegs: [routeLeg("refunded-leg"), routeLeg("pending-leg")],
    },
    transfers: [transfer("refund_credit", { routeLegId: "refunded-leg" })],
    manualRecovery: { code: "observer_failed", requestedAt: now },
  });
  const projection = deriveFundingLifecycle(partialRefund);
  assert.equal(projection.status, "recovery_required");
  assert.equal(projection.recoveryMode, "manual_review");
  assert.equal(projection.safety.requiresManualRecovery, true);
  assert.equal(projection.safety.reservationsMayRelease, false);
}

{
  const stopped = facts({
    actions: [
      action("failed-before-broadcast", {
        authorization: "blocked",
        expiresAt: null,
        attempts: [attempt({ outcome: "failed" })],
      }),
    ],
  });
  const projected = deriveFundingLifecycle(stopped);
  assert.equal(projected.actions[0]?.state, "failed");
  assert.equal(projected.status, "failed");
  assert.equal(projected.safety.terminal, true);
  assert.equal(projected.safety.reservationsMayRelease, true);
  for (const attempts of [
    [attempt({ outcome: "failed", broadcastMayHaveOccurred: true })],
    [attempt({ outcome: "failed", retryableAfterFailure: true })],
    [
      attempt({ outcome: "failed" }),
      attempt({
        attemptNumber: 2,
        outcome: "submitted",
        broadcastMayHaveOccurred: true,
      }),
    ],
  ]) {
    assert.equal(
      deriveFundingLifecycle({
        ...stopped,
        actions: [
          action("blocked", {
            authorization: "blocked",
            expiresAt: null,
            attempts,
          }),
        ],
      }).safety.terminal,
      false,
    );
  }
}

{
  const prepared = { ...destination, raw: "2966935" };
  const bridged = { ...destination, raw: "2282867" };
  const settled = facts({
    plan: {
      ...facts().plan,
      requestedDestination: { ...destination, raw: "5249802" },
      venuePreparationMinimumDestination: prepared,
      completionEvidence: "destination_credit_and_venue_readiness",
      routeLegs: [routeLeg("relay", { minimumDestination: bridged })],
    },
    actions: [],
    transfers: [
      transfer("venue_readiness", { money: prepared }),
      transfer("destination_credit", { routeLegId: "relay", money: bridged }),
    ],
    consumer: { required: true, completed: true, unresolved: false },
  });
  assert.equal(deriveFundingLifecycle(settled).status, "completed");
  const [preparationCredit, relayCredit] = settled.transfers;
  assert.ok(preparationCredit && relayCredit);
  assert.equal(
    deriveFundingLifecycle({
      ...settled,
      consumer: { required: true, completed: false, unresolved: false },
    }).status,
    "ready",
  );
  for (const transfers of [
    settled.transfers.slice(1),
    [transfer("venue_readiness", { money: { ...prepared, raw: "99999999" } })],
    [
      transfer("venue_readiness", { money: { ...prepared, raw: "2966934" } }),
      relayCredit,
    ],
    [
      transfer("venue_readiness", { money: prepared, routeLegId: "relay" }),
      relayCredit,
    ],
    [
      preparationCredit,
      transfer("destination_credit", {
        routeLegId: "relay",
        money: { ...bridged, raw: "2282866" },
      }),
    ],
    [
      transfer("venue_readiness", {
        money: { ...prepared, networkId: "evm:137" },
      }),
      relayCredit,
    ],
    [
      transfer("venue_readiness", {
        money: prepared,
        canonical: false,
        finality: "reorged",
      }),
      relayCredit,
    ],
  ]) {
    assert.equal(
      deriveFundingLifecycle({ ...settled, transfers }).safety.terminal,
      false,
    );
  }
  const duplicated = {
    ...settled,
    transfers: [
      ...settled.transfers,
      transfer("venue_readiness", {
        transferId: "readiness-second-snapshot",
        money: prepared,
      }),
    ],
  };
  assert.equal(deriveFundingLifecycle(duplicated).status, "completed");
  assert.equal(
    deriveFundingLifecycle({
      ...duplicated,
      plan: {
        ...settled.plan,
        requestedDestination: { ...destination, raw: "6000000" },
      },
    }).safety.terminal,
    false,
  );
  assert.equal(
    deriveFundingLifecycle({
      ...settled,
      plan: { ...settled.plan, venuePreparationMinimumDestination: null },
    }).safety.terminal,
    false,
  );
}

{
  const completedAction = action("sent", {
    routeLegId: "sent",
    requiresSourceDebitEvidence: true,
    attempts: [
      attempt({
        outcome: "submitted",
        broadcastMayHaveOccurred: true,
        referenceKind: "transaction",
        receipt: {
          status: "finalized",
          canonical: true,
          actionMatched: true,
          failureFinalized: false,
        },
      }),
    ],
  });
  const omittedAction = action("omitted", {
    ordinal: 1,
    routeLegId: "omitted",
    expiresAt: new Date(now.getTime() - 1),
  });
  const preparedPartial = facts({
    plan: {
      ...facts().plan,
      requestedDestination: { ...destination, raw: "2000000" },
      venuePreparationMinimumDestination: destination,
      completionEvidence: "destination_credit_and_venue_readiness",
      routeLegs: [routeLeg("omitted")],
    },
    actions: [
      {
        ...completedAction,
        actionId: "handoff",
        routeLegId: null,
        safeInternalHandoff: true,
        requiresSourceDebitEvidence: false,
      },
      {
        ...completedAction,
        actionId: "prepare",
        ordinal: 1,
        routeLegId: null,
        requiresVenueReadiness: true,
        requiresSourceDebitEvidence: false,
        dependsOnActionId: "handoff",
      },
      { ...omittedAction, ordinal: 2 },
    ],
    transfers: [transfer("venue_readiness")],
  });
  assert.equal(
    deriveFundingLifecycle(preparedPartial).status,
    "failed",
    "settled Safe preparation plus untouched expired Relay must stop, not wait forever",
  );
  for (const unsafe of [
    { ...preparedPartial, transfers: [] },
    {
      ...preparedPartial,
      transfers: [
        transfer("venue_readiness"),
        transfer("venue_readiness", {
          transferId: "wrong-network-readiness",
          money: { ...destination, networkId: "evm:137" },
        }),
      ],
    },
    {
      ...preparedPartial,
      transfers: [transfer("venue_readiness", { canonical: false })],
    },
    {
      ...preparedPartial,
      consumer: { ...preparedPartial.consumer, unresolved: true },
    },
    {
      ...preparedPartial,
      actions: preparedPartial.actions.map((row) =>
        row.actionId === "omitted"
          ? {
              ...row,
              attempts: [
                attempt({
                  outcome: "ambiguous",
                  broadcastMayHaveOccurred: true,
                }),
              ],
            }
          : row,
      ),
    },
    {
      ...preparedPartial,
      actions: preparedPartial.actions.map((row) =>
        row.actionId === "omitted"
          ? { ...row, expiresAt: new Date(now.getTime() + 1000) }
          : row,
      ),
    },
    {
      ...preparedPartial,
      actions: preparedPartial.actions.map((row) =>
        row.actionId === "prepare" ? { ...row, attempts: [] } : row,
      ),
    },
  ])
    assert.equal(
      deriveFundingLifecycle(unsafe).safety.terminal,
      false,
      "partial cleanup must not hide unfinished, ambiguous, unproven or still executable money movement",
    );
  const partial = facts({
    plan: {
      ...facts().plan,
      requestedDestination: { ...destination, raw: "2000000" },
      routeLegs: [routeLeg("sent"), routeLeg("omitted")],
    },
    actions: [completedAction, omittedAction],
    transfers: [
      transfer("source_debit", { routeLegId: "sent" }),
      transfer("destination_credit", { routeLegId: "sent" }),
    ],
  });
  const result = deriveFundingLifecycle(partial);
  const untouchedHandoff = action("untouched-handoff", {
    safeInternalHandoff: true,
    expiresAt: new Date(now.getTime() - 1),
    ordinal: 1,
  });
  const partialWithHandoff = {
    ...partial,
    actions: [
      completedAction,
      untouchedHandoff,
      {
        ...omittedAction,
        ordinal: 2,
        dependsOnActionId: untouchedHandoff.actionId,
      },
    ],
  };
  assert.equal(
    deriveFundingLifecycle(partialWithHandoff).status,
    "failed",
    "settled lane + expired never-started handoff lane must terminate without another transfer",
  );
  for (const unsafeHandoff of [
    { ...untouchedHandoff, expiresAt: new Date(now.getTime() + 1) },
    { ...untouchedHandoff, attempts: [attempt()] },
    {
      ...untouchedHandoff,
      attempts: [
        attempt({ outcome: "ambiguous", broadcastMayHaveOccurred: true }),
      ],
    },
  ])
    assert.equal(
      deriveFundingLifecycle({
        ...partialWithHandoff,
        actions: [
          completedAction,
          unsafeHandoff,
          {
            ...omittedAction,
            ordinal: 2,
            dependsOnActionId: untouchedHandoff.actionId,
          },
        ],
      }).safety.terminal,
      false,
    );
  const expiredPreparation = facts({
    plan: {
      ...partial.plan,
      completionEvidence: "destination_credit_and_venue_readiness",
      venuePreparationMinimumDestination: destination,
      routeLegs: [routeLeg("sent")],
    },
    actions: [
      { ...completedAction, requiresSourceDebitEvidence: false },
      { ...omittedAction, routeLegId: null, requiresVenueReadiness: true },
    ],
    transfers: [transfer("destination_credit", { routeLegId: "sent" })],
  });
  const expiredProjection = deriveFundingLifecycle(expiredPreparation);
  assert.equal(expiredProjection.status, "failed");
  assert.equal(expiredProjection.safety.terminal, true);
  assert.equal(
    expiredProjection.actions.some((row) => row.actionable),
    false,
  );
  for (const unsafe of [
    {
      ...expiredPreparation,
      actions: expiredPreparation.actions.map((row) =>
        row.routeLegId === null
          ? { ...row, expiresAt: new Date(now.getTime() + 1) }
          : row,
      ),
    },
    {
      ...expiredPreparation,
      actions: expiredPreparation.actions.map((row) =>
        row.routeLegId === null
          ? {
              ...row,
              attempts: [
                attempt({
                  outcome: "ambiguous",
                  broadcastMayHaveOccurred: true,
                }),
              ],
            }
          : row,
      ),
    },
    {
      ...expiredPreparation,
      actions: expiredPreparation.actions.map((row) =>
        row.routeLegId !== null
          ? { ...row, requiresSourceDebitEvidence: true }
          : row,
      ),
    },
    {
      ...expiredPreparation,
      transfers: [
        transfer("destination_credit", {
          routeLegId: "sent",
          money: { ...destination, raw: "1" },
        }),
      ],
    },
    {
      ...expiredPreparation,
      transfers: [
        transfer("destination_credit", {
          routeLegId: "sent",
          canonical: false,
        }),
      ],
    },
    {
      ...expiredPreparation,
      consumer: { ...expiredPreparation.consumer, unresolved: true },
    },
  ])
    assert.equal(deriveFundingLifecycle(unsafe).safety.terminal, false);
  const failedBeforeBroadcast = {
    ...omittedAction,
    attempts: [
      attempt({
        outcome: "failed",
        broadcastMayHaveOccurred: false,
        referenceKind: null,
        receipt: null,
      }),
    ],
  };
  assert.equal(
    deriveFundingLifecycle({
      ...partial,
      actions: [completedAction, failedBeforeBroadcast],
    }).status,
    "failed",
    "expired pre-broadcast failure must not strand a fully settled partial Buy",
  );
  const serverClosedSolana = {
    ...omittedAction,
    executorId: "wallet_profile_svm_v1",
    attempts: [
      attempt({
        outcome: "cancelled",
        unbroadcastSolanaPreparationClosed: true,
      }),
    ],
  };
  const safelyClosed = {
    ...partial,
    actions: [completedAction, serverClosedSolana],
  };
  const stopped = deriveFundingLifecycle(safelyClosed);
  assert.equal(stopped.status, "failed");
  assert.equal(stopped.progressStage, "terminal");
  assert.equal(stopped.errorCode, "funding_partial_settled");
  assert.deepEqual(stopped.partialSettledDestination, destination);
  assert.equal(
    stopped.safety.terminal,
    true,
    "received cash is retained, not a resumed Buy",
  );
  for (const unsafe of [
    { ...safelyClosed, consumer: { ...partial.consumer, unresolved: true } },
    { ...safelyClosed, transfers: [] },
    {
      ...safelyClosed,
      actions: [
        completedAction,
        { ...serverClosedSolana, expiresAt: new Date(now.getTime() + 1) },
      ],
    },
    {
      ...safelyClosed,
      actions: [
        completedAction,
        { ...serverClosedSolana, executorId: "test-executor" },
      ],
    },
    ...[
      attempt({ outcome: "cancelled" }),
      attempt({
        outcome: "cancelled",
        unbroadcastSolanaPreparationClosed: true,
        broadcastMayHaveOccurred: true,
      }),
      attempt({
        outcome: "cancelled",
        unbroadcastSolanaPreparationClosed: true,
        referenceKind: "signature",
      }),
      attempt({
        outcome: "cancelled",
        unbroadcastSolanaPreparationClosed: true,
        receipt: {
          status: "pending",
          canonical: false,
          actionMatched: null,
          failureFinalized: false,
        },
      }),
    ].map((unsafeAttempt) => ({
      ...safelyClosed,
      actions: [
        completedAction,
        { ...serverClosedSolana, attempts: [unsafeAttempt] },
      ],
    })),
    {
      ...safelyClosed,
      actions: [
        completedAction,
        {
          ...serverClosedSolana,
          attempts: [
            attempt({
              outcome: "ambiguous",
              broadcastMayHaveOccurred: true,
              referenceKind: "signature",
            }),
            ...serverClosedSolana.attempts.map((row) => ({
              ...row,
              attemptNumber: 2,
            })),
          ],
        },
      ],
    },
  ])
    assert.equal(
      deriveFundingLifecycle(unsafe).safety.terminal,
      false,
      "uncertain money movement must remain recoverable",
    );
  assert.equal(
    deriveFundingLifecycle({
      ...partial,
      actions: [
        completedAction,
        {
          ...omittedAction,
          attempts: [
            attempt({
              outcome: "ambiguous",
              broadcastMayHaveOccurred: true,
              referenceKind: "signature",
              receipt: {
                status: "failed",
                canonical: true,
                actionMatched: true,
                failureFinalized: true,
              },
            }),
          ],
        },
      ],
    }).status,
    "failed",
    "verified expired Solana non-execution permits partial funding to stop, not Buy",
  );
  for (const unsafeAttempt of [
    attempt({
      outcome: "ambiguous",
      broadcastMayHaveOccurred: true,
      referenceKind: "signature",
      retryableAfterReorg: true,
      receipt: {
        status: "reorged",
        canonical: false,
        actionMatched: true,
        failureFinalized: false,
      },
    }),
    attempt({ outcome: "failed", broadcastMayHaveOccurred: true }),
    attempt({ outcome: "ambiguous", broadcastMayHaveOccurred: false }),
    attempt({
      outcome: "failed",
      broadcastMayHaveOccurred: false,
      referenceKind: "signature",
    }),
  ]) {
    assert.notEqual(
      deriveFundingLifecycle({
        ...partial,
        actions: [
          completedAction,
          { ...failedBeforeBroadcast, attempts: [unsafeAttempt] },
        ],
      }).status,
      "failed",
      "possible submission must remain under reconciliation",
    );
  }
  assert.equal(
    result.status,
    "failed",
    "expired untouched remainder must not strand a fully settled first leg",
  );
  assert.equal(result.safety.terminal, true);
  assert.equal(result.safety.consumerMayRemainLinked, false);
  assert.ok(result.actions.every((entry) => !entry.actionable));
  const handoff = action("internal-handoff", {
    ordinal: 1,
    safeInternalHandoff: true,
    attempts: completedAction.attempts,
  });
  const withHandoff = {
    ...partial,
    actions: [
      completedAction,
      { ...omittedAction, ordinal: 2, dependsOnActionId: handoff.actionId },
      handoff,
    ],
  };
  assert.equal(deriveFundingLifecycle(withHandoff).status, "failed");
  assert.equal(
    deriveFundingLifecycle(withHandoff).safety.requiresWorker,
    false,
  );
  for (const unsafeHandoff of [
    { ...handoff, safeInternalHandoff: false },
    { ...handoff, attempts: [attempt({ outcome: "succeeded" })] },
    {
      ...handoff,
      attempts: [
        attempt({ outcome: "ambiguous", broadcastMayHaveOccurred: true }),
      ],
    },
    {
      ...handoff,
      attempts: [
        attempt({
          outcome: "submitted",
          broadcastMayHaveOccurred: true,
          receipt: {
            status: "reorged" as const,
            canonical: false,
            actionMatched: true,
            failureFinalized: false,
          },
        }),
      ],
    },
  ]) {
    assert.equal(
      deriveFundingLifecycle({
        ...withHandoff,
        actions: [
          completedAction,
          { ...omittedAction, ordinal: 2, dependsOnActionId: handoff.actionId },
          unsafeHandoff,
        ],
      }).safety.terminal,
      false,
    );
  }
  assert.equal(
    deriveFundingLifecycle({
      ...withHandoff,
      transfers: partial.transfers.filter(
        (entry) => entry.kind !== "source_debit",
      ),
    }).safety.terminal,
    false,
  );
  assert.equal(
    deriveFundingLifecycle({
      ...withHandoff,
      actions: [completedAction, { ...omittedAction, ordinal: 2 }, handoff],
    }).safety.terminal,
    false,
    "an unrelated unbound action must not be ignored",
  );
  const debit = partial.transfers[0];
  const credit = partial.transfers[1];
  assert.ok(debit && credit);
  for (const unsafe of [
    {
      ...partial,
      actions: [
        completedAction,
        { ...omittedAction, expiresAt: new Date(now.getTime() + 1000) },
      ],
    },
    {
      ...partial,
      actions: [
        completedAction,
        {
          ...omittedAction,
          attempts: [
            attempt({
              outcome: "ambiguous",
              broadcastMayHaveOccurred: true,
              referenceKind: "signature",
            }),
          ],
        },
      ],
    },
    {
      ...partial,
      transfers: [
        debit,
        { ...credit, money: { ...destination, raw: "999999" } },
      ],
    },
    {
      ...partial,
      transfers: [
        debit,
        {
          ...credit,
          finality: "reorged" as const,
          canonical: false,
        },
      ],
    },
    { ...partial, transfers: [credit] },
    { ...partial, consumer: { ...partial.consumer, unresolved: true } },
  ]) {
    assert.equal(
      deriveFundingLifecycle(unsafe).safety.terminal,
      false,
      "unknown movement, unfinished authorization, underfill, reorg or consumer must keep evidence work alive",
    );
  }
}

{
  const startedFacts = facts({
    actions: [action("broadcast", { attempts: [attempt()] })],
  });
  const startedProjection = deriveFundingLifecycle(startedFacts);
  assert.deepEqual(startedProjection.actions, [
    { actionId: "broadcast", state: "recovery_required", actionable: false },
  ]);
  assert.equal(
    startedProjection.safety.consumerMayRemainLinked,
    true,
    "recording an unbroadcast action start must not detach a confirmed Buy before its client report",
  );
  assert.deepEqual(
    deriveFundingLifecycleBeforeActionBroadcast(startedFacts, {
      actionId: "broadcast",
      attemptNumber: 1,
    }).actions,
    [{ actionId: "broadcast", state: "action_required", actionable: true }],
    "the pre-broadcast check sees the same action-admission facts, not its own started attempt",
  );
}

{
  const projection = deriveFundingLifecycle(
    facts({
      actions: [
        action("polygon", { ordinal: 0 }),
        action("base", { ordinal: 1 }),
      ],
    }),
  );
  assert.equal(projection.status, "awaiting_user");
  assert.deepEqual(
    projection.actions.map((candidate) => [
      candidate.actionId,
      candidate.state,
      candidate.actionable,
    ]),
    [
      ["polygon", "action_required", true],
      ["base", "action_required", true],
    ],
  );
}

{
  const projection = deriveFundingLifecycle(
    facts({
      now: new Date(now.getTime() + 61_000),
      actions: [
        action("confirmed-svm-signature-after-action-expiry", {
          expiresAt: new Date(now.getTime() + 60_000),
          attempts: [
            attempt({
              outcome: "submitted",
              broadcastMayHaveOccurred: true,
              referenceKind: "signature",
              receipt: {
                status: "confirmed",
                canonical: true,
                actionMatched: true,
                failureFinalized: false,
              },
            }),
          ],
        }),
      ],
    }),
  );
  assert.equal(projection.status, "recovery_required");
  assert.equal(projection.recoveryMode, "automatic_evidence");
  assert.equal(projection.safety.requiresManualRecovery, false);
  assert.equal(projection.safety.requiresWorker, true);
  assert.equal(
    projection.safety.consumerMayRemainLinked,
    true,
    "a confirmed SVM signature remains an automatic receipt wait after the action deadline",
  );
  assert.deepEqual(projection.actions, [
    {
      actionId: "confirmed-svm-signature-after-action-expiry",
      state: "reconcile_required",
      actionable: false,
    },
  ]);
}

{
  const projection = deriveFundingLifecycle(
    facts({
      actions: [
        action("deposit-wallet-to-controller", {
          safeInternalHandoff: true,
          attempts: [
            attempt({
              outcome: "succeeded",
              broadcastMayHaveOccurred: false,
              referenceKind: "external_handoff",
              receipt: {
                status: "finalized",
                canonical: true,
                actionMatched: true,
                failureFinalized: false,
              },
            }),
          ],
        }),
        action("relay-started", {
          ordinal: 1,
          dependsOnActionId: "deposit-wallet-to-controller",
          attempts: [attempt()],
        }),
      ],
    }),
  );
  assert.equal(projection.status, "recovery_required");
  assert.equal(
    projection.safety.consumerMayRemainLinked,
    true,
    "a confirmed Buy stays linked while its ordinary follow-up route action is still starting",
  );
}

{
  const projection = deriveFundingLifecycle(
    facts({
      actions: [
        action("confirmed-deposit-wallet-handoff", {
          ordinal: 0,
          safeInternalHandoff: true,
          attempts: [
            attempt({
              outcome: "ambiguous",
              broadcastMayHaveOccurred: true,
              referenceKind: "external_handoff",
              receipt: {
                status: "finalized",
                canonical: true,
                actionMatched: true,
                failureFinalized: false,
              },
            }),
          ],
        }),
        action("relay-not-broadcast", {
          ordinal: 1,
          dependsOnActionId: "confirmed-deposit-wallet-handoff",
          attempts: [attempt({ outcome: "failed" })],
        }),
      ],
    }),
  );
  assert.deepEqual(
    {
      status: projection.status,
      progressStage: projection.progressStage,
      terminal: projection.safety.terminal,
      consumerMayRemainLinked: projection.safety.consumerMayRemainLinked,
      reservationsMayRelease: projection.safety.reservationsMayRelease,
    },
    {
      status: "failed",
      progressStage: "terminal",
      terminal: true,
      consumerMayRemainLinked: false,
      reservationsMayRelease: true,
    },
    "a finalized Deposit Wallet-to-controller handoff must not strand cash when the following Relay action never broadcast",
  );
}

{
  const projection = deriveFundingLifecycle(
    facts({
      actions: [
        action("external-handoff", {
          ordinal: 0,
          attempts: [
            attempt({
              outcome: "ambiguous",
              broadcastMayHaveOccurred: true,
              referenceKind: "external_handoff",
              receipt: {
                status: "finalized",
                canonical: true,
                actionMatched: true,
                failureFinalized: false,
              },
            }),
          ],
        }),
        action("downstream-not-broadcast", {
          ordinal: 1,
          dependsOnActionId: "external-handoff",
          attempts: [attempt({ outcome: "failed" })],
        }),
      ],
    }),
  );
  assert.equal(
    projection.status,
    "recovery_required",
    "an external handoff remains protected when a later action fails",
  );
}

{
  const projection = deriveFundingLifecycle(
    facts({
      actions: [
        action("reorg-proven-safe-to-retry", {
          attempts: [
            attempt({
              outcome: "submitted",
              broadcastMayHaveOccurred: true,
              retryableAfterReorg: true,
              receipt: {
                status: "reorged",
                canonical: false,
                actionMatched: true,
                failureFinalized: false,
              },
            }),
          ],
        }),
      ],
    }),
  );
  assert.deepEqual(projection.actions, [
    {
      actionId: "reorg-proven-safe-to-retry",
      state: "action_required",
      actionable: true,
    },
  ]);
  assert.equal(
    projection.safety.requiresWorker,
    false,
    "the durable bounded-reorg decision replaces the stale cache rearm",
  );
}

{
  const projection = deriveFundingLifecycle(
    facts({
      actions: [
        action("approval", {
          ordinal: 0,
          attempts: [
            attempt({
              outcome: "submitted",
              broadcastMayHaveOccurred: true,
              receipt: {
                status: "finalized",
                canonical: true,
                actionMatched: false,
                failureFinalized: false,
              },
            }),
          ],
        }),
        action("fund", { ordinal: 1, dependsOnActionId: "approval" }),
      ],
    }),
  );
  assert.deepEqual(projection.actions, [
    { actionId: "approval", state: "reconcile_required", actionable: false },
    { actionId: "fund", state: "reconcile_required", actionable: false },
  ]);
}

{
  for (const manualRecovery of [
    null,
    { code: "observer_failed", requestedAt: now },
  ]) {
    const projection = deriveFundingLifecycle(
      facts({
        manualRecovery,
        terminalCompletion: {
          code: "relay_allowance_cleanup_completed",
          decidedAt: now,
          actionId: "cleanup",
        },
        actions: [
          action("cleanup", {
            mayMoveMoney: false,
            attempts: [attempt({ outcome: "succeeded" })],
          }),
        ],
      }),
    );
    assert.deepEqual(
      { status: projection.status, progressStage: projection.progressStage },
      { status: "completed", progressStage: "terminal" },
      "a durable non-financial postcondition completes only its succeeded action",
    );
  }
}

{
  const projection = deriveFundingLifecycle(
    facts({
      terminalCompletion: {
        code: "relay_allowance_cleanup_completed",
        decidedAt: now,
        actionId: "cleanup",
      },
      actions: [action("cleanup", { mayMoveMoney: false })],
    }),
  );
  assert.notEqual(
    projection.status,
    "completed",
    "a completion decision cannot fabricate an action that never succeeded",
  );
}

{
  const projection = deriveFundingLifecycle(
    facts({
      plan: {
        initialState: {
          status: "in_progress",
          progressStage: "committed",
        },
        requestedDestination: destination,
        routeLegs: [],
        completionEvidence: "destination_credit",
      },
    }),
  );
  assert.deepEqual(
    { status: projection.status, progressStage: projection.progressStage },
    { status: "in_progress", progressStage: "source_action" },
  );
  assert.equal(projection.safety.retryAllowed, true);
}

{
  const projection = deriveFundingLifecycle(
    facts({
      plan: {
        initialState: {
          status: "in_progress",
          progressStage: "committed",
        },
        requestedDestination: destination,
        routeLegs: [],
        completionEvidence: "destination_credit",
      },
      actions: [action("sealed-telegram-action", { authorization: "blocked" })],
    }),
  );
  assert.deepEqual(projection.actions, [
    {
      actionId: "sealed-telegram-action",
      state: "planned",
      actionable: false,
    },
  ]);
  assert.deepEqual(
    { status: projection.status, progressStage: projection.progressStage },
    { status: "in_progress", progressStage: "source_action" },
    "an expired or revoked Telegram authority must not turn a planned server action into recovery or a new executable action",
  );
}

{
  const projection = deriveFundingLifecycle(
    facts({
      actions: [
        action("approval", {
          ordinal: 0,
          attempts: [attempt({ outcome: "succeeded" })],
        }),
        action("fund", {
          ordinal: 1,
          dependsOnActionId: "approval",
        }),
      ],
    }),
  );
  assert.deepEqual(
    projection.actions.map((candidate) => [
      candidate.actionId,
      candidate.state,
      candidate.actionable,
    ]),
    [
      ["approval", "succeeded", false],
      ["fund", "action_required", true],
    ],
  );
}

{
  const projection = deriveFundingLifecycle(
    facts({
      actions: [
        action("ingress-child", {
          activation: "after_verified_ingress",
        }),
      ],
      receive: { open: true, expiresAt: new Date(now.getTime() + 60_000) },
    }),
  );
  assert.equal(projection.status, "awaiting_external_funds");
  assert.deepEqual(projection.actions, [
    { actionId: "ingress-child", state: "planned", actionable: false },
  ]);
}

{
  const projection = deriveFundingLifecycle(
    facts({
      actions: [
        action("ingress-child", {
          activation: "after_verified_ingress",
        }),
      ],
      transfers: [transfer("source_credit")],
    }),
  );
  assert.equal(projection.status, "in_progress");
  assert.equal(projection.progressStage, "source_observed");
  assert.deepEqual(projection.actions, [
    { actionId: "ingress-child", state: "action_required", actionable: true },
  ]);
}

{
  const projection = deriveFundingLifecycle(
    facts({
      actions: [
        action("broadcast", {
          attempts: [
            attempt({
              outcome: "submitted",
              broadcastMayHaveOccurred: true,
            }),
          ],
        }),
      ],
    }),
  );
  assert.equal(projection.status, "reconcile_required");
  assert.equal(projection.safety.requiresWorker, true);
  assert.equal(projection.safety.requiresManualRecovery, false);
  assert.deepEqual(projection.actions, [
    { actionId: "broadcast", state: "reconcile_required", actionable: false },
  ]);
}

{
  const projection = deriveFundingLifecycle(
    facts({
      actions: [
        action("broadcast", {
          attempts: [
            attempt({
              outcome: "submitted",
              broadcastMayHaveOccurred: true,
            }),
          ],
        }),
        action("separate-base-lane", { ordinal: 1, independentLane: true }),
      ],
    }),
  );
  assert.equal(projection.status, "reconcile_required");
  assert.deepEqual(projection.actions, [
    { actionId: "broadcast", state: "reconcile_required", actionable: false },
    {
      actionId: "separate-base-lane",
      state: "action_required",
      actionable: true,
    },
  ]);
}

{
  const projection = deriveFundingLifecycle(
    facts({
      now: new Date(now.getTime() + 61_000),
      actions: [
        action("broadcast", {
          expiresAt: new Date(now.getTime() + 60_000),
          attempts: [
            attempt({
              outcome: "submitted",
              broadcastMayHaveOccurred: true,
            }),
          ],
        }),
      ],
    }),
  );
  assert.equal(projection.status, "recovery_required");
  assert.equal(projection.safety.requiresManualRecovery, true);
  assert.equal(
    projection.safety.consumerMayRemainLinked,
    false,
    "an expired possible broadcast without a durable replay reference must detach the Buy for manual recovery",
  );
}

{
  const projection = deriveFundingLifecycle(
    facts({
      manualRecovery: {
        code: "relay_cleanup_foreign_allowance_drift",
        requestedAt: now,
      },
      actions: [
        action("cleanup", {
          attempts: [
            attempt({ outcome: "submitted", broadcastMayHaveOccurred: true }),
          ],
        }),
      ],
    }),
  );
  assert.equal(
    projection.status,
    "recovery_required",
    "an explicit manual escalation outranks generic automatic reconciliation",
  );
  assert.equal(projection.safety.requiresManualRecovery, true);
  assert.equal(
    projection.safety.consumerMayRemainLinked,
    false,
    "an explicit manual recovery decision must detach a Buy rather than retain submission consent",
  );
}

{
  const projection = deriveFundingLifecycle(
    facts({
      actions: [action("unfinished", { attempts: [attempt()] })],
    }),
  );
  assert.equal(projection.status, "recovery_required");
  assert.equal(projection.safety.requiresManualRecovery, false);
  assert.deepEqual(projection.actions, [
    { actionId: "unfinished", state: "recovery_required", actionable: false },
  ]);
}

{
  const projection = deriveFundingLifecycle(
    facts({
      now: new Date(now.getTime() + 61_000),
      reconciliation: {
        evidenceDeadline: new Date(now.getTime() + 60_000),
      },
      actions: [
        action("provider-receipt", {
          expiresAt: new Date(now.getTime() + 60_000),
          attempts: [
            attempt({
              outcome: "ambiguous",
              broadcastMayHaveOccurred: true,
              referenceKind: "provider_receipt",
            }),
          ],
        }),
      ],
    }),
  );
  assert.equal(projection.status, "recovery_required");
  assert.equal(projection.safety.requiresManualRecovery, false);
  assert.equal(projection.safety.requiresWorker, true);
  assert.equal(
    projection.safety.reconciliationEvidenceTimedOut,
    false,
    "a durable provider receipt owns its replay lease instead of the generic deadline",
  );
  assert.equal(projection.errorCode, null);
  assert.deepEqual(projection.actions, [
    {
      actionId: "provider-receipt",
      state: "reconcile_required",
      actionable: false,
    },
  ]);
}

{
  const projection = deriveFundingLifecycle(
    facts({
      now: new Date(now.getTime() + 61_000),
      actions: [
        action("known-transaction-after-action-expiry", {
          expiresAt: new Date(now.getTime() + 60_000),
          attempts: [
            attempt({
              outcome: "ambiguous",
              broadcastMayHaveOccurred: true,
              referenceKind: "transaction",
            }),
          ],
        }),
      ],
    }),
  );
  assert.equal(projection.status, "recovery_required");
  assert.equal(projection.safety.requiresManualRecovery, false);
  assert.equal(projection.safety.requiresWorker, true);
  assert.equal(
    projection.safety.consumerMayRemainLinked,
    true,
    "a known broadcast transaction remains a routine reconciliation, even after the action deadline",
  );
}

{
  const projection = deriveFundingLifecycle(
    facts({
      actions: [
        action("conflicting-attempt-history", {
          attempts: [
            attempt({
              attemptNumber: 1,
              outcome: "succeeded",
              broadcastMayHaveOccurred: false,
            }),
            attempt({
              attemptNumber: 2,
              outcome: "started",
              broadcastMayHaveOccurred: false,
            }),
          ],
        }),
      ],
    }),
  );
  assert.equal(projection.status, "reconcile_required");
  assert.equal(
    projection.safety.consumerMayRemainLinked,
    false,
    "inconsistent action history must not leave a Buy attached for a later automatic submission",
  );
}

{
  const projection = deriveFundingLifecycle(
    facts({
      automaticRecovery: {
        code: "reconciliation_evidence_timeout",
        requestedAt: now,
      },
      actions: [
        action("resolved-provider-reference", {
          attempts: [
            attempt({
              outcome: "submitted",
              broadcastMayHaveOccurred: true,
              referenceKind: "transaction",
            }),
          ],
        }),
      ],
    }),
  );
  assert.equal(
    projection.status,
    "recovery_required",
    "an elapsed evidence window remains recovery-required after its active timer is cleared",
  );
  assert.equal(projection.recoveryMode, "automatic_evidence");
  assert.equal(projection.errorCode, "reconciliation_evidence_timeout");
  assert.deepEqual(projection.actions, [
    {
      actionId: "resolved-provider-reference",
      state: "recovery_required",
      actionable: false,
    },
  ]);
}

{
  const projection = deriveFundingLifecycle(
    facts({
      actions: [
        action("provider-proven-safe-retry", {
          attempts: [
            attempt({
              outcome: "failed",
              retryableAfterFailure: true,
            }),
          ],
        }),
      ],
    }),
  );
  assert.deepEqual(projection.actions, [
    {
      actionId: "provider-proven-safe-retry",
      state: "action_required",
      actionable: true,
    },
  ]);
  assert.equal(
    projection.status,
    "awaiting_user",
    "a provider-proven non-broadcast failure retries from its attempt fact, never an imperative step-cache write",
  );
}

{
  const projection = deriveFundingLifecycle(
    facts({
      manualRecovery: {
        code: "relay_cleanup_foreign_allowance_drift",
        requestedAt: now,
      },
      actions: [
        action("cleanup", {
          attempts: [attempt({ outcome: "failed" })],
        }),
      ],
    }),
  );
  assert.equal(projection.status, "recovery_required");
  assert.equal(projection.recoveryMode, "manual_review");
  assert.equal(projection.safety.requiresManualRecovery, true);
  assert.equal(projection.errorCode, "relay_cleanup_foreign_allowance_drift");
}

{
  const projection = deriveFundingLifecycle(
    facts({
      actions: [
        action("stopped-before-late-broadcast", {
          attempts: [attempt({ outcome: "failed" })],
        }),
        action("late-broadcast", {
          ordinal: 1,
          attempts: [
            attempt({
              outcome: "submitted",
              broadcastMayHaveOccurred: true,
              referenceKind: "transaction",
            }),
          ],
        }),
      ],
    }),
  );
  assert.deepEqual(
    {
      status: projection.status,
      progressStage: projection.progressStage,
      recoveryMode: projection.recoveryMode,
      errorCode: projection.errorCode,
    },
    {
      status: "recovery_required",
      progressStage: "source_action",
      recoveryMode: "automatic_evidence",
      errorCode: "late_broadcast_after_terminal_operation",
    },
    "a late possible broadcast reopens from durable attempt facts even if an old operation cache was terminal",
  );
}

{
  const projection = deriveFundingLifecycle(
    facts({
      terminalFailure: {
        code: "relay_allowance_ownership_changed",
        decidedAt: now,
        actionId: "deposit",
      },
      actions: [
        action("approval", {
          mayMoveMoney: false,
          attempts: [attempt({ outcome: "succeeded" })],
        }),
        action("deposit", {
          ordinal: 1,
          dependsOnActionId: "approval",
        }),
      ],
    }),
  );
  assert.equal(projection.status, "failed");
  assert.equal(projection.safety.terminal, true);
  assert.equal(projection.errorCode, "relay_allowance_ownership_changed");
  assert.deepEqual(projection.actions, [
    { actionId: "approval", state: "succeeded", actionable: false },
    { actionId: "deposit", state: "failed", actionable: false },
  ]);
}

{
  const projection = deriveFundingLifecycle(
    facts({
      actions: [
        action("receipt-reorg", {
          attempts: [
            attempt({
              outcome: "submitted",
              broadcastMayHaveOccurred: true,
              receipt: {
                status: "reorged",
                canonical: false,
                actionMatched: true,
                failureFinalized: false,
              },
            }),
          ],
        }),
      ],
    }),
  );
  assert.equal(projection.status, "recovery_required");
  assert.equal(projection.safety.requiresManualRecovery, false);
  assert.equal(projection.safety.requiresWorker, true);
  assert.equal(
    projection.safety.consumerMayRemainLinked,
    false,
    "canonicality conflict must detach a consumer rather than later submit its Buy",
  );
}

{
  const projection = deriveFundingLifecycle(
    facts({
      actions: [
        action("receipt-mismatch", {
          attempts: [
            attempt({
              outcome: "submitted",
              broadcastMayHaveOccurred: true,
              receipt: {
                status: "mismatch",
                canonical: true,
                actionMatched: false,
                failureFinalized: false,
              },
            }),
          ],
        }),
      ],
    }),
  );
  assert.equal(projection.status, "recovery_required");
  assert.equal(projection.safety.requiresManualRecovery, true);
}

{
  const projection = deriveFundingLifecycle(
    facts({
      actions: [
        action("reported-success", {
          attempts: [attempt({ outcome: "succeeded" })],
        }),
      ],
    }),
  );
  assert.equal(projection.status, "in_progress");
  assert.equal(projection.progressStage, "source_action");
  assert.equal(projection.safety.requiresWorker, true);
}

{
  const projection = deriveFundingLifecycle(
    facts({
      actions: [
        action("late-failure", {
          attempts: [
            attempt({ attemptNumber: 1, outcome: "succeeded" }),
            attempt({
              attemptNumber: 2,
              outcome: "failed",
              receipt: {
                status: "failed",
                canonical: true,
                actionMatched: true,
                failureFinalized: true,
              },
            }),
          ],
        }),
      ],
    }),
  );
  assert.equal(projection.status, "reconcile_required");
  assert.equal(projection.safety.cancelAllowed, false);
  assert.equal(projection.safety.retryAllowed, false);
}

{
  const projection = deriveFundingLifecycle(
    facts({
      actions: [
        action("cancelled", {
          attempts: [attempt({ outcome: "cancelled" })],
        }),
      ],
      transfers: [transfer("source_debit")],
    }),
  );
  assert.equal(projection.status, "recovery_required");
  assert.equal(projection.safety.cancelAllowed, false);
  assert.equal(projection.safety.requiresWorker, true);
  assert.equal(projection.safety.retryAllowed, false);
}

{
  const projection = deriveFundingLifecycle(
    facts({
      actions: [
        action("cancelled-after-debit", {
          attempts: [attempt({ outcome: "cancelled" })],
        }),
        action("otherwise-actionable-sibling", { ordinal: 1 }),
      ],
      transfers: [transfer("source_debit")],
    }),
  );
  assert.equal(projection.status, "recovery_required");
  assert.equal(projection.safety.requiresWorker, true);
  assert.equal(projection.safety.retryAllowed, false);
  assert.deepEqual(projection.actions, [
    {
      actionId: "cancelled-after-debit",
      state: "cancelled",
      actionable: false,
    },
    {
      actionId: "otherwise-actionable-sibling",
      state: "action_required",
      actionable: false,
    },
  ]);
}

{
  const projection = deriveFundingLifecycle(
    facts({
      actions: [
        action("failed", {
          attempts: [
            attempt({
              outcome: "failed",
              receipt: {
                status: "failed",
                canonical: true,
                actionMatched: true,
                failureFinalized: true,
              },
            }),
          ],
        }),
      ],
    }),
  );
  assert.equal(projection.status, "awaiting_user");
  assert.equal(projection.safety.terminal, false);
  assert.deepEqual(projection.actions, [
    { actionId: "failed", state: "action_required", actionable: true },
  ]);
}

{
  const projection = deriveFundingLifecycle(
    facts({
      actions: [
        action("failed", { attempts: [attempt({ outcome: "failed" })] }),
      ],
    }),
  );
  assert.equal(projection.status, "failed");
  assert.equal(projection.safety.terminal, true);
  assert.equal(projection.safety.reservationsMayRelease, true);
}

{
  for (const manualRecovery of [
    null,
    { code: "observer_failed", requestedAt: now },
  ]) {
    const projection = deriveFundingLifecycle(
      facts({
        transfers: [transfer("refund_credit")],
        manualRecovery,
      }),
    );
    assert.equal(projection.status, "refunded");
    assert.equal(projection.safety.reservationsMayRelease, true);
  }
}

{
  const projection = deriveFundingLifecycle(
    facts({
      actions: [
        action("cancelled", {
          attempts: [attempt({ outcome: "cancelled" })],
        }),
      ],
    }),
  );
  assert.equal(projection.status, "cancelled");
  assert.equal(projection.safety.terminal, true);
  assert.deepEqual(projection.actions, [
    { actionId: "cancelled", state: "cancelled", actionable: false },
  ]);
}

{
  const projection = deriveFundingLifecycle(
    facts({
      transfers: [transfer("destination_credit")],
      consumer: {
        required: true,
        completed: false,
        unresolved: false,
      },
    }),
  );
  assert.equal(projection.status, "ready");
  assert.equal(projection.progressStage, "ready_for_consumer");
}

{
  const projection = deriveFundingLifecycle(
    facts({
      manualRecovery: { code: "receipt_mismatch", requestedAt: now },
      transfers: [transfer("destination_credit")],
      consumer: {
        required: true,
        completed: false,
        unresolved: false,
      },
    }),
  );
  assert.equal(
    projection.status,
    "ready",
    "final destination evidence must resolve a stale manual-recovery fact",
  );
  assert.equal(projection.recoveryMode, null);
}

{
  const projection = deriveFundingLifecycle(
    facts({
      plan: {
        initialState: {
          status: "awaiting_user",
          progressStage: "source_action",
        },
        requestedDestination: destination,
        routeLegs: [routeLeg("delegated-relay")],
        completionEvidence: "destination_credit",
      },
      actions: [
        action("delegated-deposit", {
          routeLegId: "delegated-relay",
          requiresSourceDebitEvidence: true,
          attempts: [attempt({ outcome: "succeeded" })],
        }),
      ],
      transfers: [
        transfer("destination_credit", { routeLegId: "delegated-relay" }),
      ],
    }),
  );
  assert.deepEqual(
    { status: projection.status, progressStage: projection.progressStage },
    { status: "reconcile_required", progressStage: "source_action" },
    "destination evidence alone must not complete a delegated source-debit route",
  );
  assert.equal(projection.safety.requiresWorker, true);
}

{
  const projection = deriveFundingLifecycle(
    facts({
      plan: {
        initialState: {
          status: "awaiting_user",
          progressStage: "source_action",
        },
        requestedDestination: destination,
        routeLegs: [routeLeg("delegated-relay")],
        completionEvidence: "destination_credit",
      },
      actions: [
        action("delegated-deposit", {
          routeLegId: "delegated-relay",
          requiresSourceDebitEvidence: true,
          attempts: [attempt({ outcome: "succeeded" })],
        }),
      ],
      transfers: [
        transfer("source_debit", { routeLegId: "delegated-relay" }),
        transfer("destination_credit", { routeLegId: "delegated-relay" }),
      ],
    }),
  );
  assert.equal(projection.status, "ready");
  assert.equal(projection.progressStage, "ready_for_consumer");
}

{
  const projection = deriveFundingLifecycle(
    facts({
      plan: {
        initialState: {
          status: "awaiting_user",
          progressStage: "source_action",
        },
        requestedDestination: destination,
        routeLegs: [routeLeg("polygon"), routeLeg("base")],
        completionEvidence: "destination_credit",
      },
      actions: [
        action("polygon-deposit", {
          routeLegId: "polygon",
          requiresSourceDebitEvidence: true,
          attempts: [attempt({ outcome: "succeeded" })],
        }),
        action("base-deposit", {
          ordinal: 1,
          routeLegId: "base",
          requiresSourceDebitEvidence: true,
          attempts: [attempt({ outcome: "succeeded" })],
        }),
      ],
      transfers: [
        transfer("source_debit", { routeLegId: "polygon" }),
        transfer("destination_credit", { routeLegId: "polygon" }),
        transfer("destination_credit", { routeLegId: "base" }),
      ],
    }),
  );
  assert.equal(projection.status, "reconcile_required");
  assert.equal(projection.safety.requiresWorker, true);
}

{
  const unexpectedDestination = {
    ...destination,
    assetId: "0x0000000000000000000000000000000000000001",
  };
  const projection = deriveFundingLifecycle(
    facts({
      transfers: [
        transfer("destination_credit"),
        transfer("destination_credit", {
          transferId: "unexpected-destination-credit",
          money: unexpectedDestination,
        }),
      ],
    }),
  );
  assert.equal(projection.status, "recovery_required");
  assert.equal(projection.safety.requiresWorker, true);
  assert.equal(projection.safety.retryAllowed, false);
}

{
  const projection = deriveFundingLifecycle(
    facts({
      plan: {
        initialState: {
          status: "awaiting_user",
          progressStage: "source_action",
        },
        requestedDestination: destination,
        routeLegs: [routeLeg("polygon"), routeLeg("base")],
        completionEvidence: "destination_credit",
      },
      transfers: [transfer("destination_credit", { routeLegId: "polygon" })],
    }),
  );
  assert.equal(projection.status, "in_progress");
  assert.equal(projection.progressStage, "routing");
}

{
  const projection = deriveFundingLifecycle(
    facts({
      plan: {
        initialState: {
          status: "in_progress",
          progressStage: "routing",
        },
        requestedDestination: destination,
        routeLegs: [routeLeg("polygon"), routeLeg("base")],
        completionEvidence: "destination_credit",
      },
      transfers: [transfer("refund_credit", { routeLegId: "polygon" })],
    }),
  );
  assert.equal(projection.status, "recovery_required");
  assert.equal(projection.progressStage, "routing");
  assert.equal(projection.safety.requiresWorker, true);
  assert.equal(projection.safety.retryAllowed, false);
}

{
  const polygonLeg = routeLeg("polygon");
  const solanaLeg = routeLeg("solana", {
    minimumDestination: { ...destination, raw: "4000000" },
  });
  const projection = deriveFundingLifecycle(
    facts({
      plan: {
        initialState: {
          status: "awaiting_user",
          progressStage: "source_action",
        },
        requestedDestination: { ...destination, raw: "10000000" },
        routeLegs: [
          {
            ...polygonLeg,
            minimumDestination: { ...destination, raw: "6000000" },
          },
          solanaLeg,
        ],
        completionEvidence: "destination_credit",
      },
      actions: [
        action("polygon", {
          attempts: [attempt({ outcome: "succeeded" })],
        }),
        action("solana", { ordinal: 1 }),
      ],
      transfers: [
        transfer("destination_credit", {
          routeLegId: polygonLeg.routeLegId,
          money: { ...destination, raw: "6000000" },
        }),
      ],
    }),
  );
  assert.equal(projection.status, "in_progress");
  assert.equal(projection.progressStage, "routing");
  assert.equal(projection.actions[1]?.actionable, true);
}

{
  const polygonLeg = routeLeg("polygon", {
    minimumDestination: { ...destination, raw: "6000000" },
  });
  const solanaLeg = routeLeg("solana", {
    minimumDestination: { ...destination, raw: "4000000" },
  });
  const projection = deriveFundingLifecycle(
    facts({
      plan: {
        initialState: {
          status: "awaiting_user",
          progressStage: "source_action",
        },
        requestedDestination: { ...destination, raw: "10000000" },
        routeLegs: [polygonLeg, solanaLeg],
        completionEvidence: "destination_credit",
      },
      transfers: [
        transfer("destination_credit", {
          routeLegId: polygonLeg.routeLegId,
          money: { ...destination, raw: "6000000" },
        }),
        transfer("destination_credit", {
          routeLegId: solanaLeg.routeLegId,
          money: { ...destination, raw: "4000000" },
        }),
      ],
    }),
  );
  assert.equal(projection.status, "ready");
  assert.equal(projection.progressStage, "ready_for_consumer");
}

{
  const projection = deriveFundingLifecycle(
    facts({
      plan: {
        initialState: {
          status: "awaiting_user",
          progressStage: "source_action",
        },
        requestedDestination: destination,
        routeLegs: [routeLeg("polygon")],
        completionEvidence: "destination_credit",
      },
      actions: [
        action("polygon-fund", {
          routeLegId: "polygon",
          attempts: [attempt({ outcome: "succeeded" })],
        }),
      ],
      transfers: [
        transfer("source_debit", {
          routeLegId: "polygon",
          money: destination,
        }),
      ],
    }),
  );
  assert.deepEqual(projection.segments, [
    {
      routeLegId: "polygon",
      status: "submitted",
      actualInput: destination,
      actualOutput: null,
    },
  ]);
}

{
  const projection = deriveFundingLifecycle(
    facts({
      plan: {
        initialState: {
          status: "awaiting_user",
          progressStage: "source_action",
        },
        requestedDestination: destination,
        routeLegs: [routeLeg("polygon")],
        completionEvidence: "destination_credit",
      },
      transfers: [
        transfer("destination_credit", {
          routeLegId: "polygon",
          money: destination,
        }),
      ],
    }),
  );
  assert.equal(projection.segments[0]?.status, "succeeded");
  assert.deepEqual(projection.segments[0]?.actualOutput, destination);
}

{
  const projection = deriveFundingLifecycle(
    facts({
      plan: {
        initialState: {
          status: "awaiting_user",
          progressStage: "source_action",
        },
        requestedDestination: destination,
        routeLegs: [routeLeg("polygon")],
        completionEvidence: "destination_credit",
      },
      actions: [
        action("polygon-fund", {
          routeLegId: "polygon",
          attempts: [attempt({ outcome: "failed" })],
        }),
      ],
    }),
  );
  assert.equal(projection.segments[0]?.status, "failed");
}

{
  const projection = deriveFundingLifecycle(
    facts({
      plan: {
        initialState: {
          status: "awaiting_user",
          progressStage: "source_action",
        },
        requestedDestination: destination,
        routeLegs: [routeLeg("polygon")],
        completionEvidence: "destination_credit",
      },
      transfers: [
        transfer("source_debit", {
          routeLegId: "polygon",
          finality: "reorged",
          canonical: false,
        }),
      ],
    }),
  );
  assert.equal(projection.segments[0]?.status, "recovery_required");
  assert.equal(projection.status, "recovery_required");
}

{
  const projection = deriveFundingLifecycle(
    facts({
      plan: {
        initialState: {
          status: "awaiting_user",
          progressStage: "source_action",
        },
        requestedDestination: destination,
        routeLegs: [routeLeg("polygon")],
        completionEvidence: "destination_credit",
      },
      transfers: [
        transfer("destination_credit", { routeLegId: "polygon" }),
        transfer("source_debit", {
          routeLegId: "polygon",
          finality: "reorged",
          canonical: false,
        }),
      ],
    }),
  );
  assert.equal(projection.status, "recovery_required");
  assert.equal(projection.segments[0]?.status, "succeeded");
}

{
  const reorgedRefund = transfer("refund_credit", {
    transferId: "original-refund",
    finality: "reorged",
    canonical: false,
    reorgedAt: new Date(now.getTime() + 1_000),
  });
  const projection = deriveFundingLifecycle(
    facts({
      transfers: [
        reorgedRefund,
        transfer("refund_credit", {
          transferId: "replacement-refund",
          observedAt: new Date(now.getTime() + 1_001),
          replacementForTransferId: reorgedRefund.transferId,
        }),
      ],
    }),
  );
  assert.equal(projection.status, "refunded");
  assert.equal(projection.safety.terminal, true);
}

{
  const reorgedRefund = transfer("refund_credit", {
    transferId: "original-refund-with-wrong-successor",
    routeLegId: "polygon",
    finality: "reorged",
    canonical: false,
    reorgedAt: new Date(now.getTime() + 1_000),
  });
  const projection = deriveFundingLifecycle(
    facts({
      transfers: [
        reorgedRefund,
        transfer("refund_credit", {
          transferId: "wrong-amount-successor",
          routeLegId: "polygon",
          money: { ...destination, raw: "999999" },
          observedAt: new Date(now.getTime() + 1_001),
          replacementForTransferId: reorgedRefund.transferId,
        }),
      ],
    }),
  );
  assert.equal(projection.status, "recovery_required");
  assert.equal(projection.safety.terminal, false);
}

{
  const mixedCaseDestination = {
    ...destination,
    assetId: "0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB",
    raw: "1000000",
  };
  const projection = deriveFundingLifecycle(
    facts({
      plan: {
        initialState: {
          status: "awaiting_user",
          progressStage: "source_action",
        },
        requestedDestination: mixedCaseDestination,
        routeLegs: [],
        completionEvidence: "destination_credit",
      },
      transfers: [
        transfer("destination_credit", {
          money: {
            ...mixedCaseDestination,
            assetId: mixedCaseDestination.assetId.toLowerCase(),
          },
        }),
      ],
    }),
  );
  assert.equal(projection.status, "ready");
}

{
  const projection = deriveFundingLifecycle(
    facts({
      plan: {
        initialState: {
          status: "awaiting_user",
          progressStage: "source_action",
        },
        requestedDestination: destination,
        routeLegs: [],
        completionEvidence: "destination_credit_and_venue_readiness",
      },
      transfers: [transfer("destination_credit"), transfer("venue_readiness")],
      consumer: {
        required: true,
        completed: false,
        unresolved: false,
      },
    }),
  );
  assert.equal(projection.status, "ready");
  assert.equal(projection.progressStage, "ready_for_consumer");
}

{
  const projection = deriveFundingLifecycle(
    facts({
      plan: {
        initialState: {
          status: "awaiting_user",
          progressStage: "source_action",
        },
        requestedDestination: destination,
        routeLegs: [],
        completionEvidence: "destination_credit_and_venue_readiness",
      },
      transfers: [transfer("destination_credit"), transfer("venue_readiness")],
      consumer: {
        required: true,
        completed: true,
        unresolved: false,
      },
    }),
  );
  assert.equal(projection.status, "completed");
  assert.equal(projection.safety.terminal, true);
}

{
  const projection = deriveFundingLifecycle(
    facts({
      plan: {
        initialState: {
          status: "awaiting_user",
          progressStage: "source_action",
        },
        requestedDestination: destination,
        routeLegs: [],
        completionEvidence: "venue_readiness",
      },
      transfers: [transfer("venue_readiness")],
      consumer: {
        required: true,
        completed: false,
        unresolved: false,
      },
    }),
  );
  assert.equal(projection.status, "ready");
  assert.equal(projection.progressStage, "ready_for_consumer");
}

{
  const projection = deriveFundingLifecycle(
    facts({
      transfers: [transfer("destination_credit")],
      consumer: {
        required: true,
        completed: false,
        unresolved: true,
      },
    }),
  );
  assert.equal(projection.status, "ready");
  assert.equal(projection.progressStage, "ready_for_consumer");
  assert.equal(projection.safety.cancelAllowed, false);
  assert.equal(projection.safety.requiresWorker, true);
  assert.equal(projection.safety.terminal, false);
}

{
  const projection = deriveFundingLifecycle(
    facts({
      transfers: [transfer("destination_credit")],
      consumer: {
        required: true,
        completed: false,
        settledWithoutConsumer: true,
        unresolved: true,
      },
    }),
  );
  assert.deepEqual(
    { status: projection.status, progressStage: projection.progressStage },
    { status: "completed", progressStage: "terminal" },
    "an expired pre-broadcast consumer cannot keep already-settled funding pending",
  );
}

{
  const leg = routeLeg("under-minimum", {
    minimumDestination: { ...destination, raw: "1000001" },
  });
  const projection = deriveFundingLifecycle(
    facts({
      plan: {
        initialState: {
          status: "awaiting_user",
          progressStage: "source_action",
        },
        requestedDestination: leg.minimumDestination,
        routeLegs: [leg],
        completionEvidence: "destination_credit",
      },
      transfers: [
        transfer("destination_credit", {
          routeLegId: leg.routeLegId,
          money: destination,
        }),
      ],
    }),
  );
  assert.equal(projection.status, "in_progress");
  assert.equal(projection.progressStage, "routing");
  assert.equal(projection.segments[0]?.status, "settling");
}

{
  assert.throws(
    () =>
      deriveFundingLifecycle(
        facts({
          transfers: [
            transfer("destination_credit", { transferId: "duplicated" }),
            transfer("destination_credit", { transferId: "duplicated" }),
          ],
        }),
      ),
    /duplicate funding lifecycle transfer duplicated/u,
  );
}

{
  const base = facts({
    actions: [
      action("first", { ordinal: 0 }),
      action("second", { ordinal: 1 }),
    ],
    transfers: [transfer("source_credit"), transfer("intermediate_transfer")],
  });
  const reordered = deriveFundingLifecycle({
    ...base,
    actions: [...base.actions].reverse(),
    transfers: [...base.transfers].reverse(),
  });
  const canonical = deriveFundingLifecycle(base);
  assert.deepEqual(reordered, canonical);
}

{
  const directIngress = facts({
    plan: {
      initialState: {
        status: "awaiting_external_funds",
        progressStage: "source_action",
      },
      requestedDestination: destination,
      routeLegs: [],
      completionEvidence: "destination_credit",
    },
    actions: [],
    reservations: [{ mode: "advisory_destination", state: "active" }],
  });
  const beforeCancellation = deriveFundingLifecycle(directIngress);
  assert.deepEqual(
    {
      status: beforeCancellation.status,
      cancelAllowed: beforeCancellation.safety.cancelAllowed,
    },
    { status: "awaiting_external_funds", cancelAllowed: true },
  );

  const cancelled = deriveFundingLifecycle({
    ...directIngress,
    cancellation: { requestedAt: now },
  });
  assert.deepEqual(
    {
      status: cancelled.status,
      progressStage: cancelled.progressStage,
      terminal: cancelled.safety.terminal,
    },
    { status: "cancelled", progressStage: "terminal", terminal: true },
  );

  const lateTransfer = deriveFundingLifecycle({
    ...directIngress,
    cancellation: { requestedAt: now },
    transfers: [transfer("destination_credit")],
  });
  assert.deepEqual(
    {
      status: lateTransfer.status,
      terminal: lateTransfer.safety.terminal,
      requiresWorker: lateTransfer.safety.requiresWorker,
    },
    { status: "recovery_required", terminal: false, requiresWorker: true },
  );
}

// A scoped Safe identity is inspectable even when the browser/relayer reply
// disappears. Legacy reference-less or unversioned attempts keep old safety.
for (const versioned of [true, false]) {
  const projected = deriveFundingLifecycle(
    facts({
      actions: [
        action("safe-handoff", {
          executorId: "polymarket_safe_relayer_v1",
          expiresAt: new Date(now.getTime() - 1),
          attempts: [
            attempt({
              outcome: "ambiguous",
              broadcastMayHaveOccurred: true,
              referenceKind: "external_handoff",
              safeSubmissionRecoverable: versioned,
            }),
          ],
        }),
      ],
    }),
  );
  assert.equal(projected.status, "recovery_required");
  assert.equal(
    projected.recoveryMode,
    versioned ? "automatic_evidence" : "manual_review",
  );
  assert.equal(projected.safety.reservationsMayRelease, false);
}
