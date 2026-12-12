import assert from "node:assert/strict";
import { createFollowedPositionCatalog } from "./services/followed-position-catalog.js";
import { withFollowedPortfolioDeadline } from "./services/followed-portfolio-deadline.js";

const catalog = createFollowedPositionCatalog();
const projections = new Set(["projected", "replaced"]);
const bindings = new Set(["projected", "binding-only"]);
catalog.projected.add("projected");
catalog.projected.add("replaced");
const read = async (ids: string[]) =>
  ids
    .filter((id) => projections.has(id) || bindings.has(id))
    .map((token_id) => ({ token_id, from_binding: bindings.has(token_id) }));
const calls: string[] = [];
const repair = async (ids: string[]) => {
  calls.push(...ids);
  for (const id of ids)
    if (!["unknown", "replaced"].includes(id)) projections.add(id);
};
const ids = Array.from({ length: 1200 }, (_, i) => String(i));
{
  const pair = createFollowedPositionCatalog();
  pair.projected.add("42");
  let now = 0;
  const collect = (catalogMs = 120000) =>
    withFollowedPortfolioDeadline(
      { portfolioMs: 60000, catalogMs },
      (mark, remaining) =>
        pair.known(
          new Set(["42"]),
          async (_ids, progress, available, seal) => {
            seal();
            for (let i = 0; i < 6; i++) {
              await Promise.resolve();
              now += 11000;
              progress();
              assert.ok(available() > 0);
            }
            return [{ token_id: "42" }];
          },
          async () => {},
          mark,
          remaining,
        ),
      (phase, budget, kind) => Error(phase + ":" + budget + ":" + kind),
      () => now,
    );
  const both = await Promise.all([collect(), collect()]);
  assert.ok(both.every((s) => s.has("42")));
  const short = await Promise.allSettled([collect(55000), collect()]);
  assert.equal(short[0]?.status, "rejected");
  assert.equal(short[1]?.status, "fulfilled");
  assert.equal(pair.sharedChecks, 2);
  let opened!: () => void, release!: () => void;
  const started = new Promise<void>((r) => (opened = r));
  const locked = new Promise<void>((r) => (release = r));
  const old = pair.known(
    new Set(["42"]),
    async (_ids, _progress, _remaining, seal) => {
      seal();
      opened();
      await locked;
      return [{ token_id: "42" }];
    },
    async () => {},
  );
  await started;
  const fresh = pair.known(
    new Set(["42"]),
    async () => [],
    async () => {},
  );
  await new Promise<void>((r) => setImmediate(r));
  release();
  assert.equal((await old).size, 1);
  assert.equal(
    (await fresh).size,
    0,
    "a later subscriber cannot inherit an open snapshot",
  );
}
{
  const paired = createFollowedPositionCatalog();
  let checked = 0;
  const collect = (set: string[], fail = false) =>
    paired.known(
      new Set(set),
      async (items) => {
        checked++;
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (fail) throw Error("cancelled");
        return items.map((token_id) => ({ token_id }));
      },
      async () => {},
    );
  const [left, right, other] = await Promise.all([
    collect(ids),
    collect([...ids].reverse()),
    collect(ids.slice(1)),
  ]);
  assert.equal(checked, 2);
  assert.equal(paired.sharedChecks, 1);
  assert.deepEqual(left, right);
  assert.notEqual(left, right);
  assert.equal(other.size, 1199);
  const failed = await Promise.allSettled([
    collect(ids, true),
    collect(ids, true),
  ]);
  assert.ok(failed.every((r) => r.status === "rejected"));
  assert.equal((await collect(ids)).size, 1200);
  assert.equal(
    checked,
    4,
    "late reads, failures and retries cannot reuse stale membership",
  );
}
{
  const parallel = createFollowedPositionCatalog();
  let running = 0,
    peak = 0;
  await assert.rejects(
    parallel.known(new Set(ids), read, async (page) => {
      ++running;
      peak = Math.max(peak, running);
      try {
        if (page[0] === "512") throw Error("failed middle page");
        await new Promise<void>((resolve) => setImmediate(resolve));
      } finally {
        running--;
      }
    }),
    /failed middle page/,
  );
  assert.equal(peak, 2);
  assert.equal(running, 0);
  const retried: string[] = [];
  await parallel.known(new Set(ids), read, async (page) => {
    retried.push(...page);
  });
  assert.deepEqual(retried, ids.slice(512, 1024));
}
const [a, b] = await Promise.all([
  catalog.known(
    new Set(["projected", "binding-only", ...ids, "unknown"]),
    read,
    repair,
  ),
  catalog.known(
    new Set(["projected", ...ids.slice(100), "neighbor", "unknown"]),
    read,
    repair,
  ),
]);
assert.equal(calls.length, new Set(calls).size);
assert(!calls.includes("projected"));
assert.deepEqual(a, new Set(["projected", "binding-only", ...ids]));
assert.deepEqual(b, new Set(["projected", ...ids.slice(100), "neighbor"]));
await assert.rejects(
  catalog.known(new Set(["retry"]), read, async () => {
    throw Error("offline");
  }),
  /offline/,
);
assert.deepEqual(
  await catalog.known(new Set(["retry"]), read, repair),
  new Set(["retry"]),
);
assert(
  (await catalog.known(new Set(["replaced"]), read, repair)).has("replaced"),
);
projections.delete("replaced");
projections.add("unknown");
assert.deepEqual(
  await catalog.known(new Set(["replaced", "unknown"]), read, repair),
  new Set(["unknown"]),
  "generation replaced between subscribers",
);
console.log(
  "ok - pass-scoped repair, fresh membership, overlapping subscribers, retry",
);
{
  const changing = createFollowedPositionCatalog();
  for (const id of ["A", "B"]) changing.projected.add(id);
  let live = "A";
  const got = await changing.known(
    new Set(["A", "B"]),
    async () => [{ token_id: live }],
    async (ids) => {
      assert.deepEqual(ids, ["B"]);
      live = "B";
    },
  );
  assert.deepEqual(got, new Set(["B"]), "do not carry A across repair of B");
}
