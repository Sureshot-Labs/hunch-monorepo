import assert from "node:assert/strict";
import test from "node:test";
import {
  POLYMARKET_PROTOCOL_CONTRACTS,
  resolvePolymarketMarketAssets,
  buildPolymarketAssetContext,
} from "@hunch/shared";

import type { Pool } from "@hunch/infra";

import type { UserWallet } from "../../../auth.js";
import type { ApiTradeMarket } from "../../../services/api-trading-market-repo.js";
import type { PreparationResult } from "../../domain/contracts.js";
import {
  type PreparedRuntimeDestination,
  type RuntimeVenueInspectionInput,
  WalletPreparationRuntimeService,
  type WalletPreparationRuntimeDriver,
  walletPreparationRuntimeTestHooks,
} from "../../preparation/runtime-service.js";

const NOW = new Date("2026-07-29T00:00:00.000Z");
const ACCOUNT_ID = "00000000-0000-4000-8000-000000000001";
const SELECTED_WALLET_ID = "00000000-0000-4000-8000-000000000012";
const SELECTED_BINDING_ID = "binding_selected_12345678";

function wallet(index: number): UserWallet {
  return {
    id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    userId: ACCOUNT_ID,
    walletAddress: `0x${index.toString(16).padStart(40, "0")}`,
    walletType: "ethereum",
    name: `Wallet ${index}`,
    isPrimary: index === 11,
    isVerified: true,
    privyWalletId: null,
    walletSource: "embedded",
    isInternalWallet: true,
    privyProfileUpdatedAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

const wallets = [wallet(11), wallet(12), wallet(13)] as const;

const market: ApiTradeMarket = {
  accepting_orders: true,
  best_ask: "0.52",
  best_bid: "0.50",
  clob_token_ids: null,
  close_time: new Date("2026-08-01T00:00:00.000Z"),
  condition_id: "condition-1",
  event_id: "polymarket:event-1",
  event_end_time: new Date("2026-08-01T00:00:00.000Z"),
  event_title: "Test event",
  expiration_time: new Date("2026-08-01T00:00:00.000Z"),
  id: "polymarket:market-1",
  is_initialized: true,
  last_price: "0.51",
  metadata: {},
  neg_risk: false,
  neg_risk_parent_condition_id: null,
  neg_risk_request_id: null,
  outcomes: '["YES","NO"]',
  question_id: "question-1",
  slug: "test-market",
  status: "active",
  title: "Test market",
  token_no: "token-no",
  token_yes: "token-yes",
  updated_at: NOW,
  venue: "polymarket",
  venue_market_id: "market-1",
};

function preparedDestination(
  input: RuntimeVenueInspectionInput,
): PreparedRuntimeDestination {
  const preparation = {
    status: "ready",
    expiresAt: new Date(NOW.getTime() + 45_000).toISOString(),
  } as unknown as PreparationResult;
  return {
    frozen: {
      bindingOption: {
        venueBindingOptionId:
          input.wallet.id === SELECTED_WALLET_ID
            ? SELECTED_BINDING_ID
            : `binding_${input.wallet.id}`,
      },
      preparation,
    } as unknown as PreparedRuntimeDestination["frozen"],
    preparation,
    wallet: input.wallet,
  } as unknown as PreparedRuntimeDestination;
}

function driver(
  inspected: RuntimeVenueInspectionInput[],
): WalletPreparationRuntimeDriver {
  return {
    venueId: "polymarket",
    supportedMarketClasses: ["standard", "neg_risk"],
    supportsWallet: () => true,
    inspect: async (input) => {
      inspected.push(input);
      return preparedDestination(input);
    },
    ownerCandidates: async ({ wallets: candidates }) => ({
      candidateWallets: candidates,
      ownershipHinted: candidates.length > 0,
    }),
    matchesAccountRef: () => false,
  };
}

function venueDriver(input: {
  inspected: RuntimeVenueInspectionInput[];
  venueId: "polymarket" | "limitless";
  inspect: (
    inspection: RuntimeVenueInspectionInput,
  ) => Promise<PreparedRuntimeDestination>;
}): WalletPreparationRuntimeDriver {
  return {
    venueId: input.venueId,
    supportedMarketClasses: ["standard", "neg_risk"],
    supportsWallet: () => true,
    inspect: async (inspection) => {
      input.inspected.push(inspection);
      return input.inspect(inspection);
    },
    ownerCandidates: async ({ wallets: candidates }) => ({
      candidateWallets: candidates,
      ownershipHinted: candidates.length > 0,
    }),
    matchesAccountRef: () => false,
  };
}

function marketDb(queries: string[]): Pool {
  return {
    query: async (sql: string) => {
      queries.push(sql);
      assert.match(sql, /WHERE m\.id = \$1/i);
      return { rows: [market], rowCount: 1 };
    },
  } as unknown as Pool;
}

await test("explicit binding controller inspects exactly the selected wallet", async () => {
  const inspected: RuntimeVenueInspectionInput[] = [];
  const queries: string[] = [];
  const service = new WalletPreparationRuntimeService(
    marketDb(queries),
    () => NOW,
    [driver(inspected)],
    async () => wallets,
  );

  const preparation = await service.inspectBindingOption({
    accountId: ACCOUNT_ID,
    purpose: "buy",
    marketContextId: market.id,
    marketClass: null,
    positionActionRef: null,
    compatibleVenueBindingOptionIds: [SELECTED_BINDING_ID],
    controllerWalletRef: SELECTED_WALLET_ID,
    venueBindingOptionId: SELECTED_BINDING_ID,
  });

  assert.equal(preparation.status, "ready");
  assert.deepEqual(
    inspected.map((input) => input.wallet.id),
    [SELECTED_WALLET_ID],
  );
  assert.equal(queries.length, 1);
});

await test("onboarding shortens only negative cache and preserves singleflight and ready reuse", async () => {
  for (const shortReuse of [undefined, 3_000]) {
    let now = NOW.getTime();
    let calls = 0;
    let ready = false;
    const service = new WalletPreparationRuntimeService(
      marketDb([]),
      () => new Date(now),
      [
        {
          ...driver([]),
          inspect: async (input) => {
            calls++;
            const value = preparedDestination(input);
            return {
              ...value,
              frozen: {
                ...value.frozen,
                preparation: {
                  ...value.frozen.preparation,
                  status: ready ? "ready" : "setup_required",
                },
              },
            };
          },
        },
      ],
      async () => wallets,
      shortReuse,
    );
    const request = {
      accountId: ACCOUNT_ID,
      purpose: "buy" as const,
      marketContextId: market.id,
      marketClass: null,
      positionActionRef: null,
      compatibleVenueBindingOptionIds: [SELECTED_BINDING_ID],
      controllerWalletRef: SELECTED_WALLET_ID,
      venueBindingOptionId: SELECTED_BINDING_ID,
    };
    await Promise.all(
      Array.from({ length: 8 }, () => service.inspectBindingOption(request)),
    );
    assert.equal(calls, 1);
    ready = true;
    now += 2_999;
    assert.equal(
      (await service.inspectBindingOption(request)).status,
      "setup_required",
    );
    now += 1;
    assert.equal(
      (await service.inspectBindingOption(request)).status,
      shortReuse ? "ready" : "setup_required",
    );
    if (!shortReuse) {
      now = NOW.getTime() + 30_000;
      assert.equal(
        (await service.inspectBindingOption(request)).status,
        "ready",
      );
    }
    assert.equal(calls, 2);
    now += 3_001;
    await service.inspectBindingOption(request);
    assert.equal(calls, 2, "successful evidence retains ordinary reuse");
    await service.inspectBindingOption(request, { forceFresh: true });
    assert.equal(calls, 3, "execution still bypasses cached evidence");
  }
});

await test("authoritative binding inspection bypasses reusable pre-action evidence", async () => {
  const inspected: RuntimeVenueInspectionInput[] = [];
  const queries: string[] = [];
  const service = new WalletPreparationRuntimeService(
    marketDb(queries),
    () => NOW,
    [driver(inspected)],
    async () => wallets,
  );
  const request = {
    accountId: ACCOUNT_ID,
    purpose: "buy" as const,
    marketContextId: market.id,
    marketClass: null,
    positionActionRef: null,
    compatibleVenueBindingOptionIds: [SELECTED_BINDING_ID],
    controllerWalletRef: SELECTED_WALLET_ID,
    venueBindingOptionId: SELECTED_BINDING_ID,
  };

  await service.inspectBindingOption(request);
  await service.inspectBindingOption(request);
  assert.equal(inspected.length, 1);

  await service.inspectBindingOption(request, { forceFresh: true });
  assert.equal(inspected.length, 2);
  assert.equal(inspected[1]?.forceFresh, true);
});

await test("failed forceFresh discards old readiness instead of resurrecting it", async () => {
  const inspected: RuntimeVenueInspectionInput[] = [];
  let ready = false;
  let rpcFailed = false;
  const service = new WalletPreparationRuntimeService(
    marketDb([]),
    () => NOW,
    [
      venueDriver({
        inspected,
        venueId: "polymarket",
        inspect: async (input) => {
          if (rpcFailed) throw new Error("RPC unavailable");
          const result = preparedDestination(input);
          return {
            ...result,
            frozen: {
              ...result.frozen,
              preparation: {
                ...result.frozen.preparation,
                status: ready ? "ready" : "setup_required",
              } as PreparationResult,
            },
          };
        },
      }),
    ],
    async () => wallets,
  );
  const request = {
    accountId: ACCOUNT_ID,
    purpose: "buy" as const,
    marketContextId: market.id,
    marketClass: null,
    positionActionRef: null,
    compatibleVenueBindingOptionIds: [SELECTED_BINDING_ID],
    controllerWalletRef: SELECTED_WALLET_ID,
    venueBindingOptionId: SELECTED_BINDING_ID,
  };
  assert.equal(
    (await service.inspectBindingOption(request)).status,
    "setup_required",
  );
  rpcFailed = true;
  await assert.rejects(
    service.inspectBindingOption(request, { forceFresh: true }),
  );
  rpcFailed = false;
  ready = true;
  assert.equal((await service.inspectBindingOption(request)).status, "ready");
  assert.equal(
    inspected.length,
    3,
    "same-clock read cannot reuse pre-approval evidence",
  );
});

await test("older normal inspection cannot overwrite newer forceFresh evidence", async () => {
  const inspected: RuntimeVenueInspectionInput[] = [];
  const queries: string[] = [];
  let resolveNormal!: (value: PreparedRuntimeDestination) => void;
  let resolveFresh!: (value: PreparedRuntimeDestination) => void;
  const service = new WalletPreparationRuntimeService(
    marketDb(queries),
    () => NOW,
    [
      venueDriver({
        inspected,
        venueId: "polymarket",
        inspect: (inspection) =>
          new Promise<PreparedRuntimeDestination>((resolve) => {
            if (inspection.forceFresh) resolveFresh = resolve;
            else resolveNormal = resolve;
          }),
      }),
    ],
    async () => wallets,
  );
  const request = {
    accountId: ACCOUNT_ID,
    purpose: "buy" as const,
    marketContextId: market.id,
    marketClass: null,
    positionActionRef: null,
    compatibleVenueBindingOptionIds: [SELECTED_BINDING_ID],
    controllerWalletRef: SELECTED_WALLET_ID,
    venueBindingOptionId: SELECTED_BINDING_ID,
  };

  const normal = service.inspectBindingOption(request);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const fresh = service.inspectBindingOption(request, { forceFresh: true });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const postBroadcastFollower = service.inspectBindingOption(request);

  const freshInspection = inspected.find((entry) => entry.forceFresh === true);
  assert.ok(freshInspection);
  const freshDestination = preparedDestination(freshInspection);
  resolveFresh(freshDestination);
  assert.equal((await fresh).status, "ready");
  assert.equal((await postBroadcastFollower).status, "ready");

  const normalInspection = inspected.find((entry) => entry.forceFresh !== true);
  assert.ok(normalInspection);
  const normalDestination = preparedDestination(normalInspection);
  const stalePreparation = {
    ...normalDestination.frozen.preparation,
    status: "setup_required",
  } as PreparationResult;
  const staleDestination = {
    ...normalDestination,
    frozen: {
      ...normalDestination.frozen,
      preparation: stalePreparation,
    },
  } as PreparedRuntimeDestination;
  resolveNormal(staleDestination);
  assert.equal((await normal).status, "setup_required");

  const cached = await service.inspectBindingOption(request);
  assert.equal(cached.status, "ready");
  assert.equal(inspected.length, 2);
});

await test("one destination discovery resolves and shares one immutable market context", async () => {
  const inspected: RuntimeVenueInspectionInput[] = [];
  const queries: string[] = [];
  const service = new WalletPreparationRuntimeService(
    marketDb(queries),
    () => NOW,
    [driver(inspected)],
    async () => wallets,
  );

  const destinations = await service.frozenDestinations(
    {
      accountId: ACCOUNT_ID,
      purpose: "buy",
      marketContextId: market.id,
      marketClass: null,
      positionActionRef: null,
      compatibleVenueBindingOptionIds: null,
      controllerWalletRef: null,
    },
    market,
  );

  assert.equal(destinations.length, wallets.length);
  assert.equal(queries.length, 0);
  assert.equal(inspected.length, wallets.length);
  const contexts = inspected.map((input) => input.resolvedMarketContext);
  assert.ok(contexts.every(Boolean));
  assert.equal(new Set(contexts).size, 1);
  assert.equal(contexts[0]?.market, market);
});

await test("V2 preparation selects PM/V3 and never downgrades malformed V2 metadata", () => {
  const condition = (1n << 248n) | (7n << 120n);
  const protocol = resolvePolymarketMarketAssets({
    version: "v2",
    conditionId: `0x${condition.toString(16).padStart(64, "0")}`,
    positionIds: [condition.toString(), (condition | 1n).toString()],
    outcomes: ["Yes", "No"],
    negRisk: false,
  });
  const v2Market = {
    ...market,
    condition_id: protocol.conditionId,
    token_yes: protocol.assets[0],
    token_no: protocol.assets[1],
    metadata: {
      version: "v2",
      positionIds: protocol.assets,
      polymarketProtocol: protocol,
    },
  };
  const resolve = (row: ApiTradeMarket) =>
    walletPreparationRuntimeTestHooks.runtimeMarketContextFromMarket({
      venue: "polymarket",
      market: row,
      requestedMarketClass: null,
    });
  const selected = resolve(v2Market);
  assert.equal(selected.marketClass, "protocol_v2");
  assert.equal(selected.adapterAddress, POLYMARKET_PROTOCOL_CONTRACTS.router);
  assert.equal(selected.evidence.resolved, true);
  const malformed = resolve({
    ...v2Market,
    metadata: {
      version: "v2",
      polymarketProtocol: { ...protocol, assets: ["1", "2"] },
    },
  });
  assert.equal(malformed.marketClass, "protocol_v2");
  assert.equal(malformed.evidence.resolved, false);
  assert.equal(malformed.evidence.exchangeResolved, false);
  for (const negRisk of [false, true]) {
    const legacy = resolvePolymarketMarketAssets({
      version: "v1",
      conditionId: protocol.conditionId,
      clobTokenIds: ["7", "8"],
      outcomes: ["Yes", "No"],
      negRisk,
    });
    const context = buildPolymarketAssetContext(v2Market.id, legacy, "7");
    const historical =
      walletPreparationRuntimeTestHooks.runtimeMarketContextFromMarket({
        venue: "polymarket",
        market: v2Market,
        requestedMarketClass: null,
        assetContext: context,
      });
    assert.equal(historical.marketClass, negRisk ? "neg_risk" : "standard");
    assert.equal(historical.exchangeAddress, context.exchangeAddress);
    assert.equal(historical.evidence.resolved, true);
    assert.equal(historical.evidence.exchangeResolved, true);
    assert.equal(historical.evidence.quoteGuardAvailable, true);
    assert.deepEqual(historical.assetContext, context);
    assert.equal(
      walletPreparationRuntimeTestHooks.runtimeMarketContextFromMarket({
        venue: "polymarket",
        market: v2Market,
        requestedMarketClass: "protocol_v2",
        assetContext: context,
      }).evidence.resolved,
      false,
      "a contradictory requested class cannot widen the position's approvals",
    );
  }
});

await test("owner-bound redemption inspects the canonical historical owner", async () => {
  const inspected: RuntimeVenueInspectionInput[] = [];
  const exactOwner = wallets[0].walletAddress;
  const service = new WalletPreparationRuntimeService(
    {} as Pool,
    () => NOW,
    [
      {
        venueId: "polymarket",
        supportedMarketClasses: ["standard", "neg_risk"],
        supportsWallet: () => true,
        ownerCandidates: async () => ({
          candidateWallets: [wallets[0]],
          ownershipHinted: true,
        }),
        matchesAccountRef: (accountRef, ownerAddress) =>
          accountRef.toLowerCase() === ownerAddress.toLowerCase(),
        inspect: async (input) => {
          inspected.push(input);
          const binding = {
            bindingId: "binding_historical_owner_12345678",
            accountRef: exactOwner,
          };
          return {
            frozen: {
              preparation: { binding },
            },
            wallet: input.wallet,
          } as unknown as PreparedRuntimeDestination;
        },
      },
    ],
    async () => wallets,
  );

  const resolved = await service.resolveOwnerPreparation({
    accountId: ACCOUNT_ID,
    venueId: "polymarket",
    ownerAddress: exactOwner,
    marketContextId: market.id,
    marketClass: "standard",
  });

  assert.equal(inspected.length, 1);
  assert.equal(inspected[0]?.requiredOwnerAccountRef, exactOwner);
  assert.equal(resolved.frozen.preparation.binding.accountRef, exactOwner);
});

await test("Polymarket SELL probes only the frozen ledger's operator approvals", async () => {
  const conditionId = `0x${"3".repeat(64)}`;
  const protocol = resolvePolymarketMarketAssets({
    version: "v1",
    conditionId,
    clobTokenIds: ["7", "8"],
    outcomes: ["YES", "NO"],
    negRisk: true,
  });
  const context = buildPolymarketAssetContext(market.id, protocol, "7");
  const owner = wallets[0].walletAddress;
  const resolved =
    walletPreparationRuntimeTestHooks.runtimeMarketContextFromMarket({
      venue: "polymarket",
      market,
      requestedMarketClass: "neg_risk",
      assetContext: context,
    });
  const reads: {
    contractAddress: string;
    owner: string;
    operator: string;
    bypassCache?: boolean;
  }[] = [];
  const adapterAddress = wallets[1].walletAddress;
  const approve =
    walletPreparationRuntimeTestHooks.inspectPolymarketSellApprovals;
  assert.deepEqual(
    await approve(
      { ...resolved, adapterAddress },
      owner,
      true,
      async (request) => {
        const { contractAddress, owner, operator, bypassCache } = request;
        reads.push({ contractAddress, owner, operator, bypassCache });
        return operator === context.exchangeAddress;
      },
    ),
    { exchange: true, adapter: false },
  );
  assert.deepEqual(reads, [
    {
      contractAddress: context.positionContract,
      owner,
      operator: context.exchangeAddress,
      bypassCache: true,
    },
    {
      contractAddress: context.positionContract,
      owner,
      operator: adapterAddress,
      bypassCache: true,
    },
  ]);
  assert.equal(
    await approve(resolved, owner, false, async () => {
      throw new Error("offline");
    }),
    null,
  );
});

await test("Polymarket inspection preserves an exact signer-held position owner", () => {
  const signer = wallets[0].walletAddress;
  const deposit = wallets[1].walletAddress;
  assert.equal(
    walletPreparationRuntimeTestHooks.polymarketInspectionAccountRef({
      walletAddress: signer,
      storedFunderAddress: null,
      derivedDepositAddress: deposit,
      requiredOwnerAccountRef: signer,
    }),
    signer,
  );
  assert.throws(() =>
    walletPreparationRuntimeTestHooks.polymarketInspectionAccountRef({
      walletAddress: signer,
      storedFunderAddress: null,
      derivedDepositAddress: deposit,
      requiredOwnerAccountRef: wallets[2].walletAddress,
    }),
  );
});

await test("Limitless preparation resolves the same AMM spender as execution for a single market", () => {
  const address = "0x11a22e5c83572ded6c9db17f633d766713578b14";
  const resolve = (metadata: Record<string, unknown>, negRisk = false) =>
    walletPreparationRuntimeTestHooks.runtimeMarketContextFromMarket({
      venue: "limitless",
      market: {
        ...market,
        id: "limitless:332625",
        venue: "limitless",
        neg_risk: negRisk,
        metadata: { marketType: "single", address, ...metadata },
      },
      requestedMarketClass: null,
    });
  const amm = resolve({ tradeType: "amm" });
  assert.equal(amm.marketClass, "amm");
  assert.equal(amm.ammAddress?.toLowerCase(), address);
  assert.equal(amm.exchangeAddress, null);
  assert.equal(amm.evidence.resolved, true);
  assert.equal(
    resolve({ trade_type: " AMM " }, true).marketClass,
    "amm_neg_risk",
  );
  const clob = resolve({ tradeType: "clob" });
  assert.equal(clob.marketClass, "clob");
  assert.equal(clob.ammAddress, null);
  const malformed = resolve({
    tradeType: "amm",
    address: "bad",
    ammAddress: address,
  });
  assert.equal(malformed.ammAddress, null);
  assert.equal(malformed.evidence.resolved, false);
});

await test("Limitless readiness selects the explicit market exchange over the legacy default", () => {
  const marketExchange = "0x00000000000000000000000000000000000000a1";
  const context =
    walletPreparationRuntimeTestHooks.runtimeMarketContextFromMarket({
      venue: "limitless",
      market: {
        ...market,
        id: "limitless:market-1",
        venue: "limitless",
        metadata: { venueExchange: marketExchange },
      },
      requestedMarketClass: "clob",
    });
  assert.equal(
    context.exchangeAddress?.toLowerCase(),
    marketExchange.toLowerCase(),
  );
  const contracts =
    walletPreparationRuntimeTestHooks.limitlessPreparationContracts({
      marketClass: context.marketClass,
      marketExchangeAddress: context.exchangeAddress,
    });
  assert.equal(contracts.clobAddress?.toLowerCase(), marketExchange);

  const legacy =
    walletPreparationRuntimeTestHooks.limitlessPreparationContracts({
      marketClass: "clob",
      marketExchangeAddress: null,
    });
  assert.ok(legacy.clobAddress);
  assert.notEqual(legacy.clobAddress, marketExchange);
});

await test("Limitless SELL matches both stored token formats without accepting foreign or partial IDs", () => {
  const matches =
    walletPreparationRuntimeTestHooks.matchesExactLimitlessPositionToken;
  assert.equal(matches("limitless:12345", ["12345", null]), true);
  assert.equal(matches("12345", [null, "limitless:12345"]), true);
  for (const token of [
    "12346",
    "polymarket:12345",
    "12345:yes",
    "12345suffix",
  ]) {
    assert.equal(matches(token, ["limitless:12345", null]), false);
    assert.equal(matches("limitless:12345", [token, null]), false);
  }
});

await test("Limitless SELL resolves the indexed market adapter without changing market class", () => {
  const adapter = "0x6151EF8368b6316c1aa3C68453EF083ad31E712D";
  for (const metadata of [
    { venueAdapter: adapter },
    { venue: { adapter } },
    { adapter_address: adapter },
  ]) {
    const context =
      walletPreparationRuntimeTestHooks.runtimeMarketContextFromMarket({
        venue: "limitless",
        market: { ...market, venue: "limitless", metadata },
        requestedMarketClass: "clob",
      });
    assert.equal(context.marketClass, "clob");
    assert.equal(context.adapterAddress, adapter);
    assert.equal(context.evidence.adapterResolved, true);
  }
});

await test("invalid Limitless adapter metadata cannot falsely satisfy adapter resolution", () => {
  for (const metadata of [
    { venueAdapter: "not-an-address" },
    { venue: { adapter: "not-an-address" } },
  ]) {
    const context =
      walletPreparationRuntimeTestHooks.runtimeMarketContextFromMarket({
        venue: "limitless",
        market: { ...market, venue: "limitless", metadata },
        requestedMarketClass: "clob",
      });
    assert.equal(context.adapterAddress, null);
    assert.equal(context.evidence.adapterResolved, false);
  }
  const ordinary =
    walletPreparationRuntimeTestHooks.runtimeMarketContextFromMarket({
      venue: "limitless",
      market: { ...market, venue: "limitless", metadata: {} },
      requestedMarketClass: "clob",
    });
  assert.equal(ordinary.evidence.adapterResolved, true);
  assert.equal(ordinary.adapterAddress, null);
});

await test("only the canonical derived Deposit Wallet is owner verified", () => {
  const signer = wallets[0].walletAddress;
  const canonicalDeposit = wallets[1].walletAddress;
  const arbitraryStoredFunder = wallets[2].walletAddress;
  const signatureTypeThreeCandidate = {
    funder: arbitraryStoredFunder,
    signatureType: 3 as const,
    source: "stored" as const,
    expectedContract: true,
    deployed: false,
    contractKind: "NOT_DEPLOYED" as const,
  };

  assert.deepEqual(
    walletPreparationRuntimeTestHooks.polymarketTopology({
      signer,
      funder: canonicalDeposit,
      candidate: null,
      deposit: {
        address: canonicalDeposit,
        deployed: false,
        generation: "beacon",
        factory: wallets[0].walletAddress,
        implementation: wallets[1].walletAddress,
        beacon: wallets[2].walletAddress,
      },
    }),
    {
      topology: "deposit_wallet",
      deployed: false,
      ownerVerified: true,
      executionMode: "venue_relayer",
    },
  );
  assert.deepEqual(
    walletPreparationRuntimeTestHooks.polymarketTopology({
      signer,
      funder: arbitraryStoredFunder,
      candidate: signatureTypeThreeCandidate,
      deposit: {
        address: canonicalDeposit,
        deployed: false,
        generation: "beacon",
        factory: wallets[0].walletAddress,
        implementation: wallets[1].walletAddress,
        beacon: wallets[2].walletAddress,
      },
    }),
    {
      topology: "unknown_contract",
      deployed: false,
      ownerVerified: false,
      executionMode: "web_client",
    },
  );
});

await test("external wallets verify a distinct stored Deposit Wallet canonically", () => {
  const signer = wallets[0].walletAddress;
  const storedFunder = wallets[1].walletAddress;

  assert.equal(
    walletPreparationRuntimeTestHooks.shouldInspectPolymarketDepositWallet({
      internalWallet: false,
      requiredOwnerAccountRef: null,
      storedFunderAddress: storedFunder,
      walletAddress: signer,
    }),
    true,
  );
  assert.equal(
    walletPreparationRuntimeTestHooks.shouldInspectPolymarketDepositWallet({
      internalWallet: false,
      requiredOwnerAccountRef: null,
      storedFunderAddress: signer,
      walletAddress: signer,
    }),
    false,
  );
  assert.deepEqual(
    walletPreparationRuntimeTestHooks.polymarketTopology({
      signer,
      funder: storedFunder,
      candidate: {
        funder: storedFunder,
        signatureType: 3,
        source: "stored",
        expectedContract: true,
        deployed: true,
        contractKind: "CONTRACT",
      },
      deposit: {
        address: storedFunder,
        deployed: true,
        generation: "beacon",
        factory: wallets[0].walletAddress,
        implementation: wallets[1].walletAddress,
        beacon: wallets[2].walletAddress,
      },
    }),
    {
      topology: "deposit_wallet",
      deployed: true,
      ownerVerified: true,
      executionMode: "venue_relayer",
    },
  );
});

await test("an exact successful binding is not blocked by an unrelated venue inspection failure", async () => {
  const inspected: RuntimeVenueInspectionInput[] = [];
  const service = new WalletPreparationRuntimeService(
    {} as Pool,
    () => NOW,
    [
      venueDriver({
        inspected,
        venueId: "polymarket",
        inspect: async (input) => preparedDestination(input),
      }),
      venueDriver({
        inspected,
        venueId: "limitless",
        inspect: async () => {
          throw new Error("unrelated venue unavailable");
        },
      }),
    ],
    async () => wallets,
  );

  const destinations = await service.frozenDestinations({
    accountId: ACCOUNT_ID,
    purpose: "fund",
    marketContextId: null,
    marketClass: null,
    positionActionRef: null,
    compatibleVenueBindingOptionIds: [SELECTED_BINDING_ID],
    controllerWalletRef: SELECTED_WALLET_ID,
  });

  assert.deepEqual(
    destinations.map(
      (destination) => destination.bindingOption.venueBindingOptionId,
    ),
    [SELECTED_BINDING_ID],
  );
  assert.equal(inspected.length, 2);
});

await test("venue locks and internal reservations are both excluded from destination availability", () => {
  assert.equal(
    walletPreparationRuntimeTestHooks.availableRaw(
      "12500000",
      "5000000",
      "500000",
    ),
    "7000000",
  );
  assert.equal(
    walletPreparationRuntimeTestHooks.availableRaw(
      "1000000",
      "900000",
      "200000",
    ),
    "0",
  );
});
