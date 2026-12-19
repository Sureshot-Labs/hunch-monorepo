#!/usr/bin/env tsx

import assert from "node:assert/strict";
import { Interface } from "ethers";
import { canReinspectCompletedAmmBuy } from "../../persistence/funding-preparation-run-repository.js";

import type { PreparationInspectionInput } from "../../domain/contracts.js";
import type { VenueAccountBinding } from "../../domain/types.js";
import { LimitlessWalletPreparationAdapter } from "../../preparation/limitless-adapter.js";
import { PolymarketWalletPreparationAdapter } from "../../preparation/polymarket-adapter.js";
import { createLimitlessRuntimeActionMaterializer } from "../../preparation/runtime-actions.js";
import { fundingSidecarRuntimeConfig } from "../../runtime/sidecar-runtime-config.js";
import {
  buildLimitlessRuntimeFacts,
  buildPolymarketRuntimeFacts,
  storedCredentialEvidence,
  type LimitlessRuntimeEvidence,
  type PolymarketRuntimeEvidence,
} from "../../preparation/runtime-facts.js";
import type { PreparationActionTemplate } from "../../preparation/core-adapter.js";
import {
  classifyPolymarketClobCollateralResponse,
  polymarketClobCollateralIsVisible,
  readPolymarketClobBalance,
} from "../../preparation/polymarket-clob-collateral.js";

const NOW = new Date("2026-07-24T12:00:00.000Z");
const OBSERVED_AT = NOW.toISOString();
const EXPIRES_AT = new Date(NOW.getTime() + 60_000).toISOString();

async function test(
  name: string,
  run: () => void | Promise<void>,
): Promise<void> {
  await run();
  console.log(`[funding-runtime-facts-tests] ok ${name}`);
}

function binding(venueId: "limitless" | "polymarket"): VenueAccountBinding {
  const networkId = venueId === "polymarket" ? "evm:137" : "evm:8453";
  return {
    bindingId: `binding_${venueId}_runtime_12345678`,
    venueId,
    controllerWalletId: `wallet_${venueId}_controller_12345678`,
    executionWalletId: `wallet_${venueId}_controller_12345678`,
    accountRef: "0x00000000000000000000000000000000000000f1",
    settlementLocation: {
      kind: "venue_account",
      locationId: `location_${venueId}_runtime_12345678`,
      accountId: "account_runtime_12345678",
      asset: {
        networkId,
        assetId:
          venueId === "polymarket"
            ? "0x00000000000000000000000000000000000000a1"
            : "0x00000000000000000000000000000000000000b1",
        decimals: 6,
      },
      details: {
        venueId,
        accountRef: "0x00000000000000000000000000000000000000f1",
        controllerWalletId: `wallet_${venueId}_controller_12345678`,
        address: "0x00000000000000000000000000000000000000f1",
      },
    },
    signingMode: "privy_authorization",
  };
}

function input(
  exactBinding: VenueAccountBinding,
  purpose: PreparationInspectionInput["purpose"],
  marketClass: string | null,
): PreparationInspectionInput {
  return {
    accountId: exactBinding.settlementLocation.accountId,
    binding: exactBinding,
    purpose,
    marketClass,
    marketContextId:
      purpose === "buy" || purpose === "sell" || purpose === "redeem"
        ? "market_runtime_12345678"
        : null,
  };
}

await test("stored credentials avoid a live profile lookup while fresh", () => {
  assert.deepEqual(
    storedCredentialEvidence({
      present: true,
      boundToExactWallet: true,
      observedAt: new Date("2026-07-24T11:59:00.000Z"),
      now: NOW,
    }),
    {
      present: true,
      boundToExactWallet: true,
      verified: true,
      observedAt: "2026-07-24T11:59:00.000Z",
      stale: false,
    },
  );
});

await test("stored credentials stay valid regardless of record age", () => {
  assert.deepEqual(
    storedCredentialEvidence({
      present: true,
      boundToExactWallet: true,
      observedAt: new Date("2025-07-24T11:58:59.999Z"),
      now: NOW,
    }),
    {
      present: true,
      boundToExactWallet: true,
      verified: true,
      observedAt: "2025-07-24T11:58:59.999Z",
      stale: false,
    },
  );
});

await test("undeployed Deposit Wallet CLOB absence is known zero only before deployment", () => {
  assert.deepEqual(
    classifyPolymarketClobCollateralResponse({
      balance: { kind: "absent", raw: null },
      responseOk: true,
      responseStatus: null,
      signatureType: 3,
      walletDeployed: false,
      walletTopology: "deposit_wallet",
    }),
    {
      collateralVisible: true,
      safeBalanceRaw: "0",
      staleCredentials: false,
      verifiedCredentials: true,
    },
  );
  assert.deepEqual(
    classifyPolymarketClobCollateralResponse({
      balance: { kind: "absent", raw: null },
      responseOk: false,
      responseStatus: 404,
      signatureType: 3,
      walletDeployed: false,
      walletTopology: "deposit_wallet",
    }),
    {
      collateralVisible: true,
      safeBalanceRaw: "0",
      staleCredentials: false,
      verifiedCredentials: true,
    },
  );
  assert.deepEqual(
    classifyPolymarketClobCollateralResponse({
      balance: { kind: "absent", raw: null },
      responseOk: true,
      responseStatus: null,
      signatureType: 3,
      walletDeployed: true,
      walletTopology: "deposit_wallet",
    }),
    {
      collateralVisible: false,
      safeBalanceRaw: null,
      staleCredentials: false,
      verifiedCredentials: true,
    },
  );
  assert.deepEqual(
    classifyPolymarketClobCollateralResponse({
      balance: { kind: "absent", raw: null },
      responseOk: false,
      responseStatus: 404,
      signatureType: 3,
      walletDeployed: true,
      walletTopology: "deposit_wallet",
    }),
    {
      collateralVisible: false,
      safeBalanceRaw: null,
      staleCredentials: false,
      verifiedCredentials: false,
    },
  );
  assert.deepEqual(
    classifyPolymarketClobCollateralResponse({
      balance: { kind: "absent", raw: null },
      responseOk: false,
      responseStatus: 401,
      signatureType: 3,
      walletDeployed: false,
      walletTopology: "deposit_wallet",
    }),
    {
      collateralVisible: false,
      safeBalanceRaw: null,
      staleCredentials: true,
      verifiedCredentials: false,
    },
  );
  for (const mismatch of [
    { signatureType: 0, walletTopology: "deposit_wallet" as const },
    { signatureType: 3, walletTopology: "signer" as const },
  ]) {
    assert.equal(
      classifyPolymarketClobCollateralResponse({
        balance: { kind: "absent", raw: null },
        responseOk: false,
        responseStatus: 404,
        signatureType: mismatch.signatureType,
        walletDeployed: false,
        walletTopology: mismatch.walletTopology,
      }).collateralVisible,
      false,
    );
  }
});

await test("malformed CLOB balances are not normalized into predeploy zero", () => {
  assert.deepEqual(readPolymarketClobBalance({}), {
    kind: "absent",
    raw: null,
  });
  for (const payload of [
    null,
    { balance: "invalid" },
    { balance: "-1" },
    { balance: 1.5 },
  ]) {
    const balance = readPolymarketClobBalance(payload);
    assert.equal(balance.kind, "invalid");
    assert.equal(
      classifyPolymarketClobCollateralResponse({
        balance,
        responseOk: true,
        responseStatus: null,
        signatureType: 3,
        walletDeployed: false,
        walletTopology: "deposit_wallet",
      }).collateralVisible,
      false,
    );
  }
});

await test("undeployed Deposit Wallet may be deployed after pUSD arrives at its counterfactual address", () => {
  const classified = classifyPolymarketClobCollateralResponse({
    balance: { kind: "absent", raw: null },
    responseOk: true,
    responseStatus: null,
    signatureType: 3,
    walletDeployed: false,
    walletTopology: "deposit_wallet",
  });
  assert.equal(
    polymarketClobCollateralIsVisible({
      classified,
      observedWalletBalanceRaw: "1000000",
      signatureType: 3,
      walletDeployed: false,
      walletTopology: "deposit_wallet",
    }),
    true,
  );
  assert.equal(
    polymarketClobCollateralIsVisible({
      classified: { collateralVisible: true, safeBalanceRaw: "0" },
      observedWalletBalanceRaw: "1000000",
      signatureType: 3,
      walletDeployed: true,
      walletTopology: "deposit_wallet",
    }),
    false,
  );
  assert.equal(
    polymarketClobCollateralIsVisible({
      classified: { collateralVisible: true, safeBalanceRaw: "invalid" },
      observedWalletBalanceRaw: "1000000",
      signatureType: 3,
      walletDeployed: false,
      walletTopology: "deposit_wallet",
    }),
    false,
  );
});

function polymarketEvidence(
  overrides: Partial<PolymarketRuntimeEvidence> = {},
): PolymarketRuntimeEvidence {
  const exactBinding = overrides.binding ?? binding("polymarket");
  return {
    binding: exactBinding,
    wallet: {
      source: "embedded",
      internal: true,
      privyWalletId: "privy_wallet_runtime_12345678",
      profileObservedAt: OBSERVED_AT,
      displayLabel: "Hunch Trading Wallet",
    },
    topology: "deposit_wallet",
    executionMode: "venue_relayer",
    rpcAvailable: true,
    walletDeployed: true,
    ownerVerified: true,
    credentials: {
      present: true,
      boundToExactWallet: true,
      verified: true,
      observedAt: OBSERVED_AT,
      stale: false,
    },
    market: {
      resolved: true,
      orderable: true,
      adapterResolved: true,
      exchangeResolved: true,
      quoteGuardAvailable: true,
      safeMarketRef: "market_runtime_12345678",
    },
    position: {
      ownerMatchesBinding: true,
      balanceRaw: "1000000",
      lockedRaw: "0",
      conditionResolved: true,
      canonicalPlanAvailable: true,
      operatorApproved: true,
    },
    withdrawal: {
      assetSupported: true,
      recipientValid: true,
      callValidated: true,
    },
    collateralObserved: true,
    collateralRaw: "1000000",
    collateralLockedRaw: "0",
    fundingRouter: {
      canonical: true,
      configured: true,
      routerAddress: "0x00000000000000000000000000000000000000d1",
      nonceRaw: "7",
      pUsdAllowanceRaw: "1000000",
      usdceAllowanceRaw: "1000000",
    },
    clobCollateralVisible: true,
    standardExchangeAllowance: true,
    negRiskExchangeAllowance: true,
    negRiskAdapterAllowance: true,
    standardExchangeApproval: true,
    negRiskExchangeApproval: true,
    negRiskAdapterApproval: true,
    observedAt: OBSERVED_AT,
    expiresAt: EXPIRES_AT,
    safeEvidence: {
      signer: "0x00000000000000000000000000000000000000e1",
      funder: exactBinding.accountRef,
      collateralRaw: "1000000",
    },
    ...overrides,
  };
}

function limitlessEvidence(
  overrides: Partial<LimitlessRuntimeEvidence> = {},
): LimitlessRuntimeEvidence {
  const exactBinding = overrides.binding ?? binding("limitless");
  return {
    binding: exactBinding,
    wallet: {
      source: "embedded",
      internal: true,
      privyWalletId: "privy_wallet_runtime_12345678",
      profileObservedAt: OBSERVED_AT,
      displayLabel: "Hunch Trading Wallet",
    },
    topology: "internal_eoa",
    executionMode: "privy_authorization",
    rpcAvailable: true,
    ownerVerified: true,
    credentials: {
      present: true,
      boundToExactWallet: true,
      verified: true,
      observedAt: OBSERVED_AT,
      stale: false,
    },
    market: {
      resolved: true,
      orderable: true,
      adapterResolved: true,
      exchangeResolved: true,
      quoteGuardAvailable: true,
      safeMarketRef: "market_runtime_12345678",
    },
    position: {
      ownerMatchesBinding: true,
      balanceRaw: "1000000",
      lockedRaw: "0",
      conditionResolved: true,
      canonicalPlanAvailable: true,
      operatorApproved: true,
    },
    withdrawal: {
      assetSupported: true,
      recipientValid: true,
      callValidated: true,
    },
    cashObserved: true,
    cashRaw: "1000000",
    cashLockedRaw: "0",
    clobAllowance: 1_000_000n,
    negRiskClobAllowance: 1_000_000n,
    ammAllowance: 1_000_000n,
    clobApproval: true,
    negRiskClobApproval: true,
    ammApproval: true,
    marketAdapterRequired: true,
    marketAdapterApproval: true,
    observedAt: OBSERVED_AT,
    expiresAt: EXPIRES_AT,
    safeEvidence: {
      wallet: exactBinding.accountRef,
      cashRaw: "1000000",
    },
    ...overrides,
  };
}

await test("Polymarket SELL permits reconnect, but never claims readiness without live shares and locks", async () => {
  const exactBinding = binding("polymarket");
  const baseline = polymarketEvidence({ binding: exactBinding });
  assert.ok(baseline.position);
  const unknown = {
    ...baseline.position,
    balanceRaw: null,
    lockedRaw: null,
    spendabilityUnavailable: true,
  };
  const inspect = (overrides: Partial<PolymarketRuntimeEvidence>) =>
    new PolymarketWalletPreparationAdapter(
      async (request) =>
        buildPolymarketRuntimeFacts(request, { ...baseline, ...overrides }),
      () => NOW,
    ).inspect(input(exactBinding, "sell", "standard"));
  for (const credentials of [
    { ...baseline.credentials, present: false, verified: false },
    { ...baseline.credentials, stale: true, verified: false },
  ]) {
    const setup = await inspect({ position: unknown, credentials });
    assert.equal(setup.status, "setup_required");
    assert.deepEqual(
      setup.requiredActions.map(({ kind }) => kind),
      ["signature"],
    );
    assert.equal(
      setup.postconditions.some(({ kind }) => kind === "shares_spendable"),
      false,
    );
  }
  const unverified = await inspect({ position: unknown });
  assert.equal(unverified.status, "unavailable");
  assert.deepEqual(unverified.reasonCodes, [
    "position_availability_unverified",
  ]);
  const paused = await inspect({
    position: unknown,
    credentials: {
      ...baseline.credentials,
      verified: false,
      validationUnavailable: true,
    },
  });
  assert.equal(paused.status, "unavailable");
  assert.ok(paused.reasonCodes.includes("provider_status_unknown"));
  const locked = await inspect({
    position: { ...baseline.position, lockedRaw: "1000000" },
  });
  assert.equal(locked.status, "unavailable");
  assert.deepEqual(locked.reasonCodes, ["locked_funds"]);
  const ready = await inspect({
    position: { ...baseline.position, lockedRaw: "1" },
  });
  assert.equal(ready.status, "ready");
});

await test("protocol V2 requires only its own V3 exchange and PM permissions", async () => {
  const exactBinding = binding("polymarket");
  for (const purpose of ["buy", "sell"] as const) {
    let evidence = polymarketEvidence({ binding: exactBinding });
    const inspect = () =>
      new PolymarketWalletPreparationAdapter(
        async (request) => buildPolymarketRuntimeFacts(request, evidence),
        () => NOW,
      ).inspect(input(exactBinding, purpose, "protocol_v2"));
    const missing = await inspect();
    assert.equal(missing.status, "setup_required");
    assert.ok(missing.requiredActions.length > 0);
    assert.ok(
      missing.evidence.checks.some(
        (check) =>
          check.checkId ===
            (purpose === "buy"
              ? "erc20_v3_exchange_allowance"
              : "position_manager_v3_approval") &&
          check.status === "action_required",
      ),
    );
    evidence = {
      ...evidence,
      v3ExchangeAllowance: true,
      v3PositionManagerApproval: true,
      standardExchangeAllowance: false,
      negRiskExchangeAllowance: false,
      negRiskAdapterAllowance: false,
      standardExchangeApproval: false,
      negRiskExchangeApproval: false,
      negRiskAdapterApproval: false,
    };
    assert.equal(
      (await inspect()).status,
      "ready",
      "legacy CTF permissions do not gate V3",
    );
  }
});

await test("Limitless SELL cannot be ready with exchange approval but missing market adapter approval", async () => {
  const exactBinding = binding("limitless");
  for (const marketClass of ["clob", "clob_neg_risk", "amm", "amm_neg_risk"]) {
    let evidence = limitlessEvidence({
      binding: exactBinding,
      cashRaw: "0",
      clobApproval: true,
      negRiskClobApproval: true,
      ammApproval: true,
      marketAdapterRequired: true,
      marketAdapterApproval: false,
    });
    const inspect = () =>
      new LimitlessWalletPreparationAdapter(
        async (request) => buildLimitlessRuntimeFacts(request, evidence),
        () => NOW,
      ).inspect(input(exactBinding, "sell", marketClass));
    const before = await inspect();
    assert.equal(before.status, "setup_required");
    assert.equal(before.requiredActions.length, 1);
    assert.equal(
      before.requiredActions[0]?.safeLabel,
      "Approve the canonical Limitless market adapter",
    );
    assert.ok(
      before.evidence.checks.some(
        (check) =>
          check.checkId === "market_adapter_approval" &&
          check.status === "action_required",
      ),
    );
    evidence = { ...evidence, marketAdapterApproval: true };
    const after = await inspect();
    assert.equal(after.status, "ready");
    assert.deepEqual(after.requiredActions, []);
    assert.notEqual(before.inspectionRevision, after.inspectionRevision);
  }
});

await test("Limitless adapter identity is included in preparation revision even before approval changes", async () => {
  const exactBinding = binding("limitless");
  const revision = async (marketAdapterAddress: string) => {
    const evidence = limitlessEvidence({
      binding: exactBinding,
      marketAdapterRequired: true,
      marketAdapterApproval: false,
      safeEvidence: { marketAdapterAddress },
    });
    return new LimitlessWalletPreparationAdapter(
      async (request) => buildLimitlessRuntimeFacts(request, evidence),
      () => NOW,
    ).inspect(input(exactBinding, "sell", "clob"));
  };
  const first = await revision("0x00000000000000000000000000000000000000a1");
  const changed = await revision("0x00000000000000000000000000000000000000b2");
  assert.equal(first.status, "setup_required");
  assert.equal(changed.status, "setup_required");
  assert.notEqual(first.inspectionRevision, changed.inspectionRevision);
});

await test("Polymarket runtime facts produce ready rows for every purpose", async () => {
  for (const purpose of [
    "fund",
    "buy",
    "sell",
    "redeem",
    "withdraw",
  ] as const) {
    for (const marketClass of ["standard", "neg_risk"] as const) {
      const exactBinding = binding("polymarket");
      const exactInput = input(
        exactBinding,
        purpose,
        purpose === "fund" || purpose === "withdraw" ? null : marketClass,
      );
      const adapter = new PolymarketWalletPreparationAdapter(
        async (request) =>
          buildPolymarketRuntimeFacts(
            request,
            polymarketEvidence({ binding: exactBinding }),
          ),
        () => NOW,
      );
      const result = await adapter.inspect(exactInput);
      assert.equal(result.status, "ready", `${purpose}:${marketClass}`);
      assert.equal(
        result.safeLabel,
        "Polymarket · Hunch Trading Wallet",
        `${purpose}:${marketClass}`,
      );
    }
  }
});

await test("closed markets and unavailable market evidence have distinct reasons", async () => {
  const exactBinding = binding("polymarket");
  for (const resolved of [true, false]) {
    const evidence = polymarketEvidence({ binding: exactBinding });
    const adapter = new PolymarketWalletPreparationAdapter(
      async (request) =>
        buildPolymarketRuntimeFacts(request, {
          ...evidence,
          market: { ...evidence.market, resolved, orderable: false },
        }),
      () => NOW,
    );
    const result = await adapter.inspect(
      input(exactBinding, "buy", "standard"),
    );
    assert.equal(result.status, "unavailable");
    assert.ok(
      result.reasonCodes.includes(
        resolved ? "market_not_orderable" : "market_evidence_unavailable",
      ),
    );
  }
});

await test("unknown wallet authority fails closed", async () => {
  const exactBinding = binding("polymarket");
  const exactInput = input(exactBinding, "fund", null);
  const adapter = new PolymarketWalletPreparationAdapter(
    async (request) =>
      buildPolymarketRuntimeFacts(
        request,
        polymarketEvidence({
          binding: exactBinding,
          wallet: {
            source: "unknown",
            internal: false,
            privyWalletId: null,
            profileObservedAt: null,
            displayLabel: "Connected wallet 0x000000…",
          },
        }),
      ),
    () => NOW,
  );
  const result = await adapter.inspect(exactInput);
  assert.equal(result.status, "unavailable");
  assert.equal(result.readinessClass, "external_view_only");
  assert.ok(result.reasonCodes.includes("wallet_unavailable"));
});

await test("deferred actions are materialized only after revision revalidation", async () => {
  const exactBinding = binding("polymarket");
  const exactInput = input(exactBinding, "buy", "standard");
  let materializations = 0;
  const evidence = polymarketEvidence({
    binding: exactBinding,
    credentials: {
      present: false,
      boundToExactWallet: false,
      verified: false,
      observedAt: null,
      stale: false,
    },
    standardExchangeAllowance: false,
  });
  const adapter = new PolymarketWalletPreparationAdapter(
    async (request) => buildPolymarketRuntimeFacts(request, evidence),
    () => NOW,
    async ({ requiredActions }) => {
      materializations += 1;
      return requiredActions.map((requirement): PreparationActionTemplate => {
        if (requirement.summary.kind === "signature") {
          return {
            ...requirement,
            action: {
              kind: "signature" as const,
              networkId: exactBinding.settlementLocation.asset.networkId,
              signerWalletId: exactBinding.executionWalletId,
              payloadKind: "personal_message" as const,
              payload: { message: "bounded preparation request" },
            },
          };
        }
        if (requirement.summary.kind === "external_handoff") {
          return {
            ...requirement,
            action: {
              kind: "external_handoff",
              networkId: exactBinding.settlementLocation.asset.networkId,
              actorWalletId: exactBinding.executionWalletId,
              handoffKind: "polymarket_proxy_execute",
              payload: { calls: [] },
            },
          };
        }
        assert.equal(requirement.summary.kind, "evm_transaction");
        return {
          ...requirement,
          action: {
            kind: "evm_transaction",
            networkId: exactBinding.settlementLocation.asset.networkId,
            senderWalletId: exactBinding.executionWalletId,
            to: "0x00000000000000000000000000000000000000c1",
            data: "0x1234",
            valueRaw: "0",
            gasLimitRaw: null,
          },
        };
      });
    },
  );
  const inspected = await adapter.inspect(exactInput);
  assert.equal(materializations, 0);
  assert.equal(inspected.status, "setup_required");
  const actions = await adapter.prepare({
    ...exactInput,
    operationId: "operation_runtime_12345678",
    expectedInspectionRevision: inspected.inspectionRevision,
  });
  assert.equal(materializations, 1);
  assert.equal(actions.length, 2);
  assert.ok(actions.every((action) => action.actionId.startsWith("action_")));
});

await test("Limitless fund readiness does not imply CLOB or AMM readiness", async () => {
  const exactBinding = binding("limitless");
  const evidence = limitlessEvidence({
    binding: exactBinding,
    credentials: {
      present: false,
      boundToExactWallet: false,
      verified: false,
      observedAt: null,
      stale: false,
    },
    clobAllowance: 0n,
    ammAllowance: 0n,
  });
  const adapter = new LimitlessWalletPreparationAdapter(
    async (request) => buildLimitlessRuntimeFacts(request, evidence),
    () => NOW,
  );
  const fund = await adapter.inspect(input(exactBinding, "fund", null));
  const clobBuy = await adapter.inspect(input(exactBinding, "buy", "clob"));
  const ammBuy = await adapter.inspect(input(exactBinding, "buy", "amm"));
  assert.equal(fund.status, "ready");
  assert.equal(fund.safeLabel, "Limitless · Hunch Trading Wallet");
  assert.equal(clobBuy.status, "setup_required");
  assert.equal(ammBuy.status, "setup_required");
  assert.ok(clobBuy.reasonCodes.includes("venue_profile_missing"));
  assert.ok(ammBuy.reasonCodes.includes("operator_approval_required"));
});

await test("Limitless CLOB and AMM approval evidence is not interchangeable", async () => {
  const exactBinding = binding("limitless");
  const evidence = limitlessEvidence({
    binding: exactBinding,
    clobAllowance: 1n,
    ammAllowance: 0n,
  });
  const adapter = new LimitlessWalletPreparationAdapter(
    async (request) => buildLimitlessRuntimeFacts(request, evidence),
    () => NOW,
  );
  const clob = await adapter.inspect(input(exactBinding, "buy", "clob"));
  const amm = await adapter.inspect(input(exactBinding, "buy", "amm"));
  assert.equal(clob.status, "ready");
  assert.equal(amm.status, "setup_required");
});

await test("Limitless AMM sell does not require an absent market adapter", async () => {
  const exactBinding = binding("limitless");
  const evidence = limitlessEvidence({
    binding: exactBinding,
    ammApproval: false,
    marketAdapterRequired: false,
    marketAdapterApproval: false,
  });
  const adapter = new LimitlessWalletPreparationAdapter(
    async (request) => buildLimitlessRuntimeFacts(request, evidence),
    () => NOW,
  );
  const result = await adapter.inspect(input(exactBinding, "sell", "amm"));
  assert.equal(result.status, "setup_required");
  assert.deepEqual(result.reasonCodes, ["operator_approval_required"]);
  assert.equal(result.requiredActions.length, 1);
  assert.equal(
    result.requiredActions[0]?.safeLabel,
    "Approve conditional tokens for the canonical Limitless AMM",
  );
});

await test("known zero venue cash remains a selectable Buy destination", async () => {
  const limitlessBinding = binding("limitless");
  const limitless = new LimitlessWalletPreparationAdapter(
    async (request) =>
      buildLimitlessRuntimeFacts(
        request,
        limitlessEvidence({
          binding: limitlessBinding,
          cashRaw: "0",
          cashLockedRaw: "0",
        }),
      ),
    () => NOW,
  );
  const limitlessBuy = await limitless.inspect(
    input(limitlessBinding, "buy", "amm"),
  );
  assert.equal(limitlessBuy.status, "ready");
  assert.ok(!limitlessBuy.reasonCodes.includes("cash_availability_unknown"));

  const polymarketBinding = binding("polymarket");
  const polymarket = new PolymarketWalletPreparationAdapter(
    async (request) =>
      buildPolymarketRuntimeFacts(
        request,
        polymarketEvidence({
          binding: polymarketBinding,
          collateralRaw: "0",
          collateralLockedRaw: "0",
        }),
      ),
    () => NOW,
  );
  const polymarketBuy = await polymarket.inspect(
    input(polymarketBinding, "buy", "standard"),
  );
  assert.equal(polymarketBuy.status, "ready");
  assert.ok(!polymarketBuy.reasonCodes.includes("cash_availability_unknown"));
});

await test("undeployed Polymarket Deposit Wallet requests setup instead of RPC recovery", async () => {
  const exactBinding = binding("polymarket");
  const adapter = new PolymarketWalletPreparationAdapter(
    async (request) =>
      buildPolymarketRuntimeFacts(
        request,
        polymarketEvidence({
          binding: exactBinding,
          walletDeployed: false,
          // Funds may arrive at the counterfactual address before the relayer
          // deploys it; that must make deployment more urgent, not unavailable.
          collateralRaw: "1000000",
          collateralLockedRaw: "0",
          clobCollateralVisible: true,
        }),
      ),
    () => NOW,
  );

  const result = await adapter.inspect(input(exactBinding, "buy", "standard"));

  assert.equal(result.status, "setup_required");
  assert.deepEqual(result.reasonCodes, ["wallet_not_deployed"]);
  assert.ok(!result.reasonCodes.includes("rpc_unavailable"));
  assert.ok(!result.reasonCodes.includes("clob_collateral_not_visible"));
});

await test("Limitless funding target does not depend on current RPC cash observation", async () => {
  const exactBinding = binding("limitless");
  const adapter = new LimitlessWalletPreparationAdapter(
    async (request) =>
      buildLimitlessRuntimeFacts(
        request,
        limitlessEvidence({
          binding: exactBinding,
          rpcAvailable: false,
          cashObserved: false,
          cashRaw: null,
          cashLockedRaw: "0",
        }),
      ),
    () => NOW,
  );

  const result = await adapter.inspect(input(exactBinding, "fund", null));

  assert.equal(result.status, "ready");
  assert.deepEqual(
    result.evidence.checks.map((check) => check.checkId),
    ["wallet_provisioned", "binding_owned"],
  );
  assert.ok(!result.reasonCodes.includes("rpc_unavailable"));
  assert.ok(!result.reasonCodes.includes("cash_availability_unknown"));
});

await test("zero Limitless cash exposes only the required automatic approval", async () => {
  const exactBinding = binding("limitless");
  const adapter = new LimitlessWalletPreparationAdapter(
    async (request) =>
      buildLimitlessRuntimeFacts(
        request,
        limitlessEvidence({
          binding: exactBinding,
          cashRaw: "0",
          cashLockedRaw: "0",
          ammAllowance: 0n,
        }),
      ),
    () => NOW,
  );
  const result = await adapter.inspect(input(exactBinding, "buy", "amm"));
  assert.equal(result.status, "setup_required");
  assert.deepEqual(result.reasonCodes, ["operator_approval_required"]);
});

await test("unknown venue cash still fails closed", async () => {
  const exactBinding = binding("limitless");
  const adapter = new LimitlessWalletPreparationAdapter(
    async (request) =>
      buildLimitlessRuntimeFacts(
        request,
        limitlessEvidence({
          binding: exactBinding,
          cashObserved: false,
          cashRaw: null,
          cashLockedRaw: "0",
        }),
      ),
    () => NOW,
  );
  const result = await adapter.inspect(input(exactBinding, "buy", "amm"));
  assert.equal(result.status, "unavailable");
  assert.ok(result.reasonCodes.includes("cash_availability_unknown"));
});

await test("only a terminal, same-controller AMM buy can recheck an identical spent approval", async () => {
  const request = {
    venueBindingOptionId: "binding",
    purpose: "buy" as const,
    marketClass: "amm",
    marketContextId: "limitless:332625",
    positionActionRef: null,
    controllerWalletRef: "controller",
    expectedInspectionRevision: "same-revision",
    limitlessMarketBuyRaw: "2000000",
  };
  const run = {
    status: "succeeded",
    controllerWalletRef: "controller",
    resolvedAt: NOW,
    actions: [{ state: "succeeded" }],
  } as const;
  assert.ok(canReinspectCompletedAmmBuy(request, run));
  for (const status of ["submitted", "ambiguous", "action_required"] as const) {
    assert.ok(!canReinspectCompletedAmmBuy(request, { ...run, status }));
    assert.ok(
      !canReinspectCompletedAmmBuy(request, {
        ...run,
        actions: [{ state: status }],
      }),
    );
  }
  for (const changed of [
    { controllerWalletRef: "different" },
    { marketClass: "clob" },
    { limitlessMarketBuyRaw: undefined },
  ]) {
    assert.ok(!canReinspectCompletedAmmBuy({ ...request, ...changed }, run));
  }
});

await test("Limitless BUY prepares only the selected spender when previous trades consumed its allowance", async () => {
  const exactBinding = binding("limitless");
  const clobAddress = "0x0000000000000000000000000000000000000011";
  const negRiskAddress = "0x0000000000000000000000000000000000000012";
  const ammAddress = "0x0000000000000000000000000000000000000013";
  const erc20 = new Interface([
    "function approve(address spender,uint256 amount)",
  ]);
  const materializer = createLimitlessRuntimeActionMaterializer({
    wallet: {
      id: exactBinding.executionWalletId,
      userId: exactBinding.settlementLocation.accountId,
      walletAddress: exactBinding.accountRef,
      walletType: "ethereum",
      name: null,
      isPrimary: true,
      isVerified: true,
      privyWalletId: "privy-exact-limitless-fixture",
      walletSource: "embedded",
      isInternalWallet: true,
      privyProfileUpdatedAt: NOW,
      createdAt: NOW,
      updatedAt: NOW,
    },
    adapterAddress: null,
    ammAddress,
    clobAddress,
    negRiskAddress,
  });
  for (const [marketClass, expected, target] of [
    ["clob", "clob_usdc_allowance", clobAddress],
    ["clob_neg_risk", "clob_neg_risk_usdc_allowance", negRiskAddress],
    ["amm", "amm_usdc_allowance", ammAddress],
    ["amm_neg_risk", "amm_usdc_allowance", ammAddress],
  ] as const) {
    const request = {
      ...input(exactBinding, "buy", marketClass),
      limitlessMarketBuyRaw: "1000000",
    };
    let remaining: bigint | null = 800_000n;
    const adapter = new LimitlessWalletPreparationAdapter(
      async (requested) =>
        buildLimitlessRuntimeFacts(
          requested,
          limitlessEvidence({
            binding: exactBinding,
            clobAllowance: marketClass === "clob" ? remaining : 99_000_000n,
            negRiskClobAllowance:
              marketClass === "clob_neg_risk" ? remaining : 99_000_000n,
            ammAllowance: target === ammAddress ? remaining : 99_000_000n,
            feeModuleAllowance:
              target === ammAddress ? undefined : { state: "ready" },
          }),
        ),
      () => NOW,
      materializer,
    );
    const needsApproval = await adapter.inspect(request);
    assert.equal(needsApproval.status, "setup_required");
    assert.equal(
      needsApproval.evidence.facts.exchangeAllowanceRequiredRaw,
      "1000000",
    );
    const larger = await adapter.inspect({
      ...request,
      limitlessMarketBuyRaw: "2000000",
    });
    assert.notEqual(
      larger.inspectionRevision,
      needsApproval.inspectionRevision,
    );
    assert.equal(needsApproval.requiredActions.length, 1);
    assert.equal(
      needsApproval.requiredActions[0]?.safeLabel.includes("fees"),
      false,
    );
    assert.equal(needsApproval.requiredActions[0]?.sponsorship, "requested");
    assert.equal(needsApproval.requiredActions[0]?.valueMoving, false);
    assert.ok(
      needsApproval.evidence.checks.some(
        (check) =>
          check.checkId === expected && check.status === "action_required",
      ),
    );
    const actions = await adapter.prepare({
      ...request,
      operationId: "operation_limitless_exchange_fixture",
      expectedInspectionRevision: needsApproval.inspectionRevision,
    });
    assert.equal(actions.length, 1);
    const approve = actions[0];
    assert.ok(approve?.kind === "evm_transaction");
    assert.equal(approve.networkId, "evm:8453");
    assert.equal(approve.senderWalletId, exactBinding.executionWalletId);
    assert.equal(approve.to, fundingSidecarRuntimeConfig.limitlessUsdcAddress);
    assert.equal(approve.valueRaw, "0");
    const [spender, allowance] = erc20.decodeFunctionData(
      "approve",
      approve.data,
    );
    assert.equal(spender, target);
    assert.equal(
      allowance,
      target === ammAddress ? 1_000_000n : (1n << 256n) - 1n,
      "AMM approval is scoped to the buy; CLOB keeps its exchange policy",
    );
    assert.equal(
      (await adapter.inspect(input(exactBinding, "buy", marketClass))).status,
      "ready",
    );
    remaining = 1_000_000n;
    const ready = await adapter.inspect(request);
    assert.equal(ready.status, "ready");
    assert.notEqual(ready.inspectionRevision, needsApproval.inspectionRevision);
    remaining = 999_999n;
    assert.equal((await adapter.inspect(request)).status, "setup_required");
    remaining = 0n;
    assert.equal((await adapter.inspect(request)).status, "setup_required");
    if (target === ammAddress) {
      const discovery = input(exactBinding, "buy", marketClass);
      const unscoped = await adapter.inspect(discovery);
      await assert.rejects(
        adapter.prepare({
          ...discovery,
          expectedInspectionRevision: unscoped.inspectionRevision,
          operationId: "operation_unscoped_amm",
        }),
        /reviewed buy amount/,
      );
    }
    remaining = null;
    const unavailable = await adapter.inspect(request);
    assert.equal(unavailable.status, "unavailable");
    assert.equal(unavailable.requiredActions.length, 0);
  }
});

await test("Limitless CLOB market buy preparation owns the separate fee allowance", async () => {
  const exactBinding = binding("limitless");
  const request = {
    ...input(exactBinding, "buy", "clob"),
    limitlessMarketBuyRaw: "1000000",
  };
  const approval = {
    amountRaw: "1000000",
    marketSlug: "test-market",
    token: exactBinding.settlementLocation.asset.assetId,
    spender: "0x0000000000000000000000000000000000000012",
  };
  const inspect = (
    feeModuleAllowance: LimitlessRuntimeEvidence["feeModuleAllowance"],
    internal = true,
    scoped = true,
  ) => {
    const evidence = limitlessEvidence({
      binding: exactBinding,
      feeModuleAllowance,
    });
    const adapter = new LimitlessWalletPreparationAdapter(
      async (requested) =>
        buildLimitlessRuntimeFacts(requested, {
          ...evidence,
          wallet: { ...evidence.wallet, internal },
          topology: internal ? "internal_eoa" : "external_eoa",
          executionMode: internal ? "privy_authorization" : "web_client",
        }),
      () => NOW,
    );
    return adapter.inspect(
      scoped ? request : input(exactBinding, "buy", "clob"),
    );
  };
  const required = await inspect({ state: "required", approval });
  assert.equal(required.status, "setup_required");
  assert.equal(required.requiredActions.length, 1);
  assert.equal(required.requiredActions[0]?.sponsorship, "requested");
  assert.equal(required.requiredActions[0]?.valueMoving, false);
  const external = await inspect({ state: "required", approval }, false);
  assert.equal(external.status, "user_action_required");
  assert.equal(external.requiredActions[0]?.sponsorship, "none");
  assert.equal((await inspect({ state: "ready" })).status, "ready");
  assert.equal((await inspect({ state: "not_required" })).status, "ready");
  const unavailable = await inspect({ state: "unavailable" });
  assert.equal(unavailable.status, "unavailable");
  assert.equal(unavailable.requiredActions.length, 0);
  assert.equal((await inspect(undefined, true, false)).status, "ready");
});

console.log("[funding-runtime-facts-tests] complete");
