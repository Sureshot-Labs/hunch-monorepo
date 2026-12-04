import assert from "node:assert/strict";
import {
  Interface,
  type Block,
  type TransactionReceipt,
  type TransactionRequest,
} from "ethers";
import { createLimitlessPositionEvidenceReader } from "./services/limitless-position-projection.js";
import { buildLimitlessClobSubmissionContext } from "./services/limitless-clob-evidence-identity.js";

const owner = `0x${"1".repeat(40)}`;
const counterparty = `0x${"2".repeat(40)}`;
const hash = `0x${"3".repeat(64)}`;
const contract = `0x${"4".repeat(40)}`;
const exchange = `0x${"5".repeat(40)}`;
const wrongHash = `0x${"6".repeat(64)}`;
const receiptBlockHash = `0x${"7".repeat(64)}`;
const headHash = `0x${"8".repeat(64)}`;
const abi = new Interface([
  "event TransferSingle(address indexed operator,address indexed from,address indexed to,uint256 id,uint256 value)",
  "event TransferBatch(address indexed operator,address indexed from,address indexed to,uint256[] ids,uint256[] values)",
  "event OrderFilled(bytes32 indexed orderHash,address indexed maker,address indexed taker,uint256 makerAssetId,uint256 takerAssetId,uint256 makerAmountFilled,uint256 takerAmountFilled,uint256 fee)",
  "function balanceOf(address,uint256) view returns(uint256)",
]);
const single = (from: string, to: string, id: number, size: bigint) => ({
  address: contract,
  ...abi.encodeEventLog("TransferSingle", [owner, from, to, id, size]),
});
const batch = {
  address: contract,
  ...abi.encodeEventLog("TransferBatch", [
    owner,
    owner,
    counterparty,
    [42, 1],
    [9_000_000, 50_000_000],
  ]),
};
function proofFor(side: "BUY" | "SELL") {
  const order = {
    salt: "1",
    maker: owner,
    signer: owner,
    taker: `0x${"0".repeat(40)}`,
    tokenId: "42",
    makerAmount: side === "BUY" ? "9000000" : "10000000",
    takerAmount: "1",
    side: side === "BUY" ? "0" : "1",
    expiration: "0",
    nonce: "0",
    feeRateBps: "0",
    signatureType: "0",
  };
  return {
    userId: "fixture",
    wallet: owner,
    token: "42",
    hashes: [hash],
    side,
    frozen: {
      order,
      context: buildLimitlessClobSubmissionContext(exchange, order),
    },
  };
}
const buy = proofFor("BUY");
const sell = proofFor("SELL");
const fill = (
  proof: ReturnType<typeof proofFor>,
  orderHash = proof.frozen.context.orderHash,
) => ({
  address: exchange,
  ...abi.encodeEventLog(
    "OrderFilled",
    proof.side === "BUY"
      ? [orderHash, owner, counterparty, 0, 42, 9_000_000, 100_000_000, 0]
      : [orderHash, owner, counterparty, 42, 0, 9_000_000, 1_080_000, 0],
  ),
});
let receipt: TransactionReceipt | null = null;
const setReceipt = (logs: unknown[], status = 1) => {
  receipt = {
    logs,
    status,
    blockNumber: 100,
    blockHash: receiptBlockHash,
    hash,
  } as unknown as TransactionReceipt;
};
let head = 101;
let canonical = true;
let canonicalHead = true;
let balance = 100_000_000n;
let balanceReads = 0;
let safeHeight = 99;
const read = createLimitlessPositionEvidenceReader(
  {
    contract,
    rpcUrl: "http://not-used.test",
    timeoutMs: 2,
  },
  {
    getTransactionReceipt: async (lookup) => (lookup === hash ? receipt : null),
    getBlock: async (block) =>
      ({
        number:
          block === "latest" ? head : block === "safe" ? safeHeight : block,
        hash:
          block === 100
            ? canonical
              ? receiptBlockHash
              : wrongHash
            : block === "latest" || canonicalHead
              ? headHash
              : wrongHash,
        timestamp: 1_790_000_000,
      }) as Block,
    call: async (input: TransactionRequest) => {
      balanceReads++;
      assert.equal(input.blockTag, head);
      assert.equal(input.to, contract);
      assert.equal(abi.decodeFunctionData("balanceOf", input.data!)[1], 42n);
      return abi.encodeFunctionResult("balanceOf", [balance]);
    },
  },
);
assert.equal(await read(buy), "retry");
setReceipt([fill(buy), single(counterparty, owner, 41, 1_000_000n)]);
assert.equal(await read(buy), "inconsistent");
setReceipt([
  fill(buy, wrongHash),
  single(counterparty, owner, 42, 100_000_000n),
]);
assert.equal(await read(buy), "inconsistent");
setReceipt([fill(buy), single(counterparty, owner, 42, 100_000_000n)], 0);
assert.equal(await read(buy), "inconsistent");
setReceipt([
  fill(buy),
  { ...single(counterparty, owner, 42, 100_000_000n), address: counterparty },
]);
assert.equal(await read(buy), "inconsistent");
setReceipt([fill(buy), single(counterparty, owner, 42, 100_000_000n)]);
head = 99;
assert.equal(await read(buy), "retry");
head = 101;
canonical = false;
assert.equal(await read(buy), "retry");
assert.equal(balanceReads, 0);
canonical = true;
canonicalHead = false;
assert.equal(await read(buy), "retry");
canonicalHead = true;
assert.deepEqual(await read({ ...buy, hashes: [wrongHash, hash] }), {
  balance,
  block: head,
  fill: 100_000_000n,
  price: 0.09,
  txHash: hash,
  filledAt: new Date(1_790_000_000_000),
});
setReceipt([fill(sell), batch]);
balance = 0n;
assert.deepEqual(await read(sell), {
  balance,
  block: head,
  fill: 9_000_000n,
  price: 0.12,
  txHash: hash,
  filledAt: new Date(1_790_000_000_000),
});
assert.equal(await read({ ...sell, requireSafeReceipt: true }), "retry");
safeHeight = 101;
assert.equal(
  typeof (await read({ ...sell, requireSafeReceipt: true })),
  "object",
);
assert.equal(await read(buy), "inconsistent");
console.log(
  "ok - exact Base exchange fill, token/owner/direction, canonical receipt and balance, fallback locators",
);
