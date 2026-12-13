// @integration
import assert from "node:assert/strict";
import type { PoolClient } from "pg";
import {
  compareWalletActivitySummaryStats,
  fetchActiveWalletActivityIds,
  fetchActiveWalletActivitySummaryPage,
  fetchWalletActivitySummaries,
  fetchWalletActivitySummaryPageDetails,
  fetchWalletActivitySummaryStats,
  fetchWalletActivitySignalRowsFast,
  fetchWalletActivitySignalSummary,
  fetchWalletActivityTopChanges,
} from "./services/wallet-activity-summary.js";
import { createIntegrationTestPool } from "./test-database-target.js";
import {
  activityFixtureWalletIds,
  captureActivitySql,
  withWalletActivityFixture,
} from "./wallet-activity-sql-fixtures.js";

const pool = await createIntegrationTestPool({ max: 1 });
const client = await pool.connect();
let checks = 0;
const fixtureClient = (boundaryTies = false) =>
  ({
    query: (sql: string, params: unknown[]) =>
      client.query(withWalletActivityFixture(sql, boundaryTies), params),
  }) as unknown as PoolClient;

try {
  await client.query("BEGIN READ ONLY");
  assert.equal(
    Math.floor(
      Number(
        (await client.query("show server_version_num")).rows[0]
          .server_version_num,
      ) / 10000,
    ),
    16,
  );
  await client.query("SET LOCAL statement_timeout = '8s'");
  await client.query("SET LOCAL jit = off");
  const byLastActivity = (
    a: Parameters<typeof compareWalletActivitySummaryStats>[0],
    b: Parameters<typeof compareWalletActivitySummaryStats>[1],
  ) => compareWalletActivitySummaryStats(a, b, "last_activity");
  for (const windowHours of [1, 24, 168, 720]) {
    const options = { windowHours, topChanges: 3 };
    for (const [minActivityUsd, minActivityShares] of [
      [0, 0],
      [0.1, 0.01],
      [1e9, 0.01],
      [0.1, 1e9],
      [1e10, 1e10],
    ] as const) {
      const thresholds = { minActivityUsd, minActivityShares };
      const active = await fetchActiveWalletActivityIds(
        fixtureClient(),
        windowHours,
        thresholds,
      );
      for (const offset of [0, 2, 100]) {
        const page = { limit: 2, offset };
        const reference = await fetchWalletActivitySummaryStats(
          fixtureClient(),
          active,
          options,
          page,
        );
        const actual = await fetchActiveWalletActivitySummaryPage(
          fixtureClient(),
          options,
          page,
          thresholds,
        );
        assert.deepEqual(
          [...actual.values()].sort(byLastActivity),
          [...reference.values()].sort(byLastActivity),
        );
        checks++;
      }
    }
  }
  for (const retentionDaysActivity of [0, 7, 30]) {
    for (const [windowHours, topChanges, signalTop] of [
      [24, 1, 5],
      [24, 3, 5],
      [24, 10, 10],
      [720, 1, 5],
      [720, 5, 1],
      [720, 3, 3],
    ] as const) {
      const options = {
        windowHours,
        topChanges,
        signalConfig: { retentionDaysActivity },
      };
      for (const ids of [
        activityFixtureWalletIds,
        activityFixtureWalletIds.slice(-1),
        [],
      ]) {
        const actual = await fetchWalletActivitySummaryPageDetails(
          fixtureClient(),
          ids,
          options,
          signalTop,
        );
        assert.deepEqual(
          actual.pageTopChangesMap,
          await fetchWalletActivityTopChanges(fixtureClient(), ids, options),
        );
        assert.deepEqual(
          actual.pageSignalSummaryMap,
          await fetchWalletActivitySignalSummary(fixtureClient(), ids, {
            ...options,
            topChanges: signalTop,
          }),
        );
        checks++;
      }
    }
  }
  // Compare the exact former fast SQL (without the pre-join filter), not the
  // legacy scoring pipeline, whose eligibility rules are intentionally different.
  for (const maxOdds of [0, 0.12, 0.3, 1]) {
    for (const { limit, offset } of [
      { limit: 2, offset: 0 },
      { limit: 2, offset: 1 },
      { limit: 2, offset: 100 },
      { limit: 100, offset: 0 },
    ]) {
      const statement = await captureActivitySql((db) =>
        fetchWalletActivitySignalRowsFast(db, activityFixtureWalletIds, {
          windowHours: 24,
          topChanges: 10,
          limit,
          offset,
          signalConfig: {
            maxOdds,
            minStakeUsd: 10,
            minPayoutUsd: 0,
            minScore: 0,
          },
        }),
      );
      const oldSql = statement.sql.replace(
        / {4}-- These checks[\s\S]*?\n {6}and \(ew\.last_price is null or ew\.last_price <= \$5::numeric\)\n/,
        "",
      );
      assert.notEqual(statement.sql, oldSql);
      const db = fixtureClient();
      const before = await db.query(oldSql, statement.params);
      const after = await db.query(statement.sql, statement.params);
      assert.deepEqual(after.rows, before.rows);
      if (maxOdds === 0.12 && limit === 100) {
        const marketIds = after.rows.map((row) => row.market_id);
        assert.ok(marketIds.includes("fallback-no"));
        assert.ok(!marketIds.includes("price-over-threshold"));
        assert.ok(!marketIds.includes("reduced"));
      }
      checks++;
    }
  }
  for (const windowHours of [24, 168]) {
    for (const walletIds of [
      activityFixtureWalletIds,
      activityFixtureWalletIds.slice(0, 1),
      activityFixtureWalletIds.slice(-1),
      [],
    ]) {
      const options = { windowHours, topChanges: 3 };
      const all = await fetchWalletActivitySummaryStats(
        fixtureClient(),
        walletIds,
        options,
      );
      const sorted = [...all.values()]
        .filter((row) => row.lastActivityAt)
        .sort((a, b) =>
          compareWalletActivitySummaryStats(a, b, "last_activity"),
        );
      for (const page of [
        { limit: 2, offset: 0 },
        { limit: 2, offset: 2 },
        { limit: 2, offset: 5 },
        { limit: 2, offset: 100 },
      ]) {
        const actual = [
          ...(
            await fetchWalletActivitySummaryStats(
              fixtureClient(),
              walletIds,
              options,
              page,
            )
          ).values(),
        ].sort((a, b) =>
          compareWalletActivitySummaryStats(a, b, "last_activity"),
        );
        assert.deepEqual(
          actual,
          sorted.slice(page.offset, page.offset + page.limit),
        );
        checks++;
      }
      for (const topChanges of [1, 2, 3, 10]) {
        const topOptions = { ...options, topChanges };
        const legacy = await fetchWalletActivitySummaries(
          fixtureClient(),
          walletIds,
          topOptions,
        );
        const actual = await fetchWalletActivityTopChanges(
          fixtureClient(),
          walletIds,
          topOptions,
        );
        assert.deepEqual(
          actual,
          new Map([...legacy].map(([id, row]) => [id, row.topChanges])),
        );
        checks++;
      }
    }
  }
  for (const retentionDaysActivity of [0, 30]) {
    const options = {
      windowHours: 24,
      topChanges: 3,
      signalConfig: { retentionDaysActivity },
    };
    const legacy = await fetchWalletActivitySummaries(
      fixtureClient(),
      activityFixtureWalletIds,
      options,
    );
    const actual = await fetchWalletActivityTopChanges(
      fixtureClient(),
      activityFixtureWalletIds,
      options,
    );
    assert.deepEqual(
      actual,
      new Map([...legacy].map(([id, row]) => [id, row.topChanges])),
    );
    assert.equal(
      actual.get(activityFixtureWalletIds[0])?.[0].priorDistinctMarkets,
      retentionDaysActivity === 0 ? 2 : 1,
    );
    checks++;
  }
  // The legacy ORDER BY has no market-id tiebreaker. Preserve every row at
  // the boundary as eligible, rather than inventing a new tie selection rule.
  for (const topChanges of [2, 3]) {
    for (const windowHours of [24, 720]) {
      const options = { windowHours, topChanges };
      const allLegacy = await fetchWalletActivitySummaries(
        fixtureClient(true),
        activityFixtureWalletIds,
        { ...options, topChanges: 100 },
      );
      const actual = await fetchWalletActivityTopChanges(
        fixtureClient(true),
        activityFixtureWalletIds,
        options,
      );
      const combined = await fetchWalletActivitySummaryPageDetails(
        fixtureClient(true),
        activityFixtureWalletIds,
        options,
        5,
      );
      assert.deepEqual(
        combined.pageSignalSummaryMap,
        await fetchWalletActivitySignalSummary(
          fixtureClient(true),
          activityFixtureWalletIds,
          { ...options, topChanges: 5 },
        ),
      );
      for (const result of [actual, combined.pageTopChangesMap]) {
        for (const [walletId, changes] of result) {
          const referenceSummary = allLegacy.get(walletId);
          assert.ok(referenceSummary);
          const reference = referenceSummary.topChanges;
          assert.equal(changes.length, Math.min(topChanges, reference.length));
          changes.forEach((change) =>
            assert.deepEqual(
              change,
              reference.find((row) => row.marketId === change.marketId),
            ),
          );
          assert.deepEqual(
            changes.map((row) => [row.stakeUsd, row.occurredAt]),
            reference
              .slice(0, topChanges)
              .map((row) => [row.stakeUsd, row.occurredAt]),
          );
        }
        checks++;
      }
    }
  }
  console.log(
    `wallet activity PostgreSQL equivalence: ${checks} cases passed (query-only fixtures)`,
  );
} finally {
  await client.query("ROLLBACK");
  client.release();
  await pool.end();
}
