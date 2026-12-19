// @requires-db
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createIntegrationTestPool } from "./test-database-target.js";
import { buildPolymarketAssetBindings } from "@hunch/db";
import {
  polymarketContextFromBinding,
  loadPolymarketHoldingLedgers,
} from "./services/polymarket-asset-context.js";
import {
  positionAssetKey,
  positionStorageContract,
} from "./lib/position-asset-context.js";
import {
  createFollowedMarkPass,
  loadWalletIntelPolymarketLedgers,
  loadWalletIntelPolymarketMarks,
  loadWalletIntelRefreshRefs,
} from "./services/wallet-intel-polymarket-enrichment.js";
import { WALLET_INTEL_SCOPE_REPAIR_SQL } from "./services/wallet-intel-market-scope.js";
import type { Pool } from "@hunch/infra";
import {
  collectAutoTrackedWalletSnapshotRows,
  snapshotFollowedWalletHoldingsEvm,
  snapshotFollowedWalletPositions,
} from "./wallet-intel-refresh.js";
import { env } from "./env.js";
import { loadWalletIntelV1Payouts } from "./services/wallet-intel-v1-payouts.js";

const pool = await createIntegrationTestPool({ max: 1 });
const client = await pool.connect();
try {
  assert.match(
    String(
      (await client.query("show server_version_num")).rows[0]
        .server_version_num,
    ),
    /^16/,
  );
  await client.query("begin");
  await client.query(
    "set local statement_timeout='15s'; set local lock_timeout='2s'",
  );
  await client.query(`
 create temp table unified_markets(id text primary key,venue text,condition_id text,clob_token_ids text,outcomes text,metadata jsonb,token_yes text,token_no text,last_price numeric,resolved_outcome text,resolved_outcome_pct numeric,status text,market_type text);
 create temp table unified_tokens(token_id text primary key,market_id text,venue text,side text);
 create temp table unified_market_tokens(market_id text,outcome_side text,token_id text,venue text,primary key(market_id,outcome_side));
 create index on unified_market_tokens(token_id);
 create temp table positions(token_id text,position_contract text,asset_context jsonb,venue text,position_scope text,is_hidden boolean,wallet_address text);
 create index on positions(token_id);
 create temp table unified_token_top_latest(token_id text primary key,ts timestamptz,best_bid numeric,best_ask numeric,mid numeric);
 `);
  await client.query(
    readFileSync(
      new URL(
        "../../../packages/db/migrations/0270_polymarket_asset_bindings.sql",
        import.meta.url,
      ),
      "utf8",
    ).replace(
      "create table polymarket_asset_bindings",
      "create temp table polymarket_asset_bindings",
    ),
  );
  const ids: string[] = [];
  const bindings: ReturnType<typeof buildPolymarketAssetBindings> = [];
  for (let group = 0; group < 28; group++) {
    const markets = [];
    const batch = [];
    for (let i = group * 1000 + 1; i <= group * 1000 + 1000; i++) {
      const base = (1n << 248n) | (BigInt(i) << 120n);
      const tokens = [base.toString(), (base | 1n).toString()];
      const source = {
        id: `polymarket:fixture-${i}`,
        venue: "polymarket",
        condition_id: `0x${base.toString(16).padStart(64, "0")}`,
        clob_token_ids: JSON.stringify([...tokens].reverse()),
        outcomes: '["Yes","No"]',
        metadata: { version: "v2", positionIds: tokens, negRisk: false },
      };
      const frozen = buildPolymarketAssetBindings({
        ...source,
        metadata: { version: "v1", negRisk: false },
      });
      const current = buildPolymarketAssetBindings(source);
      assert.equal(current.length, 2);
      assert.equal(frozen.length, 2);
      bindings.push(...frozen, ...current);
      batch.push(...frozen, ...current);
      ids.push(...tokens);
      markets.push(source);
    }
    await client.query(
      `insert into unified_markets(id,venue,condition_id,clob_token_ids,outcomes,metadata,last_price,status)
     select market_row.id,market_row.venue,market_row.condition_id,market_row.clob_token_ids,market_row.outcomes,market_row.metadata,0.4,'ACTIVE'
     from jsonb_to_recordset($1::jsonb) market_row(id text,venue text,condition_id text,clob_token_ids text,outcomes text,metadata jsonb)`,
      [JSON.stringify(markets)],
    );
    await client.query(WALLET_INTEL_SCOPE_REPAIR_SQL, [JSON.stringify(batch)]);
  }
  await client.query(`insert into unified_markets(id,venue) select 'unrelated:'||fixture_row,'limitless' from generate_series(1,172000) fixture_row;
 insert into unified_market_tokens select market_id,case outcome_index when 0 then 'YES' else 'NO' end,asset_id,'polymarket' from polymarket_asset_bindings where protocol_version='v2';
 insert into unified_tokens select token_id,market_id,venue,outcome_side from unified_market_tokens where market_id like 'polymarket:fixture-279%';
 insert into unified_token_top_latest select token_id,now(),0.39,0.41,0.4 from unified_market_tokens;
 insert into unified_token_top_latest select 'other:'||fixture_row,now(),0.39,0.41,0.4 from generate_series(1,144000) fixture_row;
 analyze unified_markets; analyze unified_tokens; analyze unified_market_tokens; analyze polymarket_asset_bindings; analyze positions; analyze unified_token_top_latest;`);
  const diagnostics: { requested: number }[] = [];
  {
    const receipts = new Set<string>();
    let hits = 0;
    const projectionChecks = {
      async checked(keys: string[]) {
        return keys.map((k) => {
          const hit = receipts.has(k);
          if (hit) hits++;
          return hit;
        });
      },
      async remember(keys: string[]) {
        keys.forEach((k) => receipts.add(k));
      },
    };
    const page = ids.slice(-1000);
    const truth = () =>
      loadPolymarketHoldingLedgers(client, page, { boundedTokenLookups: true });
    const projectedIds = new Set<string>();
    const load = () =>
      loadPolymarketHoldingLedgers(client, page, {
        boundedTokenLookups: true,
        projectionChecks,
        projectedIds,
      });
    const baseline = await truth();
    assert.deepEqual(await load(), baseline);
    assert.ok(receipts.size > 1);
    const projected = new Set(projectedIds);
    projectedIds.clear();
    assert.deepEqual(await load(), baseline);
    assert.equal(hits, receipts.size);
    assert.deepEqual(projectedIds, projected);
    await client.query("savepoint projection_probe");
    await client.query(
      "update unified_markets set metadata='{}' where id='polymarket:fixture-27901'",
    );
    await client.query(
      "delete from polymarket_asset_bindings where market_id='polymarket:fixture-27902' and protocol_version='v2'",
    );
    hits = 0;
    const count = receipts.size;
    assert.deepEqual(await load(), await truth());
    assert.equal(
      hits,
      count - 2,
      "only changed projection or binding needs verification",
    );
    await client.query("rollback to savepoint projection_probe");
    projectionChecks.checked = async () => {
      throw Error("offline");
    };
    assert.deepEqual(await load(), baseline);
  }
  assert.deepEqual(await loadWalletIntelPolymarketLedgers(client, []), []);
  const ledgers = await loadWalletIntelPolymarketLedgers(client, ids, (d) =>
    diagnostics.push(d),
  );
  assert.equal(ledgers.length, 2);
  assert.equal(diagnostics.length, 56);
  for (const ledger of ledgers) assert.equal(ledger.tokenContexts.size, 56000);
  assert.ok(diagnostics.every((d) => d.requested <= 1000));
  const holdings = bindings.slice(0, 2400).map((binding) => {
    const context = polymarketContextFromBinding(binding);
    assert.ok(context);
    return { tokenId: binding.asset_id, assetContext: context };
  });
  for (let page = 0; page < 5; page++)
    await client.query(
      `insert into positions(token_id,position_contract,asset_context,venue)
    select holding_row.token_id,holding_row.position_contract,holding_row.asset_context,'polymarket' from jsonb_to_recordset($1::jsonb) holding_row(token_id text,position_contract text,asset_context jsonb)`,
      [
        JSON.stringify(
          holdings.slice(0, 1000).map((h) => ({
            token_id: h.tokenId,
            position_contract: positionStorageContract({
              venue: "polymarket",
              ...h,
            }),
            asset_context: h.assetContext,
          })),
        ),
      ],
    );
  await client.query(
    "insert into positions(token_id,venue) select 'other:'||fixture_row,'polymarket' from generate_series(1,20000) fixture_row; analyze positions",
  );
  const sharedPass = new Map();
  let storedReads = 0;
  const sharedDb = {
    query: async (sql: string, params: unknown[]) => {
      assert.match(sql, /from positions/);
      storedReads++;
      return client.query(sql, params);
    },
  } as typeof client;
  const [scopedLedgers, smallLedgers] = await Promise.all([
    loadWalletIntelPolymarketLedgers(
      sharedDb,
      ids.slice(0, 1200),
      undefined,
      bindings.slice(0, 2400),
      sharedPass,
    ),
    loadWalletIntelPolymarketLedgers(
      sharedDb,
      ids.slice(0, 2),
      undefined,
      bindings.slice(0, 4),
      sharedPass,
    ),
  ]);
  assert.equal(storedReads, 2, "overlapping wallets share batches");
  assert.deepEqual(
    smallLedgers.map((l) => l.tokenContexts.size),
    [2, 2],
  );
  for (const ledger of scopedLedgers) {
    const original = ledgers.find(
      (l) => l.contractAddress === ledger.contractAddress,
    );
    assert.ok(original);
    assert.equal(ledger.tokenContexts.size, 1200);
    for (const [id, context] of ledger.tokenContexts)
      assert.deepEqual(context, original.tokenContexts.get(id));
  }
  assert.equal(scopedLedgers.length, 2);
  const rows = await loadWalletIntelPolymarketMarks(client, holdings);
  const verifiedHoldings = scopedLedgers.flatMap((l) =>
    Array.from(l.tokenContexts, ([tokenId, assetContext]) => ({
      tokenId,
      assetContext,
    })),
  );
  const proofFlags: boolean[] = [];
  const observedReader = {
    query: (sql: string, args: unknown[]) => {
      proofFlags.push(...(args[6] as boolean[]));
      return client.query(sql, args);
    },
  } as typeof client;
  assert.deepEqual(
    await loadWalletIntelPolymarketMarks(observedReader, verifiedHoldings),
    rows,
  );
  assert.equal(proofFlags.filter(Boolean).length, 2400);
  proofFlags.length = 0;
  await loadWalletIntelPolymarketMarks(observedReader, holdings);
  assert.ok(proofFlags.every((f) => !f));
  assert.equal(
    rows.size,
    2400,
    "all ledgers resolve without legacy unified_tokens backfill",
  );
  const firstHolding = holdings[0];
  assert.ok(firstHolding);
  const sameId = firstHolding.tokenId;
  const pair = holdings.filter((h) => h.tokenId === sameId);
  assert.equal(pair.length, 2);
  assert.deepEqual(
    new Set(
      pair.map(
        (h) =>
          rows.get(
            positionAssetKey(
              h.tokenId,
              positionStorageContract({ venue: "polymarket", ...h }),
            ),
          )?.outcome_side,
      ),
    ),
    new Set(["YES", "NO"]),
  );
  let batches = 0;
  const failing = {
    query: async (sql: string, params: unknown[]) => {
      if (++batches === 2)
        throw Object.assign(Error("fixture timeout"), { code: "57014" });
      return client.query(sql, params);
    },
  } as unknown as Pick<Pool, "query">;
  const partial = await loadWalletIntelPolymarketMarks(failing, holdings, {
    isolateBatchErrors: true,
  });
  assert.equal(partial.size, 1400);
  const failedHolding = holdings[1100];
  assert.ok(failedHolding);
  assert.ok(
    !partial.has(
      positionAssetKey(
        failedHolding.tokenId,
        positionStorageContract({ venue: "polymarket", ...failedHolding }),
      ),
    ),
  );
  const bad = {
    ...firstHolding,
    positionContract: "0x0000000000000000000000000000000000000001",
  };
  await assert.rejects(
    () => loadWalletIntelPolymarketMarks(client, [bad]),
    /ledger|storage/,
  );
  // A followed pass can reuse a price, not a balance or another ledger.
  const followedPass = createFollowedMarkPass();
  const requested: number[] = [];
  const readFollowed = (batch: typeof holdings) =>
    loadWalletIntelPolymarketMarks(client, batch, {
      followedPass,
      observe: (d) => requested.push(d.requested),
    });
  await readFollowed([firstHolding]);
  const mixed = await readFollowed(pair);
  assert.deepEqual([...mixed.values()].map((row) => row.outcome_side).sort(), [
    "NO",
    "YES",
  ]);
  assert.deepEqual(await readFollowed(holdings), rows);
  assert.deepEqual(await readFollowed([...holdings].reverse()), rows);
  assert.deepEqual(requested, [1, 1, 1000, 1000, 398]);
  assert.equal(followedPass.reused, 2403);
  assert.equal(followedPass.requested, 4803);
  await assert.rejects(
    () => loadWalletIntelPolymarketMarks(client, [bad], { followedPass }),
    /ledger|storage/,
  );
  const changed = {
    ...firstHolding,
    assetContext: {
      ...firstHolding.assetContext,
      marketId: "polymarket:other",
    },
  };
  await assert.rejects(
    () => readFollowed([firstHolding, changed]),
    /Conflicting/,
  );
  await readFollowed([changed]);
  assert.equal(requested.length, 6, "different frozen fallback must miss");
  const original = [...mixed.values()][0];
  assert.ok(original?.current_token_id);
  await client.query(
    "update pg_temp.unified_token_top_latest set mid=0.73 where token_id=$1",
    [original.current_token_id],
  );
  assert.deepEqual(await readFollowed(pair), mixed);
  for (const pass of [undefined, createFollowedMarkPass()]) {
    const next = await loadWalletIntelPolymarketMarks(client, pair, {
      followedPass: pass,
    });
    assert.ok(
      [...next.values()].some((row) => row.mid === "0.73"),
      "fresh read for auto and next pass",
    );
  }
  await client.query(
    "update pg_temp.unified_token_top_latest set mid=0.4 where token_id=$1",
    [original.current_token_id],
  );
  const recovery = createFollowedMarkPass();
  batches = 0;
  await assert.rejects(
    () =>
      loadWalletIntelPolymarketMarks(failing, holdings, {
        followedPass: recovery,
      }),
    /timeout/,
  );
  assert.equal(recovery.polymarket.size, 1000);
  assert.equal(recovery.queried, 2000);
  assert.deepEqual(
    await loadWalletIntelPolymarketMarks(failing, holdings, {
      followedPass: recovery,
    }),
    rows,
  );
  assert.equal(recovery.reused, 1000);
  assert.equal(recovery.queried, 3400);
  const noRows = { query: async () => ({ rows: [] }) } as unknown as Pick<
    Pool,
    "query"
  >;
  const empty = createFollowedMarkPass();
  await loadWalletIntelPolymarketMarks(noRows, pair, { followedPass: empty });
  assert.equal(
    (
      await loadWalletIntelPolymarketMarks(client, pair, {
        followedPass: empty,
      })
    ).size,
    2,
  );
  assert.equal(empty.reused, 0);
  // Exact production SELECTs, both prepared-plan modes. No synthetic copy of SQL.
  const captured = new Map<string, readonly unknown[]>();
  const capture = {
    query: async (sql: string, params: readonly unknown[]) => {
      captured.set(sql, params);
      return client.query(sql, params as unknown[]);
    },
  } as unknown as Pick<Pool, "query">;
  await loadWalletIntelPolymarketLedgers(capture, ids.slice(-1000));
  await loadPolymarketHoldingLedgers(capture, ids.slice(-1000), {
    boundedTokenLookups: true,
    projectionChecks: {
      checked: async () => [],
      remember: async () => {},
    },
  });
  await loadWalletIntelPolymarketMarks(capture, holdings.slice(0, 1000));
  const sampleHoldings = holdings.slice(0, 1);
  const sample = [
    ...(await loadWalletIntelPolymarketMarks(client, sampleHoldings)).values(),
  ][0];
  assert.ok(sample?.top_ts);
  await client.query("savepoint terminal_mark_fixture");
  await client.query(
    "update pg_temp.unified_markets set status='SETTLED',resolved_outcome='NO' where id=$1",
    [sample.market_id],
  );
  const terminal = [
    ...(await loadWalletIntelPolymarketMarks(client, sampleHoldings)).values(),
  ][0];
  assert.ok(terminal);
  assert.equal(terminal.top_ts, null);
  assert.equal(terminal.resolved_outcome, "NO");
  assert.equal(terminal.current_token_id, sample.current_token_id);
  await client.query("rollback to savepoint terminal_mark_fixture");
  const refs = await loadWalletIntelRefreshRefs(
    capture,
    holdings.slice(0, 2000),
  );
  // Simulate out-of-order independent pages over the same fixture connection.
  let concurrent = 0,
    peak = 0;
  const readerPool = {
    options: { max: 4 },
    connect: async () => ({
      query: async (sql: string, params: unknown[]) => {
        if (!sql.includes("canonical_token.token_id")) return { rows: [] };
        const first = ++concurrent === 1;
        peak = Math.max(peak, concurrent);
        try {
          if (first)
            await new Promise<void>((resolve) => setImmediate(resolve));
          return await client.query(sql, params);
        } finally {
          concurrent--;
        }
      },
      release() {},
    }),
  } as unknown as Pool;
  const scheduled = await loadWalletIntelRefreshRefs(
    client,
    holdings,
    readerPool,
  );
  assert.equal(peak, 2);
  let attempts = 0;
  const unavailable = {
    options: { max: 4 },
    connect: async () => {
      if (++attempts === 2) throw Error("reader connection lost");
      return readerPool.connect();
    },
  } as unknown as Pool;
  const recovered = await loadWalletIntelRefreshRefs(
    client,
    holdings,
    unavailable,
  );
  assert.equal(attempts, 2);
  assert.equal(concurrent, 0);
  assert.deepEqual([...recovered], [...scheduled]);
  assert.deepEqual(
    [...scheduled],
    [...(await loadWalletIntelRefreshRefs(client, holdings))],
  );
  assert.equal(refs.size, 1000);
  for (const row of rows.values()) {
    const entry = refs.get(row.market_id + ":" + row.outcome_side);
    if (entry) assert.equal(entry.tokenId, row.current_token_id);
  }
  let statement = 0;
  const timings: object[] = [];
  for (const [sql, params] of captured) {
    const name = `enrichment_probe_${statement++}`;
    await client.query(
      `prepare ${name}(${params.map((v) => (typeof v === "boolean" ? "boolean" : "text[]")).join(",")}) as ${sql}`,
    );
    for (const mode of ["force_custom_plan", "force_generic_plan"]) {
      await client.query(`set local plan_cache_mode=${mode}`);
      for (const count of [0, 1, 1000]) {
        // EXECUTE arguments cannot contain subqueries: use typed array literals.
        const values = params.map((p) =>
          typeof p === "boolean"
            ? String(p)
            : `array[${(p as string[])
                .slice(0, count)
                .map((v) =>
                  v === null ? "null" : `'${String(v).replaceAll("'", "''")}'`,
                )
                .join(",")}]::text[]`,
        );
        const plan = (
          await client.query(
            `explain(analyze,buffers,format json) execute ${name}(${values.join(",")})`,
          )
        ).rows[0]["QUERY PLAN"][0];
        const visit = (node: Record<string, unknown>) => {
          if (
            node["Relation Name"] &&
            (Number(node["Actual Rows"]) +
              Number(node["Rows Removed by Filter"] ?? 0)) *
              Number(node["Actual Loops"] ?? 1) >
              10000
          )
            assert.fail(
              `unbounded relation scan ${JSON.stringify({ statement: statement - 1, mode, count, type: node["Node Type"], relation: node["Relation Name"], rows: node["Actual Rows"], removed: node["Rows Removed by Filter"], loops: node["Actual Loops"] })}`,
            );
          for (const child of (node.Plans ?? []) as Record<string, unknown>[])
            visit(child);
        };
        visit(plan.Plan);
        timings.push({
          statement: statement - 1,
          mode,
          count,
          ms: plan["Execution Time"],
          buffers: plan.Plan["Local Hit Blocks"],
        });
      }
    }
  }
  console.log(
    "[enrichment PG16] 56K tokens/two ledgers/generation/partial failure/exact custom+generic SQL",
    JSON.stringify(timings),
  );
  // Actual collector, not just its mark map: one complete >55K portfolio,
  // another pending after SQL failure, plus a healthy unrelated wallet.
  await client.query(`create temp table wallets(id uuid primary key,address text,chain text);
    create temp table wallet_venues(wallet_id uuid,venue text,primary key(wallet_id,venue));
    create temp table wallet_position_snapshots(wallet_id uuid,venue text,market_id text,outcome_side text,shares numeric,size_usd numeric,price numeric,metadata jsonb,snapshot_at timestamptz,unique(wallet_id,venue,market_id,outcome_side,snapshot_at));`);
  const wallets = [1, 2, 3].map((i) => ({
    wallet_id: i.toString().padStart(32, "0"),
    address: `0x${i.toString().padStart(40, "0")}`,
    chain: "polygon" as const,
    venue: "polymarket" as const,
    sources: ["whale" as const],
    priority: 1,
  }));
  for (const wallet of wallets)
    await client.query("insert into wallets values($1,$2,$3)", [
      wallet.wallet_id,
      wallet.address,
      wallet.chain,
    ]);
  const large = wallets[0],
    badWallet = wallets[1],
    small = wallets[2];
  assert.ok(large && badWallet && small);
  // Exercise the real grouped followed write and rollback without leaving
  // the outer transaction that owns our disposable tables.
  const snapshotAt = new Date("2026-01-02T00:00:00.000Z");
  let pageWrites = 0,
    failSecond = true;
  const writtenKeys: string[] = [];
  const writer = {
    query: async (sql: string, params: unknown[]) => {
      if (sql === "BEGIN") return client.query("savepoint intel_pages");
      if (sql === "ROLLBACK")
        return client.query("rollback to savepoint intel_pages");
      if (sql === "COMMIT")
        return client.query("release savepoint intel_pages");
      if (
        !failSecond &&
        sql.includes("insert into wallet_position_snapshots")
      ) {
        for (const row of JSON.parse(String(params[0])))
          writtenKeys.push(row.market_id + ":" + row.outcome_side);
      }
      if (
        sql.includes("insert into wallet_position_snapshots") &&
        ++pageWrites === 2 &&
        failSecond
      )
        throw Error("broken second page");
      return client.query(sql, params);
    },
  } as typeof client;
  const snapshotPass = createFollowedMarkPass();
  const followed = () =>
    snapshotFollowedWalletHoldingsEvm(writer, {
      walletId: large.wallet_id,
      address: large.address,
      followedPass: snapshotPass,
      venue: "polymarket",
      rpcUrl: "unused",
      rpcTimeoutMs: 1,
      contractAddress: "unused",
      tokenIds: ids.slice(0, 1200),
      tokenIndex: new Map(),
      occurredAt: snapshotAt,
      ownsTransaction: true,
      prefetchedBalances: holdings.map((h) => ({ ...h, size: "1" })),
    });
  await assert.rejects(followed, /broken second page/);
  assert.equal(
    (await client.query("select 1 from pg_temp.wallet_position_snapshots"))
      .rowCount,
    0,
  );
  failSecond = false;
  pageWrites = 0;
  await client.query(
    "insert into pg_temp.positions(token_id,position_contract,position_scope,venue,is_hidden,wallet_address) values($1,'','own','polymarket',true,$2)",
    [sameId, large.address],
  );
  assert.equal(await followed(), 1200);
  assert.equal(
    snapshotPass.reused,
    2400,
    "snapshot retry reads marks once but checks hidden positions again",
  );
  assert.equal(pageWrites, 3);
  assert.deepEqual(writtenKeys, [...writtenKeys].sort());
  assert.equal(new Set(writtenKeys).size, 1200);
  const aggregated = await client.query(
    "select sum(shares)::int as total_shares,sum(jsonb_array_length(metadata->'assets'))::int as assets_count from pg_temp.wallet_position_snapshots where metadata->>'source'='followed_wallet' and snapshot_at=$1",
    [snapshotAt],
  );
  assert.deepEqual(aggregated.rows, [
    { total_shares: 2399, assets_count: 2399 },
  ]);
  // One wallet warms CTF. A second holds both generations of the same
  // outcome after the book moves. Do not mix the hit and the later lookup.
  const dual = holdings.filter(
    (h) =>
      h.assetContext.marketId === "polymarket:fixture-2" &&
      h.assetContext.outcomeIndex === 0,
  );
  assert.equal(dual.length, 2);
  assert.equal(
    new Set(dual.map((h) => h.assetContext.positionContract)).size,
    2,
  );
  const ctf = dual.find((h) => h.assetContext.assetKind === "ctf");
  assert.ok(ctf);
  const dualPass = createFollowedMarkPass();
  const dualAt = new Date("2026-01-03T00:00:00.000Z");
  const writeDual = (wallet: typeof large, assets: typeof holdings) =>
    snapshotFollowedWalletHoldingsEvm(client, {
      walletId: wallet.wallet_id,
      address: wallet.address,
      venue: "polymarket",
      rpcUrl: "unused",
      rpcTimeoutMs: 1,
      contractAddress: "unused",
      tokenIds: assets.map((h) => h.tokenId),
      tokenIndex: new Map(),
      occurredAt: dualAt,
      followedPass: dualPass,
      prefetchedBalances: assets.map((h) => ({ ...h, size: "1" })),
    });
  assert.equal(await writeDual(large, [ctf]), 1);
  const physicalRow = async () =>
    (
      await client.query<{ tid: string }>(
        "select ctid::text as tid from pg_temp.wallet_position_snapshots where wallet_id=$1 and snapshot_at=$2",
        [large.wallet_id, dualAt],
      )
    ).rows[0]?.tid;
  const beforeRetry = await physicalRow();
  assert.ok(beforeRetry);
  const retryPass = createFollowedMarkPass();
  const repeat = (size: string, source: string) =>
    snapshotFollowedWalletHoldingsEvm(client, {
      walletId: large.wallet_id,
      address: large.address,
      venue: "polymarket",
      rpcUrl: "unused",
      rpcTimeoutMs: 1,
      contractAddress: "unused",
      tokenIds: [ctf.tokenId],
      tokenIndex: new Map(),
      occurredAt: dualAt,
      followedPass: retryPass,
      metadataSource: source,
      prefetchedBalances: [{ ...ctf, size }],
    });
  await assert.rejects(() => repeat("", "followed_wallet"), /Invalid followed/);
  assert.equal(await repeat("0", "followed_wallet"), 0);
  assert.equal(retryPass.queried, 0);
  assert.equal(await repeat("1", "followed_wallet"), 1);
  assert.equal(
    await physicalRow(),
    beforeRetry,
    "an identical observation is covered without a new row version",
  );
  assert.equal(await repeat("1", "followed_positions"), 1);
  const changedSource = await physicalRow();
  assert.notEqual(
    changedSource,
    beforeRetry,
    "changed provenance is persisted even at the same price and size",
  );
  assert.equal(await repeat("2", "followed_positions"), 1);
  assert.notEqual(
    await physicalRow(),
    changedSource,
    "changed shares are persisted",
  );
  await client.query(
    "update pg_temp.unified_token_top_latest set mid=0.73 where token_id in (select token_id from pg_temp.unified_market_tokens where market_id='polymarket:fixture-2' and outcome_side='YES')",
  );
  assert.equal(await writeDual(small, dual), 1);
  assert.equal(dualPass.reused, 1);
  assert.equal(dualPass.queried, 2);
  assert.deepEqual(
    (
      await client.query(
        "select price::float as mark_price, size_usd::float as marked_value from pg_temp.wallet_position_snapshots where wallet_id=$1 and snapshot_at=$2",
        [small.wallet_id, dualAt],
      )
    ).rows,
    [{ mark_price: 0.4, marked_value: 0.8 }],
  );
  // Stored positions still use their own balances and venue-specific marks.
  await client.query(`alter table pg_temp.positions add column user_id text, add column size numeric;
    insert into pg_temp.unified_tokens values ('shared-id','limitless:example','limitless','YES');
    insert into pg_temp.unified_token_top_latest values ('shared-id',now(),0.25,0.35,0.3);`);
  const spotPass = createFollowedMarkPass();
  const visAt = new Date("2026-01-04T00:00:00Z");
  await client.query(
    `insert into pg_temp.positions(token_id,venue,position_scope,wallet_address,user_id,size,position_contract,is_hidden)
    values ($1,'polymarket','followed',$2,'visible-owner',19,'',false),
           ($1,'polymarket','followed',$2,'other-owner',19,'',true)`,
    [ctf.tokenId, small.address],
  );
  const observed = [
    ctf,
    ...holdings.filter(
      (h) => h.tokenId === ctf.tokenId && h.assetContext.assetKind !== "ctf",
    ),
  ].map((h) => ({ ...h, size: "3" }));
  assert.equal(observed.length, 2);
  const readObserved = (userId: string, balances: typeof observed) =>
    snapshotFollowedWalletPositions(client, {
      userId,
      walletId: small.wallet_id,
      walletAddress: small.address,
      venue: "polymarket",
      occurredAt: visAt,
      observedBalances: balances,
      followedPass: createFollowedMarkPass(),
    });
  assert.equal(await readObserved("other-owner", observed), 0);
  assert.equal(await readObserved("visible-owner", []), 0);
  assert.equal(await readObserved("visible-owner", observed), 1);
  assert.deepEqual(
    (
      await client.query(
        "select shares::int as shares from pg_temp.wallet_position_snapshots where wallet_id=$1 and snapshot_at=$2",
        [small.wallet_id, visAt],
      )
    ).rows,
    [{ shares: 3 }],
  );
  for (const [wallet, shares] of [
    [large, "2"],
    [small, "7"],
  ] as const) {
    await client.query(
      "insert into pg_temp.positions(token_id,venue,position_scope,wallet_address,user_id,size) values ('shared-id','limitless','followed',$1,'owner',$2)",
      [wallet.address, shares],
    );
    assert.equal(
      await snapshotFollowedWalletPositions(client, {
        userId: "owner",
        walletId: wallet.wallet_id,
        walletAddress: wallet.address,
        venue: "limitless",
        occurredAt: snapshotAt,
        followedPass: spotPass,
      }),
      1,
    );
    await client.query(
      "update pg_temp.unified_token_top_latest set mid=0.5 where token_id='shared-id'",
    );
  }
  assert.equal(spotPass.reused, 1);
  assert.equal(spotPass.queried, 1);
  assert.equal(spotPass.kalshi.size, 0);
  assert.deepEqual(
    (
      await client.query(
        "select shares::int as size_count,price::float as mark_price from pg_temp.wallet_position_snapshots where venue='limitless' order by shares",
      )
    ).rows,
    [
      { size_count: 2, mark_price: 0.3 },
      { size_count: 7, mark_price: 0.3 },
    ],
  );
  await client.query(`update pg_temp.unified_markets set status='CLOSED',resolved_outcome='YES' where id='polymarket:fixture-3';
    update pg_temp.unified_token_top_latest set ts=now()-interval '1 day' where token_id in (select token_id from pg_temp.unified_market_tokens where market_id='polymarket:fixture-3');
    update pg_temp.unified_token_top_latest set best_bid=null,best_ask=null,mid=null where token_id in (select token_id from pg_temp.unified_market_tokens where market_id='polymarket:fixture-4');
    update pg_temp.unified_token_top_latest set best_bid=.85,best_ask=.65,mid=.75 where token_id in (select token_id from pg_temp.unified_market_tokens where market_id='polymarket:fixture-8');
    update pg_temp.unified_token_top_latest set ts=now()+interval '1 day' where token_id in (select token_id from pg_temp.unified_market_tokens where market_id='polymarket:fixture-9');
    delete from pg_temp.unified_token_top_latest where token_id in (select token_id from pg_temp.unified_market_tokens where market_id='polymarket:fixture-5');`);
  // Two V1 markets with identical, near-terminal-looking books. Only one
  // has an explicit resolution in the current venue record.
  const legacyAssets = holdings.filter(
    (h) =>
      h.assetContext.protocolVersion === "v1" &&
      ["polymarket:fixture-6", "polymarket:fixture-7"].includes(
        h.assetContext.marketId,
      ),
  );
  assert.equal(legacyAssets.length, 4);
  const legacyById = new Map(
    legacyAssets.map((h) => [h.tokenId, h.assetContext]),
  );
  await client.query(`alter table pg_temp.unified_markets add column venue_market_id text;
    create temp table polymarket_markets(id text primary key,condition_id text,closed boolean,archived boolean,accepting_orders boolean,outcome_prices text,raw jsonb);
    update pg_temp.unified_markets set venue_market_id=split_part(id,':',2),status='CLOSED',resolved_outcome='YES',metadata='{"version":"v1"}' where id in ('polymarket:fixture-6','polymarket:fixture-7');
    update pg_temp.unified_market_tokens t set token_id=b.asset_id from pg_temp.polymarket_asset_bindings b
       where t.market_id=b.market_id and b.protocol_version='v1' and t.outcome_side=case b.outcome_index when 0 then 'YES' else 'NO' end
       and t.market_id in ('polymarket:fixture-6','polymarket:fixture-7');
    insert into pg_temp.polymarket_markets
      select u.venue_market_id,u.condition_id,true,false,false,'["1","0"]',jsonb_build_object('id',u.venue_market_id,'version','v1','conditionId',u.condition_id,'acceptingOrders',false,'closed',true,
        'umaResolutionStatus',case when u.venue_market_id='fixture-6' then 'resolved' else 'proposed' end,'umaResolutionStatuses','["resolved"]','outcomePrices','["1","0"]',
        'clobTokenIds',jsonb_build_array(yt.token_id,nt.token_id))
      from pg_temp.unified_markets u
      join pg_temp.unified_market_tokens yt on yt.market_id=u.id and yt.outcome_side='YES'
      join pg_temp.unified_market_tokens nt on nt.market_id=u.id and nt.outcome_side='NO'
      where u.venue_market_id is not null;`);
  const legacyBalances = legacyAssets.map((h) => ({ ...h, size: "1" }));
  const closedMarks = await loadWalletIntelPolymarketMarks(
    client,
    legacyBalances,
  );
  const verify = () =>
    loadWalletIntelV1Payouts(client, legacyBalances, closedMarks);
  const confirmed = await verify();
  for (const h of legacyAssets)
    assert.equal(
      confirmed.get(positionAssetKey(h.tokenId)),
      h.assetContext.marketId === "polymarket:fixture-6"
        ? 1 - h.assetContext.outcomeIndex
        : null,
    );
  const noContext = await loadWalletIntelV1Payouts(
    client,
    legacyBalances.map(({ tokenId, size }) => ({ tokenId, size })),
    closedMarks,
  );
  assert.deepEqual([...noContext.values()], [null, null, null, null]);
  await client.query("savepoint current_prices");
  await client.query(
    `update pg_temp.polymarket_markets set outcome_prices='["0.999","0.001"]'`,
  );
  assert.deepEqual([...(await verify()).values()], [null, null, null, null]);
  await client.query("rollback to savepoint current_prices");
  await client.query(
    `update pg_temp.polymarket_markets set raw=jsonb_set(raw, '{clobTokenIds}', to_jsonb(raw->>'clobTokenIds'))`,
  );
  assert.deepEqual(await verify(), confirmed);
  await client.query("rollback to savepoint current_prices");
  await client.query("release savepoint current_prices");
  const outage = await loadWalletIntelV1Payouts(
    {
      query: async () => {
        throw Error("timeout");
      },
    } as unknown as Pick<Pool, "query">,
    legacyBalances,
    closedMarks,
  );
  assert.deepEqual([...outage.values()], [null, null, null, null]);
  for (const mismatch of [
    { umaResolutionStatus: "disputed" },
    { conditionId: "wrong" },
    { version: "v2" },
    { outcomePrices: "[" },
    { outcomePrices: '["0","1"]' },
    { outcomePrices: '["0.999","0.001"]' },
    { clobTokenIds: ["9", "8"] },
    { clobTokenIds: "[" },
    { acceptingOrders: true },
  ]) {
    await client.query("savepoint evidence_case");
    await client.query(
      "update pg_temp.polymarket_markets set raw=raw || $1::jsonb where id='fixture-6'",
      [JSON.stringify(mismatch)],
    );
    assert.deepEqual([...(await verify()).values()], [null, null, null, null]);
    await client.query("rollback to savepoint evidence_case");
    await client.query("release savepoint evidence_case");
  }
  assert.deepEqual(await verify(), confirmed);
  const liveHolding = holdings.find(
    (h) => h.assetContext.marketId === "polymarket:fixture-1",
  );
  assert.ok(liveHolding);
  await client.query("savepoint prequeue_without_projection");
  await client.query(
    "delete from pg_temp.unified_market_tokens where market_id in ('polymarket:fixture-6','polymarket:fixture-1')",
  );
  let markFallbacks = 0;
  const observeFallback = {
    query: async (sql: string, params: unknown[]) => {
      if (sql.includes("resolved_assets as")) markFallbacks++;
      return client.query(sql, params);
    },
  } as typeof client;
  assert.equal(
    (await loadWalletIntelRefreshRefs(observeFallback, legacyAssets)).size,
    0,
  );
  assert.equal(
    markFallbacks,
    0,
    "known closed sides without projections must not read books for the live queue",
  );
  assert.equal(
    (await loadWalletIntelRefreshRefs(observeFallback, [liveHolding])).size,
    1,
  );
  assert.equal(
    markFallbacks,
    1,
    "active unprojected sides still use the full resolver",
  );
  await client.query("rollback to savepoint prequeue_without_projection");
  await client.query("release savepoint prequeue_without_projection");
  const toRefresh = await loadWalletIntelRefreshRefs(client, [
    ...legacyAssets,
    liveHolding,
    liveHolding,
  ]);
  await client.query("savepoint changing_during_wait");
  await client.query(`insert into pg_temp.unified_token_top_latest
    select token_id,now(),0.39,0.41,0.4 from pg_temp.unified_market_tokens
    where market_id in ('polymarket:fixture-6','polymarket:fixture-7')
    on conflict (token_id) do nothing`);
  const holdingsAfterWait = [...legacyAssets, liveHolding];
  const ordinary = await loadWalletIntelPolymarketMarks(
    client,
    holdingsAfterWait,
  );
  const readAfterWait = () =>
    loadWalletIntelPolymarketMarks(client, holdingsAfterWait, {
      verifyClosedV1: true,
    });
  const afterQueue = await readAfterWait();
  for (const { tokenId } of legacyAssets) {
    const key = positionAssetKey(tokenId);
    assert.ok(ordinary.get(key)?.top_ts);
    assert.equal(afterQueue.get(key)?.top_ts, null);
    assert.equal(afterQueue.get(key)?.mid, null);
  }
  const liveKey = positionAssetKey(
    liveHolding.tokenId,
    positionStorageContract({ venue: "polymarket", ...liveHolding }),
  );
  assert.ok(ordinary.get(liveKey)?.top_ts);
  assert.deepEqual(afterQueue.get(liveKey), ordinary.get(liveKey));
  assert.deepEqual(
    await loadWalletIntelV1Payouts(client, legacyBalances, afterQueue),
    confirmed,
  );
  // A new settlement or remapping during the queue wait must win over the
  // pre-queue projection. A stale token must not receive the old payout.
  await client.query(`update pg_temp.unified_market_tokens set token_id='changed:'||token_id
    where market_id='polymarket:fixture-6'`);
  assert.deepEqual(
    [
      ...(
        await loadWalletIntelV1Payouts(
          client,
          legacyBalances,
          await readAfterWait(),
        )
      ).values(),
    ],
    [null, null, null, null],
  );
  await client.query(`update pg_temp.unified_markets set status='SETTLED' where id='polymarket:fixture-6';
    update pg_temp.unified_markets set status='ACTIVE' where id='polymarket:fixture-7'`);
  const changedMarkets = await readAfterWait();
  for (const h of legacyAssets) {
    const mark = changedMarkets.get(positionAssetKey(h.tokenId));
    if (h.assetContext.marketId === "polymarket:fixture-6") {
      assert.equal(mark?.status, "SETTLED");
      assert.equal(mark.resolved_outcome, "YES");
    } else {
      assert.equal(mark?.status, "ACTIVE");
      assert.ok(mark.top_ts);
    }
  }
  assert.equal(
    (await loadWalletIntelV1Payouts(client, legacyBalances, changedMarkets))
      .size,
    0,
  );
  await client.query("rollback to savepoint changing_during_wait");
  await client.query("release savepoint changing_during_wait");
  assert.deepEqual(
    [...toRefresh.values()].map((item) => item.marketId),
    ["polymarket:fixture-1"],
  );
  assert.equal(
    (
      await loadWalletIntelRefreshRefs(
        client,
        legacyAssets.map(({ tokenId }) => ({ tokenId })),
      )
    ).size,
    0,
  );
  const badToken = ids[55000];
  assert.ok(badToken);
  const oldMarket = "polymarket:fixture-27501";
  await client.query(
    "insert into wallet_position_snapshots values($1,'polymarket',$2,'YES',10,4,0.4,'{}',now()-interval '1 hour')",
    [badWallet.wallet_id, oldMarket],
  );
  const faultDb = {
    query: async (sql: string, params: unknown[]) => {
      if (
        sql.includes("resolved_assets as") &&
        (params[0] as string[]).includes(badToken)
      )
        throw Object.assign(Error("offline batch failure"), { code: "57014" });
      return client.query(sql, params);
    },
  } as unknown as Pick<Pool, "query">;
  const priorQueue = env.priceRefreshQueueEnabled;
  env.priceRefreshQueueEnabled = false;
  const priorLog = console.log;
  let batchDiagnostics = 0;
  let unpricedReasons: unknown;
  console.log = (message, ...rest) => {
    if (message === "[wallets:intel:refresh] enrichment batch")
      batchDiagnostics++;
    else if (message === "[wallets:intel:refresh] auto-tracked wallets")
      unpricedReasons = rest[0].unpricedReasons;
    else priorLog(message, ...rest);
  };
  try {
    const at = new Date();
    const touchedWalletIds = new Set<string>();
    const output = await collectAutoTrackedWalletSnapshotRows(faultDb, {
      autoTrackedWallets: wallets,
      previousOpenPositions: [
        {
          wallet_id: badWallet.wallet_id,
          venue: "polymarket",
          market_id: oldMarket,
          outcome_side: "YES",
          token_id: badToken,
          price: "0.4",
        },
      ],
      snapshotAt: at,
      tokenIdsByVenue: { polymarket: [], limitless: [], kalshi: [] },
      tokenIndexByVenue: {
        polymarket: new Map(),
        limitless: new Map(),
        kalshi: new Map(),
      },
      telemetry: {} as never,
      autoTrackedWalletFetchConcurrency: 2,
      touchedWalletIds,
      discoverPolymarketPositions: async ({ owner }) => {
        const selected =
          owner === large.address
            ? ids.slice(0, 55000)
            : owner === badWallet.address
              ? ids.slice(55000)
              : ids.slice(0, 1);
        return {
          status: "complete",
          reason: "complete",
          tokens: selected.map((tokenId) => ({ tokenId, averagePrice: null })),
          pages: 1,
          pagesThisSlice: 1,
          discoveredTokens: selected.length,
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
        };
      },
      readPolymarketBalances: async (_db, input) => {
        const actualLedgers = input.ledgers;
        assert.ok(actualLedgers);
        const current = actualLedgers.find((l) => l.storageContract !== "");
        assert.ok(current);
        return {
          ledgers: actualLedgers,
          balancesByOwner: new Map(
            input.owners.map((owner) => [
              owner,
              Array.from(current.tokenContexts).map(([tokenId, context]) => {
                assert.ok(context);
                return {
                  tokenId,
                  size: "1",
                  assetContext: legacyById.get(tokenId) ?? context,
                };
              }),
            ]),
          ),
        };
      },
    });
    assert.deepEqual(
      output.refreshedWallets.map((w) => w.wallet_id),
      [large.wallet_id, small.wallet_id],
    );
    assert.equal(
      output.previousOpenMarketKeys.length,
      0,
      "pending wallet must not enter zero/exit delta work",
    );
    const written = (
      await client.query(
        "select wallet_id,count(*)::int as count from wallet_position_snapshots where snapshot_at=$1 group by wallet_id order by wallet_id",
        [at],
      )
    ).rows;
    assert.deepEqual(
      written.map((r) => r.count),
      [55000, 1],
    );
    assert.equal(
      (
        await client.query(
          "select shares::text from wallet_position_snapshots where wallet_id=$1",
          [badWallet.wallet_id],
        )
      ).rows[0].shares,
      "10",
    );
    assert.ok(!touchedWalletIds.has(badWallet.wallet_id));
    assert.ok(!output.marketIds.includes(oldMarket));
    assert.ok(batchDiagnostics > 100);
    assert.deepEqual(unpricedReasons, {
      "CLOSED:unconfirmed_payout:stale": 2,
      "CLOSED:v1_payout_unverified": 2,
      "ACTIVE:no_payout:empty": 4,
      "ACTIVE:no_payout:stale": 2,
      "ACTIVE:no_payout:missing_timestamp": 2,
    });
    const v1Rows = await client.query(
      "select price::float as mark_price,metadata->>'priceSource' as mark_source from pg_temp.wallet_position_snapshots where snapshot_at=$1 and market_id in ('polymarket:fixture-6','polymarket:fixture-7') order by market_id,outcome_side",
      [at],
    );
    assert.deepEqual(v1Rows.rows, [
      { mark_price: 0, mark_source: "terminal" },
      { mark_price: 1, mark_source: "terminal" },
      { mark_price: null, mark_source: null },
      { mark_price: null, mark_source: null },
    ]);
    priorLog(
      "[collector PG16] 55K complete holdings, unrelated wallet refreshed, failed wallet baseline retained/no exit",
    );
  } finally {
    env.priceRefreshQueueEnabled = priorQueue;
    console.log = priorLog;
  }
} finally {
  await client.query("rollback");
  client.release();
  await pool.end();
}
