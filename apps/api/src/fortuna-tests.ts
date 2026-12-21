import assert from "node:assert/strict";
import { test } from "node:test";
import { createFortunaClient, FortunaError } from "./services/fortuna.js";

import { choose, matchBody } from "./services/editorial-match.js";
import type { Contract } from "./services/editorial-search.js";

test("Jev: bind direction to exact contracts and fail closed on invalid choices", () => {
  const input = {
    text: "BTC wouldn't reach $95K but would dip to $35K",
    at: "2026-12-18T19:20:00Z",
    candidates: ["95", "35", "90", "100"].map(
      (slug) => ({ slug, title: slug, event_title: "Bitcoin" }) as Contract,
    ),
  };
  const body = matchBody(input, "typesafe/jev-1.16");
  assert.ok(body.questions.c0?.criteria.exact_no);
  const responses = Object.fromEntries(
    ["exact_no", "exact_yes", "exact", "related"].map((choice, i) => [
      "c" + i,
      { type: "choice", choice },
    ]),
  );
  assert.deepEqual(
    choose(
      { ...input, text: input.text + "x".repeat(2300) + " I flipped to YES" },
      1,
      responses,
    ),
    [{ slug: "95", strength: "exact", side: null }],
  );
  assert.deepEqual(choose(input, 4, responses), [
    { slug: "95", strength: "exact", side: "NO" },
    { slug: "35", strength: "exact", side: "YES" },
    { slug: "90", strength: "exact", side: null },
  ]);
  assert.equal(
    choose(input, 4, { ...responses, c2: { type: "choice", choice: "maybe" } }),
    null,
  );
  assert.deepEqual(choose(input, 1, { c0: responses.c3 }), [
    { slug: "95", strength: "related", side: null },
  ]);
});

const key = "test-only-fortuna-credential";
const query = { accounts: ["author"], since: 1700000000, until: 1800000000 };
const thesis = {
  id: 20,
  account_slug: "author",
  handle: "Author",
  posted_at: "2026-12-10T12:00:00Z",
  source_url: "https://x.com/Author/status/1234567890123456789",
  source_content: "What would change your mind?",
  prediction: "Inferred prediction",
  reasoning: null,
  match: {
    link_id: 4,
    direction: "short",
    market: {
      id: 100,
      venue: "polymarket",
      slug: "example",
      title: "Example?",
      closed: false,
    },
  },
};
const page = { has_more: false, next_cursor: null };
const clientFor = (data: unknown) =>
  createFortunaClient(key, async () => Response.json(data));

test("Fortuna: missing key is optional and never contacts the provider", async () => {
  let calls = 0;
  const client = createFortunaClient("  ", async () => {
    calls++;
    return Response.json({});
  });
  await assert.rejects(client.checkAuth(), { code: "disabled" });
  await assert.rejects(client.findAccount("example"), { code: "disabled" });
  await assert.rejects(client.feedPage(query), { code: "disabled" });
  assert.equal(calls, 0);
});

test("Fortuna: authenticated GET only, no redirect, no key in URL or client JSON", async () => {
  const client = createFortunaClient(" " + key + "\n", async (input, init) => {
    assert.equal(String(input), "https://social-api.fortuna.cc/v2/me");
    assert.equal(init?.method ?? "GET", "GET");
    assert.equal(
      new Headers(init?.headers).get("authorization"),
      "Bearer " + key,
    );
    assert.equal(init?.redirect, "error");
    assert.ok(init?.signal);
    return Response.json({ authenticated: true });
  });
  assert.equal(await client.checkAuth(), true);
  assert.ok(!JSON.stringify(client).includes(key));
  await assert.rejects(clientFor({ authenticated: false }).checkAuth(), {
    code: "auth",
  });
});

test("Fortuna: an exact X handle is not a similar slug or display name", async () => {
  const similar = { slug: "author", x_handle: "Other", display_name: "Author" };
  const exact = { slug: "author-v2", x_handle: "Author", display_name: "A" };
  const client = createFortunaClient(key, async (input) => {
    const url = new URL(String(input));
    assert.equal(url.pathname, "/v2/search");
    assert.equal(url.searchParams.get("q"), "@author");
    assert.equal(url.searchParams.get("types"), "accounts");
    assert.equal(url.searchParams.get("mode"), "lexical");
    return Response.json({ results: { accounts: { data: [similar, exact] } } });
  });
  assert.deepEqual(await client.findAccount(" @AuThor "), exact);
  assert.equal(
    await clientFor({ results: { accounts: { data: [similar] } } }).findAccount(
      "Author",
    ),
    null,
  );
});

test("Fortuna: preserve the post separately from the inference and page exactly once", async () => {
  const cursor = "a+b=/&x";
  let calls = 0;
  const client = createFortunaClient(key, async (input) => {
    const url = new URL(String(input));
    const params = url.searchParams;
    assert.equal(url.pathname, "/v2/feed");
    assert.equal(params.get("accounts"), "author,second");
    assert.equal(params.get("since"), String(query.since));
    assert.equal(params.get("until"), String(query.until));
    assert.equal(params.get("venues"), "polymarket");
    assert.equal(params.get("page_size"), "1");
    assert.equal(params.get("cursor"), calls++ === 0 ? null : cursor);
    if (calls === 1)
      return Response.json({
        data: [{ thesis }],
        page: { has_more: true, next_cursor: cursor },
      });
    return Response.json({ data: [], page });
  });
  const options = {
    ...query,
    accounts: ["Author", "author", "second"],
    pageSize: 1,
  };
  const first = await client.feedPage(options);
  assert.deepEqual(first, { items: [thesis], nextCursor: cursor });
  assert.equal(calls, 1);
  assert.deepEqual(await client.feedPage({ ...options, cursor }), {
    items: [],
    nextCursor: null,
  });
  assert.equal(calls, 2);
});

test("Fortuna: a broken source link does not discard the rest of the page", async () => {
  const { items } = await clientFor({
    data: [
      { thesis: { ...thesis, source_url: "bad" } },
      { thesis: { ...thesis, source_url: "javascript:void(0)" } },
      { thesis: { ...thesis, source_url: null, match: null } },
      { thesis },
    ],
    page,
  }).feedPage(query);
  assert.deepEqual(
    items.map((item) => item.source_url),
    [null, null, null, thesis.source_url],
  );
  assert.equal(items[2].match, null);
});

test("Fortuna: bad selectors cannot expand into the global feed", async () => {
  let calls = 0;
  const client = createFortunaClient(key, async () => {
    calls++;
    return Response.json({});
  });
  for (const patch of [
    { accounts: [] },
    { accounts: [" "] },
    { accounts: ["ok,bad"] },
    { until: query.since },
    { pageSize: 501 },
    { pageSize: 0 },
    { cursor: "" },
  ]) {
    await assert.rejects(client.feedPage({ ...query, ...patch }), {
      code: "input",
    });
  }
  await assert.rejects(client.findAccount("@x&accounts=X"), { code: "input" });
  assert.equal(calls, 0);
});

test("Fortuna: malformed pages and unrequested authors cannot masquerade as success", async () => {
  for (const data of [
    { error: "fail" },
    { data: [{}], page },
    { data: [], page: { has_more: true, next_cursor: null } },
    { data: [{ thesis }], page: { has_more: true, next_cursor: "same" } },
    { data: [{ thesis: { ...thesis, account_slug: "stranger" } }], page },
  ])
    await assert.rejects(
      clientFor(data).feedPage({ ...query, cursor: "same" }),
      { code: "response" },
    );
});

test("Fortuna: no retries or sensitive errors, preserve Retry-After", async () => {
  for (const [status, code] of [
    [401, "auth"],
    [403, "auth"],
    [429, "rate_limit"],
    [503, "http"],
  ] as const) {
    let calls = 0;
    const client = createFortunaClient(key, async () => {
      calls++;
      return new Response(key, { status, headers: { "Retry-After": "120" } });
    });
    await assert.rejects(
      client.checkAuth(),
      (e: unknown) =>
        e instanceof FortunaError &&
        e.code === code &&
        e.status === status &&
        e.retryAfterMs === 120000 &&
        !String(e.stack).includes(key) &&
        !JSON.stringify(e).includes(key),
    );
    assert.equal(calls, 1);
  }
  for (const [reason, code] of [
    [new TypeError(key), "network"],
    [new DOMException(key, "TimeoutError"), "timeout"],
  ] as const) {
    const client = createFortunaClient(key, async () => {
      throw reason;
    });
    await assert.rejects(
      client.checkAuth(),
      (e: unknown) =>
        e instanceof FortunaError &&
        e.code === code &&
        !String(e.stack).includes(key) &&
        !e.cause,
    );
  }
  await assert.rejects(
    createFortunaClient(key, async () => new Response(key)).checkAuth(),
    { code: "response" },
  );
});
