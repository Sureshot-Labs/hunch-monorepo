import assert from "node:assert/strict";
import { readFollowedInventoryPages } from "./services/followed-inventory-checkpoint.js";
import { changedFollowedInventoryTokens } from "./services/polygon-rpc.js";
import { Interface, ZeroAddress } from "ethers";
const owner = "0x" + "1".repeat(40),
  contract = "0x" + "2".repeat(40);
const abi = new Interface([
  "event TransferSingle(address indexed operator,address indexed from,address indexed to,uint256 id,uint256 value)",
  "event TransferBatch(address indexed operator,address indexed from,address indexed to,uint256[] ids,uint256[] values)",
]);
for (const batch of [false, true])
  for (const incoming of [false, true]) {
    const ev = abi.getEvent(batch ? "TransferBatch" : "TransferSingle");
    assert.ok(ev);
    const encoded = abi.encodeEventLog(ev, [
      contract,
      incoming ? ZeroAddress : owner,
      incoming ? owner : ZeroAddress,
      ...(batch
        ? [
            [7n, 9n],
            [5n, 8n],
          ]
        : [7n, 5n]),
    ]);
    const log = {
      address: contract,
      blockNumber: "0x65",
      blockHash: "0x0",
      transactionHash: "0x0",
      transactionIndex: "0x0",
      logIndex: "0x0",
      ...encoded,
    };
    assert.deepEqual(
      changedFollowedInventoryTokens(log, owner, contract, 101, 110),
      batch ? ["7", "9"] : ["7"],
    );
    assert.throws(() =>
      changedFollowedInventoryTokens(
        { ...log, removed: true },
        owner,
        contract,
        101,
        110,
      ),
    );
    assert.throws(() =>
      changedFollowedInventoryTokens(log, contract, contract, 101, 110),
    );
  }

const cached = new Map<string, Record<string, string>>();
const redis = {
  hGetAll: async (key: string) => ({ ...cached.get(key) }),
  multi: () => ({
    hSet: (key: string, k: string, v: string) => ({
      pExpire: () => ({
        exec: async () => {
          cached.set(key, { ...cached.get(key), [k]: v });
        },
      }),
    }),
  }),
  del: async (key: string) => cached.delete(key),
};
const old = { height: 100, hash: "0x" + "1".repeat(64) };
const next = { height: 101, hash: "0x" + "2".repeat(64) };
const base = {
  redis,
  ttlMs: 10000,
  pageSize: 2,
  namespace: "test",
  tokenIds: ["3", "1", "2"],
  head: async () => old,
  changed: async () => new Set<string>(),
};
const seed = async () => {
  cached.clear();
  await assert.rejects(
    readFollowedInventoryPages({
      ...base,
      read: async (ids) => {
        if (ids.includes("3")) throw Error("offline");
        return new Map(ids.map((id) => [id, BigInt(id)]));
      },
    }),
    /offline/,
  );
};
await seed();
const reads: string[] = [];
const fresh = await readFollowedInventoryPages({
  ...base,
  head: async () => next,
  changed: async () => new Set(["2"]),
  read: async (ids, block) => {
    assert.deepEqual(block, next);
    reads.push(...ids);
    return new Map(ids.map((id) => [id, 0n]));
  },
});
assert.deepEqual(reads, ["2", "3"]);
assert.deepEqual(
  [...fresh.balances],
  [
    ["1", 1n],
    ["2", 0n],
    ["3", 0n],
  ],
);
assert.equal(fresh.resumed, 1);
await seed();
const enlarged = await readFollowedInventoryPages({
  ...base,
  tokenIds: ["0", "1", "2", "3"],
  head: async () => next,
  read: async (ids) => new Map(ids.map((id) => [id, 0n])),
});
assert.equal(
  enlarged.resumed,
  2,
  "new discoveries must not reset completed tokens",
);
for (const scenario of [
  "reorg",
  "corrupt",
  "redis-offline",
  "different-contract",
]) {
  await seed();
  const calls: string[] = [];
  if (scenario === "corrupt")
    for (const entry of cached.values()) entry["0"] = "garbage";
  const result = await readFollowedInventoryPages({
    ...base,
    head: async () => next,
    namespace: scenario === "different-contract" ? "another" : base.namespace,
    redis:
      scenario === "redis-offline"
        ? {
            ...redis,
            hGetAll: async () => {
              throw Error("offline");
            },
          }
        : redis,
    changed: async () => {
      if (scenario === "reorg") throw Error("reorg");
      return new Set();
    },
    read: async (ids) => {
      calls.push(...ids);
      return new Map(ids.map((id) => [id, 9n]));
    },
  });
  assert.deepEqual(calls, ["1", "2", "3"]);
  assert.equal(result.resumed, 0);
}
await assert.rejects(
  readFollowedInventoryPages({
    ...base,
    namespace: "missing",
    read: async () => new Map(),
  }),
  /Incomplete/,
);
console.log(
  "Checkpoint recovery, changed assets, reorg, storage failure, ledger isolation and missing rows passed",
);
