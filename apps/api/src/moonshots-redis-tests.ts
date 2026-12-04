// @requires-redis
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createClient } from "redis";
import { WRITE_MOON_DEPTH } from "@hunch/shared";
import {
  MAP_EVIDENCE_REVISION_PUT,
  mapEvidenceUrlKey,
} from "./lib/map-search-evidence-url.js";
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
  assert.equal(
    mapEvidenceUrlKey("https://EXAMPLE.com/news/?utm_source=abc"),
    mapEvidenceUrlKey("https://example.com/news"),
  );
  const revision = (
    id: string,
    generation: number,
    rank: number,
    value: string,
  ) =>
    run(
      MAP_EVIDENCE_REVISION_PUT,
      ["news-" + id, "news-url"],
      [value, "60", JSON.stringify({ id, run: generation, rank }), "120"],
    );
  assert.equal(await revision("old", 2, 0, "confirmed"), 1);
  assert.equal(await revision("correction", 2, 1, "developing"), 1);
  assert.equal(await revision("old", 2, 0, "confirmed"), 0);
  assert.equal(await revision("correction", 1, 100, "confirmed"), 0);
  assert.equal(
    JSON.parse((await r.get(k("news-url"))) ?? "null").id,
    "correction",
  );
  assert.equal(await r.get(k("news-correction")), "developing");
  assert.ok((await r.ttl(k("news-url"))) > 60);
  await r.pExpire(k("news-url"), 5000);
  assert.equal(await revision("very-old", 1, 200, "confirmed"), 0);
  const remaining = await r.pTTL(k("news-very-old"));
  assert.ok(remaining > 0 && remaining <= 5000);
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
      run(ADMIT, ["lock", "day", "d" + i], ["a", "ticket", "40000"]),
    ),
  );
  assert.equal(admitted.filter((x) => x === 1).length, 20);
  assert.equal(await r.hGet(k("day"), "micros"), "800000");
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
  assert.equal(await r.hGet(k("day"), "micros"), "761000");
  assert.equal(
    await r.eval(ADMIT, {
      keys: ["lock", "day", "new", "pool-id", "ideas-tick"].map(k),
      arguments: ["a", "ticket", "40000", "obsolete", "sweep-1"],
    }),
    0,
  );
  assert.equal(
    await run(ADMIT, ["lock", "newday", "d0"], ["a", "ticket2", "40000"]),
    0,
  );
  // A stale Redis counter after losing settlement does not override PG.
  await r.hSet(k("otherday"), "micros", "1000000");
  await r.expire(k("otherday"), 60);
  assert.equal(
    await run(ADMIT, ["lock", "otherday", "d80"], ["a", "t", "40000"]),
    1,
  );
  assert.equal(await r.hGet(k("otherday"), "micros"), "1040000");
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
    "Moonshots: Redis claim, settlement telemetry, fencing and pick dedup OK.",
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
