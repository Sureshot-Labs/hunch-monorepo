import assert from "node:assert/strict";
import { test } from "node:test";

import { limitlessBuyPreparationRequest } from "../../planner/limitless-buy-preparation-request.js";
import { FundingQuoteService } from "../../planner/quote-service.js";
import type {
  FundingDiscoveryRequest,
  IntentLiquidityProjection,
} from "../../domain/types.js";
import type { PersistedFundingPlanningSnapshot } from "../../planner/planning-types.js";
import type { FundingRuntimePolicy } from "../../policies/funding-policy.js";
import { fundingDiscoveryRequestSchema } from "../../domain/schemas.js";
import { fundingPreparationInspectRequestSchema } from "../../../schemas/funding.js";

const asset = {
  networkId: "evm:8453",
  assetId: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  decimals: 6,
};
const request: FundingDiscoveryRequest = {
  purpose: "trade_shortfall",
  limitlessCollateralBuyPreparationVersion: 1,
  requestedDestinationAmount: { asset, raw: "2100000" },
  confirmedSourceAmount: null,
  marketContextId: "token_limitless_test",
  consumerIntent: {
    venueId: "limitless",
    marketId: "limitless:474186",
    marketContextId: "token_limitless_test",
    side: "BUY",
    spend: { asset, raw: "2000000" },
  },
  destinationOptionId: "destination_limitless_test",
  withdrawalRecipientId: null,
  venueBindingOptionId: "binding_limitless_test",
  controllerWalletRef: "10000000-0000-4000-8000-000000000001",
  maxFeeUsd: null,
  maxSlippageBps: null,
  deadline: null,
};
const projection = {
  mode: "inline_funding",
  venueId: "limitless",
  marketContextId: request.marketContextId,
  venueBindingOptionId: request.venueBindingOptionId,
} satisfies Partial<IntentLiquidityProjection>;
const market = {
  id: "limitless:474186",
  slug: "valencia-osasuna-fixture",
  venue: "limitless",
  metadata: {},
};
const exchange = "0x0000000000000000000000000000000000000001";
const feeModule = "0x0000000000000000000000000000000000000002";
let policyMode: "collateral" | "legacy" | "unavailable" = "collateral";
let lookupCount = 0;
const planFor = (
  input: FundingDiscoveryRequest,
  found: Parameters<typeof limitlessBuyPreparationRequest>[1],
  resolvedMarket: Parameters<typeof limitlessBuyPreparationRequest>[2],
) =>
  limitlessBuyPreparationRequest(
    input,
    found,
    resolvedMarket,
    async (slug, opts) => {
      assert.equal(slug, market.slug);
      assert.equal(opts?.timeoutMs, 2_500);
      lookupCount++;
      if (policyMode === "unavailable")
        throw new Error("fixture upstream unavailable");
      return {
        slug,
        venue: {
          exchange,
          ...(policyMode === "collateral"
            ? { feeModule, feeModuleType: "COLLATERAL" }
            : {}),
        },
      };
    },
  );

test("returns an inspect-ready plan for the exact market principal rather than the transfer total", async () => {
  const parsed = fundingDiscoveryRequestSchema.parse(request);
  const plan = await planFor(parsed, projection, market);
  assert.deepEqual(fundingPreparationInspectRequestSchema.parse(plan), {
    purpose: "buy",
    marketContextId: market.id,
    marketClass: null,
    venueBindingOptionId: request.venueBindingOptionId,
    controllerWalletRef: request.controllerWalletRef,
    limitlessMarketBuyRaw: "2000000",
  });
});

test("does not advertise or look up preparation for incompatible binding, other venue or AMM", async () => {
  const before = lookupCount;
  assert.equal(
    await planFor(
      { ...request, limitlessCollateralBuyPreparationVersion: undefined },
      projection,
      market,
    ),
    null,
  );
  assert.equal(
    await planFor(
      request,
      { ...projection, venueBindingOptionId: "other_binding" },
      market,
    ),
    null,
  );
  assert.equal(
    await planFor(request, { ...projection, mode: "unavailable" }, market),
    null,
  );
  assert.equal(
    await planFor(
      request,
      { ...projection, marketContextId: "other_token" },
      market,
    ),
    null,
  );
  assert.equal(
    await planFor(request, projection, {
      ...market,
      metadata: { executionMode: "amm" },
    }),
    null,
  );
  assert.equal(
    await planFor(request, projection, {
      ...market,
      id: "limitless:1",
    }),
    null,
  );
  assert.equal(
    await planFor(request, projection, {
      ...market,
      venue: "polymarket",
    }),
    null,
  );
  assert.equal(lookupCount, before);
  assert.equal(
    fundingDiscoveryRequestSchema.safeParse({
      ...request,
      controllerWalletRef: null,
    }).success,
    false,
  );
  assert.equal(
    fundingDiscoveryRequestSchema.safeParse({
      ...request,
      consumerIntent: {
        ...request.consumerIntent,
        spend: { asset, raw: "9007199254740992" },
      },
    }).success,
    false,
  );
});

test("legacy and unavailable fee policy do not advertise collateral preparation", async () => {
  try {
    policyMode = "legacy";
    assert.equal(await planFor(request, projection, market), null);
    policyMode = "unavailable";
    assert.equal(await planFor(request, projection, market), null);
  } finally {
    policyMode = "collateral";
  }
});

test("does not accept the GTC allowance exemption against an opted-in market Buy projection", async () => {
  const service = new FundingQuoteService({
    db: {} as never,
    planningStore: {
      create: async () => {
        throw new Error("unexpected planning write");
      },
      fetchOwnedCurrent: async () =>
        ({ request }) as PersistedFundingPlanningSnapshot,
    },
    createQuote: async () => {
      throw new Error("must not create a funding quote");
    },
  });
  await assert.rejects(
    service.quote({
      userId: "fixture-user",
      policy: {} as FundingRuntimePolicy,
      policyRevision: "fixture-policy",
      ownershipRevision: "fixture-ownership",
      request: {
        liquidityProjectionId: "projection_fixture",
        selectedSourceOptionId: "source_fixture",
        limitlessOrderType: "GTC",
        confirmedSourceAmount: null,
        requestedDestinationAmount: null,
      },
    }),
    { code: "quote_mismatch" },
  );
});
