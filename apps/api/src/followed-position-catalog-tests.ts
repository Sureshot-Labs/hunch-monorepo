import assert from "node:assert/strict";
import { createFollowedPositionCatalog } from "./services/followed-position-catalog.js";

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
