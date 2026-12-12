#!/usr/bin/env tsx

import assert from "node:assert/strict";
import { Interface } from "ethers";
import Fastify from "fastify";
import {
  serializerCompiler,
  validatorCompiler,
} from "fastify-type-provider-zod";

import type {
  FundingDestinationOption,
  FundingQuoteSummary,
  FundingReceiveSession,
  IntentLiquidityProjection,
  NormalizedAction,
} from "../../domain/types.js";
import type { PreparationResult } from "../../domain/contracts.js";
import type { FundingOperationStep } from "../../persistence/funding-evidence-repository.js";
import {
  FundingSourceCapacityChangedError,
  type FundingOperationRow,
} from "../../persistence/funding-operation-repository.js";
import { buildFundingTradeConsumerIntent } from "../../persistence/funding-trade-consumer-intent.js";
import { WithdrawalDestinationError } from "../../execution/withdrawal-destination-runtime.js";
import { FundingPlannerError } from "../../planner/money.js";
import { FundingReceiveSessionSelectionConflictError } from "../../receive/receive-session-service.js";
import { PreparationContractError } from "../../preparation/core-adapter.js";
import {
  fundingRequestsPerMinute,
  registerFundingRoutes,
  type FundingRouteDependencies,
} from "../../../routes/funding.js";
import { fundingValidationErrorResponseSchema } from "../../../schemas/funding.js";
import { polymarketOrderSubmitLogger } from "../../../routes/polymarket-private.js";
import { TradingServiceError } from "../../../services/trading-errors.js";
import { buildFundingExecutionPreflight } from "../../execution/operation-execution-preflight.js";
import { canonicalJsonHash } from "../../persistence/canonical.js";
import { stableWalletOpaqueId } from "../../../account-value/canonical.js";
import { SafeFundingSubmissionUnknownError } from "../../execution/safe-funding-submission.js";
import type { FundingPreparationRun } from "../../persistence/funding-preparation-run-repository.js";
import { resolveLimitlessPositionContract } from "../../../services/limitless-protocol-config.js";
import { LimitlessClobFeeError } from "../../../services/limitless-clob-fees.js";

const USER_ID = "10000000-0000-4000-8000-000000000001";
const NOW = new Date("2026-07-24T12:00:00.000Z");
const ASSET = {
  networkId: "evm:137",
  assetId: "0x0000000000000000000000000000000000000001",
  decimals: 6,
};
const CONSUMER_INTENT = buildFundingTradeConsumerIntent({
  venueId: "polymarket",
  marketId: "polymarket:market_id_12345678",
  marketContextId: "token_id_12345678",
  spend: { asset: ASSET, raw: "1000000" },
});

async function test(name: string, run: () => void | Promise<void>) {
  await run();
  console.log(`[funding-routes-tests] ok ${name}`);
}

function destination(): FundingDestinationOption {
  return {
    destinationOptionId: "destination_poly_12345678",
    venueId: "polymarket",
    venueBindingId: "binding_account_poly_12345678",
    venueBindingOptionId: "binding_poly_12345678",
    controllerWalletId: "wallet_poly_12345678",
    safeLabel: "Polymarket · Hunch Trading Wallet",
    requiredAsset: ASSET,
    networkLabel: "Polygon",
    readinessClass: "internal_managed",
    preparationStatus: "ready",
    preparationPurpose: "fund",
    executionMode: "privy_authorization",
    marketClass: null,
    topology: "deposit_wallet",
    inspectionRevision: "inspection_poly_12345678",
    recommended: true,
    selectable: true,
    reasonCodes: [],
  };
}

function liquidity(): IntentLiquidityProjection {
  return {
    liquidityProjectionId: "projection_00000000-0000-4000-8000-000000000001",
    marketContextId: null,
    venueId: "polymarket",
    venueBindingOptionId: "binding_poly_12345678",
    destinationOptionId: "destination_poly_12345678",
    collateralAsset: ASSET,
    requestedCollateralRaw: "1000000",
    availableNowRaw: "0",
    shortfallRaw: "1000000",
    convertibleRaw: "0",
    requestedUsd: "1",
    availableNowUsd: "0",
    shortfallUsd: "1",
    convertibleUsd: "0",
    mode: "prepare_first",
    eta: null,
    requiredActions: [],
    sourceOptions: [],
    asOf: NOW.toISOString(),
    expiresAt: "2026-07-24T12:01:00.000Z",
    policyVersion: 1,
    completeness: "complete",
    freshness: "fresh",
    errors: [],
    reasonCodes: ["insufficient_liquidity"],
    destinationOptions: [destination()],
  };
}

function liquidityWithQuoteAmountBinding(): IntentLiquidityProjection {
  const requestedDestinationAmount = { asset: ASSET, raw: "1000000" };
  return {
    ...liquidity(),
    convertibleRaw: "1000000",
    convertibleUsd: "1",
    mode: "inline_funding",
    sourceOptions: [
      {
        sourceOptionId: "source_wallet_quote_binding_12345678",
        kind: "wallet_asset",
        safeLabel: "Polygon wallet",
        source: {
          kind: "owned_location",
          location: {
            kind: "wallet",
            locationId: "location_wallet_quote_binding_12345678",
            accountId: USER_ID,
            asset: ASSET,
            details: {
              walletId: "wallet_quote_binding_12345678",
              address: "0x0000000000000000000000000000000000000002",
            },
          },
        },
        amountMode: "exact_output",
        quoteAmountBinding: {
          confirmedSourceAmount: null,
          requestedDestinationAmount,
        },
        maximumSourceRaw: "1100000",
        expectedDestination: requestedDestinationAmount,
        minimumDestination: requestedDestinationAmount,
        estimatedUsd: "1",
        fees: [],
        eta: { minSeconds: 5, maxSeconds: 20 },
        experienceMode: "inline_funding",
        requiredActions: [],
        expiresAt: "2026-07-24T12:01:00.000Z",
        recommended: true,
        selectable: true,
        reasonCodes: [],
      },
    ],
    reasonCodes: [],
  };
}

function preparation(): PreparationResult {
  return {
    status: "ready",
    binding: {
      bindingId: "binding_poly_runtime_12345678",
      venueId: "polymarket",
      controllerWalletId: "wallet_poly_runtime_12345678",
      executionWalletId: "wallet_poly_runtime_12345678",
      accountRef: "0x0000000000000000000000000000000000000002",
      settlementLocation: {
        kind: "venue_account",
        locationId: "location_poly_runtime_12345678",
        accountId: USER_ID,
        asset: ASSET,
        details: {
          venueId: "polymarket",
          address: "0x0000000000000000000000000000000000000002",
        },
      },
      signingMode: "privy_authorization",
    },
    safeLabel: "Polymarket · Hunch Trading Wallet",
    purpose: "fund",
    marketClass: null,
    readinessClass: "internal_managed",
    executionMode: "venue_relayer",
    topology: "deposit_wallet",
    inspectionRevision: "inspection_poly_runtime_12345678",
    inspectedAt: NOW.toISOString(),
    expiresAt: "2026-07-24T12:01:00.000Z",
    requiredActions: [],
    postconditions: [],
    reasonCodes: [],
    evidence: { facts: {}, checks: [] },
  };
}

function preparedActions(): readonly NormalizedAction[] {
  return [
    {
      kind: "evm_transaction",
      actionId: "action_funding_route_12345678",
      networkId: "evm:137",
      senderWalletId: "wallet_poly_runtime_12345678",
      to: "0x0000000000000000000000000000000000000003",
      data: "0x",
      valueRaw: "0",
      gasLimitRaw: "21000",
    },
  ];
}

function preparedAction(): NormalizedAction {
  const action = preparedActions()[0];
  if (!action) throw new Error("prepared action fixture is missing");
  return action;
}

function preparationRun() {
  const action = preparedAction();
  return {
    runId: "30000000-0000-4000-8000-000000000001",
    userId: USER_ID,
    requestFingerprint: `preparation_${"f".repeat(64)}`,
    request: {
      venueBindingOptionId: "binding_poly_12345678",
      purpose: "fund" as const,
      marketContextId: null,
      marketClass: null,
      positionActionRef: null,
      controllerWalletRef: USER_ID,
      expectedInspectionRevision: "inspection_poly_runtime_12345678",
    },
    inspectionRevision: "inspection_poly_runtime_12345678",
    controllerWalletRef: USER_ID,
    status: "action_required" as const,
    expiresAt: new Date(NOW.getTime() + 60_000),
    resolvedAt: null,
    actions: [
      {
        actionId: action.actionId,
        ordinal: 0,
        actionFingerprint: "a".repeat(64),
        action,
        state: "action_required" as const,
        broadcastMayHaveOccurred: false,
        transactionReference: null,
        report: null,
        reportedAt: null,
        resolvedAt: null,
      },
    ],
    replayed: false,
  };
}

function quote(): FundingQuoteSummary {
  return {
    quoteId: "quote_id_12345678",
    liquidityProjectionId: "projection_00000000-0000-4000-8000-000000000001",
    selectedSourceOptionId: "source_option_12345678",
    destinationOptionId: "destination_poly_12345678",
    venueBindingOptionId: "binding_poly_12345678",
    planKind: "wallet_route",
    experienceMode: "prepare_first",
    consentMode: "explicit_economic_review",
    sourceAmounts: [
      {
        safeLabel: "Polygon wallet",
        amount: { asset: ASSET, raw: "1000000" },
      },
    ],
    expectedDestination: { asset: ASSET, raw: "1000000" },
    minimumDestination: { asset: ASSET, raw: "990000" },
    fees: [],
    eta: { minSeconds: 5, maxSeconds: 20 },
    requiredActions: [],
    ingress: null,
    planHash: "a".repeat(64),
    consentToken: "consent_token_12345678",
    expiresAt: "2026-07-24T12:01:00.000Z",
    policyVersion: 1,
  };
}

function operation(): FundingOperationRow {
  return {
    id: "operation_id_12345678",
    userId: USER_ID,
    quoteId: "quote_id_12345678",
    purpose: "add_funds",
    status: "in_progress",
    progressStage: "committed",
    experienceMode: "prepare_first",
    planKind: "wallet_route",
    idempotencyKey: "idempotency_key_12345678",
    commitRequestHash: "b".repeat(64),
    planHash: "a".repeat(64),
    policyVersion: 1,
    policyRevision: "policy_revision_12345678",
    sourceSnapshot: null,
    destinationTargetSnapshot: {},
    externalRecipientId: null,
    venueId: null,
    marketId: null,
    requestedSourceAmount: null,
    requestedDestinationAmount: null,
    actualSourceAmount: null,
    actualDestinationAmount: null,
    errorCode: null,
    recoveryMode: null,
    supportMetadata: {},
    version: 1,
    createdAt: NOW,
    updatedAt: NOW,
    expiresAt: new Date(NOW.getTime() + 15 * 60_000),
    completedAt: null,
  };
}

function operationSteps(): readonly FundingOperationStep[] {
  return [
    {
      id: "step_id_12345678",
      operationId: "operation_id_12345678",
      segmentId: null,
      ordinal: 0,
      stepKind: "transaction",
      state: "action_required",
      actionFingerprint: "c".repeat(64),
      executorId: "wallet_profile_evm_v1",
      payerRequirement: "user",
      dependsOnStepId: null,
      dependencyState: null,
      normalizedAction: preparedAction(),
      actionValidationResult: {},
      actionExpiresAt: new Date(NOW.getTime() + 15 * 60_000),
      actionable: false,
    },
  ];
}

await test("execution preflight includes dependent controllers from immutable profiles", () => {
  const first = operationSteps()[0];
  assert.ok(first);
  const secondAction = {
    ...preparedAction(),
    kind: "evm_transaction" as const,
    senderWalletId: "wallet_external_12345678",
  };
  const steps = [
    { ...first, actionFingerprint: canonicalJsonHash(first.normalizedAction) },
    {
      ...first,
      id: "dependent_step_12345678",
      state: "planned" as const,
      dependsOnStepId: first.id,
      normalizedAction: secondAction,
      actionFingerprint: canonicalJsonHash(secondAction),
    },
  ];
  const profiles = {
    profiles: [
      {
        walletId: "wallet_poly_runtime_12345678",
        networkId: "evm:137",
        controllerWalletRef: "controller_internal_12345678",
      },
      {
        profiles: [
          {
            walletId: "wallet_external_12345678",
            networkId: "evm:137",
            controllerWalletRef: "controller_external_12345678",
          },
        ],
      },
    ],
  };
  const result = buildFundingExecutionPreflight(operation(), steps, profiles);
  assert.equal(result.complete, true);
  assert.deepEqual(result.requiredControllerWalletRefs, [
    "controller_external_12345678",
    "controller_internal_12345678",
  ]);
  assert.equal(result.operationVersion, operation().version);
  assert.equal(
    buildFundingExecutionPreflight(operation(), steps, null).complete,
    false,
  );
  const [firstStep, secondStep] = steps;
  assert.ok(firstStep && secondStep);
  assert.equal(
    buildFundingExecutionPreflight(operation(), [firstStep], {
      profiles: [
        { ...profiles.profiles[0], controllerWalletRef: "invalid/ref" },
      ],
    }).complete,
    false,
    "malformed historical refs must not break operation response serialization",
  );
  assert.deepEqual(
    buildFundingExecutionPreflight(
      operation(),
      [{ ...firstStep, state: "succeeded" }, secondStep],
      profiles,
    ).requiredControllerWalletRefs,
    ["controller_external_12345678"],
  );
  assert.equal(
    buildFundingExecutionPreflight(
      operation(),
      [{ ...firstStep, actionFingerprint: "bad" }],
      profiles,
    ).complete,
    false,
  );
  assert.equal(
    buildFundingExecutionPreflight(
      operation(),
      [{ ...firstStep, executorId: "unknown" }],
      profiles,
    ).complete,
    false,
  );
});

function receiveSession(): FundingReceiveSession {
  const receiveTarget = {
    receiveTargetId: "receive_target_12345678",
    networkId: "evm:137",
    destinationAddress: "0x0000000000000000000000000000000000000002",
    acceptedAssets: [{ asset: ASSET, handling: "direct" as const }],
    safeInstructions: ["Send only the displayed asset on Polygon."],
  };
  const receiveIngress = (ingressKind: "manual" | "privy") => ({
    ingressKind,
    sourceNetworkId: ingressKind === "privy" ? ASSET.networkId : null,
    sourceAsset: ingressKind === "privy" ? ASSET : null,
    receiveTargets: [receiveTarget],
    recommendedReceiveTargetId: receiveTarget.receiveTargetId,
    destinationOptionId: destination().destinationOptionId,
    destinationAddress: receiveTarget.destinationAddress,
    requestedAmount: null,
    amountSemantics: "minimum" as const,
    expiresAt: new Date(NOW.getTime() + 86_400_000).toISOString(),
    safeInstructions: ["Send only the displayed asset on Polygon."],
  });
  return {
    receiveSessionId: "20000000-0000-4000-8000-000000000001",
    status: "open",
    venueId: "polymarket",
    destinationOptionId: destination().destinationOptionId,
    venueBindingOptionId: destination().venueBindingOptionId,
    destinationAsset: ASSET,
    methods: [
      {
        methodId: "receive_method_manual_12345678",
        kind: "manual",
        safeLabel: "Send crypto",
        ingress: receiveIngress("manual"),
      },
      {
        methodId: "receive_method_privy_12345678",
        kind: "privy",
        safeLabel: "Fund with Privy",
        ingress: receiveIngress("privy"),
      },
    ],
    receiveTargets: [receiveTarget],
    selectedReceiveTargetId: "receive_target_12345678",
    automationPolicy: {
      stableConversion: "automatic_within_caps",
      volatileConversion: "review_required",
      maximumFeeUsd: "1",
      maximumFeeBps: 500,
      maximumSlippageBps: 100,
    },
    version: 1,
    openedAt: NOW.toISOString(),
    lastObservedAt: null,
    expiresAt: new Date(NOW.getTime() + 86_400_000).toISOString(),
    observeUntil: new Date(NOW.getTime() + 8 * 86_400_000).toISOString(),
    closedAt: null,
  };
}

function receiveReceipt() {
  return {
    receiptId: "00000000-0000-4000-8000-000000000051",
    receiveSessionId: receiveSession().receiveSessionId,
    variantId: "ingress_variant_review_12345678",
    asset: {
      networkId: "solana:mainnet",
      assetId: "11111111111111111111111111111111",
      decimals: 9,
    },
    destinationAddress: "9xQeWvG816bUx9EPfB1G6QxgXLKWMuD5YpLQwJwN6JY",
    rawAmount: "10000000",
    observationRevision: "solana_transfer_review_12345678",
    ledgerHeight: "92814235",
    observedAt: NOW.toISOString(),
    status: "review_required" as const,
    handling: "review_required" as const,
    childFundingOperationId: null,
    reviewContinuation: {
      version: 1 as const,
      kind: "convert" as const,
      label: "Review conversion",
      confirmation: "fresh_quote" as const,
    },
    reviewQuotePlan: {
      version: 1 as const,
      confirmedSourceAmount: {
        asset: {
          networkId: "solana:mainnet",
          assetId: "11111111111111111111111111111111",
          decimals: 9,
        },
        raw: "10000000",
      },
      requestedDestinationAmount: {
        asset: ASSET,
        raw: "900000",
      },
      venuePreparation: false,
    },
  };
}

function readyReceiveReceipt() {
  return {
    receiptId: "00000000-0000-4000-8000-000000000052",
    receiveSessionId: receiveSession().receiveSessionId,
    variantId: "ingress_variant_direct_12345678",
    asset: ASSET,
    destinationAddress: "0x0000000000000000000000000000000000000002",
    rawAmount: "2000000",
    observationRevision: "evm_transfer_ready_12345678",
    ledgerHeight: "92814236",
    observedAt: NOW.toISOString(),
    status: "ready" as const,
    handling: "direct" as const,
    childFundingOperationId: null,
  };
}

async function buildApp(overrides: Partial<FundingRouteDependencies> = {}) {
  const app = Fastify({ logger: false });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  const dependencies: FundingRouteDependencies = {
    authenticate: async (request) => {
      request.user = {
        id: USER_ID,
        privyUserId: "did:privy:test",
      } as NonNullable<typeof request.user>;
    },
    rateLimit: async () => true,
    capabilities: async () => ({
      fundingApiVersion: 1,
      receiveSessionsVersion: 1,
      creationMode: "on",
      destinationVenues: ["limitless", "polymarket"],
      supportedActionKinds: [
        "add_funds",
        "trade_shortfall",
        "convert_asset",
        "withdrawal",
        "redeem",
      ],
    }),
    registerWithdrawalDestination: async () => ({
      recipientId: "recipient_withdrawal_12345678",
      networkId: "evm:137",
      asset: ASSET,
      safeAddress: "0x000000…000001",
      addressFingerprint: "f".repeat(64),
      validatedAt: NOW.toISOString(),
      expiresAt: new Date(NOW.getTime() + 60_000).toISOString(),
      validationPolicyVersion: 1,
      replayed: false,
    }),
    revokeWithdrawalDestination: async (_, recipientId) => ({
      recipientId,
      revoked: true,
      revokedAt: NOW.toISOString(),
    }),
    destinations: async () => [destination()],
    receiveOptions: async () => ({
      revision: "r".repeat(64),
      expiresAt: "2026-07-24T12:05:00.000Z",
      receiveOptions: [
        {
          receiveOptionId: "receive_option_12345678",
          asset: { ...ASSET, symbol: "Token", name: "Token" },
          network: { networkId: ASSET.networkId, name: "Polygon" },
          ingressMethods: ["connected_wallet", "manual_receive"],
          handling: "direct",
          minimumDepositRaw: null,
          recommendedFor: ["crypto"],
          displayOrder: 0,
        },
      ],
    }),
    inspectPreparation: async () => preparation(),
    prepare: async () => preparationRun(),
    admitPreparationAction: async (_userId, input) => ({
      runId: input.runId,
      actionId: input.actionId,
      admitted: false,
      requestKeyMatches: false,
      action: null,
      executionKey: null,
      delivery: "client",
    }),
    preparationRun: async () => preparationRun(),
    reportPreparationAction: async () => ({
      ...preparationRun(),
      status: "submitted",
      actions: preparationRun().actions.map((attempt) => ({
        ...attempt,
        state: "submitted" as const,
        broadcastMayHaveOccurred: true,
        transactionReference: "0xtransaction_reference_12345678",
        report: {
          outcome: "submitted" as const,
          transactionReference: "0xtransaction_reference_12345678",
          networkFeeRaw: null,
        },
        reportedAt: NOW,
      })),
    }),
    reconcilePreparationRun: async () => ({
      ...preparationRun(),
      status: "succeeded",
      resolvedAt: NOW,
      actions: preparationRun().actions.map((attempt) => ({
        ...attempt,
        state: "succeeded" as const,
        resolvedAt: NOW,
      })),
    }),
    liquidity: async () => liquidity(),
    tradeShortfallPreflight: async () => ({
      additionalDestinationAmount: null,
      fundingRequired: true,
      liquidity: liquidity(),
    }),
    quote: async () => quote(),
    commit: async () => ({ operation: operation(), replayed: false }),
    operation: async () => operation(),
    operationSteps: async () => operationSteps(),
    consumerReservation: async () => null,
    operations: async () => [operation()],
    cancelOperation: async () => ({
      ...operation(),
      status: "cancelled",
      progressStage: "terminal",
      completedAt: NOW,
    }),
    prepareOperationAction: async () => ({
      attemptId: "attempt_id_12345678",
      action: preparedAction(),
      actionFingerprint: "c".repeat(64),
      controllerWalletRef: USER_ID,
      executorId: "wallet_profile_evm_v1",
      executionMode: "web_client",
      payerRequirement: "user",
      sponsorshipPolicyId: null,
    }),
    reportOperationAction: async () => ({
      accepted: true,
      stepState: "submitted",
    }),
    openReceiveSession: async () => ({
      session: receiveSession(),
      receipts: [],
      replayed: false,
    }),
    receiveSession: async () => ({
      session: receiveSession(),
      receipts: [],
      replayed: true,
    }),
    cancelReceiveSession: async () => ({
      session: {
        ...receiveSession(),
        status: "cancelled",
        closedAt: NOW.toISOString(),
      },
      receipts: [],
      replayed: false,
    }),
    reviewReceiveReceipt: async () => ({
      receipt: receiveReceipt(),
      quote: {
        ...quote(),
        consentMode: "explicit_economic_review",
      },
    }),
    commitReceiveReceiptReview: async () => ({
      operation: operation(),
      replayed: false,
    }),
    ...overrides,
  };
  registerFundingRoutes(app, dependencies);
  await app.ready();
  return app;
}

await test("funding capabilities publish the rollout contract", async () => {
  const app = await buildApp();
  try {
    const response = await app.inject({
      method: "GET",
      url: "/funding/capabilities",
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), {
      ok: true,
      fundingApiVersion: 1,
      limitlessGtcFundingOrderBinding: true,
      limitlessCollateralBuyPreparationVersion: 1,
      limitlessTakerSellFeePreparationVersion: 1,
      externalRedemptionApprovalVersion: 1,
      receiveSessionsVersion: 1,
      creationMode: "on",
      destinationVenues: ["limitless", "polymarket"],
      supportedActionKinds: [
        "add_funds",
        "trade_shortfall",
        "convert_asset",
        "withdrawal",
        "redeem",
      ],
    });
  } finally {
    await app.close();
  }
});

await test("funding routes derive ownership only from authenticated session", async () => {
  let observedUserId: string | null = null;
  const app = await buildApp({
    destinations: async (userId) => {
      observedUserId = userId;
      return [destination()];
    },
  });
  try {
    const response = await app.inject({
      method: "GET",
      url: "/funding/destinations?purpose=fund",
    });
    assert.equal(response.statusCode, 200);
    assert.equal(observedUserId, USER_ID);
    const body = response.json();
    assert.equal(
      body.options[0].destinationOptionId,
      destination().destinationOptionId,
    );
    assert.equal(
      JSON.stringify(body).includes(
        "0x00000000000000000000000000000000000000aa",
      ),
      false,
    );
  } finally {
    await app.close();
  }
});

await test("receive session opens without a requested amount", async () => {
  let observedUserId: string | null = null;
  let observedBody: unknown = null;
  const app = await buildApp({
    openReceiveSession: async (userId, request) => {
      observedUserId = userId;
      observedBody = request;
      return {
        session: receiveSession(),
        receipts: [],
        replayed: false,
      };
    },
  });
  try {
    const response = await app.inject({
      method: "POST",
      url: "/funding/receive-sessions",
      payload: {
        destinationOptionId: destination().destinationOptionId,
        venueBindingOptionId: destination().venueBindingOptionId,
        selectedReceiveTargetId: null,
      },
    });
    assert.equal(response.statusCode, 200);
    assert.equal(observedUserId, USER_ID);
    assert.deepEqual(observedBody, {
      destinationOptionId: destination().destinationOptionId,
      venueBindingOptionId: destination().venueBindingOptionId,
      selectedReceiveTargetId: null,
    });
    assert.equal(
      response.json().session.receiveSessionId,
      receiveSession().receiveSessionId,
    );
    assert.deepEqual(response.json().session.methods, receiveSession().methods);
    assert.equal("amount" in (observedBody as object), false);
  } finally {
    await app.close();
  }
});

await test("replayed receive session returns its existing canonical receipt", async () => {
  const app = await buildApp({
    openReceiveSession: async () => ({
      session: receiveSession(),
      receipts: [readyReceiveReceipt()],
      replayed: true,
    }),
  });
  try {
    const response = await app.inject({
      method: "POST",
      url: "/funding/receive-sessions",
      payload: {
        destinationOptionId: destination().destinationOptionId,
        venueBindingOptionId: destination().venueBindingOptionId,
        selectedReceiveTargetId: null,
      },
    });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().replayed, true);
    assert.equal(response.json().receipts[0].status, "ready");
    assert.equal(response.json().receipts[0].ledgerHeight, "92814236");
  } finally {
    await app.close();
  }
});

await test("receive options expose a token choice without destination internals", async () => {
  let observedUserId: string | null = null;
  const app = await buildApp({
    receiveOptions: async (userId) => {
      observedUserId = userId;
      return {
        revision: "r".repeat(64),
        expiresAt: "2026-07-24T12:05:00.000Z",
        receiveOptions: [
          {
            receiveOptionId: "receive_option_12345678",
            asset: { ...ASSET, symbol: "Token", name: "Token" },
            network: { networkId: ASSET.networkId, name: "Polygon" },
            ingressMethods: ["connected_wallet", "manual_receive"],
            handling: "automatic_conversion",
            minimumDepositRaw: null,
            recommendedFor: ["crypto"],
            displayOrder: 0,
          },
        ],
      };
    },
  });
  try {
    const response = await app.inject({
      method: "GET",
      url: "/funding/receive-options",
    });
    assert.equal(response.statusCode, 200);
    assert.equal(observedUserId, USER_ID);
    assert.deepEqual(response.json(), {
      ok: true,
      revision: "r".repeat(64),
      expiresAt: "2026-07-24T12:05:00.000Z",
      receiveOptions: [
        {
          receiveOptionId: "receive_option_12345678",
          asset: { ...ASSET, symbol: "Token", name: "Token" },
          network: { networkId: ASSET.networkId, name: "Polygon" },
          ingressMethods: ["connected_wallet", "manual_receive"],
          handling: "automatic_conversion",
          minimumDepositRaw: null,
          recommendedFor: ["crypto"],
          displayOrder: 0,
        },
      ],
    });
    assert.equal(
      JSON.stringify(response.json()).includes("binding_poly"),
      false,
    );
    assert.equal(
      JSON.stringify(response.json()).includes("destination_poly"),
      false,
    );
    assert.match(response.headers["cache-control"] ?? "", /private, no-store/);
  } finally {
    await app.close();
  }
});

await test("receive session opens from an opaque token choice", async () => {
  let observedBody: unknown = null;
  const app = await buildApp({
    openReceiveSession: async (_userId, request) => {
      observedBody = request;
      return {
        session: receiveSession(),
        receipts: [],
        replayed: false,
      };
    },
  });
  try {
    const response = await app.inject({
      method: "POST",
      url: "/funding/receive-sessions",
      payload: {
        receiveOptionId: "receive_option_12345678",
        idempotencyKey: "receive_option_open_12345678",
      },
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(observedBody, {
      receiveOptionId: "receive_option_12345678",
      idempotencyKey: "receive_option_open_12345678",
    });
  } finally {
    await app.close();
  }
});

await test("expired opaque receive choices return a refreshable 410", async () => {
  const app = await buildApp({
    openReceiveSession: async () => {
      throw new FundingPlannerError(
        "receive_option_expired",
        "selected receive option expired",
      );
    },
  });
  try {
    const response = await app.inject({
      method: "POST",
      url: "/funding/receive-sessions",
      payload: {
        receiveOptionId: "receive_option_12345678",
        idempotencyKey: "receive_option_open_12345678",
      },
    });
    assert.equal(response.statusCode, 410);
    assert.equal(response.json().code, "receive_option_expired");
  } finally {
    await app.close();
  }
});

await test("receive session rejects a mixed exact and opaque selection", async () => {
  const app = await buildApp();
  try {
    const response = await app.inject({
      method: "POST",
      url: "/funding/receive-sessions",
      payload: {
        receiveOptionId: "receive_option_12345678",
        destinationOptionId: destination().destinationOptionId,
        venueBindingOptionId: destination().venueBindingOptionId,
      },
    });
    assert.equal(response.statusCode, 400);
  } finally {
    await app.close();
  }
});

await test("receive channel conflicts use HTTP 409", async () => {
  const app = await buildApp({
    openReceiveSession: async () => {
      throw new FundingPlannerError(
        "receive_channel_conflict",
        "another channel owns the active receive session",
      );
    },
  });
  try {
    const response = await app.inject({
      method: "POST",
      url: "/funding/receive-sessions",
      payload: {
        destinationOptionId: destination().destinationOptionId,
        venueBindingOptionId: destination().venueBindingOptionId,
        selectedReceiveTargetId: null,
      },
    });
    assert.equal(response.statusCode, 409);
    assert.equal(response.json().code, "receive_channel_conflict");
    assert.equal("activeReceiveSessionId" in response.json(), false);
  } finally {
    await app.close();
  }
});

for (const code of [
  "receive_session_selection_conflict",
  "receive_session_idempotency_conflict",
] as const) {
  await test(`${code} uses HTTP 409`, async () => {
    const app = await buildApp({
      openReceiveSession: async () => {
        throw new FundingPlannerError(code, "opaque receive open conflicts");
      },
    });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/funding/receive-sessions",
        payload: {
          receiveOptionId: "receive_option_12345678",
          idempotencyKey: "receive_option_open_12345678",
        },
      });
      assert.equal(response.statusCode, 409);
      assert.equal(response.json().code, code);
    } finally {
      await app.close();
    }
  });
}

await test("exact receive selection conflicts return only the owned active session ID", async () => {
  const activeReceiveSessionId = "20000000-0000-4000-8000-000000000099";
  const app = await buildApp({
    openReceiveSession: async () => {
      throw new FundingReceiveSessionSelectionConflictError(
        activeReceiveSessionId,
        "another selected asset is already receiving funds for this destination",
      );
    },
  });
  try {
    const response = await app.inject({
      method: "POST",
      url: "/funding/receive-sessions",
      payload: {
        receiveOptionId: "receive_option_12345678",
        idempotencyKey: "receive_option_open_12345678",
      },
    });
    assert.equal(response.statusCode, 409);
    assert.deepEqual(response.json(), {
      error: "Receive options could not be prepared",
      code: "receive_session_selection_conflict",
      activeReceiveSessionId,
    });
  } finally {
    await app.close();
  }
});

await test("disabled receive destinations use HTTP 409", async () => {
  const app = await buildApp({
    openReceiveSession: async () => {
      throw new FundingPlannerError(
        "funding_policy_disabled",
        "receive destination is disabled",
      );
    },
  });
  try {
    const response = await app.inject({
      method: "POST",
      url: "/funding/receive-sessions",
      payload: {
        destinationOptionId: destination().destinationOptionId,
        venueBindingOptionId: destination().venueBindingOptionId,
        selectedReceiveTargetId: null,
      },
    });
    assert.equal(response.statusCode, 409);
    assert.equal(response.json().code, "funding_policy_disabled");
  } finally {
    await app.close();
  }
});

await test("receive session reads only through the authenticated owner", async () => {
  let observedUserId: string | null = null;
  const app = await buildApp({
    receiveSession: async (userId) => {
      observedUserId = userId;
      return {
        session: receiveSession(),
        receipts: [],
        replayed: true,
      };
    },
  });
  try {
    const response = await app.inject({
      method: "GET",
      url: `/funding/receive-sessions/${receiveSession().receiveSessionId}`,
    });
    assert.equal(response.statusCode, 200);
    assert.equal(observedUserId, USER_ID);
  } finally {
    await app.close();
  }
});

await test("receive session read returns a ready receipt with ledger identity", async () => {
  const app = await buildApp({
    receiveSession: async () => ({
      session: receiveSession(),
      receipts: [readyReceiveReceipt()],
      replayed: true,
    }),
  });
  try {
    const response = await app.inject({
      method: "GET",
      url: `/funding/receive-sessions/${receiveSession().receiveSessionId}`,
    });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().depositStatus, "observed");
    assert.equal(response.json().receipts[0].status, "ready");
    assert.equal(response.json().receipts[0].ledgerHeight, "92814236");
  } finally {
    await app.close();
  }
});

await test("receive read separates an expired address from an observed 12 USDC recovery", async () => {
  const session: FundingReceiveSession = {
    ...receiveSession(),
    status: "expired",
    closedAt: receiveSession().expiresAt,
  };
  const receipt = {
    ...readyReceiveReceipt(),
    asset: {
      networkId: "solana:mainnet",
      assetId: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      decimals: 6,
    },
    rawAmount: "12000000",
    status: "recovery_required" as const,
    handling: "automatic_conversion" as const,
    childFundingOperationId: null,
    sourceUnavailable: true as const,
    recoveryReason: "source_spent_after_receipt" as const,
  };
  let observed = true;
  const app = await buildApp({
    receiveSession: async () => ({
      session,
      receipts: observed ? [receipt] : [],
      replayed: true,
    }),
  });
  try {
    const read = () =>
      app.inject({
        method: "GET",
        url: `/funding/receive-sessions/${session.receiveSessionId}`,
      });
    const funded = await read();
    assert.equal(funded.statusCode, 200);
    assert.equal(funded.json().session.status, "expired");
    assert.equal(funded.json().depositStatus, "observed");
    assert.deepEqual(funded.json().receipts, [receipt]);
    observed = false;
    const empty = await read();
    assert.equal(empty.statusCode, 200);
    assert.equal(empty.json().session.status, "expired");
    assert.equal(empty.json().depositStatus, "not_observed");
    assert.deepEqual(empty.json().receipts, []);
  } finally {
    await app.close();
  }
});

await test("volatile receive receipt review uses the authenticated receipt identity", async () => {
  let observed: Readonly<{
    userId: string;
    sessionId: string;
    receiptId: string;
  }> | null = null;
  const app = await buildApp({
    reviewReceiveReceipt: async (userId, sessionId, receiptId) => {
      observed = { userId, sessionId, receiptId };
      return {
        receipt: receiveReceipt(),
        quote: quote(),
      };
    },
  });
  try {
    const response = await app.inject({
      method: "POST",
      url: `/funding/receive-sessions/${receiveSession().receiveSessionId}/receipts/${receiveReceipt().receiptId}/quote`,
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(observed, {
      userId: USER_ID,
      sessionId: receiveSession().receiveSessionId,
      receiptId: receiveReceipt().receiptId,
    });
    assert.equal(response.json().quote.consentMode, "explicit_economic_review");
    assert.equal(response.json().receipt.handling, "review_required");
    assert.equal(response.json().receipt.ledgerHeight, "92814235");
    assert.equal(
      response.json().receipt.reviewContinuation.confirmation,
      "fresh_quote",
    );
    assert.equal(
      response.json().receipt.reviewQuotePlan.requestedDestinationAmount.raw,
      "900000",
    );
  } finally {
    await app.close();
  }
});

await test("funding capacity conflicts keep the legacy code and give safe recovery steps", async () => {
  const reject = async () => {
    throw new FundingSourceCapacityChangedError("internal capacity detail");
  };
  const app = await buildApp({ quote: reject, commit: reject });
  try {
    for (const [url, payload] of [
      [
        "/funding/quotes",
        {
          liquidityProjectionId: liquidity().liquidityProjectionId,
          selectedSourceOptionId: "source_fixture_12345678",
          confirmedSourceAmount: null,
          requestedDestinationAmount: { asset: ASSET, raw: "1000000" },
        },
      ],
      [
        "/funding/operations",
        {
          quoteId: quote().quoteId,
          consentToken: quote().consentToken,
          idempotencyKey: "capacity_conflict_12345678",
        },
      ],
    ] as const) {
      const response = await app.inject({ method: "POST", url, payload });
      assert.equal(response.statusCode, 409);
      assert.equal(response.json().code, "quote_invalidated");
      assert.match(response.json().error, /Refresh your funding options/i);
      assert.doesNotMatch(response.body, /internal capacity detail/);
    }
  } finally {
    await app.close();
  }
});

await test("a Limitless allowance conflict is a pre-quote preparation instruction, not an order outcome", async () => {
  let failure = new LimitlessClobFeeError(
    "limitless_trade_validation_rejected",
    "Trading wallet approval is below the Buy amount.",
    409,
    undefined,
    {
      exchangeAddress: "unused_private_fixture",
      requiredRaw: "2000000",
      availableRaw: "1000000",
    },
  );
  const app = await buildApp({
    quote: async () => {
      throw failure;
    },
  });
  try {
    const request = {
      method: "POST" as const,
      url: "/funding/quotes",
      payload: {
        liquidityProjectionId: liquidity().liquidityProjectionId,
        selectedSourceOptionId: "source_fixture_12345678",
        confirmedSourceAmount: null,
        requestedDestinationAmount: { asset: ASSET, raw: "2000000" },
      },
    };
    const exchange = await app.inject(request);
    assert.equal(exchange.statusCode, 409);
    assert.deepEqual(exchange.json(), {
      error: failure.message,
      code: "limitless_trade_validation_rejected",
      recoveryAction: "prepare_limitless_buy",
    });
    assert.doesNotMatch(exchange.body, /unused_private_fixture/);
    failure = new LimitlessClobFeeError(
      "limitless_fee_module_approval_required",
      "Fee approval missing.",
      409,
    );
    assert.equal(
      (await app.inject(request)).json().recoveryAction,
      "prepare_limitless_buy",
    );
    failure = new LimitlessClobFeeError(
      "limitless_collateral_check_unavailable",
      "RPC unavailable.",
      503,
    );
    const unavailable = await app.inject(request);
    assert.equal(unavailable.statusCode, 503);
    assert.equal(unavailable.json().recoveryAction, undefined);
  } finally {
    await app.close();
  }
});

await test("volatile receive receipt commit remains on the standard operation contract", async () => {
  let observedRequest: unknown = null;
  const app = await buildApp({
    commitReceiveReceiptReview: async (
      userId,
      receiveSessionId,
      receiptId,
      request,
    ) => {
      observedRequest = { userId, receiveSessionId, receiptId, request };
      return { operation: operation(), replayed: false };
    },
  });
  try {
    const request = {
      quoteId: quote().quoteId,
      consentToken: quote().consentToken,
      idempotencyKey: "receive_review_commit_12345678",
    };
    const response = await app.inject({
      method: "POST",
      url: `/funding/receive-sessions/${receiveSession().receiveSessionId}/receipts/${receiveReceipt().receiptId}/commit`,
      payload: request,
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(observedRequest, {
      userId: USER_ID,
      receiveSessionId: receiveSession().receiveSessionId,
      receiptId: receiveReceipt().receiptId,
      request,
    });
    assert.equal(response.json().operation.operationId, operation().id);
  } finally {
    await app.close();
  }
});

await test("destinations accept short backend market references", async () => {
  let observedQuery:
    | Parameters<FundingRouteDependencies["destinations"]>[1]
    | undefined;
  const app = await buildApp({
    destinations: async (_userId, query) => {
      observedQuery = query;
      return [destination()];
    },
  });
  try {
    const response = await app.inject({
      method: "GET",
      url:
        "/funding/destinations?purpose=buy&marketContextId=561251" +
        "&controllerWalletRef=8571f3cb-381e-4e55-8f4c-ecc4c7f2abb9",
    });
    assert.equal(response.statusCode, 200);
    assert.equal(observedQuery?.marketContextId, "561251");
    assert.equal(
      observedQuery?.controllerWalletRef,
      "8571f3cb-381e-4e55-8f4c-ecc4c7f2abb9",
    );
  } finally {
    await app.close();
  }
});

await test("sell destination discovery forwards the owner-scoped position reference", async () => {
  const positionActionRef = "20000000-0000-4000-8000-000000000001";
  let observedQuery:
    | Parameters<FundingRouteDependencies["destinations"]>[1]
    | undefined;
  const app = await buildApp({
    destinations: async (_userId, query) => {
      observedQuery = query;
      return [destination()];
    },
  });
  try {
    const response = await app.inject({
      method: "GET",
      url:
        "/funding/destinations?purpose=sell&marketContextId=561251" +
        `&positionActionRef=${positionActionRef}`,
    });
    assert.equal(response.statusCode, 200);
    assert.equal(observedQuery?.purpose, "sell");
    assert.equal(observedQuery?.positionActionRef, positionActionRef);
    assert.deepEqual(response.json().sellReadiness, {
      status: "ready",
      reasonCodes: [],
    });
    assert.match(String(response.headers["x-hunch-request-id"]), /^req-/);
  } finally {
    await app.close();
  }
});

await test("empty SELL results preserve options and distinguish failed checks", async () => {
  const app = await buildApp({
    destinations: async (_userId, query, trace) => {
      if (trace) {
        trace.marketResolved = true;
        if (query.marketContextId === "1") {
          trace.failed = 1;
          trace.failureCodes = ["preparation_unavailable"];
        } else if (query.marketContextId === "2") trace.marketResolved = false;
        else {
          trace.failed = 1;
          trace.failureCodes = ["binding_mismatch"];
        }
      }
      return [];
    },
  });
  try {
    for (const [marketContextId, reason] of [
      ["1", "sell_inspection_unavailable"],
      ["2", "sell_market_unresolved"],
      ["3", "position_owner_mismatch"],
    ]) {
      const response = await app.inject(
        `/funding/destinations?purpose=sell&marketContextId=${marketContextId}`,
      );
      assert.equal(response.statusCode, 200);
      assert.deepEqual(response.json(), {
        ok: true,
        options: [],
        sellReadiness: { status: "unavailable", reasonCodes: [reason] },
      });
    }
    const legacy = await app.inject("/funding/destinations");
    assert.deepEqual(legacy.json(), { ok: true, options: [] });
  } finally {
    await app.close();
  }
});

await test("SELL diagnostics do not claim readiness when multiple wallets are selectable", async () => {
  const app = await buildApp({
    destinations: async () => [destination(), destination()],
  });
  try {
    const response = await app.inject("/funding/destinations?purpose=sell");
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().options.length, 2);
    assert.deepEqual(response.json().sellReadiness, {
      status: "selection_required",
      reasonCodes: ["sell_destination_ambiguous"],
    });
  } finally {
    await app.close();
  }
});

await test("SELL retains legacy explicit transfer flow in options but distinguishes it in diagnostics", async () => {
  const app = await buildApp({
    destinations: async (_userId, _query, trace) => {
      if (trace) trace.positionTransferRequired = true;
      return [destination()];
    },
  });
  try {
    const response = await app.inject("/funding/destinations?purpose=sell");
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().options[0].preparationStatus, "ready");
    assert.deepEqual(response.json().sellReadiness, {
      status: "setup_required",
      reasonCodes: ["position_funder_transfer_required"],
    });
  } finally {
    await app.close();
  }
});

await test("Polymarket submission failures use correlated, redacted request logging", async () => {
  const lines: string[] = [];
  const app = Fastify({
    logger: { stream: { write: (line) => lines.push(line) } },
  });
  app.setErrorHandler((err, req, reply) => {
    req.log.error({ err }, "submit exception");
    reply.code(500).send({ ok: false });
  });
  const secret = "private-wallet-or-upstream-value";
  app.post("/order", async (req) => {
    req.log = polymarketOrderSubmitLogger(req.log, "user-uuid", undefined);
    req.log.warn(
      {
        signer: secret,
        upstreamMessage: secret,
        error: new Error(secret),
        input: {
          userId: secret,
          body: secret,
          data: { walletAddress: secret },
        },
      },
      "upstream rejection",
    );
    throw new TradingServiceError({
      code: "quote_unavailable",
      message: secret,
    });
  });
  try {
    await app.inject({ method: "POST", url: "/order" });
    const events = lines
      .map((line) => JSON.parse(line))
      .filter((event) => event.stage === "polymarket_order_submit");
    assert.equal(events.length, 2);
    assert.match(events[0].accountKey, /^trade_[0-9a-f]{32}$/);
    assert.equal(events[0].reqId, events[1].reqId);
    assert.equal(events[1].err.code, "quote_unavailable");
    assert.equal(events[0].error.code, "polymarket_submit_interrupted");
    assert.ok(!lines.join("").includes(secret));
  } finally {
    await app.close();
  }
});

await test("sanitized funding validation errors remain serializable", () => {
  assert.doesNotThrow(() =>
    fundingValidationErrorResponseSchema.parse({
      statusCode: 400,
      code: "FST_ERR_VALIDATION",
      error: "Bad Request",
    }),
  );
  assert.doesNotThrow(() =>
    fundingValidationErrorResponseSchema.parse({
      error: "Invalid request",
    }),
  );
});

await test("standard auth errors remain serializable", async () => {
  const app = await buildApp({
    authenticate: async (_request, reply) =>
      reply
        .code(401)
        .send({ error: "Missing or invalid authorization header" }),
  });
  try {
    const response = await app.inject({
      method: "GET",
      url: "/funding/operations?limit=25",
    });
    assert.equal(response.statusCode, 401);
    assert.deepEqual(response.json(), {
      error: "Missing or invalid authorization header",
    });
  } finally {
    await app.close();
  }
});

await test("withdrawal capacity binds the authenticated owner and rejects client authority", async () => {
  const recipientId = "11111111-1111-4111-8111-111111111111";
  let calls = 0;
  const app = await buildApp({
    withdrawalCapacity: async (userId, input) => {
      assert.equal(userId, USER_ID);
      assert.equal(input.componentId, "asset_sol");
      assert.equal(input.recipientId, recipientId);
      if (calls > 0) assert.equal(input.requestedSourceRaw, "3280121");
      calls++;
      return {
        ...input,
        maximumSourceRaw: "3275121",
        sourceAmountRaw: "3275121",
        networkFeeRaw: "5000",
        accountRentRaw: "0",
        payer: "user",
        reasonCodes: [],
        expiresAt: new Date(NOW.getTime() + 15000).toISOString(),
      };
    },
  });
  try {
    const response = await app.inject({
      method: "POST",
      url: "/funding/withdrawal-capacity",
      payload: { componentId: "asset_sol", recipientId },
    });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().maximumSourceRaw, "3275121");
    const normalized = await app.inject({
      method: "POST",
      url: "/funding/withdrawal-capacity",
      payload: {
        componentId: "asset_sol",
        recipientId,
        requestedSourceRaw: "3280121",
      },
    });
    assert.equal(normalized.statusCode, 200);
    assert.equal(normalized.json().sourceAmountRaw, "3275121");
    for (const requestedSourceRaw of ["0", "-1", "1.2", "9".repeat(21)]) {
      const malformed = await app.inject({
        method: "POST",
        url: "/funding/withdrawal-capacity",
        payload: { componentId: "asset_sol", recipientId, requestedSourceRaw },
      });
      assert.equal(malformed.statusCode, 400);
    }
    const invalid = await app.inject({
      method: "POST",
      url: "/funding/withdrawal-capacity",
      payload: { componentId: "asset_sol", recipientId, sponsor: true },
    });
    assert.equal(invalid.statusCode, 400);
    assert.equal(calls, 2);
  } finally {
    await app.close();
  }
});

await test("withdrawal registration is owner-scoped and never echoes the raw address", async () => {
  const rawAddress = "0x0000000000000000000000000000000000000001";
  let observed:
    | Readonly<{
        userId: string;
        request: Readonly<{
          asset: typeof ASSET;
          address: string;
        }>;
      }>
    | undefined;
  const app = await buildApp({
    registerWithdrawalDestination: async (userId, request) => {
      observed = {
        userId,
        request: {
          asset: request.asset as typeof ASSET,
          address: request.address,
        },
      };
      return {
        recipientId: "recipient_withdrawal_12345678",
        networkId: request.asset.networkId,
        asset: request.asset,
        safeAddress: "0x000000…000001",
        addressFingerprint: "f".repeat(64),
        validatedAt: NOW.toISOString(),
        expiresAt: new Date(NOW.getTime() + 60_000).toISOString(),
        validationPolicyVersion: 1,
        replayed: false,
      };
    },
  });
  try {
    const response = await app.inject({
      method: "POST",
      url: "/funding/withdrawal-destinations",
      payload: { asset: ASSET, address: rawAddress },
    });
    assert.equal(response.statusCode, 200);
    assert.equal(observed?.userId, USER_ID);
    assert.deepEqual(observed?.request, {
      asset: ASSET,
      address: rawAddress,
    });
    const body = response.json();
    assert.equal(body.recipientId, "recipient_withdrawal_12345678");
    assert.equal(body.safeAddress, "0x000000…000001");
    assert.equal(Object.hasOwn(body, "address"), false);
    assert.notEqual(body.safeAddress, rawAddress);
  } finally {
    await app.close();
  }
});

await test("withdrawal registration rejects client authority fields", async () => {
  let called = false;
  const app = await buildApp({
    registerWithdrawalDestination: async () => {
      called = true;
      throw new Error("unreachable");
    },
  });
  try {
    const response = await app.inject({
      method: "POST",
      url: "/funding/withdrawal-destinations",
      payload: {
        asset: ASSET,
        address: "0x0000000000000000000000000000000000000001",
        userId: "attacker-selected-owner",
        validated: true,
      },
    });
    assert.equal(response.statusCode, 400);
    assert.equal(called, false);
  } finally {
    await app.close();
  }
});

await test("withdrawal revocation is owner-scoped and typed failures stay fail closed", async () => {
  let observed: Readonly<{ userId: string; recipientId: string }> | undefined;
  const app = await buildApp({
    revokeWithdrawalDestination: async (userId, recipientId) => {
      observed = { userId, recipientId };
      throw new WithdrawalDestinationError(
        "withdrawal_destination_not_found",
        "not owned",
      );
    },
  });
  try {
    const recipientId = "recipient_withdrawal_12345678";
    const response = await app.inject({
      method: "DELETE",
      url: `/funding/withdrawal-destinations/${recipientId}`,
    });
    assert.equal(response.statusCode, 404);
    assert.deepEqual(observed, { userId: USER_ID, recipientId });
    assert.equal(response.json().code, "withdrawal_destination_not_found");
  } finally {
    await app.close();
  }
});

await test("liquidity rejects provider and raw destination authority fields", async () => {
  let calls = 0;
  const app = await buildApp({
    liquidity: async () => {
      calls += 1;
      return liquidity();
    },
  });
  try {
    const response = await app.inject({
      method: "POST",
      url: "/funding/liquidity",
      payload: {
        purpose: "add_funds",
        requestedDestinationAmount: { asset: ASSET, raw: "1000000" },
        confirmedSourceAmount: null,
        marketContextId: null,
        destinationOptionId: "destination_poly_12345678",
        withdrawalRecipientId: null,
        venueBindingOptionId: null,
        maxFeeUsd: null,
        maxSlippageBps: null,
        deadline: null,
        providerId: "relay",
        destinationAddress: "0x00000000000000000000000000000000000000aa",
      },
    });
    assert.equal(response.statusCode, 400);
    assert.equal(calls, 0);
  } finally {
    await app.close();
  }
});

await test("liquidity response preserves quote binding and unavailable optional advice", async () => {
  const app = await buildApp({
    liquidity: async () => ({
      ...liquidityWithQuoteAmountBinding(),
      marketBuySuggestionUnavailable: true,
    }),
  });
  try {
    const response = await app.inject({
      method: "POST",
      url: "/funding/liquidity",
      payload: {
        purpose: "add_funds",
        requestedDestinationAmount: { asset: ASSET, raw: "1000000" },
        confirmedSourceAmount: null,
        marketContextId: null,
        destinationOptionId: "destination_poly_12345678",
        withdrawalRecipientId: null,
        venueBindingOptionId: null,
        maxFeeUsd: null,
        maxSlippageBps: null,
        deadline: null,
      },
    });

    assert.equal(response.statusCode, 200);
    assert.equal(
      response.json().liquidity.marketBuySuggestionUnavailable,
      true,
    );
    assert.deepEqual(
      response.json().liquidity.sourceOptions[0].quoteAmountBinding,
      {
        confirmedSourceAmount: null,
        requestedDestinationAmount: { asset: ASSET, raw: "1000000" },
      },
    );
  } finally {
    await app.close();
  }
});

const iosAgent = (build: number) =>
  `Hunch/${build} CFNetwork/3896.200.61 Darwin/27.2.0`;

await test("Limitless Max does not suggest a sub-dollar order to incompatible iOS forms", async () => {
  const projection = {
    ...liquidity(),
    venueId: "limitless",
    suggestedMarketBuy: {
      originalAmountUsdCents: 108,
      amountUsdCents: 81,
      expiresAt: liquidity().expiresAt,
    },
  };
  const app = await buildApp({ liquidity: async () => projection });
  const read = async (agent: string) => {
    const response = await app.inject({
      method: "POST",
      url: "/funding/liquidity",
      headers: { "user-agent": agent },
      payload: {
        purpose: "trade_shortfall",
        marketBuyAmountUsdCents: 108,
        marketBuySlippageBps: 500,
        requestedDestinationAmount: { asset: ASSET, raw: "1134000" },
        confirmedSourceAmount: null,
        marketContextId: "token-yes",
        consumerIntent: {
          venueId: "limitless",
          marketId: "limitless:123",
          marketContextId: "token-yes",
          side: "BUY",
          spend: { asset: ASSET, raw: "1080000" },
        },
        destinationOptionId: projection.destinationOptionId,
        withdrawalRecipientId: null,
        venueBindingOptionId: projection.venueBindingOptionId,
        maxFeeUsd: null,
        maxSlippageBps: null,
        deadline: null,
      },
    });
    assert.equal(response.statusCode, 200, response.body);
    return response.json().liquidity;
  };
  try {
    const { suggestedMarketBuy, ...withoutHint } = projection;
    for (const build of [87, 88, 89]) {
      assert.deepEqual(await read(iosAgent(build)), withoutHint);
    }
    assert.deepEqual(await read("Mozilla/5.0"), projection);
    assert.deepEqual(await read(iosAgent(90)), projection);
    suggestedMarketBuy.amountUsdCents = 99;
    assert.deepEqual(await read(iosAgent(89)), withoutHint);
    suggestedMarketBuy.amountUsdCents = 100;
    assert.deepEqual(await read(iosAgent(89)), projection);
  } finally {
    await app.close();
  }
});

await test("MAR52: an unaffordable quote plus fee warning still offers Add funds on iOS 89", async () => {
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const [baseOption] = liquidityWithQuoteAmountBinding().sourceOptions;
  assert.ok(baseOption);
  const source = {
    ...baseOption,
    selectable: false,
    recommended: false,
    experienceMode: "unavailable" as const,
    minimumDestination: { asset: ASSET, raw: "649" },
    expectedDestination: { asset: ASSET, raw: "655" },
    expiresAt,
    reasonCodes: ["funding_cost_warning", "minimum_output_not_met"] as const,
  };
  const initial: IntentLiquidityProjection = {
    ...liquidity(),
    marketContextId: CONSUMER_INTENT.marketContextId,
    mode: "unavailable",
    requestedCollateralRaw: "1010000",
    availableNowRaw: "4306",
    shortfallRaw: "1005694",
    reasonCodes: ["provider_quote_rejected", "insufficient_liquidity"],
    expiresAt,
    sourceOptions: [source],
  };
  let projection = initial;
  const app = await buildApp({ liquidity: async () => projection });
  const read = async (agent: string) => {
    const response = await app.inject({
      method: "POST",
      url: "/funding/liquidity",
      headers: { "user-agent": agent },
      payload: {
        purpose: "trade_shortfall",
        marketContextId: initial.marketContextId,
        marketBuyAmountUsdCents: 100,
        marketBuySlippageBps: 100,
        requestedDestinationAmount: { asset: ASSET, raw: "1010000" },
        confirmedSourceAmount: null,
        consumerIntent: {
          venueId: "polymarket",
          marketId: CONSUMER_INTENT.marketId,
          marketContextId: initial.marketContextId,
          side: "BUY",
          spend: { asset: ASSET, raw: "1010000" },
        },
        destinationOptionId: initial.destinationOptionId,
        withdrawalRecipientId: null,
        venueBindingOptionId: initial.venueBindingOptionId,
        maxFeeUsd: null,
        maxSlippageBps: null,
        deadline: null,
      },
    });
    assert.equal(response.statusCode, 200, response.body);
    return response.json().liquidity;
  };
  try {
    assert.deepEqual(await read(iosAgent(89)), {
      ...initial,
      sourceOptions: [{ ...source, reasonCodes: ["minimum_output_not_met"] }],
    });
    assert.deepEqual(await read("Mozilla/5.0"), initial);
    assert.deepEqual(await read(iosAgent(90)), initial);
    for (const change of [
      { completeness: "partial" },
      { freshness: "stale" },
      { reasonCodes: [...initial.reasonCodes, "rpc_unavailable"] },
      { sourceOptions: [{ ...source, expiresAt: NOW.toISOString() }] },
      { sourceOptions: [{ ...source, selectable: true }] },
      {
        sourceOptions: [
          {
            ...source,
            minimumDestination: { asset: ASSET, raw: initial.shortfallRaw },
          },
        ],
      },
      {
        sourceOptions: [
          {
            ...source,
            reasonCodes: [...source.reasonCodes, "fee_limit_exceeded"],
          },
        ],
      },
    ] satisfies Partial<IntentLiquidityProjection>[]) {
      projection = { ...initial, ...change };
      assert.deepEqual(await read(iosAgent(89)), projection);
    }
  } finally {
    await app.close();
  }
});

await test("trade shortfall liquidity forwards the selected controller wallet", async () => {
  const controllerWalletRef = "20000000-0000-4000-8000-000000000002";
  let observedControllerWalletRef: string | null | undefined;
  const app = await buildApp({
    liquidity: async (_userId, request) => {
      observedControllerWalletRef = request.controllerWalletRef;
      return liquidity();
    },
  });
  try {
    const response = await app.inject({
      method: "POST",
      url: "/funding/liquidity",
      payload: {
        purpose: "trade_shortfall",
        requestedDestinationAmount: { asset: ASSET, raw: "1000000" },
        confirmedSourceAmount: null,
        marketContextId: "token-yes",
        consumerIntent: {
          venueId: "polymarket",
          marketId: "polymarket:market-1",
          marketContextId: "token-yes",
          side: "BUY",
          spend: { asset: ASSET, raw: "990000" },
        },
        destinationOptionId: "destination_poly_12345678",
        withdrawalRecipientId: null,
        venueBindingOptionId: "binding_poly_12345678",
        controllerWalletRef,
        maxFeeUsd: null,
        maxSlippageBps: null,
        deadline: null,
      },
    });
    assert.equal(response.statusCode, 200);
    assert.equal(observedControllerWalletRef, controllerWalletRef);
  } finally {
    await app.close();
  }
});

await test("trusted trade preflight owns the derived shortfall", async () => {
  const controllerWalletRef = "20000000-0000-4000-8000-000000000002";
  let observedUserId: string | null = null;
  let observedRequest: unknown = null;
  const app = await buildApp({
    tradeShortfallPreflight: async (userId, request) => {
      observedUserId = userId;
      observedRequest = request;
      return {
        additionalDestinationAmount: { asset: ASSET, raw: "500000" },
        fundingRequired: true,
        liquidity: liquidity(),
      };
    },
  });
  try {
    const payload = {
      purpose: "trade_shortfall",
      requestedDestinationAmount: { asset: ASSET, raw: "14201601" },
      confirmedSourceAmount: null,
      marketContextId: "token-yes",
      consumerIntent: {
        venueId: "polymarket",
        marketId: "polymarket:market-1",
        marketContextId: "token-yes",
        side: "BUY",
        spend: { asset: ASSET, raw: "14201601" },
      },
      destinationOptionId: "destination_poly_12345678",
      withdrawalRecipientId: null,
      venueBindingOptionId: "binding_poly_12345678",
      controllerWalletRef,
      maxFeeUsd: null,
      maxSlippageBps: null,
      deadline: null,
    };
    const response = await app.inject({
      method: "POST",
      url: "/funding/trade-shortfall-preflight",
      payload,
    });
    assert.equal(response.statusCode, 200);
    assert.equal(observedUserId, USER_ID);
    assert.deepEqual(observedRequest, payload);
    assert.equal(response.json().additionalDestinationAmount.raw, "500000");
    assert.equal(response.json().fundingRequired, true);
  } finally {
    await app.close();
  }
});

await test("trusted trade preflight rejects non-trade input before planning", async () => {
  let calls = 0;
  const app = await buildApp({
    tradeShortfallPreflight: async () => {
      calls += 1;
      return {
        additionalDestinationAmount: null,
        fundingRequired: true,
        liquidity: liquidity(),
      };
    },
  });
  try {
    const response = await app.inject({
      method: "POST",
      url: "/funding/trade-shortfall-preflight",
      payload: {
        purpose: "add_funds",
        requestedDestinationAmount: { asset: ASSET, raw: "1000000" },
        confirmedSourceAmount: null,
        marketContextId: null,
        destinationOptionId: "destination_poly_12345678",
        withdrawalRecipientId: null,
        venueBindingOptionId: null,
        controllerWalletRef: "20000000-0000-4000-8000-000000000002",
        maxFeeUsd: null,
        maxSlippageBps: null,
        deadline: null,
      },
    });
    assert.equal(response.statusCode, 400);
    assert.equal(calls, 0);
  } finally {
    await app.close();
  }
});

await test("typed source-selection failures remain fail closed", async () => {
  const app = await buildApp({
    quote: async () => {
      throw new FundingPlannerError("source_not_selected", "source is absent");
    },
  });
  try {
    const response = await app.inject({
      method: "POST",
      url: "/funding/quotes",
      payload: {
        liquidityProjectionId:
          "projection_00000000-0000-4000-8000-000000000001",
        selectedSourceOptionId: "source_option_12345678",
        confirmedSourceAmount: null,
        requestedDestinationAmount: { asset: ASSET, raw: "1000000" },
      },
    });
    assert.equal(response.statusCode, 409);
    assert.equal(response.json().code, "source_not_selected");
  } finally {
    await app.close();
  }
});

await test("preparation inspection is account-bound and returns sanitized evidence", async () => {
  let observedUserId: string | null = null;
  let observedPositionActionRef: string | null | undefined;
  let observedControllerWalletRef: string | null | undefined;
  const positionActionRef = "20000000-0000-4000-8000-000000000001";
  const controllerWalletRef = "20000000-0000-4000-8000-000000000002";
  const app = await buildApp({
    inspectPreparation: async (userId, request) => {
      observedUserId = userId;
      observedPositionActionRef = request.positionActionRef;
      observedControllerWalletRef = request.controllerWalletRef;
      return preparation();
    },
  });
  try {
    const response = await app.inject({
      method: "POST",
      url: "/funding/preparation/inspect",
      payload: {
        venueBindingOptionId: "binding_poly_12345678",
        purpose: "fund",
        marketContextId: null,
        marketClass: null,
        positionActionRef,
        controllerWalletRef,
      },
    });
    assert.equal(response.statusCode, 200);
    assert.equal(observedUserId, USER_ID);
    assert.equal(observedPositionActionRef, positionActionRef);
    assert.equal(observedControllerWalletRef, controllerWalletRef);
    assert.equal(
      response.json().preparation.inspectionRevision,
      "inspection_poly_runtime_12345678",
    );
  } finally {
    await app.close();
  }
});

await test("preparation rejects stale revisions before action construction", async () => {
  let observedPositionActionRef: string | null | undefined;
  let observedControllerWalletRef: string | null | undefined;
  const positionActionRef = "20000000-0000-4000-8000-000000000001";
  const controllerWalletRef = "20000000-0000-4000-8000-000000000002";
  const app = await buildApp({
    prepare: async (_userId, request) => {
      observedPositionActionRef = request.positionActionRef;
      observedControllerWalletRef = request.controllerWalletRef;
      throw new PreparationContractError(
        "evidence_stale",
        "inspection changed",
      );
    },
  });
  try {
    const response = await app.inject({
      method: "POST",
      url: "/funding/preparation/prepare",
      payload: {
        venueBindingOptionId: "binding_poly_12345678",
        purpose: "fund",
        marketContextId: null,
        marketClass: null,
        positionActionRef,
        controllerWalletRef,
        operationId: "operation_prepare_12345678",
        expectedInspectionRevision: "inspection_poly_runtime_12345678",
      },
    });
    assert.equal(response.statusCode, 409);
    assert.equal(response.json().code, "evidence_stale");
    assert.equal(observedPositionActionRef, positionActionRef);
    assert.equal(observedControllerWalletRef, controllerWalletRef);
  } finally {
    await app.close();
  }
});

await test("preparation creates a durable server run without a client operation id", async () => {
  let observedOperationId: string | undefined;
  const app = await buildApp({
    prepare: async (_userId, request) => {
      observedOperationId = request.operationId;
      return preparationRun();
    },
  });
  try {
    const response = await app.inject({
      method: "POST",
      url: "/funding/preparation/prepare",
      payload: {
        venueBindingOptionId: "binding_poly_12345678",
        purpose: "fund",
        marketContextId: null,
        marketClass: null,
        controllerWalletRef: USER_ID,
        expectedInspectionRevision: "inspection_poly_runtime_12345678",
      },
    });
    assert.equal(response.statusCode, 200);
    assert.equal(observedOperationId, undefined);
    assert.equal(response.json().runId, preparationRun().runId);
    assert.equal(response.json().status, "action_required");
    assert.equal(response.json().actionAttempts.length, 1);
  } finally {
    await app.close();
  }
});

await test("admission protocol hides execution payload and private journal from prepare and GET", async () => {
  const base = preparationRun();
  const protocolRun = {
    ...base,
    request: {
      ...base.request,
      executionJournal: { version: 1 as const, admissions: {} },
    },
  };
  let requestedVersion: 1 | undefined;
  const app = await buildApp({
    prepare: async (_owner, input) => {
      requestedVersion = input.admissionProtocolVersion;
      return protocolRun;
    },
    preparationRun: async () => protocolRun,
  });
  try {
    const prepared = await app.inject({
      method: "POST",
      url: "/funding/preparation/prepare",
      payload: {
        venueBindingOptionId: base.request.venueBindingOptionId,
        purpose: "fund",
        marketContextId: null,
        marketClass: null,
        expectedInspectionRevision: base.inspectionRevision,
        admissionProtocolVersion: 1,
      },
    });
    assert.equal(prepared.statusCode, 200);
    assert.equal(requestedVersion, 1);
    for (const response of [
      prepared,
      await app.inject({
        method: "GET",
        url: `/funding/preparation/runs/${base.runId}`,
      }),
    ]) {
      assert.equal(response.statusCode, 200);
      assert.equal(response.json().admissionProtocolVersion, 1);
      assert.deepEqual(response.json().actions, []);
      assert.equal(response.json().actionAttempts[0]?.action, null);
      assert.doesNotMatch(
        response.body,
        /executionJournal|keyHash|senderWalletId/,
      );
    }
  } finally {
    await app.close();
  }
});

await test("same-amount iOS review can leave an expired connect journal without rewriting dispatch evidence", async () => {
  const base = preparationRun();
  const signer = "0x1111111111111111111111111111111111111111";
  const [attempt] = base.actions;
  assert.ok(attempt);
  const connect: FundingPreparationRun = {
    ...base,
    status: "ambiguous",
    request: {
      ...base.request,
      purpose: "buy",
      marketContextId: "limitless:485962",
      limitlessMarketBuyRaw: "1770000",
      executionJournal: {
        version: 1,
        admissions: {
          [attempt.actionId]: {
            id: "local",
            keyHash: "private",
            delivery: "client",
            phase: "reported",
            signer,
            createdAt: NOW.toISOString(),
          },
        },
      },
    },
    actions: [
      {
        ...attempt,
        state: "ambiguous",
        broadcastMayHaveOccurred: true,
        reportedAt: NOW,
        report: { outcome: "ambiguous" },
        action: {
          kind: "signature",
          actionId: attempt.actionId,
          networkId: "evm:8453",
          signerWalletId: stableWalletOpaqueId({
            walletType: "ethereum",
            networkId: "evm:8453",
            address: signer,
          }),
          payloadKind: "personal_message",
          payload: {
            authorizationRequest: {
              id: "limitless-connect",
              input: { body: { method: "personal_sign", address: signer } },
            },
          },
        },
      },
    ],
  };
  let served = connect;
  const app = await buildApp({
    preparationRun: async () => served,
    reconcilePreparationRun: async () => served,
    prepare: async () => {
      throw new Error("read must not prepare a new run");
    },
  });
  const read = async (reconcile: boolean, agent = iosAgent(89)) => {
    const url = "/funding/preparation/runs/" + base.runId;
    const result = await app.inject({
      method: reconcile ? "POST" : "GET",
      url: reconcile ? url + "/reconcile" : url,
      headers: { "user-agent": agent },
      ...(reconcile ? { payload: {} } : {}),
    });
    assert.equal(result.statusCode, 200, result.body);
    return result.json();
  };
  try {
    for (const retired of [false, true]) {
      served = {
        ...connect,
        request: {
          ...connect.request,
          retiredForApprovalReplacement: retired ? true : undefined,
        },
      };
      for (const reconcile of [false, true]) {
        const view = await read(reconcile);
        assert.equal(view.status, "expired");
        assert.equal(view.journalStatus, "ambiguous");
        assert.equal(view.actionAttempts[0].state, "ambiguous");
        assert.equal(view.actionAttempts[0].broadcastMayHaveOccurred, true);
        assert.equal(view.actionAttempts[0].nonDispatchProven, undefined);
        assert.deepEqual(view.actions, []);
        assert.equal(
          (await read(reconcile, "Mozilla/5.0")).status,
          "ambiguous",
        );
      }
    }
    served = { ...connect, expiresAt: new Date(Date.now() + 60_000) };
    assert.equal((await read(false)).status, "ambiguous");
    const [signature] = connect.actions;
    assert.ok(signature);
    served = {
      ...connect,
      actions: [{ ...signature, transactionReference: "recorded" }],
    };
    assert.equal((await read(false)).status, "ambiguous");
  } finally {
    await app.close();
  }
});

await test("incompatible iOS Safe buys stop before a wallet grant; other clients and actions are unchanged", async () => {
  const base = preparationRun();
  const safe = {
    kind: "external_handoff",
    actionId: preparedAction().actionId,
    handoffKind: "polymarket_proxy_execute",
    networkId: "evm:137",
    actorWalletId: "wallet_poly_runtime_12345678",
    payload: { topology: "safe_1_1" },
  } as const;
  let action: NormalizedAction = safe;
  const app = await buildApp({
    prepare: async (_owner, _input, validate) => {
      validate?.([action]);
      return base;
    },
  });
  const prepare = (agent: string, purpose = "buy") =>
    app.inject({
      method: "POST",
      url: "/funding/preparation/prepare",
      headers: { "user-agent": agent },
      payload: {
        venueBindingOptionId: base.request.venueBindingOptionId,
        purpose,
        marketContextId: "polymarket:7494902",
        marketClass: null,
        expectedInspectionRevision: base.inspectionRevision,
        admissionProtocolVersion: 1,
      },
    });
  try {
    for (const build of [87, 88, 89]) {
      const response = await prepare(iosAgent(build));
      assert.equal(response.statusCode, 409);
      assert.equal(response.json().code, "preparation_unavailable");
      assert.match(response.json().error, /Hunch web app/);
      assert.doesNotMatch(response.body, /executionKey|runId|wallet_poly/);
    }
    for (const agent of [
      "Mozilla/5.0",
      iosAgent(90),
      "Hunch/890 CFNetwork/1",
    ]) {
      assert.equal((await prepare(agent)).statusCode, 200);
    }
    assert.equal((await prepare(iosAgent(89), "sell")).statusCode, 200);
    action = { ...safe, payload: { topology: "deposit_wallet" } };
    assert.equal((await prepare(iosAgent(89))).statusCode, 200);
    action = preparedAction();
    assert.equal((await prepare(iosAgent(89))).statusCode, 200);
  } finally {
    await app.close();
  }
});

await test("admission derives its owner from auth and rejects execution authority fields", async () => {
  const base = preparationRun();
  const action = preparedAction();
  let observedOwner: string | null = null;
  const app = await buildApp({
    admitPreparationAction: async (owner, input) => {
      observedOwner = owner;
      return {
        runId: input.runId,
        actionId: input.actionId,
        admitted: true,
        requestKeyMatches: true,
        action,
        executionKey: "scoped_execution_12345678",
        delivery: "client",
      };
    },
  });
  try {
    const url = `/funding/preparation/runs/${base.runId}/actions/${action.actionId}/admit`;
    const response = await app.inject({
      method: "POST",
      url,
      payload: { requestKey: "a".repeat(32) },
    });
    assert.equal(response.statusCode, 200);
    assert.equal(observedOwner, USER_ID);
    assert.equal(response.json().action.actionId, action.actionId);
    assert.doesNotMatch(response.body, /keyHash|"requestKey":/);
    for (const extra of [
      { userId: USER_ID },
      { executionMode: "web_client" },
      { signer: "0xattacker" },
      { action },
      { executionJournal: { version: 1 } },
    ])
      assert.equal(
        (
          await app.inject({
            method: "POST",
            url,
            payload: { requestKey: "a".repeat(32), ...extra },
          })
        ).statusCode,
        400,
      );
  } finally {
    await app.close();
  }
});

await test("expired Limitless SELL recovery hides the executable approval on both status routes", async () => {
  const fresh = preparationRun();
  const approval = fresh.actions[0];
  assert.ok(approval);
  assert.equal(approval.action.kind, "evm_transaction");
  const data = new Interface([
    "function setApprovalForAll(address,bool)",
  ]).encodeFunctionData("setApprovalForAll", [ASSET.assetId, true]);
  const run = {
    ...fresh,
    status: "ambiguous" as const,
    expiresAt: new Date(0),
    request: {
      ...fresh.request,
      purpose: "sell" as const,
      executionJournal: { version: 1 as const, admissions: {} },
    },
    actions: [
      {
        ...approval,
        state: "ambiguous" as const,
        broadcastMayHaveOccurred: true,
        action: {
          ...approval.action,
          networkId: "evm:8453",
          data,
          valueRaw: "0",
        },
      },
    ],
  };
  let servedRun: FundingPreparationRun = run;
  let replacementRequest: string | undefined;
  const app = await buildApp({
    preparationRun: async () => servedRun,
    reconcilePreparationRun: async () => servedRun,
    prepare: async (_owner, request) => {
      replacementRequest = request.replaceApprovalRunId;
      return servedRun;
    },
  });
  try {
    const url = `/funding/preparation/runs/${run.runId}`;
    for (const response of [
      await app.inject({ method: "GET", url }),
      await app.inject({ method: "POST", url: `${url}/reconcile` }),
    ]) {
      assert.equal(response.statusCode, 200);
      assert.equal(response.json().status, "ambiguous");
      assert.deepEqual(response.json().recovery, {
        code: "approval_reference_missing",
        automaticPolling: false,
      });
      assert.deepEqual(response.json().actions, []);
      assert.equal(response.json().actionAttempts[0].action, null);
      assert.equal(
        response.json().actionAttempts[0].broadcastMayHaveOccurred,
        true,
      );
    }
    const controller = run.controllerWalletRef;
    assert.ok(controller);
    servedRun = {
      ...run,
      request: {
        ...run.request,
        marketContextId: "limitless:37249",
        executionJournal: {
          version: 1,
          admissions: {
            [approval.actionId]: {
              id: "00000000-0000-4000-8000-000000000003",
              keyHash: "never_exposed",
              delivery: "embedded",
              signer: "0x1111111111111111111111111111111111111111",
              phase: "reported",
              createdAt: NOW.toISOString(),
            },
          },
        },
      },
      actions: run.actions.map((entry) => ({
        ...entry,
        action: {
          ...entry.action,
          senderWalletId: controller,
          to: resolveLimitlessPositionContract(),
        },
      })),
    };
    const candidate = await app.inject({ method: "GET", url });
    assert.equal(candidate.statusCode, 200);
    assert.deepEqual(candidate.json().recovery, {
      code: "approval_reference_missing",
      automaticPolling: false,
      replacementRequiresConfirmation: true,
    });
    assert.deepEqual(candidate.json().actions, []);
    assert.doesNotMatch(candidate.body, /never_exposed|"signer":/);
    const historicalRun = servedRun;
    const originalGrant =
      historicalRun.request.executionJournal?.admissions[approval.actionId];
    assert.ok(originalGrant);
    servedRun = {
      ...servedRun,
      readinessSource: "limitless_operator_approval",
    };
    for (const response of [
      await app.inject({ method: "GET", url }),
      await app.inject({ method: "POST", url: `${url}/reconcile` }),
    ]) {
      assert.equal(response.statusCode, 200);
      assert.equal(response.json().status, "succeeded");
      assert.equal(
        response.json().readinessSource,
        "limitless_operator_approval",
      );
      assert.equal(response.json().recovery, undefined);
      assert.equal(response.json().journalStatus, "ambiguous");
      assert.deepEqual(response.json().actions, []);
      assert.equal(response.json().actionAttempts[0].state, "ambiguous");
      assert.equal(
        response.json().actionAttempts[0].transactionReference,
        null,
      );
      assert.equal(
        response.json().actionAttempts[0].nonDispatchProven,
        undefined,
      );
    }
    servedRun = {
      ...historicalRun,
      status: "cancelled",
      request: {
        ...historicalRun.request,
        executionJournal: {
          version: 1,
          admissions: {
            [approval.actionId]: {
              ...originalGrant,
              phase: "not_started",
            },
          },
        },
      },
      actions: historicalRun.actions.map((entry) => ({
        ...entry,
        state: "cancelled" as const,
        broadcastMayHaveOccurred: false,
        report: { serverDispatchNotStarted: true },
      })),
    };
    const unstarted = await app.inject({ method: "GET", url });
    assert.equal(unstarted.statusCode, 200);
    assert.equal(unstarted.json().status, "cancelled");
    assert.equal(unstarted.json().actionAttempts[0].nonDispatchProven, true);
    assert.deepEqual(unstarted.json().actions, []);
    servedRun = {
      ...servedRun,
      status: "expired",
      request: {
        ...servedRun.request,
        executionJournal: {
          version: 1,
          admissions: {
            [approval.actionId]: {
              ...originalGrant,
              phase: "reserved",
            },
          },
        },
      },
      actions: historicalRun.actions.map((entry) => ({
        ...entry,
        state: "action_required" as const,
        broadcastMayHaveOccurred: false,
      })),
    };
    const expiredGrant = await app.inject({ method: "GET", url });
    assert.equal(expiredGrant.json().actionAttempts[0].nonDispatchProven, true);
    servedRun = { ...servedRun, status: "action_required" };
    const activeGrant = await app.inject({ method: "GET", url });
    assert.equal(
      activeGrant.json().actionAttempts[0].nonDispatchProven,
      undefined,
    );
    servedRun = historicalRun;
    const payload = {
      venueBindingOptionId: servedRun.request.venueBindingOptionId,
      purpose: "sell",
      marketContextId: servedRun.request.marketContextId,
      marketClass: servedRun.request.marketClass,
      controllerWalletRef: servedRun.controllerWalletRef,
      expectedInspectionRevision: servedRun.inspectionRevision,
      admissionProtocolVersion: 1,
      replaceApprovalRunId: run.runId,
    };
    const path = "/funding/preparation/prepare";
    for (const invalid of [
      { purpose: "buy" },
      { admissionProtocolVersion: undefined },
      { controllerWalletRef: null },
    ])
      assert.equal(
        (
          await app.inject({
            method: "POST",
            url: path,
            payload: { ...payload, ...invalid },
          })
        ).statusCode,
        400,
      );
    assert.equal(
      (await app.inject({ method: "POST", url: path, payload })).statusCode,
      200,
    );
    assert.equal(replacementRequest, run.runId);
  } finally {
    await app.close();
  }
});

await test("preparation run reads, reports, and reconciles are owner-scoped", async () => {
  let reported:
    | Readonly<{
        runId: string;
        actionId: string;
        report: Readonly<{
          outcome: string;
          transactionReference: string | null;
          networkFeeRaw: string | null;
        }>;
      }>
    | undefined;
  const app = await buildApp({
    reportPreparationAction: async (_userId, input) => {
      reported = input;
      return {
        ...preparationRun(),
        status: "submitted",
        actions: preparationRun().actions.map((attempt) => ({
          ...attempt,
          state: "submitted" as const,
          broadcastMayHaveOccurred: true,
          transactionReference: input.report.transactionReference,
          report: input.report,
          reportedAt: NOW,
        })),
      };
    },
  });
  try {
    const read = await app.inject({
      method: "GET",
      url: `/funding/preparation/runs/${preparationRun().runId}`,
    });
    assert.equal(read.statusCode, 200);
    assert.equal(read.json().runId, preparationRun().runId);

    const report = await app.inject({
      method: "POST",
      url: `/funding/preparation/runs/${preparationRun().runId}/actions/${preparedAction().actionId}/report`,
      payload: {
        outcome: "submitted",
        transactionReference: "0xtransaction_reference_12345678",
        actualCosts: { networkFeeRaw: null },
      },
    });
    assert.equal(report.statusCode, 200);
    assert.equal(report.json().status, "submitted");
    assert.equal(reported?.runId, preparationRun().runId);
    assert.equal(reported?.actionId, preparedAction().actionId);

    const reconcile = await app.inject({
      method: "POST",
      url: `/funding/preparation/runs/${preparationRun().runId}/reconcile`,
    });
    assert.equal(reconcile.statusCode, 200);
    assert.equal(reconcile.json().status, "succeeded");
  } finally {
    await app.close();
  }
});

await test("operation reads expose safe resumable state, not internal snapshots", async () => {
  let reservationScope:
    | Readonly<{ userId: string; operationId: string }>
    | undefined;
  const app = await buildApp({
    operation: async () => ({
      ...operation(),
      purpose: "trade_shortfall",
      status: "ready",
      progressStage: "ready_for_consumer",
      venueId: "polymarket",
      requestedSourceAmount: { asset: ASSET, raw: "1000000" },
      requestedDestinationAmount: { asset: ASSET, raw: "990000" },
      actualSourceAmount: { asset: ASSET, raw: "1000000" },
      actualDestinationAmount: { asset: ASSET, raw: "995000" },
      sourceSnapshot: {
        ingress: {
          ingressKind: "manual",
          sourceNetworkId: ASSET.networkId,
          sourceAsset: ASSET,
          destinationOptionId: "destination_poly_12345678",
          destinationAddress: "0x0000000000000000000000000000000000000004",
          requestedAmount: { asset: ASSET, raw: "1000000" },
          amountSemantics: "minimum",
          expiresAt: new Date(NOW.getTime() + 60_000).toISOString(),
          safeInstructions: [
            "Send only the exact asset to the exact destination.",
          ],
        },
      },
    }),
    executionPreflight: async (userId, operationRow, steps) => {
      assert.equal(userId, USER_ID);
      assert.equal(steps.length, 1);
      return {
        operationId: operationRow.id,
        operationVersion: operationRow.version,
        complete: true,
        requiredControllerWalletRefs: [USER_ID],
      };
    },
    consumerReservation: async (userId, operationId) => {
      reservationScope = { userId, operationId };
      return {
        operationId,
        reservationId: "reservation_id_12345678",
        rawAmount: "1000000",
        asset: ASSET,
        consumerIntent: CONSUMER_INTENT,
        expiresAt: new Date(NOW.getTime() + 60_000),
      };
    },
  });
  try {
    const response = await app.inject({
      method: "GET",
      url: "/funding/operations/operation_id_12345678",
    });
    assert.equal(response.statusCode, 200);
    const body = response.json();
    assert.equal(body.operation.operationId, "operation_id_12345678");
    assert.equal(body.operation.venueId, "polymarket");
    assert.deepEqual(body.executionPreflight, {
      operationId: body.operation.operationId,
      operationVersion: body.operation.version,
      complete: true,
      requiredControllerWalletRefs: [USER_ID],
    });
    assert.deepEqual(body.operation.requestedSourceAmount, {
      asset: ASSET,
      raw: "1000000",
    });
    assert.deepEqual(body.operation.requestedDestinationAmount, {
      asset: ASSET,
      raw: "990000",
    });
    assert.deepEqual(body.operation.actualSourceAmount, {
      asset: ASSET,
      raw: "1000000",
    });
    assert.deepEqual(body.operation.actualDestinationAmount, {
      asset: ASSET,
      raw: "995000",
    });
    assert.equal("destinationTargetSnapshot" in body.operation, false);
    assert.equal("sourceSnapshot" in body.operation, false);
    assert.deepEqual(body.steps, [
      {
        stepId: "step_id_12345678",
        ordinal: 0,
        kind: "transaction",
        state: "action_required",
        dependsOnStepId: null,
        dependencyState: null,
        actionable: false,
      },
    ]);
    assert.equal("normalizedAction" in body.steps[0], false);
    assert.deepEqual(body.ingress, {
      ingressKind: "manual",
      sourceNetworkId: ASSET.networkId,
      sourceAsset: ASSET,
      destinationOptionId: "destination_poly_12345678",
      destinationAddress: "0x0000000000000000000000000000000000000004",
      requestedAmount: { asset: ASSET, raw: "1000000" },
      amountSemantics: "minimum",
      expiresAt: new Date(NOW.getTime() + 60_000).toISOString(),
      safeInstructions: ["Send only the exact asset to the exact destination."],
    });
    assert.deepEqual(reservationScope, {
      userId: USER_ID,
      operationId: "operation_id_12345678",
    });
    assert.deepEqual(body.consumerReservation, {
      operationId: "operation_id_12345678",
      reservationId: "reservation_id_12345678",
      rawAmount: "1000000",
      asset: ASSET,
      consumerIntent: CONSUMER_INTENT,
      expiresAt: new Date(NOW.getTime() + 60_000).toISOString(),
    });
  } finally {
    await app.close();
  }
});

await test("operation reads hide dormant ingress completion until funds select it", async () => {
  const dormantCompletionStep: FundingOperationStep = {
    ...operationSteps()[0],
    id: "step_dormant_completion_12345678",
    ordinal: 1,
    state: "planned",
    actionValidationResult: {
      activation: "after_verified_ingress",
    },
  };
  const app = await buildApp({
    operationSteps: async () => [...operationSteps(), dormantCompletionStep],
  });
  try {
    const response = await app.inject({
      method: "GET",
      url: "/funding/operations/operation_id_12345678",
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(
      response.json().steps.map((step: { stepId: string }) => step.stepId),
      ["step_id_12345678"],
    );
  } finally {
    await app.close();
  }
});

await test("operation presentation stops sibling actions after a failed step", async () => {
  const app = await buildApp({
    operationSteps: async () => [
      { ...operationSteps()[0], state: "failed" },
      {
        ...operationSteps()[0],
        id: "step_sibling_12345678",
        ordinal: 1,
      },
    ],
  });
  try {
    const response = await app.inject({
      method: "GET",
      url: "/funding/operations/operation_id_12345678",
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(
      response
        .json()
        .steps.map((step: { actionable: boolean }) => step.actionable),
      [false, false],
    );
  } finally {
    await app.close();
  }
});

await test("operation presentation resumes a dependent composite action after reconciliation", async () => {
  const firstStepId = "step_confirmed_leg_12345678";
  const app = await buildApp({
    operation: async () => ({
      ...operation(),
      status: "in_progress",
      progressStage: "source_action",
      planKind: "composite_route",
    }),
    operationSteps: async () => [
      {
        ...operationSteps()[0],
        id: firstStepId,
        state: "succeeded",
      },
      {
        ...operationSteps()[0],
        id: "step_dependent_leg_12345678",
        ordinal: 1,
        state: "action_required",
        dependsOnStepId: firstStepId,
        dependencyState: "succeeded",
        actionable: true,
      },
    ],
  });
  try {
    const response = await app.inject({
      method: "GET",
      url: "/funding/operations/operation_id_12345678",
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(
      response
        .json()
        .steps.map((step: { actionable: boolean }) => step.actionable),
      [false, true],
    );
  } finally {
    await app.close();
  }
});

await test("operation presentation preserves a parallel action selected by the projector", async () => {
  const app = await buildApp({
    operationSteps: async () => [
      { ...operationSteps()[0], state: "reconcile_required" },
      {
        ...operationSteps()[0],
        id: "step_independent_parallel_12345678",
        ordinal: 1,
        actionable: true,
      },
    ],
  });
  try {
    const response = await app.inject({
      method: "GET",
      url: "/funding/operations/operation_id_12345678",
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(
      response
        .json()
        .steps.map((step: { actionable: boolean }) => step.actionable),
      [false, true],
    );
  } finally {
    await app.close();
  }
});

await test("terminal operation presentation hides stale actions", async () => {
  const app = await buildApp({
    operation: async () => ({ ...operation(), status: "completed" }),
  });
  try {
    const response = await app.inject({
      method: "GET",
      url: "/funding/operations/operation_id_12345678",
    });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().steps[0].actionable, false);
  } finally {
    await app.close();
  }
});

await test("operation action prepare is owner-scoped and returns only the committed action", async () => {
  let observed:
    | Readonly<{ userId: string; operationId: string; stepId: string }>
    | undefined;
  const app = await buildApp({
    prepareOperationAction: async (userId, input) => {
      observed = { userId, ...input };
      return {
        attemptId: "attempt_id_12345678",
        action: preparedAction(),
        actionFingerprint: "c".repeat(64),
        controllerWalletRef: USER_ID,
        executorId: "wallet_profile_evm_v1",
        executionMode: "privy_authorization",
        payerRequirement: "privy_sponsor",
        sponsorshipPolicyId: "privy_user_authorized_evm_sponsorship_v1",
      };
    },
  });
  try {
    const response = await app.inject({
      method: "POST",
      url: "/funding/operations/operation_id_12345678/actions/step_id_12345678/prepare",
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(observed, {
      userId: USER_ID,
      operationId: "operation_id_12345678",
      stepId: "step_id_12345678",
    });
    assert.equal(response.json().action.kind, "evm_transaction");
    assert.equal(response.json().controllerWalletRef, USER_ID);
    assert.equal("providerQuoteRef" in response.json(), false);
  } finally {
    await app.close();
  }
});

await test("operation action prepare negotiates scoped submission protocols explicitly", async () => {
  let protocols: { safe?: 1; embedded?: 1 } | undefined;
  const app = await buildApp({
    prepareOperationAction: async (_userId, input) => {
      protocols = input.submissionProtocols;
      return {
        attemptId: "attempt_id_12345678",
        action: preparedAction(),
        actionFingerprint: "c".repeat(64),
        controllerWalletRef: USER_ID,
        executorId: "wallet_profile_evm_v1",
        executionMode: "privy_authorization",
        payerRequirement: "privy_sponsor",
        sponsorshipPolicyId: "privy_user_authorized_evm_sponsorship_v1",
        embeddedSubmission: { version: 1, expiresAt: "2026-09-22T12:00:00Z" },
      };
    },
  });
  try {
    const response = await app.inject({
      method: "POST",
      url: "/funding/operations/operation_id_12345678/actions/step_id_12345678/prepare",
      payload: { submissionProtocols: { safe: 1, embedded: 1 } },
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(protocols, { safe: 1, embedded: 1 });
    assert.equal(response.json().embeddedSubmission.version, 1);
  } finally {
    await app.close();
  }
});

await test("operation action reports accept transaction references but no replacement action", async () => {
  const observed: Array<
    Readonly<{
      userId: string;
      operationId: string;
      stepId: string;
      attemptId: string;
      failureCode: string | null;
      outcome: string;
      transactionReference: string | null;
    }>
  > = [];
  const app = await buildApp({
    reportOperationAction: async (userId, input) => {
      observed.push({ userId, ...input });
      return { accepted: true, stepState: "submitted" };
    },
  });
  try {
    const rejected = await app.inject({
      method: "POST",
      url: "/funding/operations/operation_id_12345678/actions/step_id_12345678/report",
      payload: {
        attemptId: "attempt_id_12345678",
        outcome: "submitted",
        transactionReference: null,
        actualCosts: { networkFeeRaw: null },
        replacementAction: preparedActions()[0],
      },
    });
    assert.equal(rejected.statusCode, 400);
    assert.equal(observed.length, 0);

    const ambiguousWithoutReason = await app.inject({
      method: "POST",
      url: "/funding/operations/operation_id_12345678/actions/step_id_12345678/report",
      payload: {
        attemptId: "attempt_id_12345678",
        outcome: "ambiguous",
        transactionReference: null,
        actualCosts: { networkFeeRaw: null },
      },
    });
    assert.equal(ambiguousWithoutReason.statusCode, 400);
    assert.equal(observed.length, 0);

    const falseDefinitiveFailure = await app.inject({
      method: "POST",
      url: "/funding/operations/operation_id_12345678/actions/step_id_12345678/report",
      payload: {
        attemptId: "attempt_id_12345678",
        outcome: "failed",
        transactionReference: null,
        failureCode: "external_handoff_submission_unknown",
        actualCosts: { networkFeeRaw: null },
      },
    });
    assert.equal(falseDefinitiveFailure.statusCode, 400);
    assert.equal(observed.length, 0);

    const failureWithReference = await app.inject({
      method: "POST",
      url: "/funding/operations/operation_id_12345678/actions/step_id_12345678/report",
      payload: {
        attemptId: "attempt_id_12345678",
        outcome: "ambiguous",
        transactionReference: `0x${"c".repeat(64)}`,
        failureCode: "external_handoff_submission_unknown",
        actualCosts: { networkFeeRaw: null },
      },
    });
    assert.equal(failureWithReference.statusCode, 400);
    assert.equal(observed.length, 0);

    const acceptedUnknownSubmission = await app.inject({
      method: "POST",
      url: "/funding/operations/operation_id_12345678/actions/step_id_12345678/report",
      payload: {
        attemptId: "attempt_id_12345678",
        outcome: "ambiguous",
        transactionReference: null,
        failureCode: "external_handoff_submission_unknown",
        actualCosts: { networkFeeRaw: null },
      },
    });
    assert.equal(acceptedUnknownSubmission.statusCode, 200);
    assert.equal(
      observed[0]?.failureCode,
      "external_handoff_submission_unknown",
    );

    const accepted = await app.inject({
      method: "POST",
      url: "/funding/operations/operation_id_12345678/actions/step_id_12345678/report",
      payload: {
        attemptId: "attempt_id_12345678",
        outcome: "submitted",
        transactionReference: `0x${"d".repeat(64)}`,
        actualCosts: { networkFeeRaw: "21000" },
      },
    });
    assert.equal(accepted.statusCode, 200);
    assert.equal(observed[1]?.userId, USER_ID);
    assert.equal(observed[1]?.operationId, "operation_id_12345678");
    assert.equal(observed[1]?.stepId, "step_id_12345678");
    assert.equal(observed[1]?.attemptId, "attempt_id_12345678");
    assert.equal(observed[1]?.outcome, "submitted");
    assert.equal(observed[1]?.failureCode, null);
    for (const outcome of ["failed", "ambiguous"] as const) {
      const embeddedUnknown = await app.inject({
        method: "POST",
        url: "/funding/operations/operation_id_12345678/actions/step_id_12345678/report",
        payload: {
          attemptId: "attempt_id_12345678",
          outcome,
          transactionReference: null,
          failureCode: "embedded_evm_submission_unknown",
          actualCosts: { networkFeeRaw: null },
        },
      });
      assert.equal(
        embeddedUnknown.statusCode,
        outcome === "ambiguous" ? 200 : 400,
      );
    }
    assert.equal(observed[2]?.failureCode, "embedded_evm_submission_unknown");
  } finally {
    await app.close();
  }
});

await test("signed Solana report transports bytes but never accepts client expiry evidence", async () => {
  let signedTransaction: string | undefined;
  const app = await buildApp({
    reportOperationAction: async (_userId, input) => {
      signedTransaction = input.signedTransaction;
      return { accepted: true, stepState: "reconcile_required" };
    },
  });
  try {
    const payload = {
      attemptId: "attempt_id_12345678",
      outcome: "ambiguous",
      transactionReference: "signed_reference_12345678",
      signedTransaction: "AQ==",
      actualCosts: { networkFeeRaw: null },
    };
    const response = await app.inject({
      method: "POST",
      url: "/funding/operations/operation_id_12345678/actions/step_id_12345678/report",
      payload,
    });
    assert.equal(response.statusCode, 200);
    assert.equal(signedTransaction, "AQ==");
    const rejected = await app.inject({
      method: "POST",
      url: "/funding/operations/operation_id_12345678/actions/step_id_12345678/report",
      payload: {
        ...payload,
        actualCosts: {
          networkFeeRaw: null,
          verifiedSolanaSubmission: { lastValidBlockHeight: 1 },
        },
      },
    });
    assert.equal(rejected.statusCode, 400);
  } finally {
    await app.close();
  }
});

await test("operation cancellation is owner-scoped and returns the terminal result", async () => {
  let observed: Readonly<{ userId: string; operationId: string }> | undefined;
  const app = await buildApp({
    cancelOperation: async (userId, operationId) => {
      observed = { userId, operationId };
      return {
        ...operation(),
        status: "completed",
        progressStage: "terminal",
        completedAt: NOW,
      };
    },
  });
  try {
    const response = await app.inject({
      method: "POST",
      url: "/funding/operations/operation_id_12345678/cancel",
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(observed, {
      userId: USER_ID,
      operationId: "operation_id_12345678",
    });
    assert.equal(response.json().operation.status, "completed");
    assert.equal(response.json().operation.progressStage, "terminal");
  } finally {
    await app.close();
  }
});

await test("financial endpoints fail closed when rate limiting is unavailable", async () => {
  const app = await buildApp({ rateLimit: async () => false });
  try {
    const response = await app.inject({
      method: "GET",
      url: "/funding/operations",
    });
    assert.equal(response.statusCode, 429);
    assert.equal(response.json().code, "rate_limit_exceeded");
  } finally {
    await app.close();
  }
});

await test("active funding reads have a polling-safe rate limit", () => {
  assert.equal(fundingRequestsPerMinute("operation"), 180);
  assert.equal(fundingRequestsPerMinute("receive-session-read"), 180);
  assert.equal(fundingRequestsPerMinute("quote"), 30);
});

await test("Safe submission is owner/operation/step/attempt scoped and hides credentials", async () => {
  let submitted: unknown;
  const requestBody = {
    attemptId: "20000000-0000-4000-8000-000000000001",
    request: { type: "SAFE", signature: "opaque-test-signature" },
  };
  const app = await buildApp({
    submitSafeOperationAction: async (userId, input) => {
      submitted = { userId, ...input };
      return { transactionReference: "polymarket-relayer:v1:request-12345678" };
    },
  });
  try {
    const response = await app.inject({
      method: "POST",
      url: "/funding/operations/operation_id_12345678/actions/action_id_12345678/safe-submit",
      payload: requestBody,
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(submitted, {
      userId: USER_ID,
      operationId: "operation_id_12345678",
      stepId: "action_id_12345678",
      ...requestBody,
    });
    assert.deepEqual(response.json(), {
      transactionReference: "polymarket-relayer:v1:request-12345678",
    });
  } finally {
    await app.close();
  }
});

await test("Safe submission uncertainty is explicitly nonretryable", async () => {
  const app = await buildApp({
    submitSafeOperationAction: async () => {
      throw new SafeFundingSubmissionUnknownError();
    },
  });
  try {
    const response = await app.inject({
      method: "POST",
      url: "/funding/operations/operation_id_12345678/actions/action_id_12345678/safe-submit",
      payload: {
        attemptId: "20000000-0000-4000-8000-000000000001",
        request: {},
      },
    });
    assert.equal(response.statusCode, 502);
    assert.equal(response.json().code, "RELAYER_SUBMISSION_UNKNOWN");
    assert.equal(response.json().retryable, false);
  } finally {
    await app.close();
  }
});

console.log("[funding-routes-tests] complete");
