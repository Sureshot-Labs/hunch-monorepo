// @requires-redis
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createClient } from "redis";
import { WRITE_MOON_DEPTH } from "@hunch/shared";
import {
  ACQUIRE,
  ADMIT,
  SETTLE,
  PUT,
  PICK_LOG,
  POOL_PUT,
  SNAP_PUT,
} from "./services/moonshots-store.js";
// The only writable test target is explicitly selected loopback and unique expiring keys.
const port = Number(process.env.MOONSHOTS_TEST_REDIS_PORT);
if (!(port >= 1 && port <= 65535))
  throw Error("Set local MOONSHOTS_TEST_REDIS_PORT");
const r = createClient({
  url: "redis://127.0.0.1:" + port,
  socket: { connectTimeout: 1000, reconnectStrategy: false },
});
await r.connect();
const prefix = "test:moonshots:" + randomUUID() + ":",
  k = (a: string) => prefix + a,
  run = (s: string, keys: string[], args: string[]) =>
    r.eval(s, {
      keys: (s === ADMIT ? [...keys, "pool-id", "ideas-tick"] : keys).map(k),
      arguments: s === ADMIT ? [...args, "pass-1", "sweep-1"] : args,
    });
try {
  await r.set(k("pool-id"), "pass-1", { EX: 60 });
  await r.set(k("ideas-tick"), "sweep-1", { EX: 60 });
  const write = (at: number) =>
    run(
      WRITE_MOON_DEPTH,
      ["proof", "want"],
      [String(at), JSON.stringify({ at }), "60"],
    );
  await r.set(k("want"), "103", { EX: 60 });
  assert.equal(await write(101), 1);
  assert.equal(await r.get(k("want")), "103");
  assert.equal(await write(100), 0);
  assert.equal(JSON.parse((await r.get(k("proof"))) ?? "null").at, 101);
  assert.equal(await write(105), 1);
  assert.equal(await r.get(k("want")), null);
  assert.ok((await r.ttl(k("proof"))) > 0);

  assert.equal(
    await run(ACQUIRE, ["lock", "slot"], ["a", "30000", "30000"]),
    1,
  );
  assert.equal(
    await run(ACQUIRE, ["lock", "slot"], ["b", "30000", "30000"]),
    0,
  );
  const admitted = await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      run(ADMIT, ["lock", "day", "d" + i], ["a", "ticket", "40000", "480000"]),
    ),
  );
  assert.equal(admitted.filter((x) => x === 1).length, 12);
  assert.equal(await r.hGet(k("day"), "micros"), "480000");
  assert.equal(
    await run(
      SETTLE,
      ["lock", "day", "d0"],
      ["a", "ticket", "-39000", '{"action":"skip"}', "60"],
    ),
    1,
  );
  assert.equal(
    await run(
      SETTLE,
      ["lock", "day", "d0"],
      ["a", "ticket", "-39000", "bad", "60"],
    ),
    0,
  );
  assert.equal(await r.hGet(k("day"), "micros"), "441000");
  assert.equal(
    await r.eval(ADMIT, {
      keys: ["lock", "day", "new", "pool-id", "ideas-tick"].map(k),
      arguments: ["a", "ticket", "40000", "1000000", "obsolete", "sweep-1"],
    }),
    0,
  );
  assert.equal(
    await run(
      ADMIT,
      ["lock", "newday", "d0"],
      ["a", "ticket2", "40000", "1000000"],
    ),
    0,
  );
  await r.hSet(k("otherday"), "micros", "960001");
  await r.expire(k("otherday"), 60);
  assert.equal(
    await run(
      ADMIT,
      ["lock", "otherday", "d80"],
      ["a", "t", "40000", "1000000"],
    ),
    0,
  );
  for (const [limit, ok] of [
    ["0", 0],
    ["100000", 0],
    ["1100000", 1],
  ] as const) {
    assert.equal(
      await run(
        ADMIT,
        ["lock", "otherday", "raised"],
        ["a", "t", "40000", limit],
      ),
      ok,
    );
  }
  assert.equal(await run(PUT, ["lock", "snap"], ["wrong", "old", "1000"]), 0);
  assert.equal(
    await run(
      POOL_PUT,
      ["lock", "pool", "generation"],
      ["a", "pool", "5000", "gen2"],
    ),
    1,
  );
  assert.equal(
    await run(
      SNAP_PUT,
      ["lock", "snap", "generation"],
      ["a", "old", "5000", "gen1"],
    ),
    0,
  );
  assert.equal(
    await run(
      SNAP_PUT,
      ["lock", "snap", "generation"],
      ["a", "new", "5000", "gen2"],
    ),
    1,
  );
  assert.equal(await run(PICK_LOG, ["lock", "log", "seen"], ["a", "one"]), 1);
  assert.equal(await run(PICK_LOG, ["lock", "log", "seen"], ["a", "two"]), 1);
  assert.deepEqual(await r.lRange(k("log"), 0, -1), ["one"]);
  console.log(
    "Moonshots: distributed admission, budget, settlement, fencing and pick dedup OK.",
  );
} finally {
  await r.del(
    [
      "lock",
      "slot",
      "day",
      "otherday",
      "log",
      "seen",
      ...Array.from({ length: 20 }, (_, i) => "d" + i),
    ].map(k),
  );
  await r.quit();
}
