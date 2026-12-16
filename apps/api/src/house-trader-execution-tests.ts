import assert from "node:assert/strict";
import {
  houseTradeHistoryQuery,
  locateHouseExecution,
  verifyHouseFokReceipts,
} from "./services/house-trader-fill-evidence.js";
import {
  normalizeTrade,
  type PolymarketTrade,
} from "./services/polymarket-clob-l2.js";
import type { PolymarketFillObservation } from "./services/verified-buy-observer.js";
import { EvidenceBudgetExhausted } from "./services/verified-buy.js";

const expected = {
  owner: "0x" + "1".repeat(40),
  conditionId: "0x" + "2".repeat(64),
  orderHash: "0x" + "a".repeat(64),
  tokenId: "123",
  side: "BUY" as const,
};
const txHash = "0x" + "b".repeat(64);
const other = "0x" + "c".repeat(64);
const confirmed = normalizeTrade({
  id: "trade-a",
  taker_order_id: expected.orderHash,
  maker_address: expected.owner,
  asset_id: expected.tokenId,
  market: expected.conditionId,
  side: "BUY",
  transaction_hash: txHash,
  status: "CONFIRMED",
})!;
const missing = { state: "not_found" } as const;
const delayed: PolymarketFillObservation = { state: "fills", fills: [] };
const locate = (
  trades: PolymarketTrade[],
  remote: PolymarketFillObservation = missing,
) =>
  locateHouseExecution({
    ...expected,
    remote,
    local: [],
    hasSavedExecution: false,
    readHistory: async () => ({ ok: true, trades, payload: {} }),
  });
assert.deepEqual(
  houseTradeHistoryQuery(
    expected.conditionId,
    new Date("2026-12-16T18:46:59Z"),
  ),
  {
    market: expected.conditionId,
    after: 1797446789,
  },
);
assert.ok("pending" in (await locate([], delayed)));
assert.ok(
  "pending" in
    (await locate(
      [{ ...confirmed, status: "MATCHED", transactionHash: null }],
      delayed,
    )),
);
assert.ok("pending" in (await locate([{ ...confirmed, status: "FAILED" }])));
const unrelated = { ...confirmed, takerOrderId: other, transactionHash: other };
assert.ok("pending" in (await locate([unrelated])));
for (const remote of [missing, delayed]) {
  assert.deepEqual(await locate([unrelated, confirmed, confirmed], remote), {
    hashes: [txHash],
  });
}
for (const change of [
  { assetId: "999" },
  { side: "SELL" },
  { makerAddress: other },
  { market: other },
  { id: null },
]) {
  assert.deepEqual(await locate([{ ...confirmed, ...change }]), {
    pending: "clob_evidence_identity_conflict",
  });
}
assert.deepEqual(
  await locate([confirmed, { ...confirmed, transactionHash: other }]),
  {
    pending: "fill_transaction_identity_conflict",
  },
);
const base = { ...expected, local: [], hasSavedExecution: false };
// An earlier tick found only one settlement group. Retry the history without
// throwing away that hash, even if /order has since disappeared.
const partial = [{ provider_tx_hash: txHash, provider_status: null }];
for (const remote of [missing, { state: "fills" as const, fills: partial }]) {
  const recovered = await locateHouseExecution({
    ...base,
    remote,
    local: partial,
    incompleteReceipt: true,
    readHistory: async () => ({
      ok: true,
      payload: {},
      trades: [
        confirmed,
        { ...confirmed, id: "trade-b", transactionHash: other },
      ],
    }),
  });
  assert.deepEqual(recovered, { hashes: [txHash, other] });
}
const firstTick = await locate([confirmed]);
const mined = {
  venue_trade_id: confirmed.id,
  provider_status: "MINED",
  provider_tx_hash: txHash,
};
for (const remote of [
  missing,
  {
    state: "fills" as const,
    fills: [
      { ...mined, provider_status: "CONFIRMED", provider_tx_hash: other },
    ],
  },
]) {
  assert.deepEqual(
    await locateHouseExecution({
      ...base,
      remote,
      local: [mined],
      previousHashes: [txHash],
      readHistory: async () => ({
        ok: true,
        payload: {},
        trades: [{ ...confirmed, transactionHash: other }],
      }),
    }),
    { hashes: [other] },
  );
}
const reads: string[] = [];
const receipt = async (tx: string) => {
  reads.push(tx);
  return { cash: -691900n, maker: 680000n, shares: 800000n };
};
assert.deepEqual(
  await verifyHouseFokReceipts([txHash], [txHash, other], 1360000n, receipt),
  { hashes: [txHash, other], cash: -1383800n, shares: 1600000n },
);
assert.deepEqual(reads, [txHash, other]);
reads.length = 0;
assert.deepEqual(
  await verifyHouseFokReceipts([other], [txHash], 680000n, receipt),
  { hashes: [other], cash: -691900n, shares: 800000n },
);
assert.deepEqual(reads, [other]);
const gap = await locateHouseExecution({
  ...base,
  remote: missing,
  previousHashes: [other, txHash],
  readHistory: async () => ({ ok: true, payload: {}, trades: [] }),
});
assert.ok("hashes" in gap && gap.hintsOnly);
assert.deepEqual(
  await verifyHouseFokReceipts([], gap.hashes, 680000n, async (h) =>
    h === other ? receipt(h) : { pending: "polygon_fill_reverted" },
  ),
  { hashes: [other], cash: -691900n, shares: 800000n },
);
assert.deepEqual(await verifyHouseFokReceipts([other], [], 1360000n, receipt), {
  pending: "polygon_fill_amount_mismatch",
});
assert.ok("hashes" in firstTick);
const nextTick = await locateHouseExecution({
  ...base,
  remote: { state: "terminal_zero_fill" },
  hasSavedExecution: true,
  local: firstTick.hashes.map((hash) => ({
    provider_tx_hash: hash,
    provider_status: null,
  })),
  readHistory: async () => {
    throw Error("not required");
  },
});
assert.deepEqual(nextTick, { hashes: [txHash] });
// A transient settlement attempt must never pin a later CONFIRMED replacement.
for (const remote of [
  missing,
  {
    state: "fills" as const,
    fills: [
      {
        venue_trade_id: confirmed.id,
        provider_tx_hash: other,
        provider_status: "CONFIRMED",
      },
    ],
  },
]) {
  const updated = await locateHouseExecution({
    ...base,
    remote,
    hasSavedExecution: true,
    previousHashes: [txHash],
    readHistory: async () => ({
      ok: true,
      payload: {},
      trades: [{ ...confirmed, transactionHash: other }],
    }),
  });
  assert.deepEqual(updated, { hashes: [other] });
}
let remembered = false;
const incomplete = await locateHouseExecution({
  ...base,
  remote: missing,
  rememberExecution: async () => {
    remembered = true;
  },
  readHistory: async () => ({
    ok: true,
    payload: {},
    trades: [
      confirmed,
      {
        ...confirmed,
        id: "trade-b",
        status: "MATCHED",
        transactionHash: null,
      },
    ],
  }),
});
assert.ok("pending" in incomplete);
assert.equal(remembered, true);
const noRelease = await locateHouseExecution({
  ...base,
  remote: { state: "terminal_zero_fill" },
  hasSavedExecution: remembered,
  readHistory: async () => ({ ok: true, payload: {}, trades: [] }),
});
assert.ok("pending" in noRelease);
for (const remote of [
  { state: "identity_conflict" },
  { state: "terminal_zero_fill" },
  { state: "malformed" },
  { state: "unavailable" },
  {
    state: "fills",
    fills: [{ provider_tx_hash: txHash, provider_status: "CONFIRMED" }],
  },
] satisfies PolymarketFillObservation[]) {
  let called = false;
  const result = await locateHouseExecution({
    ...base,
    remote,
    readHistory: async () => {
      called = true;
      throw Error();
    },
  });
  assert.equal(called, false);
  if (remote.state === "terminal_zero_fill")
    assert.deepEqual(result, { noFill: true });
  else if (remote.state === "fills")
    assert.deepEqual(result, { hashes: [txHash] });
  else assert.ok("pending" in result);
}
await assert.rejects(
  locateHouseExecution({
    ...base,
    remote: missing,
    readHistory: async () => {
      throw new EvidenceBudgetExhausted(1, 0);
    },
  }),
  EvidenceBudgetExhausted,
);
assert.deepEqual(
  await locateHouseExecution({
    ...base,
    remote: missing,
    readHistory: async () => ({ ok: false, status: 503, payload: {} }),
  }),
  { pending: "clob_history_unavailable" },
);
console.log(
  "ok - House FOKs recover only exact CLOB trades after delayed, empty and missing orders",
);
