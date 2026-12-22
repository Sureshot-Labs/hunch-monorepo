import assert from "node:assert/strict";
import {
  followedDiscoveryPass,
  withPreviousExposure,
} from "./services/wallet-intel-followed-discovery.js";
import { walletIntelProtocolAddresses } from "./services/wallet-intel-protocol-addresses.js";
import { runWalletIntelDiscoveryQueue as queue } from "./services/wallet-intel-discovery-queue.js";
import {
  discoverBackgroundPolymarketPositions as discover,
  passDiscoveryStore,
  type BackgroundPositionResult,
} from "./services/polymarket-background-positions.js";

const result = (
  extra: Partial<BackgroundPositionResult> = {},
): BackgroundPositionResult => ({
  status: "complete",
  reason: "complete",
  tokens: [],
  pages: 1,
  pagesThisSlice: 1,
  discoveredTokens: 1,
  elapsedMs: 1,
  resumed: false,
  checkpointAvailable: true,
  retries: 0,
  cursorRestarts: 0,
  httpStatus: null,
  parameter: null,
  traceId: null,
  rateLimitSource: null,
  retryAfterMs: null,
  cfRay: null,
  responseFormat: null,
  ...extra,
});
for (const recovered of [true, false]) {
  const calls: number[] = [];
  const pass = await queue({
    targets: [1, 2, 3],
    concurrency: 1,
    sliceBudgetMs: 100,
    repairTransient: true,
    now: () => 0,
    discover: async (target) => {
      calls.push(target);
      if (recovered && calls.length > 3) return result();
      return result({
        status: "deferred",
        reason: "upstream_error",
        httpStatus: 503,
        rateLimitSource: "shared_limiter",
        retryAfterMs: target === 3 ? 5000 : 0,
        pages: 0,
        pagesThisSlice: 0,
      });
    },
  });
  assert.deepEqual(calls, recovered ? [1, 2, 3, 1, 2] : [1, 2, 3, 1]);
  assert.equal(pass.summary.repairsRecovered, recovered ? 2 : 0);
}
{
  const fallback = new Map<string, string>();
  const store = passDiscoveryStore(
    {
      get: async () => "old",
      set: async () => {
        throw Error("timeout");
      },
      del: async () => {},
    },
    fallback,
  );
  await store.set("wallet", "new", { PX: 100 });
  assert.equal(await store.get("wallet"), "new");
  assert.equal(await store.get("other"), "old");
  await store.del("wallet");
  assert.equal(fallback.size, 0);
}
const order: string[] = [];
{
  const attempts: string[] = [];
  const run = await queue({
    targets: ["slow", "normal"],
    concurrency: 1,
    sliceBudgetMs: 15000,
    repairTransient: true,
    discover: async (target) => {
      attempts.push(target);
      return target === "slow"
        ? result({
            status: "deferred",
            reason: "time_budget",
            timeoutCause: "slice_budget",
            pages: 0,
            pagesThisSlice: 0,
            checkpointAvailable: false,
          })
        : result();
    },
  });
  assert.deepEqual(attempts, ["slow", "normal", "slow"]);
  assert.equal(run.results.get("slow")?.status, "deferred");
}
const burn = "0xa5ef39c3d3e10d0b270233af41cac69796b12966";
const reads: string[] = [];
const pass = await followedDiscoveryPass({
  addresses: [
    burn,
    "first",
    "FIRST",
    "healthy",
    "partial",
    "bad",
    "limited",
    "outage",
    "unavailable",
  ],
  concurrency: 1,
  sliceBudgetMs: 15000,
  protocolAddresses: walletIntelProtocolAddresses(),
  discover: async (address) => {
    reads.push(address);
    if (address === "first" && reads.length === 1)
      return result({
        status: "deferred",
        reason: "upstream_timeout",
        retries: 1,
      });
    if (address === "partial")
      return result({
        status: "deferred",
        reason: "invalid_response",
        pages: 2,
        tokens: [{ tokenId: "2", averagePrice: null }],
      });
    if (address === "bad")
      return result({
        status: "deferred",
        reason: "invalid_request",
        httpStatus: 400,
        pages: 0,
      });
    if (address === "limited")
      return result({
        status: "deferred",
        reason: "upstream_error",
        httpStatus: 503,
        retryAfterMs: 5000,
        pages: 0,
      });
    if (address === "outage")
      return result({
        status: "deferred",
        reason: "upstream_error",
        httpStatus: 502,
        pages: 0,
      });
    if (address === "unavailable") throw Error("offline");
    return result({
      tokens:
        address === "healthy" ? [] : [{ tokenId: "1", averagePrice: "0.1" }],
    });
  },
});
assert.equal(pass.excluded(burn), true);
assert.deepEqual(reads, [
  "first",
  "healthy",
  "partial",
  "bad",
  "limited",
  "outage",
  "unavailable",
  "first",
  "outage",
]);
assert.equal(pass.summary.recovered, 1);
assert.equal(pass.summary.partial, 1);
assert.equal(pass.summary.failed, 4);
assert.equal(pass.summary.retries, 1);
assert.equal(pass.summary.empty, 1);
assert.deepEqual([...pass.completed.keys()].sort(), ["first", "healthy"]);
assert.equal(pass.count("FIRST"), 1);
assert.equal(await pass.read("partial"), null);
const readTargets = withPreviousExposure(
  pass.read,
  new Map([
    ["partial", new Set(["5"])],
    ["first", new Set(["1", "5"])],
  ]),
);
assert.deepEqual(await readTargets("PARTIAL"), [
  { tokenId: "5", averagePrice: null },
]);
assert.deepEqual(await readTargets("first"), [
  { tokenId: "1", averagePrice: "0.1" },
  { tokenId: "5", averagePrice: null },
]);
assert.deepEqual(await pass.read("healthy"), []);
await Promise.all([pass.read("Linked"), pass.read("linked")]);
assert.equal(reads.filter((owner) => owner === "linked").length, 1);
let clock = 0;
const completed = await queue({
  targets: ["large", "small", "other"],
  concurrency: 1,
  sliceBudgetMs: 100,
  now: () => clock,
  discover: async (target) => {
    order.push(target);
    clock += 10;
    return target === "large" && order.filter((v) => v === target).length === 1
      ? result({ status: "deferred", reason: "time_budget" })
      : result({ pages: 2 });
  },
});
assert.deepEqual(order, ["large", "small", "other", "large"]);
assert.equal(completed.summary.completed, 3);
assert.equal(completed.summary.continuations, 1);
assert.equal(completed.summary.chargedMs, 40);
for (const reason of [
  "upstream_timeout",
  "rate_limited",
  "capacity",
  "invalid_response",
] as const) {
  let calls = 0;
  await queue({
    targets: [1],
    concurrency: 2,
    sliceBudgetMs: 10,
    discover: async () => {
      calls++;
      return result({ status: "deferred", reason });
    },
  });
  assert.equal(calls, 1, reason);
}
for (const extra of [{ checkpointAvailable: false }, { pagesThisSlice: 0 }]) {
  let calls = 0;
  await queue({
    targets: [1],
    concurrency: 1,
    sliceBudgetMs: 10,
    discover: async () => {
      calls++;
      return result({ status: "deferred", reason: "time_budget", ...extra });
    },
  });
  assert.equal(calls, 1);
}
let spent = 0,
  attempts = 0;
const exhausted = await queue({
  targets: [1, 2],
  concurrency: 1,
  sliceBudgetMs: 100,
  now: () => spent,
  discover: async (_target, budget) => {
    spent += budget;
    attempts++;
    return result({
      status: "deferred",
      reason: "page_budget",
      pages: attempts,
    });
  },
});
assert.equal(exhausted.summary.chargedMs, 200);
assert.equal(attempts, 2);
const isolated = await queue({
  targets: [1, 2],
  concurrency: 2,
  sliceBudgetMs: 100,
  discover: async (t) => {
    if (t === 1) throw Error("offline");
    return result();
  },
});
assert.equal(isolated.errors.size, 1);
assert.equal(isolated.summary.completed, 1);

// Exercise a real resumable reader: >55K tokens, cursor provenance and no
// repeated calls for fast wallets. Transport and store remain strictly local.
const state = new Map<string, string>();
const calls = new Map<string, number>();
const owner = (i: number) => `0x${i.toString(16).padStart(40, "0")}`;
const targets = Array.from({ length: 50 }, (_, i) => owner(i + 1));
const many = await queue({
  targets,
  concurrency: 2,
  sliceBudgetMs: 15000,
  discover: (user, walletBudgetMs) =>
    discover({
      owner: user,
      baseUrl: "https://example.invalid",
      config: { pagesPerSlice: 20, walletBudgetMs },
      store: {
        get: async (k) => state.get(k) ?? null,
        set: async (k, v) => {
          state.set(k, v);
        },
        del: async (k) => state.delete(k),
      },
      fetchImpl: (async (input) => {
        const url = new URL(String(input));
        const cursor = Number(url.searchParams.get("cursor") ?? 0);
        calls.set(user, (calls.get(user) ?? 0) + 1);
        const count = user === targets[0] ? 500 : 1;
        return Response.json({
          data: Array.from({ length: count }, (_, i) => ({
            token_id: String(cursor * 500 + i + 1),
            proxy_wallet: user,
            condition_id: `0x${"11".repeat(32)}`,
            current_size: 1,
            avg_price: 0.4,
            outcome_index: 0,
            redeemable: false,
          })),
          pagination: {
            next_cursor:
              user === targets[0] && cursor < 110 ? String(cursor + 1) : null,
          },
        });
      }) as typeof fetch,
    }),
});
assert.equal(many.summary.completed, 50);
const firstTarget = targets[0],
  secondTarget = targets[1];
assert.ok(firstTarget);
assert.ok(secondTarget);
assert.equal(many.results.get(firstTarget)?.tokens.length, 55500);
assert.equal(calls.get(secondTarget), 1);
assert.equal(state.size, 0);
console.log(
  "[discovery queue] fairness/budgets/failures/55K portfolio/50 wallets passed",
);
