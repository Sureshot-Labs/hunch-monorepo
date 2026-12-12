#!/usr/bin/env tsx

import assert from "node:assert/strict";
import { Interface } from "ethers";
import { offlineDataApiAdmission } from "./polymarket-data-api-admission-test-fixtures.js";
import { replaceDataApiAdmissionForTests } from "./services/polymarket-data-api-admission-runtime.js";

import {
  assertCompleteTokenBalanceRead,
  createFollowedInventoryPass,
  createFollowedPrefetchProgress,
  followedHoldingLedgers,
  createFollowedLimitlessReader,
  fetchErc1155BalancesByOwnersWithCache,
  extractLimitlessTokenBalances,
  fetchPolymarketDataApiSnapshotsForOwnersForTests,
  isLimitlessPublicPortfolioUserNotFound,
  mergeLimitlessWalletBalances,
  normalizePositionRefreshTokenIds,
  prefetchPolymarketOwnerBalancesForWallets,
  resetPolymarketDataApiSnapshotCachesForTests,
} from "./services/positions-sync.js";

assert.doesNotThrow(() =>
  assertCompleteTokenBalanceRead(["17"], new Map([["17", 0n]])),
);
assert.throws(
  () => assertCompleteTokenBalanceRead(["17", "70"], new Map([["17", 1n]])),
  /does not cover/,
  "an omitted RPC token is unavailable, not a zero balance",
);
assert.deepEqual(
  mergeLimitlessWalletBalances(
    [
      { tokenId: "limitless:1", size: "90" },
      { tokenId: "limitless:2", size: "40" },
      { tokenId: "limitless:3", size: "50" },
    ],
    [{ tokenId: "limitless:2", size: "7" }],
    ["limitless:1", "limitless:2"],
  ),
  [
    { tokenId: "limitless:3", size: "50" },
    { tokenId: "limitless:2", size: "7" },
  ],
);
{
  const owner = "0x" + "1".repeat(40);
  const pass = createFollowedInventoryPass();
  const seen: string[] = [];
  const opts = {
    rpcUrl: "offline",
    timeoutMs: 1000,
    contractAddress: "0x" + "2".repeat(40),
    owners: [owner],
    balanceCache: pass,
    readPairs: async ({
      pairs,
    }: {
      pairs: { owner: string; tokenId: string }[];
    }) => {
      seen.push(...pairs.map((p) => p.tokenId));
      return new Map([[owner, new Map(pairs.map((p) => [p.tokenId, 0n]))]]);
    },
  };
  await Promise.all(
    [
      ["1", "2"],
      ["2", "3"],
    ].map((tokenIds) =>
      fetchErc1155BalancesByOwnersWithCache({ ...opts, tokenIds }),
    ),
  );
  assert.deepEqual(
    seen.sort(),
    ["1", "2", "3"],
    "overlapping subscribers read each public balance once",
  );
  await assert.rejects(
    fetchErc1155BalancesByOwnersWithCache({
      ...opts,
      tokenIds: ["4"],
      readPairs: async () => new Map(),
    }),
    /does not cover/,
  );
  const fixed = await fetchErc1155BalancesByOwnersWithCache({
    ...opts,
    tokenIds: ["4"],
  });
  assert.equal(
    fixed.get(owner)?.get("4"),
    0n,
    "real zero after repair; missing result was not cached",
  );
  let publicCalls = 0;
  const mixed = {
    ...opts,
    balanceCache: createFollowedInventoryPass(),
    maxPairsPerCall: 1,
    readPairs: async ({
      pairs,
    }: {
      pairs: { owner: string; tokenId: string }[];
    }) =>
      new Map([
        [
          owner,
          new Map(
            pairs
              .filter((p) => p.tokenId === "known")
              .map((p) => [p.tokenId, 3n]),
          ),
        ],
      ]),
  };
  const [incomplete, covered] = await Promise.allSettled([
    fetchErc1155BalancesByOwnersWithCache({
      ...mixed,
      tokenIds: ["known", "unknown"],
    }),
    fetchErc1155BalancesByOwnersWithCache({ ...mixed, tokenIds: ["known"] }),
  ]);
  assert.equal(incomplete.status, "rejected");
  assert.equal(
    covered.status,
    "fulfilled",
    "one subscriber's absent asset must not discard another's complete observation",
  );
  const read = createFollowedLimitlessReader(async (request) => {
    assert.equal(request.auth, "none");
    publicCalls++;
    return { ok: true, status: 200, payload: { clob: [] } };
  });
  await Promise.all([read(owner), read(owner)]);
  assert.equal(publicCalls, 1);
}

async function test(name: string, fn: () => void | Promise<void>) {
  // These HTTP/RPC fixtures must not connect to production-style coordination.
  const previous = replaceDataApiAdmissionForTests(offlineDataApiAdmission);
  try {
    await fn();
    console.log(`ok - ${name}`);
  } catch (error) {
    console.error(`not ok - ${name}`);
    throw error;
  } finally {
    replaceDataApiAdmissionForTests(previous);
  }
}

const testErc1155Iface = new Interface([
  "function balanceOfBatch(address[] accounts, uint256[] ids) view returns (uint256[])",
]);

await test("bounded shared ledger pages survive overlap, failures and deadlines", async () => {
  const ids = Array.from({ length: 10_000 }, (_, i) => String(i + 1));
  let active = 0;
  let peak = 0;
  const reads: string[] = [];
  let failOnce = false;
  const pool = {
    query: async (sql: string, [page]: [string[]]) => {
      assert(page.length <= 1_000);
      if (sql.includes("from polymarket_asset_bindings")) {
        reads.push(...page);
        peak = Math.max(peak, ++active);
        await new Promise<void>((done) => setImmediate(done));
        active--;
        if (failOnce && page.includes("1")) {
          failOnce = false;
          throw Error("interrupted ledger page");
        }
      }
      return { rows: [] };
    },
  } as unknown as import("@hunch/infra").Pool;
  const pass = createFollowedInventoryPass();
  const [first, second] = await Promise.all([
    followedHoldingLedgers(pool, ids.slice(0, 6500), pass),
    followedHoldingLedgers(pool, ids.slice(3200), pass),
  ]);
  assert.equal(peak, 4, "limit is shared, not multiplied by subscribers");
  assert.equal(reads.length, ids.length);
  assert.equal(new Set(reads).size, ids.length);
  assert.deepEqual(
    new Set(first[0]?.tokenContexts.keys()),
    new Set(ids.slice(0, 6500)),
  );
  assert.deepEqual(
    new Set(second[0]?.tokenContexts.keys()),
    new Set(ids.slice(3200)),
  );

  const retry = createFollowedInventoryPass();
  reads.length = 0;
  failOnce = true;
  await assert.rejects(
    followedHoldingLedgers(pool, ids, retry),
    /interrupted ledger page/,
  );
  assert.equal(active, 0, "siblings drain before retry");
  assert.equal(reads.length, 4000, "no new work after failure");
  assert.equal(retry.ledgers.size, 3000);
  await assert.rejects(
    followedHoldingLedgers(pool, ids, retry, Date.now() - 1),
    /deadline/,
  );
  assert.equal(
    reads.length,
    4000,
    "expired attempts do not acquire more pages",
  );
  const progress = createFollowedPrefetchProgress();
  const repaired = await followedHoldingLedgers(
    pool,
    ids,
    retry,
    undefined,
    progress,
  );
  assert.equal(repaired[0]?.tokenContexts.size, ids.length);
  assert.equal(progress.ledgerPagesRead, 7);
  assert.equal(progress.ledgerTokensRead, 7000);
  assert.equal(progress.ledgerAlreadyClaimed, 3000);
  const scheduled = createFollowedInventoryPass(undefined, 20);
  const previousCount = reads.length;
  await Promise.all([
    followedHoldingLedgers(pool, ids, scheduled),
    followedHoldingLedgers(pool, ids.slice(1000), scheduled),
  ]);
  assert.equal(peak, 6);
  assert.equal(reads.length - previousCount, ids.length);
  assert.equal(
    previousCount,
    ids.length + 1000,
    "only the failed page is read twice",
  );
});

await test("subscribers keep the retryable cause of an evicted page", async () => {
  const pass = createFollowedInventoryPass();
  const failure = new DOMException("request interrupted", "AbortError");
  const ids = Array.from({ length: 4000 }, (_, i) => String(i + 1));
  let broken = true;
  const pool = {
    query: async (_sql: string, [page]: [string[]]) => {
      await new Promise<void>((done) => setImmediate(done));
      if (broken && page.includes("3001")) {
        broken = false;
        throw failure;
      }
      return { rows: [] };
    },
  } as unknown as import("@hunch/infra").Pool;
  await Promise.all(
    [ids, ["3001", "5000"]].map((tokens) =>
      assert.rejects(
        followedHoldingLedgers(pool, tokens, pass),
        (error) => error === failure,
      ),
    ),
  );
  const restored = await followedHoldingLedgers(pool, ["3001", "5000"], pass);
  assert.equal(restored[0]?.tokenContexts.size, 2);
});

await test("expired ledger pages stop between statements and slots can be reused", async () => {
  const pass = createFollowedInventoryPass();
  const ids = Array.from({ length: 4000 }, (_, i) => String(i + 1));
  let reads = 0;
  const pool = {
    query: async () => {
      reads++;
      return { rows: [] };
    },
  } as unknown as import("@hunch/infra").Pool;
  const now = Date.now;
  try {
    Date.now = () => 1;
    const pending = followedHoldingLedgers(pool, ids, pass, 2);
    Date.now = () => 2;
    await assert.rejects(pending, /Followed inventory page deadline/);
    assert.equal(reads, 4, "no second or third SELECT after deadline");
    assert.equal(pass.ledgers.size, 0);
  } finally {
    Date.now = now;
  }
  const restored = await followedHoldingLedgers(pool, ids, pass);
  assert.equal(restored[0]?.tokenContexts.size, ids.length);
});

await test("a repair can finish an in-flight page without reviving the expired caller", async () => {
  const pass = createFollowedInventoryPass();
  let reads = 0;
  const pool = {
    query: async () => {
      reads++;
      return { rows: [] };
    },
  } as unknown as import("@hunch/infra").Pool;
  const now = Date.now;
  try {
    Date.now = () => 1000;
    const first = followedHoldingLedgers(pool, ["1"], pass, 1100);
    assert.equal(reads, 1);
    Date.now = () => 1101;
    const repair = followedHoldingLedgers(pool, ["1"], pass, 1201);
    const [, result] = await Promise.all([
      assert.rejects(first, /Followed inventory page deadline/),
      repair,
    ]);
    assert.equal(reads, 3);
    assert.equal(result[0]?.tokenContexts.size, 1);
    assert.equal(pass.ledgers.size, 1);
  } finally {
    Date.now = now;
  }
});

await test("normalizes Polymarket refresh token candidates", () => {
  assert.deepEqual(
    normalizePositionRefreshTokenIds("polymarket", [
      " 123 ",
      "123",
      "abc",
      "",
      null,
      undefined,
      "456",
    ]),
    ["123", "456"],
  );
});

await test("normalizes Kalshi refresh token candidates for DFlow tokens only", () => {
  assert.deepEqual(
    normalizePositionRefreshTokenIds("kalshi", [
      "sol:mint-a",
      "mint-a",
      "sol:mint-a",
      " sol:mint-b ",
    ]),
    ["sol:mint-a", "sol:mint-b"],
  );
});

await test("normalizes Limitless refresh token candidates to scoped IDs", () => {
  assert.deepEqual(
    normalizePositionRefreshTokenIds("limitless", [
      "123",
      "limitless:123",
      "456:YES",
      "abc",
    ]),
    ["limitless:123", "limitless:456"],
  );
});

await test("extracts Limitless public portfolio CLOB and AMM balances", () => {
  assert.deepEqual(
    extractLimitlessTokenBalances({
      clob: [
        {
          market: {
            position_ids: ["111", "222"],
          },
          tokensBalance: {
            yes: "2500000",
            no: "0",
          },
        },
      ],
      amm: [
        {
          market: {
            position_ids: ["333", "444"],
          },
          outcomeIndex: 1,
          outcomeTokenAmount: "1750000",
        },
      ],
    }),
    [
      { tokenId: "limitless:111", size: "2.5" },
      { tokenId: "limitless:444", size: "1.75" },
    ],
  );
});

await test("detects empty Limitless public portfolio responses", () => {
  assert.equal(
    isLimitlessPublicPortfolioUserNotFound({ message: "User not found" }),
    true,
  );
  assert.equal(
    isLimitlessPublicPortfolioUserNotFound({ error: "User not found" }),
    true,
  );
  assert.equal(isLimitlessPublicPortfolioUserNotFound("User not found"), true);
  assert.equal(
    isLimitlessPublicPortfolioUserNotFound({
      message: "Rate limit exceeded",
    }),
    false,
  );
});

await test("caches aborted enrichment failures without repeated RPCs or claiming API completeness", async () => {
  const owner = "0xa5ef39c3d3e10d0b270233af41cac69796b12966";
  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  let calls = 0;
  let warnings = 0;

  resetPolymarketDataApiSnapshotCachesForTests();
  globalThis.fetch = (async () => {
    calls += 1;
    throw new DOMException("This operation was aborted", "AbortError");
  }) as typeof fetch;
  console.warn = (...args: unknown[]) => {
    if (String(args[0]).includes("Polymarket Data API")) warnings += 1;
  };

  try {
    const first = await fetchPolymarketDataApiSnapshotsForOwnersForTests([
      owner,
    ]);
    const second = await fetchPolymarketDataApiSnapshotsForOwnersForTests([
      owner,
    ]);

    assert.equal(calls, 1);
    assert.equal(first.get(owner)?.size, 0);
    assert.equal(second.get(owner)?.size, 0);
    assert.equal(warnings, 1);
  } finally {
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
    resetPolymarketDataApiSnapshotCachesForTests();
  }
});

await test("caches successful Polymarket Data API owner lookups", async () => {
  const owner = "0xa5ef39c3d3e10d0b270233af41cac69796b12966";
  const originalFetch = globalThis.fetch;
  let calls = 0;

  resetPolymarketDataApiSnapshotCachesForTests();
  globalThis.fetch = (async () => {
    calls += 1;
    return new Response(
      JSON.stringify({
        data: [
          {
            token_id: "123",
            proxy_wallet: owner,
            condition_id: `0x${"11".repeat(32)}`,
            current_size: 2,
            avg_price: 0.42,
            outcome_index: 0,
            redeemable: false,
          },
        ],
        pagination: { next_cursor: null },
      }),
      {
        status: 200,
        headers: { "content-type": "application/json" },
      },
    );
  }) as typeof fetch;

  try {
    const first = await fetchPolymarketDataApiSnapshotsForOwnersForTests([
      owner,
    ]);
    const second = await fetchPolymarketDataApiSnapshotsForOwnersForTests([
      owner,
    ]);

    assert.equal(calls, 1);
    assert.equal(first.get(owner)?.get("123")?.averagePrice, "0.42");
    assert.equal(second.get(owner)?.get("123")?.averagePrice, "0.42");
  } finally {
    globalThis.fetch = originalFetch;
    resetPolymarketDataApiSnapshotCachesForTests();
  }
});

await test("reuses run-local Polymarket ERC1155 balance cache", async () => {
  const owner = "0x0000000000000000000000000000000000000001";
  const originalFetch = globalThis.fetch;
  let rpcCalls = 0;
  let activeReads = 0;
  resetPolymarketDataApiSnapshotCachesForTests();

  const pool = {
    query: async (sql: string) => {
      if (
        sql.includes("from polymarket_asset_bindings where") ||
        sql.includes("join unified_tokens token_row") ||
        sql.includes("position_contract, asset_context from positions")
      )
        return { rows: [] };
      if (sql.includes("with current_funders")) {
        return { rows: [] };
      }
      if (sql.includes("with recent_order_tokens")) {
        activeReads++;
        return { rows: [{ token_id: "1" }] };
      }
      if (sql.includes("with wanted_tokens as materialized"))
        return { rows: [] };
      if (sql.includes("and is_hidden = true")) {
        return { rows: [] };
      }
      throw new Error(`Unexpected query in test: ${sql.slice(0, 80)}`);
    },
  } as unknown as import("@hunch/infra").Pool;

  globalThis.fetch = (async (input, init) => {
    if (input instanceof URL || String(input).includes("/positions")) {
      return new Response(
        JSON.stringify({ data: [], pagination: { next_cursor: null } }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    }

    const body = JSON.parse(String(init?.body ?? "{}")) as {
      params?: Array<{ data?: string } | string>;
    };
    const call = body.params?.[0];
    if (!call || typeof call === "string" || typeof call.data !== "string") {
      throw new Error("Expected ERC1155 eth_call payload");
    }
    rpcCalls += 1;
    const [_owners, ids] = testErc1155Iface.decodeFunctionData(
      "balanceOfBatch",
      call.data,
    ) as unknown as [string[], bigint[]];
    const balances = ids.map((id) => (id.toString() === "1" ? 5_000_000n : 0n));
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: testErc1155Iface.encodeFunctionResult("balanceOfBatch", [
          balances,
        ]),
      }),
      {
        status: 200,
        headers: { "content-type": "application/json" },
      },
    );
  }) as typeof fetch;

  try {
    const balanceCache = createFollowedInventoryPass();
    const first = await prefetchPolymarketOwnerBalancesForWallets(pool, {
      userId: "user-1",
      walletAddresses: [owner],
      trackedTokenIds: ["2"],
      balanceCache,
    });
    const second = await prefetchPolymarketOwnerBalancesForWallets(pool, {
      userId: "user-1",
      walletAddresses: [owner],
      trackedTokenIds: ["2"],
      balanceCache,
    });

    assert.equal(rpcCalls, 1);
    assert.equal(first.rpcCallCount, 1);
    assert.equal(first.rpcBalanceCacheHits, 0);
    assert.equal(first.rpcBalanceCacheMisses, 2);
    assert.equal(second.rpcCallCount, 0);
    assert.equal(second.rpcBalanceCacheHits, 2);
    assert.equal(second.rpcBalanceCacheMisses, 0);
    const observed = await prefetchPolymarketOwnerBalancesForWallets(pool, {
      userId: "user-2",
      walletAddresses: [owner],
      trackedTokenIds: ["2"],
      balanceCache,
      backgroundRead: async (address) => {
        assert.equal(address.toLowerCase(), owner);
        return [{ tokenId: "1", averagePrice: "0.25" }];
      },
    });
    assert.equal(activeReads, 2);
    assert.equal(observed.rpcCallCount, 0);
    assert.equal(
      observed.balancesByOwner.get(owner)?.[0]?.averagePrice,
      "0.25",
    );
    assert.deepEqual(
      second.balancesByOwner.get(owner)?.map((balance) => balance.tokenId),
      ["1"],
    );
  } finally {
    globalThis.fetch = originalFetch;
    resetPolymarketDataApiSnapshotCachesForTests();
  }
});

await test("run-local Polymarket balance cache does not bypass hidden token filtering", async () => {
  const owner = "0x0000000000000000000000000000000000000001";
  const originalFetch = globalThis.fetch;
  let rpcCalls = 0;
  resetPolymarketDataApiSnapshotCachesForTests();

  const pool = {
    query: async (sql: string, params?: unknown[]) => {
      if (
        sql.includes("from polymarket_asset_bindings where") ||
        sql.includes("join unified_tokens token_row") ||
        sql.includes("position_contract, asset_context from positions")
      )
        return { rows: [] };
      if (sql.includes("with current_funders")) {
        return { rows: [] };
      }
      if (sql.includes("with recent_order_tokens")) {
        return { rows: [{ token_id: "1" }] };
      }
      if (sql.includes("and is_hidden = true")) {
        return {
          rows: params?.[0] === "user-2" ? [{ token_id: "1" }] : [],
        };
      }
      throw new Error(`Unexpected query in test: ${sql.slice(0, 80)}`);
    },
  } as unknown as import("@hunch/infra").Pool;

  globalThis.fetch = (async (input, init) => {
    if (input instanceof URL || String(input).includes("/positions")) {
      return new Response(
        JSON.stringify({ data: [], pagination: { next_cursor: null } }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    }

    const body = JSON.parse(String(init?.body ?? "{}")) as {
      params?: Array<{ data?: string } | string>;
    };
    const call = body.params?.[0];
    if (!call || typeof call === "string" || typeof call.data !== "string") {
      throw new Error("Expected ERC1155 eth_call payload");
    }
    rpcCalls += 1;
    const [_owners, ids] = testErc1155Iface.decodeFunctionData(
      "balanceOfBatch",
      call.data,
    ) as unknown as [string[], bigint[]];
    const balances = ids.map((id) => (id.toString() === "1" ? 5_000_000n : 0n));
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: testErc1155Iface.encodeFunctionResult("balanceOfBatch", [
          balances,
        ]),
      }),
      {
        status: 200,
        headers: { "content-type": "application/json" },
      },
    );
  }) as typeof fetch;

  try {
    const balanceCache = createFollowedInventoryPass();
    await prefetchPolymarketOwnerBalancesForWallets(pool, {
      userId: "user-1",
      walletAddresses: [owner],
      trackedTokenIds: ["2"],
      balanceCache,
    });
    const hiddenForSecondUser = await prefetchPolymarketOwnerBalancesForWallets(
      pool,
      {
        userId: "user-2",
        walletAddresses: [owner],
        trackedTokenIds: ["2"],
        balanceCache,
      },
    );

    assert.equal(rpcCalls, 1);
    assert.deepEqual(hiddenForSecondUser.candidateTokenIds, []);
    assert.deepEqual(hiddenForSecondUser.unionTokenIds, ["2"]);
    assert.equal(hiddenForSecondUser.rpcCallCount, 0);
    assert.equal(hiddenForSecondUser.rpcBalanceCacheHits, 1);
    assert.deepEqual(hiddenForSecondUser.balancesByOwner.get(owner), []);
  } finally {
    globalThis.fetch = originalFetch;
    resetPolymarketDataApiSnapshotCachesForTests();
  }
});
