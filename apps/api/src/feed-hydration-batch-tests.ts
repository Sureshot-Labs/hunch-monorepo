import assert from "node:assert/strict";
import type { Pool } from "@hunch/infra";
import {
  fetchFeedMarketsBatched,
  type FeedInputs,
} from "./repos/unified-read.js";

const input: FeedInputs = {
  limit: 100,
  offset: 0,
  minVol: 0,
  minLiquidity: 0,
  view: "events",
  sort: "trending_v2",
  nowParam: "2026-11-11T12:00:00Z",
  sevenDaysAgo: "2026-11-04T12:00:00Z",
  sevenDaysFromNow: "2026-11-18T12:00:00Z",
};
const ids = Array.from({ length: 100 }, (_, index) => `event-${index}`);
async function fixture(
  eventIds: string[],
  failBatch = 0,
  overrides: Partial<FeedInputs> = {},
  compactResponseMetadata = true,
) {
  const controls: string[] = [],
    bindings: unknown[][] = [];
  let released = 0;
  const client = {
    query: async (sql: string, params: unknown[] = []) => {
      if (!sql.trim().startsWith("with ")) {
        controls.push(sql);
        return { rows: [] };
      }
      bindings.push(params);
      if (bindings.length === failBatch)
        throw Object.assign(Error("Fixture hydration failure"), {
          code: "57014",
        });
      assert.equal(params[1], input.nowParam);
      assert.equal(params[2], input.nowParam);
      return {
        rows: (params[0] as string[]).map((event_id) => ({ event_id })),
      };
    },
    release() {
      released++;
    },
  };
  const pool = { connect: async () => client } as unknown as Pool;
  const operation = fetchFeedMarketsBatched(
    pool,
    { ...input, ...overrides },
    eventIds,
    { compactResponseMetadata },
  );
  if (failBatch) await assert.rejects(operation, /hydration failure/);
  else
    assert.deepEqual(
      (await operation).map((row) => row.event_id),
      eventIds,
    );
  assert.equal(released, 1);
  return { controls, bindings };
}
const complete = await fixture(ids);
assert.equal(complete.bindings.length, 2);
assert.ok(
  complete.bindings.every((params) => (params[0] as string[]).length === 50),
);
assert.equal(
  complete.controls.filter((sql) => sql.startsWith("BEGIN")).length,
  1,
);
assert.equal(
  complete.controls[0],
  "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
);
assert.equal(complete.controls.at(-1), "COMMIT");
const failed = await fixture(ids, 2);
assert.equal(failed.bindings.length, 2);
assert.equal(failed.controls.at(-1), "ROLLBACK");
assert.equal(failed.controls.includes("COMMIT"), false);
const duplicate = await fixture([...ids.slice(0, 60), ids[0] as string]);
assert.equal(
  duplicate.bindings.length,
  1,
  "Duplicate input IDs preserve original window semantics",
);
for (const overrides of [
  { sort: "change24h" },
  { q: "soccer" },
  { minProb: 0.3 },
  { maxProb: 0.8 },
  { marketIds: ["specific-market"] },
  { view: "markets" as const },
  { eventScope: "grouped" as const },
  { category: "sports" },
  { durationMinutes: [60] },
  { maxSpread: 0.03 },
  { minVol: 1 },
  { minLiquidity: 10 },
]) {
  const unchanged = await fixture(ids, 0, overrides);
  assert.deepEqual(
    unchanged.bindings.map((params) => (params[0] as string[]).length),
    [20, 20, 20, 20, 20],
  );
}
assert.equal((await fixture(ids, 0, {}, false)).bindings.length, 5);
// A peer failure must drain both readers before either lease returns. A
// subsequent request must still be able to use the spare reader.
{
  let releases = 0,
    leases = 0,
    imports = 0,
    running = 0,
    peak = 0;
  let fail = true;
  const metricTime = "2026-12-13 12:00:00.123456+00";
  const pool = {
    idleCount: 2,
    waitingCount: 0,
    async connect() {
      leases++;
      return {
        async query(sql: string, params: unknown[] = []) {
          if (sql.includes("pg_export_snapshot"))
            return {
              rows: [
                {
                  snapshot_id: "00000003-00000001-1",
                  metric_as_of: metricTime,
                },
              ],
            };
          if (sql.startsWith("set transaction snapshot")) {
            assert.equal(sql, "set transaction snapshot '00000003-00000001-1'");
            imports++;
          }
          if (!sql.trim().startsWith("with ")) return { rows: [] };
          if (pool.waitingCount === 0) {
            assert.equal(params.at(-1), metricTime);
            assert.doesNotMatch(sql, /metric.updated_at between now\(\)/);
          }
          const batch = params[0] as string[];
          peak = Math.max(peak, ++running);
          try {
            if (batch[0] === ids[0])
              await new Promise<void>((resolve) => setImmediate(resolve));
            else if (fail) throw Error("peer timeout");
            return { rows: batch.map((event_id) => ({ event_id })) };
          } finally {
            running--;
          }
        },
        release() {
          assert.equal(running, 0);
          releases++;
        },
      };
    },
  };
  const read = () =>
    fetchFeedMarketsBatched(pool as unknown as Pool, input, ids, {
      compactResponseMetadata: true,
    });
  await assert.rejects(read(), /peer timeout/);
  assert.equal(peak, 2);
  assert.equal(releases, 2);
  fail = false;
  assert.deepEqual(
    (await read()).map((row) => row.event_id),
    ids,
  );
  assert.equal(imports, 2);
  pool.waitingCount = 1;
  await read();
  assert.equal(imports, 2);
  assert.equal(leases, 5);
  assert.equal(releases, leases);
}
for (const size of [50, 51, 99]) {
  const operation = await fixture(ids.slice(0, size));
  assert.deepEqual(
    operation.bindings.map((params) => (params[0] as string[]).length),
    size === 50 ? [50] : [50, size - 50],
  );
}
console.log(
  "ok - bounded complete hydration, one read-only snapshot/as-of, rollback without partial results, duplicate-ID compatibility",
);
