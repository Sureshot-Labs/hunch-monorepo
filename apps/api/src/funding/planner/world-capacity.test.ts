import assert from "node:assert/strict";
import test from "node:test";
import { formatUnits } from "ethers";
import {
  combineWorldFunds,
  planWorldBuy,
  quoteWorldShortfall,
  solBudget,
  quoteWorldSources,
  verifiedQuotes,
} from "./world-capacity.js";

test("Max uses verified minimum even when four larger sources are blocked", async () => {
  const best = await verifiedQuotes([6, 5, 4, 3, 2, 1], async (i) => {
    if (i === 6) throw new Error("no route");
    return i > 2
      ? null
      : {
          componentId: String(i),
          amountUi: String(i),
          minimum: BigInt(i * 900000),
        };
  });
  assert.equal(best.length, 2);
  assert.equal(best[0]?.componentId, "2");
  assert.equal(best[0]?.minimum, BigInt(1800000));
});

test("Max distinguishes provider errors from a valid empty set of sources", async () => {
  await assert.rejects(
    verifiedQuotes([1, 2], async (i) => {
      if (i === 1) throw Error("timeout");
      return null;
    }),
    /world_quote_unavailable/,
  );
  assert.deepEqual(await verifiedQuotes([1], async () => null), []);
});

test("one World Max only sums independent minimum credits and the verified swap floor", async () => {
  const b = BigInt;
  const routes = await verifiedQuotes(["a", "a", "b"], async (componentId) => ({
    componentId,
    minimum: b(1200000),
    amountUi: "1.25",
  }));
  const plan = await combineWorldFunds(
    b(1000000),
    b(600000),
    routes,
    async (amount) => {
      assert.equal(amount, b(3000000));
      return b(2970000);
    },
  );
  assert.equal(plan.total, b(3970000));
  assert.equal(plan.routes.length, 2);
  assert.equal(plan.swapRaw, b(3000000));
  const noSwap = await combineWorldFunds(
    b(1000000),
    b(600000),
    routes,
    async () => {
      throw Error();
    },
  );
  assert.equal(noSwap.total, b(3000000));
  assert.equal(noSwap.swapRaw, b(0));
});

test("World manual and Half spend only the gap, in either direction; no conversion if covered", async () => {
  const b = BigInt;
  const convert = async (n: bigint) => (n * b(99)) / b(100);
  const target = b(3000000);
  assert.deepEqual(
    await planWorldBuy(target, b(2000000), b(2000000), convert),
    {
      total: target,
      initialUsdc: b(2000000),
      swapRaw: b(1010102),
      swapInput: "USDC",
      routes: [],
    },
  );
  assert.deepEqual(
    await planWorldBuy(target, b(1500000), b(2500000), convert),
    {
      total: target,
      initialUsdc: b(2500000),
      swapRaw: b(505051),
      swapInput: "CASH",
      routes: [],
    },
  );
  const max = await combineWorldFunds(
    b(1500000),
    b(2500000),
    [],
    convert,
    true,
  );
  assert.deepEqual(max, {
    initialUsdc: b(2500000),
    routes: [],
    swapRaw: b(1500000),
    total: b(3985000),
    swapInput: "CASH",
  });
  assert.equal(
    await planWorldBuy(max.total / b(2), b(1500000), b(2500000), async () => {
      throw Error();
    }),
    null,
  );
  assert.equal(
    await planWorldBuy(target, b(1500000), b(1500000), convert),
    null,
  );
});

test("a split Buy covers a capped source's fractional cent on a verified final leg", async () => {
  const plan = (polygon: bigint, rejectRounded = false) =>
    quoteWorldSources(
      4_000_000n,
      [
        { componentId: "base", availableRaw: "3030274" },
        { componentId: "polygon", availableRaw: String(polygon) },
      ],
      async ({ componentId, availableRaw }, raw) => {
        assert.ok(raw <= BigInt(availableRaw));
        if (rejectRounded && raw === 1080000n) throw Error("quote unavailable");
        return {
          componentId,
          amountUi: formatUnits(raw, 6).replace(/\.0$/, ""),
          minimum: raw - (componentId === "base" ? 104472n : 50000n),
        };
      },
      500000n,
    );
  const split = await plan(1740000n);
  assert.deepEqual(split, [
    { componentId: "base", amountUi: "3.030274", minimum: 2920000n },
    { componentId: "polygon", amountUi: "1.13", minimum: 1080000n },
  ]);
  assert.ok(split[0]!.minimum <= 2925799n); // next live quote
  assert.deepEqual(
    (await plan(1124198n)).map((x) => x.minimum),
    [2925802n, 1074198n],
  );
  assert.deepEqual(await plan(1124197n), []);
  assert.deepEqual(
    (await plan(1740000n, true)).map((x) => x.minimum),
    [2925802n, 1074198n],
  );
});

test("SOL Max remains manually quotable across a fixed fee with a conservative spot estimate", async () => {
  const sol = solBudget(1000000000n, 1000000000n, "59");
  assert.ok(sol);
  const routes = await quoteWorldSources(
    59260000n,
    [{ sol, componentId: "so", availableRaw: "1000000000" }],
    async (c, raw) => ({
      componentId: c.componentId,
      sourceDecimals: 9 as const,
      amountUi: formatUnits(raw, 9).replace(/\.0$/, ""),
      minimum: (((raw * 59943000n) / 1000000000n - 76000n) * 99n) / 100n,
    }),
    500000n,
  );
  assert.equal(routes[0]?.minimum, 59260000n);
  assert.notEqual(routes[0]?.amountUi, "1");
});

test("SOL can replace a sub-minimum split or outperform the indicative price", async () => {
  const sol = solBudget(20000000n, 20000000n, "1.2");
  assert.ok(sol);
  const native = { componentId: "sol", availableRaw: "20000000", sol };
  const quote = async (c: { componentId: string }, amount: bigint) =>
    c.componentId === "sol"
      ? {
          componentId: "sol",
          amountUi: formatUnits(amount, 9),
          minimum: (amount * 60n) / 1000n - 80000n,
          sourceDecimals: 9 as const,
        }
      : {
          componentId: c.componentId,
          amountUi: formatUnits(amount, 6),
          minimum: amount - 50000n,
        };
  const parts = await quoteWorldSources(
    900000n,
    [{ componentId: "other", availableRaw: "650000" }, native],
    quote,
    500000n,
  );
  assert.equal(parts.length, 1);
  assert.equal(parts[0]?.componentId, "sol");
  assert.equal(parts[0]?.minimum, 900000n);
  const cheap = solBudget(20000000n, 20000000n, "1.09");
  assert.ok(cheap);
  const close = await quoteWorldSources(
    1110000n,
    [{ ...native, sol: cheap }],
    async (c, x) => ({ ...(await quote(c, x)), minimum: (x * 56n) / 1000n }),
    500000n,
  );
  assert.equal(close[0]?.minimum, 1110000n);
  assert.notEqual(close[0]?.amountUi, "0.02");
});

test("SOL budgets keep lamports out of dollar arithmetic and never debit the fee reserve", async () => {
  assert.equal(solBudget(-5000n, 2995000n, "0.18"), null);
  const sol = solBudget(20000000n, 23000000n, "1.38");
  assert.ok(sol);
  assert.equal(sol.microUsd, 1200000n);
  assert.equal(sol.debit(sol.microUsd), 20000000n);
  assert.throws(() => sol.debit(sol.microUsd + 1n));
  const sources = [
    { componentId: "base", availableRaw: "1200000" },
    { componentId: "sol", availableRaw: "20000000", sol },
  ];
  const quote = async (c: (typeof sources)[number], raw: bigint) => {
    if (!c.sol)
      return {
        componentId: c.componentId,
        amountUi: formatUnits(raw, 6),
        minimum: raw - 50000n,
      };
    assert.ok(raw <= 20000000n);
    return {
      componentId: c.componentId,
      amountUi: formatUnits(raw, 9),
      minimum: (raw * 60n) / 1000n - 80000n,
      sourceDecimals: 9 as const,
    };
  };
  const funding = await quoteWorldSources(2200000n, sources, quote, 1000000n);
  assert.deepEqual(
    funding.map((r) => r.minimum),
    [1150000n, 1050000n],
  );
  assert.equal(funding[1]?.amountUi, "0.018833334");
  const single = await quoteWorldSources(
    1000000n,
    sources.slice(1),
    quote,
    1000000n,
  );
  assert.equal(single[0]?.amountUi, "0.018");
  assert.equal(single[0]?.minimum, 1000000n);
  assert.deepEqual(
    await quoteWorldSources(1000000n, sources.slice(1), async (c) => ({
      ...(await quote(c, 20000000n)),
      amountUi: "0.019999999",
    })),
    [],
  );
});

test("Small final source can borrow room from more than one verified leg", async () => {
  const routes = await quoteWorldSources(
    1800000n,
    [1000000, 700000, 700000].map((n, i) => ({
      componentId: String(i),
      availableRaw: String(n),
    })),
    async (c, n) => ({
      componentId: c.componentId,
      minimum: (n * 99n) / 100n,
      amountUi: String(Number(n) / 1e6),
      ...((n * 99n) / 100n < 500000n ? { belowFloor: true as const } : {}),
    }),
    500000n,
  );
  assert.deepEqual(
    routes.map((r) => r.minimum),
    [800000n, 500000n, 500000n],
  );
});

test("Requote a smaller CASH debit for a transfer at the destination floor", async () => {
  const convert = async (n: bigint) => (n * 99n) / 100n;
  const plan = await planWorldBuy(
    6100000n,
    5000000n,
    1000000n,
    convert,
    async (missing, maximum) => {
      const target =
        maximum && maximum >= 500000n && missing < 500000n ? 500000n : missing;
      if (target !== 500000n) return [];
      return [
        { componentId: "polygon", minimum: target, amountUi: "0.505051" },
      ];
    },
  );
  assert.equal(plan?.swapInput, "CASH");
  assert.ok(plan?.routes[0]);
  assert.equal(plan.swapRaw, 4646465n);
  assert.equal(
    (await convert(plan.swapRaw)) + plan.initialUsdc + plan.routes[0].minimum,
    6100000n,
  );
});

test("World uses verified USDC credit despite CASH dust or an unavailable swap", async () => {
  for (const cash of [1n, 5000n, 200000n]) {
    const plan = await planWorldBuy(
      10000000n,
      cash,
      0n,
      async () => {
        throw Error("no swap");
      },
      async (missing) => [
        { componentId: "polygon", amountUi: "10.10", minimum: missing },
      ],
    );
    assert.equal(plan?.swapRaw, 0n);
    assert.equal(plan?.routes[0]?.minimum, 10000000n);
  }
});

test("typed Buy at the USDC floor requotes both proportional and flat fees, never silently spends the cap", async () => {
  const source = { availableRaw: "1000000000", componentId: "a" };
  const run = (net: (amount: bigint) => bigint) =>
    quoteWorldSources(
      500000n,
      [source],
      async (_, n) => {
        const minimum = net(n);
        if (minimum <= 0n) return null;
        return {
          componentId: "a",
          minimum,
          amountUi: String(Number(n) / 1e6),
          ...(minimum < 500000n ? { belowFloor: true as const } : {}),
        };
      },
      500000n,
    );
  assert.equal((await run((n) => (n * 99n) / 100n))[0]?.amountUi, "0.505051");
  assert.equal((await run((n) => n - 20000n))[0]?.amountUi, "0.52");
  const mixed = await run((n) => ((n - 20000n) * 99n) / 100n);
  assert.equal(mixed.length, 1);
  assert.ok(Number(mixed[0]?.amountUi) < 0.526);
  assert.deepEqual(await run((n) => (n === 1000000000n ? 990000000n : 0n)), []);
  assert.deepEqual(
    await verifiedQuotes([source], async () => ({
      componentId: "a",
      minimum: 42n,
      amountUi: "1",
      belowFloor: true,
    })),
    [],
  );
});
test("World mixed Buy verifies minimum credit before a conversion, never counts unavailable money", async () => {
  const b = BigInt;
  const args = [
    b(4000000),
    b(2000000),
    b(300000),
    async (n: bigint) => n - b(5000),
  ] as const;
  const plan = await planWorldBuy(...args, async (missing) => {
    assert.equal(missing, b(1705000));
    return [
      { componentId: "first", amountUi: "1", minimum: b(995000) },
      { componentId: "next", amountUi: "0.72", minimum: b(710000) },
    ];
  });
  assert.equal(plan?.swapRaw, b(2005000));
  assert.equal(
    await planWorldBuy(...args, async () => [
      { componentId: "one", amountUi: "1", minimum: b(990000) },
    ]),
    null,
  );
  await assert.rejects(
    planWorldBuy(b(3000000), b(2000000), b(2000000), async () => {
      throw Error();
    }),
    /world_quote_unavailable/,
  );
});
test("World can combine a nominally sufficient source net of fees, and reverse after funding", async () => {
  const b = BigInt;
  const calls: string[] = [];
  const sources = [
    { componentId: "a", availableRaw: "10000000" },
    { componentId: "b", availableRaw: "5000000" },
  ];
  const parts = await quoteWorldSources(
    b(10000000),
    sources,
    async (c, amount) => {
      calls.push(c.componentId + ":" + amount);
      return {
        componentId: c.componentId,
        minimum: amount - b(c.componentId === "a" ? 100000 : 50000),
        amountUi: String(Number(amount) / 1e6),
      };
    },
  );
  assert.deepEqual(calls, ["a:10000000", "b:100000", "b:150000"]);
  assert.equal(parts.length, 2);
  const reverse = await planWorldBuy(
    b(3000000),
    b(1000000),
    b(1200000),
    async (_, currency) => {
      if (currency === "USDC") throw Error("unsupported");
      return b(990000);
    },
    async (missing) => [
      { componentId: "a", minimum: missing, amountUi: "0.82" },
    ],
  );
  assert.equal(reverse?.swapInput, "CASH");
  assert.equal(reverse?.routes[0]?.minimum, b(810000));
});
test("World typed Buy quotes the deficit and fees, not the entire wallet", async () => {
  const amounts: bigint[] = [];
  const route = await quoteWorldShortfall(
    BigInt(1000000),
    BigInt(100000000),
    async (amount) => {
      amounts.push(amount);
      return {
        componentId: "p",
        amountUi: String(Number(amount) / 1e6),
        minimum: amount - BigInt(20000),
      };
    },
  );
  assert.deepEqual(amounts, [BigInt(1000000), BigInt(1020000)]);
  assert.deepEqual(route, {
    componentId: "p",
    amountUi: "1.02",
    minimum: BigInt(1000000),
  });
  assert.equal(
    await quoteWorldShortfall(BigInt(100), BigInt(99), async () => {
      throw Error("unexpected");
    }),
    null,
  );
  assert.equal(
    await quoteWorldShortfall(BigInt(100), BigInt(100), async () => ({
      componentId: "a",
      amountUi: "0.0001",
      minimum: BigInt(99),
    })),
    null,
  );
});
test("World covers proportional slippage without requesting the entire balance", async () => {
  const route = await quoteWorldShortfall(
    BigInt(10000000),
    BigInt(20000000),
    async (amount) => ({
      componentId: "p",
      amountUi: String(Number(amount) / 1e6),
      minimum: (amount * BigInt(99)) / BigInt(100),
    }),
  );
  assert.equal(route?.amountUi, "10.101011");
  await assert.rejects(
    quoteWorldShortfall(BigInt(1), BigInt(2), async () => {
      throw Error("offline");
    }),
    /offline/,
  );
});
test("rebalances two bridges when greedy spending leaves a below-policy tail", async () => {
  const floor = (raw: bigint) => (raw * 99n) / 100n;
  const sources = ["polygon", "base"].map((componentId) => ({
    componentId,
    availableRaw: "2000000",
  }));
  const funded = await planWorldBuy(
    8100000n,
    5000000n,
    1000000n,
    async (raw) => floor(raw),
    (missing) =>
      quoteWorldSources(
        missing,
        sources,
        async ({ componentId }, raw) => {
          if (floor(raw) < 500000n) return null;
          assert.ok(raw <= 2000000n);
          return {
            componentId,
            minimum: floor(raw),
            amountUi: String(Number(raw) / 1e6),
          };
        },
        500000n,
      ),
  );
  assert.equal(funded?.routes.length, 2);
  assert.ok(funded && funded.routes.every((row) => row.minimum >= 500000n));
  assert.ok(
    funded.routes.reduce((sum, row) => sum + row.minimum, 1000000n) >=
      funded.swapRaw,
  );
  assert.ok(5000000n + floor(funded.swapRaw) >= 8100000n);
});

test("re-estimates both halves when nominal input is below the net minimum", async () => {
  const sources = ["base", "polygon"].map((componentId) => ({
    componentId,
    availableRaw: "750000",
  }));
  const plan = await planWorldBuy(
    6000000n,
    3000000n,
    2025000n,
    async (n) => (n * 99n) / 100n,
    (short) =>
      quoteWorldSources(
        short,
        sources,
        async (c, n) => {
          const minimum = (n * 99n) / 100n;
          return minimum < 500000n
            ? null
            : {
                componentId: c.componentId,
                amountUi: String(Number(n) / 1e6),
                minimum,
              };
        },
        500000n,
      ),
  );
  assert.equal(plan?.routes.length, 2);
  assert.ok(
    plan &&
      plan.routes.every(
        (row) => Number(row.amountUi) <= 0.51 && row.minimum >= 500000n,
      ),
  );
});

test("Empty Solana can use an independently reviewed first USDC conversion without a local swap", async () => {
  const route = { componentId: "polygon", amountUi: "1.05", minimum: 1000000n };
  const noSwap = async () => {
    throw Error("no local tokens to swap");
  };
  const plan = await planWorldBuy(1000000n, 0n, 0n, noSwap, async (missing) => {
    assert.equal(missing, 1000000n);
    return [route];
  });
  assert.deepEqual(plan?.routes, [route]);
  assert.equal(plan?.swapRaw, 0n);
  assert.equal(plan?.initialUsdc, 0n);
  assert.equal(
    await planWorldBuy(1000001n, 0n, 0n, noSwap, async () => [route]),
    null,
  );
});
