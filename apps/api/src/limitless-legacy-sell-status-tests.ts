import assert from "node:assert/strict";
import { test } from "node:test";
import { limitlessOrderStatusQuerySchema } from "./schemas/limitless-private.js";
import { directLimitlessClobClientOrderId } from "./services/limitless-clob-evidence-identity.js";
import {
  hasVerifiedLimitlessSellReceipt,
  legacySellPlacementNeedsObservation,
  readExactLimitlessSellState,
} from "./services/limitless-legacy-sell-status.js";
import { parseLimitlessOrderResult } from "./services/limitless-order-result.js";

const scope = {
  orderId: "a415d07a-e3f1-43a8-8462-b5c752d76f63",
  tokenId: "123456",
  wallet: "0x1111111111111111111111111111111111111111",
  makerAmount: "8430000",
};
const order = {
  id: scope.orderId,
  tokenId: scope.tokenId,
  maker: scope.wallet,
  signer: scope.wallet,
  side: 1,
  orderType: "FOK",
  makerAmount: scope.makerAmount,
};
const totalsRaw = { contractsGross: "8430000", usdGross: "758700" };

test("the web and API have the same legacy SELL client ID for signed fields", () => {
  const signedOrder = {
    salt: "1795621392925599",
    maker: scope.wallet,
    signer: scope.wallet,
    taker: "0x0000000000000000000000000000000000000000",
    tokenId: "1234",
    makerAmount: "8430000",
    takerAmount: "1",
    expiration: "0",
    nonce: "0",
    feeRateBps: "300",
    side: 1,
    signatureType: 0,
  };
  assert.equal(
    directLimitlessClobClientOrderId(signedOrder)?.replace(
      "hunch-direct-",
      "hunch-legacy-sell-",
    ),
    "hunch-legacy-sell-2ebe4fe1c1f806c6a9f6913cad056753",
  );
});
function item(
  execution: Record<string, unknown>,
  orderOverrides = {},
  itemOverrides = {},
) {
  return {
    status: "found",
    orderId: scope.orderId,
    data: { order: { ...order, ...orderOverrides }, execution },
    ...itemOverrides,
  };
}
const settled = { matched: true, settlementStatus: "CONFIRMED", totalsRaw };
const state = (...results: unknown[]) =>
  readExactLimitlessSellState({ results }, scope).state;

test("placement keeps DELAYED pending even with conflicting negative or fill status", () => {
  const placement = (status: string, execution: Record<string, unknown>) =>
    legacySellPlacementNeedsObservation(
      parseLimitlessOrderResult({
        order: { id: scope.orderId, status },
        execution,
      }),
    );
  assert.equal(
    placement("UNMATCHED", {
      matched: false,
      settlementStatus: "DELAYED",
      txHash: `0x${"a".repeat(64)}`,
    }),
    true,
  );
  assert.equal(
    placement("FILLED", {
      matched: true,
      settlementStatus: "DELAYED",
      totalsRaw,
    }),
    true,
  );
  assert.equal(
    placement("UNMATCHED", { matched: false, settlementStatus: "UNMATCHED" }),
    false,
  );
});

test("an HTTP response lost before the provider ID was read can resolve by the original client ID", () => {
  const clientOrderId = `hunch-legacy-sell-${"a".repeat(32)}`;
  const stable = { ...scope, orderId: clientOrderId, byClientId: true };
  const read = (execution: Record<string, unknown>, echo: string) =>
    readExactLimitlessSellState(
      { results: [item(execution, {}, { clientOrderId: echo })] },
      stable,
    );
  assert.deepEqual(read(settled, clientOrderId), {
    state: "filled",
    providerOrderId: scope.orderId,
  });
  assert.deepEqual(read(settled, "another-id"), { state: "pending" });
  assert.deepEqual(
    read({ ...settled, clientOrderId: "another-id" }, clientOrderId),
    { state: "pending" },
  );
});

test("only exact, positive, settled SELL evidence ends waiting", () => {
  assert.equal(state(item(settled)), "filled");
  assert.equal(
    state(
      item(
        { ...settled, totalsRaw: { ...totalsRaw, contractsGross: 8_430_000 } },
        { makerAmount: 8_430_000 },
      ),
    ),
    "filled",
  );
  assert.equal(state(item(settled, { makerAmount: 8_430_000.01 })), "pending");
  assert.equal(
    state(item({ ...settled, settlementStatus: "MINED" })),
    "filled",
  );
  assert.equal(
    state(item({ ...settled, settlementStatus: "DELAYED", matched: false })),
    "pending",
  );
  assert.equal(state(item({ ...settled, totalsRaw: {} })), "pending");
  assert.equal(
    state(
      item(
        { ...settled, totalsRaw: { ...totalsRaw, contractsGross: "1000000" } },
        { status: "partially_filled" },
      ),
    ),
    "pending",
  );
  assert.equal(state(item(settled, { makerAmount: "1000000" })), "pending");
  assert.equal(state(item(settled, { id: "other" })), "pending");
  assert.equal(state(item(settled, { orderId: "other" })), "pending");
  assert.equal(state(item({ ...settled, orderId: "other" })), "pending");
  assert.equal(state(item(settled, { status: "rejected" })), "pending");
  assert.equal(state(item({ ...settled, status: "processing" })), "pending");
  assert.equal(state(item(settled, { tokenId: "other" })), "pending");
  assert.equal(state(item(settled, { side: 0 })), "pending");
  assert.equal(state(item(settled, { maker: "other" })), "pending");
  assert.equal(state(item(settled, { signer: "other" })), "pending");
  assert.equal(state(item(settled, {}, { orderId: "other" })), "pending");
  assert.equal(state(item(settled), item(settled)), "pending");
});

test("not_found and contradictory negative results do not authorize a new SELL", () => {
  const unmatched = { matched: false, settlementStatus: "UNMATCHED" };
  assert.equal(state(item(unmatched)), "no_fill");
  assert.equal(state(item({ ...unmatched, order_id: "other" })), "pending");
  assert.equal(state(item({ ...unmatched, totalsRaw })), "pending");
  assert.equal(state(item({ ...unmatched, matched: true })), "pending");
  assert.equal(
    state(item({ ...unmatched, txHash: `0x${"a".repeat(64)}` })),
    "pending",
  );
  assert.equal(state(item({ ...unmatched, txHash: "malformed" })), "pending");
  assert.equal(state(item(unmatched, {}, { status: "not_found" })), "pending");
});

test("only a verified receipt marker can turn a local filled row into a terminal result", () => {
  const hash = `0x${"a".repeat(64)}`;
  const row = {
    status: "filled",
    order_hash: hash,
    receipt_hash: hash,
    filled_size: "8.43",
    average_fill_price: "0.09",
  };
  assert.equal(hasVerifiedLimitlessSellReceipt(row), true);
  assert.equal(
    hasVerifiedLimitlessSellReceipt({ ...row, receipt_hash: null }),
    false,
  );
  assert.equal(
    hasVerifiedLimitlessSellReceipt({
      ...row,
      order_hash: `0x${"b".repeat(64)}`,
    }),
    false,
  );
  assert.equal(
    hasVerifiedLimitlessSellReceipt({ ...row, filled_size: "0" }),
    false,
  );
  assert.equal(
    hasVerifiedLimitlessSellReceipt({ ...row, average_fill_price: null }),
    false,
  );
  assert.equal(
    hasVerifiedLimitlessSellReceipt({ ...row, status: "pending" }),
    false,
  );
});

test("legacy status is opt-in; the existing query is still valid", () => {
  assert.deepEqual(limitlessOrderStatusQuerySchema.parse({}), {});
  assert.deepEqual(
    limitlessOrderStatusQuerySchema.parse({ legacySellTokenId: scope.tokenId }),
    { legacySellTokenId: scope.tokenId },
  );
  assert.equal(
    limitlessOrderStatusQuerySchema.safeParse({
      legacySellTokenId: "not-a-token",
    }).success,
    false,
  );
});
