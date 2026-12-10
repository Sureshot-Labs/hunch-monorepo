// @requires-redis
import { RENEW_MAP_SIGNAL_LEASE } from "./lib/map-signal-lease.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createClient } from "redis";
import {
  ACK_MOON_TOP,
  bookCheck,
  parseMoonEvidence,
  WRITE_MOON_DEPTH,
} from "@hunch/shared";
import {
  MAP_EVIDENCE_REVISION_PUT,
  mapEvidenceUrlKey,
} from "./lib/map-search-evidence-url.js";
import {
  moonEvidenceDocKey,
  moonEvidenceRevisionKeys,
  moonEvidenceUrlKey,
  moonFocusedEvidenceId,
  selectMoonEvidenceRevision,
} from "./lib/moonshot-evidence-keys.js";
import {
  ACQUIRE,
  RELEASE,
  ADMIT,
  SETTLE,
  PUT,
  FACTUAL_LINK_PUT,
  PICK_LOG,
  POOL_PUT,
  SNAP_PUT,
  READ_MOON_NEWS_PAGE,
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
  const leaseKeys: [string, string, string] = [
    k("ms-lock"),
    k("ms-state"),
    k("ms-run"),
  ];
  await r.set(leaseKeys[0], "owner", { EX: 30 });
  for (const key of leaseKeys.slice(1)) {
    await r.hSet(key, { runnerRunId: "owner", state: "running" });
    await r.expire(key, 30);
  }
  const heartbeat = (owner: string) =>
    r.eval(RENEW_MAP_SIGNAL_LEASE, {
      keys: leaseKeys,
      arguments: [owner, "120"],
    });
  assert.equal(await heartbeat("other"), 0);
  assert.ok((await r.ttl(leaseKeys[0])) <= 30);
  await r.hSet(leaseKeys[1], "state", "completed");
  assert.equal(await heartbeat("owner"), 1);
  assert.ok((await r.ttl(leaseKeys[1])) <= 30);
  assert.ok((await r.ttl(leaseKeys[2])) > 90);
  await r.hSet(leaseKeys[2], "runnerRunId", "newer");
  await r.expire(leaseKeys[2], 25);
  await heartbeat("owner");
  assert.ok((await r.ttl(leaseKeys[2])) <= 25);
  await r.del(leaseKeys);
  await r.zAdd(k("news-order"), [
    { value: "future", score: 101 },
    { value: "hot-b", score: 100 },
    { value: "hot-a", score: 100 },
    { value: "archive-b", score: 80 },
    { value: "archive-a", score: 80 },
    { value: "tail", score: 40 },
  ]);
  await r.expire(k("news-order"), 60);
  const newsPage = (after = "") =>
    r.sendCommand([
      "EVAL_RO",
      READ_MOON_NEWS_PAGE,
      "1",
      k("news-order"),
      "100",
      "2",
      "2",
      after,
    ]);
  assert.deepEqual(await newsPage(), [
    ["hot-b", "hot-a"],
    ["archive-b", "archive-a"],
  ]);
  assert.deepEqual(await newsPage("archive-a"), [["hot-b", "hot-a"], ["tail"]]);
  assert.deepEqual(await newsPage("expired-anchor"), await newsPage());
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
  const url = "https://example.com/focused-news";
  const normal = "normal-id";
  const focused = moonFocusedEvidenceId(normal);
  const storeSource = (id: string, generation: number, value: string) =>
    run(
      MAP_EVIDENCE_REVISION_PUT,
      [moonEvidenceDocKey(id), moonEvidenceUrlKey(id, url)],
      [value, "60", JSON.stringify({ id, run: generation, rank: 0 }), "120"],
    );
  assert.equal(await storeSource(normal, 2, "normal"), 1);
  assert.equal(await storeSource(focused, 3, "focus"), 1);
  assert.equal(await r.get(k(moonEvidenceDocKey(normal))), "normal");
  assert.equal(await r.get(k(moonEvidenceDocKey(focused))), "focus");
  const revisionsForFocus = () =>
    r.mGet(moonEvidenceRevisionKeys(focused, url).map(k));
  assert.equal(
    JSON.parse(selectMoonEvidenceRevision(await revisionsForFocus()) ?? "null")
      .id,
    focused,
  );
  assert.equal(await storeSource(normal, 4, "ordinary correction"), 1);
  assert.equal(
    JSON.parse(selectMoonEvidenceRevision(await revisionsForFocus()) ?? "null")
      .id,
    normal,
  );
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
  const thinBook = {
    asset_id: "123",
    bids: [{ price: "0.024", size: "2500" }],
    asks: [{ price: "0.025", size: "2500" }],
  };
  const putEnvelope = (at: number, result: ReturnType<typeof bookCheck>) =>
    run(
      WRITE_MOON_DEPTH,
      ["proof", "want"],
      [
        String(at),
        JSON.stringify({ token: "123", at, bid: 0.024, ask: 0.025, result }),
        "60",
      ],
    );
  assert.equal(await putEnvelope(105, { rejected: "entry_depth" }), 1);
  assert.deepEqual(
    parseMoonEvidence(await r.get(k("proof")), "123", 106, 60)?.result,
    { rejected: "entry_depth" },
  );
  assert.equal(
    await putEnvelope(106, {
      rejected: "entry_depth",
      depth: { entryDepthUsd: "62.50", exitDepthUsd: "60" },
    }),
    1,
  );
  assert.equal(
    parseMoonEvidence(await r.get(k("proof")), "123", 106, 60),
    null,
  );
  assert.equal(await putEnvelope(107, bookCheck(thinBook, "123", 107)), 1);
  assert.equal(await putEnvelope(106, { rejected: "entry_depth" }), 0);
  assert.deepEqual(
    parseMoonEvidence(await r.get(k("proof")), "123", 107, 60)?.result,
    bookCheck(thinBook, "123", 107),
  );
  await r.set(k("top-want"), "202", { EX: 60 });
  await r.set(k("want"), "201", { EX: 60 });
  assert.equal(await run(ACK_MOON_TOP, ["top-want"], ["201"]), 0);
  assert.equal(await r.get(k("top-want")), "202");
  assert.equal(await run(ACK_MOON_TOP, ["top-want"], ["203"]), 1);
  assert.equal(await r.get(k("top-want")), null);
  assert.equal(await r.get(k("want")), "201");

  assert.equal(
    await run(ACQUIRE, ["book-lock", "book-tick"], ["first", "55000", "30000"]),
    1,
  );
  assert.equal(await run(RELEASE, ["book-lock"], ["stale"]), 0);
  assert.equal(await run(RELEASE, ["book-lock"], ["first"]), 1);
  assert.equal(
    await run(
      ACQUIRE,
      ["book-lock", "book-tick"],
      ["second", "55000", "30000"],
    ),
    0,
  );
  assert.ok((await r.pTTL(k("book-tick"))) > 0);
  await r.del(k("book-tick")); // Model the interval elapsing, without sleeping in the test.
  assert.equal(
    await run(
      ACQUIRE,
      ["book-lock", "book-tick"],
      ["second", "55000", "30000"],
    ),
    1,
  );
  assert.equal(await run(RELEASE, ["book-lock"], ["first"]), 0);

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
  const hint = (linkKey: string, value: string, owner = "a") =>
    run(
      FACTUAL_LINK_PUT,
      ["lock", linkKey, "facts"],
      [owner, "vote", "60000", value],
    );
  assert.equal(await hint("fact-old", "old"), 1);
  const seenHints = await r.lRange(k("facts"), 0, -1);
  assert.equal(await hint("fact-new", "late"), 1);
  assert.equal(await hint("fact-invalid", "invalid", "wrong"), 0);
  const checkpoint = (owner: string) =>
    run(
      POOL_PUT,
      ["lock", "pool", "generation", "facts"],
      [owner, "pool", "5000", "gen2", ...seenHints],
    );
  assert.equal(await checkpoint("wrong"), 0);
  assert.deepEqual(await r.lRange(k("facts"), 0, -1), ["old", "late"]);
  assert.equal(await checkpoint("a"), 1);
  assert.deepEqual(await r.lRange(k("facts"), 0, -1), ["late"]);
  assert.equal(await r.get(k("fact-new")), "vote");
  assert.equal(await r.get(k("fact-invalid")), null);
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
      "book-lock",
      "book-tick",
      "day",
      "otherday",
      "log",
      "facts",
      "fact-old",
      "fact-new",
      "seen",
      ...Array.from({ length: 20 }, (_, i) => "d" + i),
    ].map(k),
  );
  await r.quit();
}
