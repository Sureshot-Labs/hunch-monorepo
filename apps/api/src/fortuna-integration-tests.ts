// @api-integration
import {
  automate,
  configureAutomation,
} from "./services/fortuna-automation.js";
import { fingerprint } from "./services/fortuna-research.js";
import assert from "node:assert/strict";
import { mentions, inspectTraders } from "./services/fortuna-research.js";
import { createIntegrationTestPool } from "./test-database-target.js";
import {
  addSources,
  beginCheck,
  currentSlot,
  normalizePost,
  saveLead,
  asTweet,
} from "./services/fortuna-collector.js";
import { classify, packLeads, suggestCopy } from "./services/fortuna-ai.js";
import { inbox } from "./services/fortuna-inbox.js";
import { DEFAULT_JEV_MODEL } from "./lib/jev-model-identity.js";
import { randomUUID } from "node:crypto";
const namespace = "fortuna_test_" + randomUUID().replaceAll("-", "");
const db = await createIntegrationTestPool({
  max: 4,
  options: "-c search_path=" + namespace + ",public",
});
const now = new Date("2026-12-14T09:00:00Z");
const handle = "p2fixture";
const id = "2130032910631878794";
const url = "https://x.com/" + handle + "/status/" + id;
const post = {
  platform: "twitter",
  external_id: id,
  url,
  content: "Original position argument.",
  handle,
  account_slug: handle,
  posted_at: "2026-12-14T07:00:00Z",
  theses: [],
};
const thesis = {
  id: 1,
  account_slug: handle,
  handle,
  posted_at: post.posted_at,
  source_url: url,
  source_content: post.content,
  prediction: "inferred",
  reasoning: null,
  repost: { kind: "quote" },
  match: {
    link_id: 5,
    direction: "long",
    market: {
      venue: "polymarket" as const,
      id: 5,
      slug: "example",
      title: "Example?",
      closed: false,
    },
  },
};
let paid = 0,
  mode = "normal",
  resumed = false;
const page = { has_more: false, next_cursor: null };
const replayRanges: (string | null)[][] = [];
const request: typeof fetch = async (target, init) => {
  const u = new URL(String(target));
  if (u.hostname === "openrouter.ai") {
    paid++;
    if (u.pathname.endsWith("/completions"))
      assert.deepEqual(JSON.parse(String(init?.body)).provider, {
        require_parameters: true,
        max_price: { prompt: 2, completion: 10 },
        allow_fallbacks: false,
      });
    if (mode === "fail") return new Response("", { status: 500 });
    return Response.json({
      usage: { cost: 0.00015 },
      model: DEFAULT_JEV_MODEL,
      answers: {
        p0: {
          type: "choice",
          choice: mode === "invalid" ? "untrusted" : "intel",
        },
      },
      choices: [{ message: { content: "Draft only" }, finish_reason: "stop" }],
    });
  }
  if (mode === "429")
    return new Response("", { status: 429, headers: { "retry-after": "60" } });
  if (u.pathname.endsWith("/feed"))
    return Response.json({ data: [{ thesis }], page });
  if (u.searchParams.get("types") === "accounts")
    return Response.json({
      results: {
        accounts: {
          data: [{ slug: handle, x_handle: handle, display_name: "Test" }],
        },
      },
    });
  const query = u.searchParams.get("q");
  if (mode === "replay" && query === "wallet") {
    replayRanges.push([
      u.searchParams.get("since"),
      u.searchParams.get("until"),
    ]);
  }
  if (query === "wallet" && u.searchParams.get("cursor") === "resume") {
    if (mode === "partial") return new Response("", { status: 500 });
    resumed = true;
    if (mode === "expired") return new Response("", { status: 400 });
  }
  return Response.json({
    results: {
      posts: {
        data: [{ post }],
        page:
          query === "wallet" && mode === "partial"
            ? { has_more: true, next_cursor: "resume" }
            : page,
      },
    },
  });
};
const config = { apiKey: "mock", aiKey: "mock", request };

try {
  await db.query("create schema " + namespace);
  for (const name of [
    "curated_feed_posts",
    "curated_feed_profiles",
    "content_audit_events",
    "admin_accounts",
    "unified_events",
    "unified_markets",
    "fortuna_history",
    "fortuna_run",
    "fortuna_sources",
    "fortuna_inbox",
    "fortuna_channels",
    "fortuna_cost",
    "runtime_policies",
  ]) {
    await db.query(
      "create table " +
        namespace +
        "." +
        name +
        " (like public." +
        name +
        " including all)",
    );
  }
  await db.query("insert into fortuna_run(singleton) values(true)");
  const addr = "0x" + "a".repeat(40);
  assert.deepEqual(
    mentions(
      "A trader bought 15,000 YES shares on Bitcoin. @a_user Wallet: alphaЖ " +
        addr +
        "f",
    ),
    [],
  );
  assert.deepEqual(mentions("Wallet: alice.\n> New.Jeans: $55k " + addr), [
    addr,
    "alice",
    "new.jeans",
  ]);
  assert.deepEqual(
    await inspectTraders(
      db,
      [
        { address: addr, id: "a", username: "abc" },
        { address: "0x" + "b".repeat(40), id: "b", username: "abc" },
      ],
      ["abc"],
      now.toISOString(),
      [{ slug: "s", id: "id" }],
    ),
    [],
  );
  assert.equal(asTweet("https://x.com.evil.cc/foo/status/12"), null);
  assert.equal(normalizePost({ ...post, external_id: "222" }), null);
  assert.equal(normalizePost({ ...post, handle: "another" }), null);
  assert.equal(normalizePost({ ...thesis, repost: { kind: "retweet" } }), null);
  assert.equal(normalizePost(thesis)?.quote, true);
  assert.equal(currentSlot(now).toISOString(), "2026-12-14T08:00:00.000Z");
  assert.equal(
    currentSlot(new Date("2026-12-14T01:00Z")).toISOString(),
    "2026-12-13T20:00:00.000Z",
  );
  const packed = packLeads(
    Array(20).fill({ original_text: "😄".repeat(3000) }),
    DEFAULT_JEV_MODEL,
  );
  assert.ok(
    packed.count >= 1 &&
      packed.count <= 9 &&
      Buffer.byteLength(JSON.stringify(packed.body)) <= 19000,
  );
  assert.equal(
    await addSources(db, ["@P2Fixture", "https://x.com/p2fixture"]),
    1,
  );
  mode = "partial";
  const first = await beginCheck(db, config, { scheduled: true }, now);
  await assert.rejects(beginCheck(db, config), { code: "fortuna_running" });
  assert.ok((await first.done).issues.includes("wallet: fortuna_http"));
  await assert.rejects(beginCheck(db, config, { scheduled: true }, now), {
    code: "fortuna_not_due_or_no_sources",
  });
  assert.equal(paid, 1);
  mode = "expired";
  assert.ok(
    (await (await beginCheck(db, config, {}, now)).done).issues.includes(
      "wallet: fortuna_http",
    ),
  );
  mode = "replay";
  const replay = await (
    await beginCheck(db, config, {}, new Date(+now + 86400000))
  ).done;
  assert.equal(replay.classified, 0);
  assert.deepEqual(replay.issues, []);
  assert.deepEqual(replayRanges, [
    [String(+now / 1000 - 72 * 3600), String(+now / 1000)],
  ]);
  assert.ok(resumed);
  const data = await inbox(db, "all", 0);
  assert.equal(data.ready, 1);
  assert.equal(data.items[0].notes[0].prediction, "inferred");
  assert.equal(data.items[0].id, id);
  assert.equal(data.items[0].category, "intel");
  assert.equal(data.items[0].fromFeed, true);
  assert.equal(data.run.micros, 150);
  assert.equal(paid, 1);
  assert.equal(
    (await (await beginCheck(db, config, { url }, now)).done).imported,
    id,
  );
  const edited = normalizePost({ ...post, content: "Material edit." });
  assert.ok(edited);
  await saveLead(db, edited);
  const beforeImport = paid;
  const miss = await (
    await beginCheck(db, config, { url: url + "1" }, now)
  ).done;
  assert.ok(miss.issues.includes("fortuna_not_found"));
  assert.equal(beforeImport, paid);
  assert.equal(
    await classify(db, "mock", request, { handle: "someoneelse" }),
    0,
  );
  assert.equal(await classify(db, "mock", request, { id: "222" }), 0);
  mode = "invalid";
  await assert.rejects(classify(db, "mock", request), {
    code: "fortuna_ai_response",
  });
  assert.equal((await inbox(db, "pending", 0)).pending, 1);
  mode = "fail";
  await assert.rejects(classify(db, "mock", request), {
    code: "fortuna_provider",
  });
  assert.equal((await inbox(db, "pending", 0)).run.micros, 10300);
  mode = "normal";
  assert.equal(
    (await suggestCopy(db, "mock", id, edited.hash, request)).text,
    "Draft only",
  );
  await db.query(
    "update fortuna_cost set spent_micros=100000 where billing_date=(now() at time zone 'UTC')::date",
  );
  const before = paid;
  await assert.rejects(classify(db, "mock", request), {
    code: "fortuna_budget",
  });
  assert.equal(paid, before);
  mode = "429";
  assert.ok(
    (await (await beginCheck(db, config, {}, now)).done).issues.includes(
      "fortuna_rate_limit",
    ),
  );
  await assert.rejects(beginCheck(db, config, {}, now), {
    code: "fortuna_not_due_or_no_sources",
  });
  const actor = randomUUID();
  await db.query(
    "insert into admin_accounts(id,email,status,\"role\") values($1,'studio@example.test','active','sadmin')",
    [actor],
  );
  const mid = "polymarket:123";
  await db.query(
    "insert into unified_events(id,venue,venue_event_id,title,status) values($1,'polymarket',$1,'Test','ACTIVE')",
    [mid],
  );
  await db.query(
    "insert into unified_markets(id,venue,venue_market_id,event_id,title,status,market_type,slug,close_time) values($1,'polymarket',$1,$1,'Test','ACTIVE','binary','fixture-21',now()+interval '1 day')",
    [mid],
  );
  const rule = {
    mode: "publish",
    category: "both",
    copy: "original",
    dailyLimit: 1,
    maxAgeHours: 24,
  } as const;
  await db.query("update fortuna_sources set enabled=true where handle=$1", [
    handle,
  ]);
  await configureAutomation(db, actor, handle, rule, null);
  await assert.rejects(configureAutomation(db, actor, handle, rule, null), {
    code: "fortuna_changed",
  });
  await db.query(
    "update fortuna_inbox set dismissed=false,is_quote=false,decision='intel',market_slugs='{}',match_report=$2 where tweet_id=$1",
    [
      id,
      {
        positions: [],
        picks: [
          {
            slug: "fixture-21",
            strength: "exact",
            side: "YES",
            signature: fingerprint(mid),
          },
        ],
      },
    ],
  );
  await db.query(
    "update fortuna_sources set configured_at=now()-interval '2 hours'",
  );
  await db.query(
    "update fortuna_inbox set original_text='**YES** [x](https://example.test)',source_at=now()-interval '1 hour' where tweet_id=$1",
    [id],
  );
  assert.deepEqual(await automate(db, [id], "mock", request), {
    drafted: 0,
    published: 1,
    failed: 0,
  });
  assert.equal((await automate(db, [id], "mock", request)).published, 0);
  assert.equal(
    (
      await db.query(
        "select body from curated_feed_posts where status='published'",
      )
    ).rows[0].body,
    "\\*\\*YES\\*\\* \\[x\\](https://example.test)",
  );
  assert.equal(
    (
      await db.query(
        "select outcome_side from curated_feed_posts where status='published'",
      )
    ).rows[0].outcome_side,
    "YES",
  );
  const extra = ["2130032910631878795", "2130032910631878796"];
  for (const nextId of extra) {
    await db.query(
      `insert into fortuna_inbox(tweet_id,author_handle,source_url,source_at,original_text,content_hash,from_feed,is_quote,market_slugs,decision,match_report)
 select $2,author_handle,replace(source_url,tweet_id,$2),source_at,original_text,content_hash,false,false,market_slugs,decision,match_report from fortuna_inbox where tweet_id=$1`,
      [id, nextId],
    );
  }
  await db.query("update fortuna_sources set automation=$1", [
    { ...rule, copy: "summary", mode: "draft" },
  ]);
  const spent = paid;
  assert.equal((await automate(db, extra, "mock", request)).drafted, 0);
  await db.query("update fortuna_sources set automation=$1", [
    { ...rule, copy: "summary", mode: "draft", dailyLimit: 2 },
  ]);
  await db.query("update admin_accounts set status='disabled'");
  assert.equal((await automate(db, extra, "mock", request)).drafted, 0);
  assert.equal(paid, spent);
  await db.query("update admin_accounts set status='active'");
  await db.query("update fortuna_cost set spent_micros=0");
  mode = "normal";
  assert.deepEqual(await automate(db, extra, "mock", request), {
    drafted: 1,
    published: 0,
    failed: 0,
  });
  assert.equal(paid, spent + 1);
  assert.equal(
    (await db.query("select body from curated_feed_posts where status='draft'"))
      .rows[0].body,
    "Draft only",
  );
} finally {
  try {
    await db.query("drop schema " + namespace + " cascade");
  } finally {
    await db.end();
  }
}
