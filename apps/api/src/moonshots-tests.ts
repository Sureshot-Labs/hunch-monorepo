import assert from "node:assert/strict";
import Fastify from "fastify";
import swagger from "@fastify/swagger";
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
} from "fastify-type-provider-zod";
import {
  baseCard,
  bookCheck,
  cleanFacts,
  DAY,
  eligibleCard,
  identity,
  ideaDigest,
  type Decision,
  type Idea,
} from "./services/moonshots-domain.js";
import {
  makeMoonSnapshot,
  readableSnapshot,
} from "./services/moonshots-snapshot.js";
import { evaluateMoonshot, modelInput } from "./services/moonshots-model.js";
import {
  RESERVE_MICROS,
  DEFAULT_MOONSHOTS_POLICY,
  moonBudget,
  moonshotsPolicySchema,
} from "./services/moonshots-policy.js";
import {
  selectIdeas,
  resumeEvents,
  carryMoonIdeas,
  listingEdges,
  trendSources,
  moonCandidate,
  moonQuote,
  mapSearchGaps,
  type Sources,
} from "./services/moonshots-source.js";
import { createMoonshotsRoutes } from "./routes/moonshots.js";
import {
  readDepth,
  classifyMoonSides,
  screenLocal,
  nextRepair,
  runEditorialPass,
} from "./services/moonshots-screen.js";
import {
  editorialPass,
  modelOrder,
  rankMoonFacts,
} from "./services/moonshots-catalyst.js";
import {
  moonDepthKey,
  moonTopRejection,
  parseMoonEvidence,
  type MoonEvidence,
} from "@hunch/shared";
import {
  getIntelPolicySchema,
  resolveIntelPolicy,
} from "./services/runtime-policies.js";
const policyDb = (payload?: Record<string, unknown>) =>
  ({
    query: async (_sql: string, args: unknown[]) => {
      assert.equal(args[0], "moonshots");
      return {
        rows: payload
          ? [
              {
                policy_key: "moonshots",
                payload,
                effective_at: new Date(1),
                created_at: new Date(1),
              },
            ]
          : [],
      };
    },
  }) as import("./db.js").DbQuery;
const defaultPolicy = await resolveIntelPolicy(policyDb(), "moonshots");
assert.deepEqual(defaultPolicy.effective, DEFAULT_MOONSHOTS_POLICY);
assert.equal(defaultPolicy.source, "default");
for (const dayBudgetUsd of [0, 0.07, 0.29, 2.01]) {
  const override = { dayBudgetUsd, model: "openai/gpt-6.1-sol" };
  assert.equal(
    getIntelPolicySchema("moonshots").safeParse(override).success,
    true,
  );
  const saved = await resolveIntelPolicy(policyDb(override), "moonshots");
  assert.deepEqual(saved.effective, {
    ...DEFAULT_MOONSHOTS_POLICY,
    ...override,
  });
  assert.equal(saved.source, "db");
  assert.equal(saved.invalidOverride, false);
}
assert.equal(
  (await resolveIntelPolicy(policyDb({ model: "unsupported" }), "moonshots"))
    .invalidOverride,
  true,
);
const now = Date.parse("2026-12-02T15:00:00Z"),
  iso = (t: number) => new Date(t).toISOString();
const card = baseCard.parse({
  market: {
    marketId: "M",
    eventId: "E",
    title: "In Istanbul?",
    eventTitle: "Where will talks take place?",
    category: "politics",
    venue: "polymarket",
    image: null,
    resolutionCondition:
      "The two heads must attend in person in the stated city.",
  },
  selection: {
    side: "YES",
    outcomeLabel: "Yes",
    instrument: {
      marketId: "M",
      venue: "polymarket",
      tokenId: "123",
      outcome: "YES",
      generation: "g1",
      expiry: iso(now + 95 * DAY),
    },
  },
  timing: {
    marketEndAt: iso(now + 95 * DAY),
    closeAt: null,
    eventEndAt: null,
    basis: "venue_market_expiration_not_guaranteed_settlement",
    settlementAt: null,
  },
});
const facts = [
  {
    url: "https://news.example.com/talks",
    summary: "Preparations have begun.",
    headline: "Two delegations accept invitation to Istanbul",
    publishedAt: iso(now - DAY),
  },
];
const idea: Idea = { card, facts, score: 1, digest: ideaDigest(card, facts) };
{
  const news = (headline: string, slug: string, summary = "") => ({
    ...facts[0],
    headline,
    url: "https://news.example.com/" + slug,
    summary,
  });
  const sourceCard = (title: string, eventTitle: string) => ({
    ...card,
    market: {
      ...card.market,
      title,
      eventTitle,
      marketId: title,
      eventId: eventTitle,
    },
  });
  const exam = news("Trump completes physical exam", "exam");
  const ipo = news("OpenAI plans to list in 2027", "ipo");
  const named = news(
    "Talks set for Thursday",
    "summit",
    "The delegations accepted an invitation to Istanbul.",
  );
  const make = (c: typeof card, fs: typeof facts) => {
    const ranked = rankMoonFacts(c, fs);
    return { ...idea, card: c, ...ranked, digest: ideaDigest(c, ranked.facts) };
  };
  const open = make(sourceCard("750B–1T", "OpenAI IPO Closing Market Cap"), [
    exam,
    ipo,
  ]);
  const istanbul = make(card, [exam, named]);
  const weak = make(
    sourceCard("François Hollande", "Next French Presidential Election"),
    [exam],
  );
  const meeting = sourceCard(
    "In Istanbul?",
    "Where will Trump and Putin meet next?",
  );
  const marathon = news("Istanbul cancels city marathon", "marathon"),
    summit = news("Trump and Putin will meet in Istanbul", "meeting");
  assert.equal(make(meeting, [marathon, summit]).facts[0], summit);
  const poll = news(
    "2028 Democratic primary polls",
    "poll",
    "Harris leads the new primary poll; the first debate is scheduled.",
  );
  assert.ok(
    make(sourceCard("Kamala Harris", "Democratic Presidential Nominee 2028"), [
      poll,
    ]).score >
      make(sourceCard("Andy Beshear", "Democratic Presidential Nominee 2028"), [
        poll,
      ]).score,
  );
  assert.ok(
    rankMoonFacts(
      sourceCard("Kamala Harris", "Democratic Presidential Nominee 2028"),
      [poll],
      new Set(["harris"]),
    ).score <
      make(
        sourceCard("Kamala Harris", "Democratic Presidential Nominee 2028"),
        [poll],
      ).score,
  );
  assert.equal(open.facts[0], ipo);
  assert.equal(istanbul.facts[0], named);
  assert.ok(open.score > weak.score && istanbul.score > weak.score);
  assert.ok(
    make(
      sourceCard("Donald Trump Jr.", "Republican Presidential Nominee 2028"),
      [exam],
    ).score < istanbul.score,
  );
  const variant = {
    ...weak,
    facts: [
      {
        ...exam,
        headline: "Updated medical report",
        url: exam.url + "?utm_source=wire#story",
      },
    ],
  };
  const reprint = {
    ...weak,
    facts: [
      {
        ...exam,
        headline: "Trump completes physical exam!",
        url: "https://wire.example.com/republication",
      },
    ],
  };
  const fromPass = (rows: Idea[], unavailable?: Idea) => {
    const picked: Idea[] = [];
    const pass = editorialPass(rows);
    for (const i of pass.candidates()) {
      if (i === unavailable) continue;
      picked.push(i);
      pass.admitted(i);
    }
    return picked;
  };
  assert.deepEqual(
    fromPass([weak, variant, reprint, open, istanbul]).map((i) => i.facts[0]),
    [open.facts[0], istanbul.facts[0], exam],
  );
  assert.deepEqual(fromPass([weak, variant], weak), [variant]);
  assert.equal(fromPass([weak, weak, weak]).length, 1);
  assert.equal(fromPass([weak]).length, 1); // next pass can reconsider an unjudged sibling
  const siblings = Array.from({ length: 110 }, (_, i) => ({
    ...open,
    digest: "sib" + i,
    card: {
      ...open.card,
      market: { ...open.card.market, marketId: "sib" + i },
    },
  }));
  const chosen = selectIdeas([...siblings, istanbul, weak], 0, new Set());
  assert.ok(chosen.includes(weak) && chosen.includes(istanbul));
  assert.equal(chosen.length, 48);
  assert.ok(modelOrder([weak, open])[0] === open);
}
const nativeRow = {
  id: "polymarket:123",
  venue: "polymarket",
  side: "YES",
  status: "ACTIVE",
  event_status: "ACTIVE",
  expiration_time: iso(now + 95 * DAY),
  title: "Test",
  description: "Terms",
};
assert.equal(
  moonCandidate({ ...nativeRow, pm_accepting_orders: true }, now)
    ?.acceptanceUnknown,
  false,
);
assert.equal(
  moonCandidate({ ...nativeRow, pm_accepting_orders: false }, now),
  null,
);
for (const flag of [null, undefined])
  assert.equal(
    moonCandidate({ ...nativeRow, pm_accepting_orders: flag }, now)
      ?.acceptanceUnknown,
    true,
  );
for (const [usd, max] of [
  [0, 0],
  [0.03, 0],
  [0.04, 1],
  [0.12, 3],
  [1, 25],
  [2, 50],
]) {
  assert.equal(
    moonBudget({ ...DEFAULT_MOONSHOTS_POLICY, dayBudgetUsd: usd })
      .maxReservations,
    max,
  );
}
for (const bad of [
  { dayBudgetUsd: -1 },
  { dayBudgetUsd: 0.001 },
  { dayBudgetUsd: "1" },
  { maxCallsPerPass: 0 },
]) {
  assert.equal(moonshotsPolicySchema.partial().safeParse(bad).success, false);
}
const goodCall = {
    nodeId: "n",
    statusCode: 200,
    parseStatus: "valid",
    agentStatus: "OK",
  },
  badCall = { nodeId: "n", statusCode: 503, parseStatus: "invalid" };
assert.equal(mapSearchGaps(false, [badCall, goodCall]), 0);
assert.equal(
  mapSearchGaps(false, [
    { ...goodCall, agentStatus: "PARTIAL" },
    { ...goodCall, agentStatus: "NO_EVIDENCE" },
  ]),
  0,
);
assert.equal(
  mapSearchGaps(false, [goodCall, { ...badCall, nodeId: "other" }]),
  1,
);
for (const [dry, calls, expected] of [
  [false, [badCall], 1],
  [true, [goodCall], 1],
  [false, [goodCall], 0],
  [false, [{ ...goodCall, agentStatus: "PARTIAL" }], 1],
] as const) {
  const src = await trendSources(
    {
      get: async (k) =>
        k.endsWith(":latest")
          ? "run"
          : JSON.stringify({
              run: { runId: "run" },
              config: { dryRun: dry },
              callsCompact: calls.map((c) => ({
                nodeId: c.nodeId,
                statusCode: c.statusCode,
                parseStatus: c.parseStatus,
              })),
              calls,
              generatedAt: iso(now),
              evidence: [],
            }),
      mGet: async () => [],
    },
    { query: async () => [] },
    now,
  );
  assert.equal(src.searchGaps, expected);
  const make = () =>
    makeMoonSnapshot(
      [],
      new Map(),
      new Map(),
      [],
      now,
      now,
      0,
      0,
      0,
      0,
      src.searchGaps,
    );
  if (expected) assert.throws(make, /partial_unavailable/);
  else assert.deepEqual(make().items, []);
}
const listingSrc: Sources = {
  run: "r",
  at: now,
  events: new Map(),
  rawFacts: facts,
  missingNodes: 0,
  searchGaps: 0,
};
const listingRows = Array.from({ length: 2049 }, (_, i) => ({
  id: String(i + 1),
  created_cursor: iso(now),
  venue: i === 2048 ? "polymarket" : "kalshi",
  event_id: "polymarket:123",
  title: "Istanbul delegations",
  expiration_time: iso(now + 120 * DAY),
}));
const listingRepo = {
  query: async (_sql: string, params: unknown[]) => {
    const cursor = Number(params[1]);
    return listingRows.slice(cursor, cursor + 513);
  },
};
const part = await listingEdges(listingRepo, listingSrc, null, now);
assert.equal(part.id, "2048");
assert.equal(part.hasMore, true);
assert.equal(listingSrc.events.size, 0);
assert.throws(
  () =>
    makeMoonSnapshot(
      [],
      new Map(),
      new Map(),
      [],
      now,
      now,
      0,
      0,
      0,
      0,
      0,
      part.hasMore,
    ),
  /partial_unavailable/,
);
const rest = await listingEdges(listingRepo, listingSrc, part, now);
assert.equal(rest.hasMore, false);
assert.equal(rest.id, "2049");
assert.ok(listingSrc.events.has("polymarket:123"));
for (const [rawFacts, expected] of [
  [facts, 1],
  [[], 0],
  [[{ ...facts[0], summary: "Corrected facts" }], 0],
] as const) {
  const freshSource = {
    ...listingSrc,
    rawFacts: [...rawFacts],
    events: new Map<string, typeof facts>(),
  };
  await listingEdges(listingRepo, freshSource, rest, now);
  assert.equal(freshSource.events.size, expected);
}
assert.equal(
  modelInput(
    {
      ...idea,
      card: {
        ...card,
        market: { ...card.market, resolutionCondition: "x".repeat(15000) },
      },
    },
    now,
  ),
  null,
);
const candidates = Array.from({ length: 110 }, (_, i) => ({
  ...idea,
  digest: String(i),
  score: i,
  card: { ...card, market: { ...card.market, marketId: String(i) } },
}));
assert.deepEqual(
  selectIdeas(candidates.slice(), 0, new Set()).map((i) => i.digest),
  selectIdeas(
    [
      ...selectIdeas(candidates.slice(0, 51), 0, new Set()),
      ...candidates.slice(51),
    ],
    0,
    new Set(),
  ).map((i) => i.digest),
);
const dec: Decision = {
  action: "publish",
  driver: "attention",
  trend: "Delegations accepted an invitation.",
  next: "Watch the list of attendees.",
  invalidatedBy: "The meeting is cancelled.",
  reason: "Direct link",
  sourceIndexes: [0],
  reviewBy: iso(now + DAY),
};
const bk = {
  asset_id: "123",
  asks: [
    { price: "0.032", size: "10000" },
    { price: "0.03", size: "2000" },
  ],
  bids: [{ price: "0.028", size: "5000" }],
};
const raw = (bid: string, ask: string, sz = "50000") => ({
  asset_id: "123",
  bids: [{ price: bid, size: sz }],
  asks: [{ price: ask, size: sz }],
});
const check = (book: unknown) => bookCheck(book, "123", now);
const res = check(bk);
const evidence = (id: string, value: unknown, at = now) =>
  parseMoonEvidence(
    JSON.stringify({
      token: id,
      at,
      bid: 0.028,
      ask: 0.03,
      result: bookCheck(value, id, at),
    }),
    id,
    now,
    60000,
  );
{
  const observed = now - 20,
    token = "123",
    result = bookCheck({ ...bk, bids: [] }, token, observed);
  const proof = parseMoonEvidence(
    JSON.stringify({ token, at: observed, ask: 0.03, bid: null, result }),
    token,
    now,
    60000,
  );
  assert.ok(proof);
  const rows = [
    {
      ...idea,
      quote: moonQuote({ best_bid: null, best_ask: "0.0300" }, iso(now - 10)),
    },
  ];
  const stats = classifyMoonSides(rows, new Map([[token, proof]]), now).byEvent
    .E;
  assert.equal(stats.counts.screen_one_sided, 1);
  assert.deepEqual(stats.depth, []);
  rows[0].quote = moonQuote(
    { best_bid: "0.028", best_ask: "0.030" },
    iso(now - 5),
  );
  assert.equal(
    classifyMoonSides(rows, new Map([[token, proof]]), now).byEvent.E.counts
      .screen_depth_pending,
    1,
  );
  let cursor: Parameters<typeof nextRepair>[1] = {};
  const visited = new Set<string>();
  for (let i = 0; i < 20; i++) {
    const wave = nextRepair(
      { price: ["p", "q"], depth: ["d", "e"] },
      cursor,
      1,
      ["hot", "hot2"],
    );
    cursor = wave.cursor;
    assert.equal(wave.tokens.length, 1);
    visited.add(wave.tokens[0]);
  }
  assert.equal(visited.size, 6);
}
{
  const rows = Array.from({ length: 49 }, (_, i) => ({
    ...idea,
    digest: String(i),
  }));
  for (const unknown of [false, true]) {
    let depthReads = 0;
    const x = await screenLocal(
      {
        mGet: async (keys) =>
          keys.map((k) => {
            if (k.startsWith("discovery:moon-depth")) {
              depthReads++;
              return null;
            }
            return unknown && k === "d:48"
              ? JSON.stringify({ action: "skip" })
              : JSON.stringify({ ...dec, action: "skip", driver: "none" });
          }),
      },
      rows,
      now,
      "d:",
    );
    const stats = x.byEvent.E.counts;
    assert.equal(stats.screen_editorial_skip, unknown ? 48 : 49);
    assert.equal(stats.screen_sides, 49);
    assert.equal(depthReads, unknown ? 1 : 0);
    const snapshot = () =>
      makeMoonSnapshot(
        [],
        new Map(),
        new Map(),
        [],
        now,
        now,
        49,
        0,
        0,
        0,
        0,
        false,
        new Set(),
        stats,
      );
    if (unknown) assert.throws(snapshot, /partial_unavailable/);
    else assert.deepEqual(snapshot().items, []);
  }
}
const good = evidence("123", bk);
assert.ok(good);
{
  const instrument = card.selection.instrument;
  assert.ok(instrument);
  const other: Idea = {
    ...idea,
    digest: "alternate",
    score: 0,
    card: {
      ...card,
      selection: {
        ...card.selection,
        instrument: { ...instrument, tokenId: "456" },
      },
    },
  };
  let time = now;
  let reads = 0;
  const read = async () => {
    reads++;
    const m = new Map<string, MoonEvidence>([
      ["123", { ...good, result: { rejected: "spread" } }],
    ]);
    if (time > now) m.set("456", { ...good, token: "456", at: time });
    return m;
  };
  const picked: Idea[] = [];
  const opts = {
    read,
    request: async (ids: string[]) => {
      assert.deepEqual(ids, ["456"]);
    },
    pause: async () => {
      time += 1000;
    },
    now: () => time,
    aborted: () => false,
    attempt: async (i: Idea) => {
      picked.push(i);
      return "stop" as const;
    },
  };
  await runEditorialPass([idea, other], opts);
  assert.equal(reads, 2);
  assert.deepEqual(picked, [other]);
  picked.length = 0;
  time = now;
  await runEditorialPass([idea, other], {
    ...opts,
    read: async () =>
      new Map([["456", { ...good, token: "456", at: now - 55000 }]]),
    request: async (ids) => assert.deepEqual(ids, ["123"]),
    pause: async () => assert.fail("must not age out a ready fallback"),
  });
  assert.deepEqual(picked, [other]);
  for (const later of [false, true]) {
    picked.length = 0;
    time = now;
    let denied = false;
    await runEditorialPass([idea, other], {
      ...opts,
      read: async () =>
        new Map<string, MoonEvidence>([
          ["123", good],
          ...(denied && (!later || time > now)
            ? [["456", { ...good, token: "456" }] as const]
            : []),
        ]),
      attempt: async (i) => {
        picked.push(i);
        if (i === idea) {
          denied = true;
          return "skip";
        }
        return "stop";
      },
    });
    assert.deepEqual(picked, [idea, other]);
    assert.equal(time, now + (later ? 1000 : 0));
  }
}
{
  const instrument = card.selection.instrument;
  assert.ok(instrument);
  const rows = Array.from({ length: 390 }, (_, n) => ({
    ...idea,
    digest: String(n),
    score: 400 - n,
    card: {
      ...card,
      market: { ...card.market, marketId: "m" + n, eventId: "e" + (n % 3) },
      selection: {
        ...card.selection,
        instrument: { ...instrument, tokenId: String(n) },
      },
    },
    quote: {
      bid: n < 200 ? "0.47" : "0.028",
      ask: n < 200 ? "0.49" : "0.03",
      asOf: iso(now),
    },
  }));
  const sizes: number[] = [];
  const reader = {
    mGet: async (keys: string[]) => {
      sizes.push(keys.length);
      return keys.map((k) => {
        const token = k.split(":").at(-1) ?? "";
        return Number(token) >= 388
          ? null
          : JSON.stringify({
              ...good,
              at: now - 1,
              token,
              result: {
                liquidity: {
                  ...("liquidity" in good.result ? good.result.liquidity : {}),
                  observedAt: iso(now - 1),
                },
              },
            });
      });
    },
  };
  const proofs = await readDepth(reader, rows, now);
  assert.deepEqual(sizes, [80, 80, 80, 80, 70]);
  const x = classifyMoonSides(rows, proofs, now);
  assert.equal(x.qualified.length, 188);
  assert.deepEqual(
    Object.values(x.byEvent)
      .flatMap((r) => r.depth)
      .sort(),
    ["388", "389"],
  );
  assert.equal(modelOrder(x.qualified).length, x.qualified.length); // retain alternatives when first proof is stale
  const stale = {
    ...rows[0],
    quote: { bid: "0.47", ask: "0.49", asOf: iso(now - 120000) },
  };
  assert.deepEqual(
    classifyMoonSides([stale], new Map(), now).byEvent.e0.price,
    ["0"],
  );
  const different = {
    ...rows[250],
    quote: { bid: "0.02", ask: "0.021", asOf: iso(now) },
  };
  assert.equal(classifyMoonSides([different], proofs, now).qualified.length, 0);
  const scope = { price: ["1", "2", "3"], depth: ["4", "5", "6"] },
    p1 = nextRepair(scope, {}, 2),
    p2 = nextRepair(scope, p1.cursor, 2),
    p3 = nextRepair(scope, p2.cursor, 2);
  assert.equal(new Set([...p1.tokens, ...p2.tokens, ...p3.tokens]).size, 6);
  assert.equal(moonTopRejection("0.035", "0.045"), null);
  assert.equal(moonTopRejection("0.01", "0.04"), "spread");
  assert.equal(moonDepthKey("123"), "discovery:moon-depth:v1:123");
  assert.equal(evidence("123", bk, now - 60000), null);
  assert.equal(
    parseMoonEvidence(JSON.stringify(good), "456", now, 60000),
    null,
  );
}
assert.ok("liquidity" in res);
assert.equal(res.liquidity.immediateExitUsd, "91.00000000");
assert.equal(res.liquidity.buy100Average, "0.03076923");
for (const [b, r] of [
  [raw("0.0048", "0.0049"), "price"],
  [raw("0.049", "0.051"), "price"],
  [raw("0.018", "0.03"), "spread"],
  [raw("0.03", "0.02"), "invalid_book"],
  [{ ...bk, bids: [] }, "one_sided"],
  [{ ...bk, asset_id: "124" }, "book_unavailable"],
  [{ ...bk, bids: [{ price: "0.028", size: "100" }] }, "exit_depth"],
  [
    {
      ...bk,
      asks: [
        { price: "0.03", size: "100" },
        { price: "0.1", size: "50000" },
      ],
    },
    "entry_depth",
  ],
] as const)
  assert.deepEqual(check(b), { rejected: r });
for (const b of [
  raw("0.0048", "0.005"),
  raw("0.048", "0.05"),
  raw("0.035", "0.045"),
])
  assert.ok("liquidity" in check(b)); // equality at 25% of midpoint
assert.equal(eligibleCard(card, now), true);
assert.equal(
  eligibleCard(
    { ...card, timing: { ...card.timing, closeAt: iso(now + 89 * DAY) } },
    now,
  ),
  false,
);
assert.equal(
  eligibleCard(
    { ...card, market: { ...card.market, category: "sports" } },
    now,
  ),
  false,
);
assert.deepEqual(
  cleanFacts(
    [
      ...facts,
      ...facts,
      { ...facts[0], url: "http://127.0.0.1/p", headline: "internal" },
      { ...facts[0], publishedAt: iso(now + 1) },
    ],
    now,
  ),
  facts,
);
const live = new Map([[identity(card), card]]),
  books = new Map<string, MoonEvidence>([["123", good]]);
const snap = makeMoonSnapshot(
  [idea],
  books,
  live,
  [JSON.stringify(dec)],
  now,
  now,
  1,
);
const revised = structuredClone(card);
const edge = structuredClone(snap);
edge.items[0].timing.closeAt = iso(now + 90 * DAY + 1000);
assert.equal(readableSnapshot(JSON.stringify(edge), now).items.length, 1);
assert.equal(
  readableSnapshot(JSON.stringify(edge), now + 2000).items.length,
  0,
);
revised.market.resolutionCondition += " Revised";
assert.throws(
  () =>
    makeMoonSnapshot(
      [idea],
      books,
      new Map([[identity(revised), revised]]),
      [JSON.stringify(dec)],
      now,
      now,
      1,
    ),
  /partial_unavailable/,
);
const replaced = structuredClone(card);
if (replaced.selection.instrument)
  replaced.selection.instrument.generation = "g2";
assert.throws(
  () =>
    makeMoonSnapshot(
      [idea],
      books,
      new Map([[identity(replaced), replaced]]),
      [JSON.stringify(dec)],
      now,
      now,
      1,
    ),
  /partial_unavailable/,
);
assert.equal(snap.items.length, 1);
assert.equal(snap.items[0]?.reason.sources[0]?.url, facts[0]?.url);
assert.equal(
  makeMoonSnapshot([idea], books, new Map(), [JSON.stringify(dec)], now, now, 1)
    .diagnostics.market_changed,
  1,
);
assert.equal(
  makeMoonSnapshot(
    [idea],
    books,
    live,
    [JSON.stringify({ ...dec, action: "skip" })],
    now,
    now,
    1,
  ).items.length,
  0,
);
assert.throws(() =>
  makeMoonSnapshot([idea], new Map(), live, [JSON.stringify(dec)], now, now, 1),
);
assert.throws(() => makeMoonSnapshot([idea], books, live, [null], now, now, 1));
assert.throws(
  () =>
    makeMoonSnapshot(
      [idea],
      books,
      live,
      [JSON.stringify(dec)],
      now,
      now,
      1,
      0,
      0,
      0,
      0,
      false,
      new Set([identity(card)]),
    ),
  /partial_unavailable/,
);
assert.throws(() => makeMoonSnapshot([], books, live, [], now, now, 0, 1));
assert.throws(() => makeMoonSnapshot([], books, live, [], now, now, 0, 0, 1));
assert.throws(() =>
  makeMoonSnapshot([], books, live, [], now, now, 0, 0, 0, 1),
);
assert.deepEqual(makeMoonSnapshot([], books, live, [], now, now, 0).items, []);
assert.throws(() => readableSnapshot(JSON.stringify(snap), now + 90000));
const short = structuredClone(snap);
short.items[0].reason.reviewBy = iso(now + 15000);
short.diagnostics.remaining_events = 2;
assert.throws(() => readableSnapshot(JSON.stringify(short), now + 16000));
const mapA = new Map([
    ["1", facts],
    ["2", facts],
  ]),
  initial = resumeEvents(mapA, null, now);
const checkpoint = { remaining: ["2"], covered: { "1": initial.stamps["1"] } };
const pin = new Set([identity(idea.card)]);
assert.deepEqual(
  carryMoonIdeas(
    [idea],
    { E: "before" },
    { E: "with-cancellation" },
    true,
    pin,
  ),
  [],
);
assert.deepEqual(
  carryMoonIdeas([idea], { E: "same" }, { E: "same" }, false, pin),
  [idea],
);
assert.deepEqual(
  resumeEvents(new Map([...mapA, ["3", facts]]), checkpoint, now).remaining,
  ["2", "3"],
);
assert.deepEqual(
  resumeEvents(
    new Map([...mapA, ["1", [{ ...facts[0], headline: "Material update" }]]]),
    checkpoint,
    now,
  ).remaining,
  ["2", "1"],
);
assert.equal(
  readableSnapshot(JSON.stringify(snap), now + 1000).items.length,
  1,
);
const mock =
  (d: Decision) => async (_url: URL | string | Request, opt?: RequestInit) => {
    const p = JSON.parse(String(opt?.body));
    assert.equal(p.model, MODEL);
    assert.equal(p.reasoning.effort, "low");
    assert.equal(p.provider.allow_fallbacks, false);
    return Response.json({
      model: MODEL,
      usage: { cost: 0.002 },
      choices: [{ message: { content: JSON.stringify(d) } }],
    });
  };
const abort = new AbortController().signal;
const MODEL = DEFAULT_MOONSHOTS_POLICY.model;
assert.ok(
  (
    await evaluateMoonshot(
      idea,
      now,
      "fake",
      abort,
      "openai/gpt-6.1-sol",
      async (url, opt) => {
        const body = JSON.parse(String(opt?.body));
        assert.equal(
          String(url),
          "https://openrouter.ai/api/v1/chat/completions",
        );
        assert.equal(body.model, "openai/gpt-6.1-sol");
        assert.equal(body.provider.allow_fallbacks, false);
        return Response.json({
          model: body.model,
          choices: [{ message: { content: JSON.stringify(dec) } }],
        });
      },
    )
  ).decision,
);
// Attention does not require the outcome to become more likely. A hypothesis
// still needs an in-range source and must survive the public-card validation.
const speculation: Decision = {
  ...dec,
  driver: "speculation",
  trend:
    "The delegations accepted an invitation. The attendee list could draw attention to a leaders’ meeting.",
};
for (const sourceIndexes of [[0], []]) {
  const { decision } = await evaluateMoonshot(
    idea,
    now,
    "fake",
    abort,
    MODEL,
    mock({ ...speculation, sourceIndexes }),
  );
  if (!sourceIndexes.length) assert.equal(decision, null);
  else {
    assert.ok(decision);
    const result = makeMoonSnapshot(
      [idea],
      books,
      live,
      [JSON.stringify(decision)],
      now,
      now,
      1,
    );
    assert.equal(result.items[0].reason.driver, "speculation");
    assert.equal(result.items[0].reason.sources[0].url, facts[0].url);
  }
}
assert.equal(
  (await evaluateMoonshot(idea, now, "fake", abort, MODEL, mock(dec)))
    .costMicros,
  2000,
);
assert.equal(
  (
    await evaluateMoonshot(
      idea,
      now,
      "fake",
      abort,
      MODEL,
      mock({ ...dec, sourceIndexes: [8] }),
    )
  ).decision,
  null,
);
assert.equal(
  (
    await evaluateMoonshot(
      idea,
      now,
      "fake",
      abort,
      MODEL,
      async () => new Response(null, { status: 429 }),
    )
  ).costMicros,
  RESERVE_MICROS,
);
const app = Fastify();
app.setValidatorCompiler(validatorCompiler);
app.setSerializerCompiler(serializerCompiler);
await app.register(swagger, {
  openapi: { info: { title: "test", version: "1" } },
  transform: jsonSchemaTransform,
});
let reads = 0;
await app.register(
  createMoonshotsRoutes(async () => {
    if (reads++ > 0) throw Error();
    return snap;
  }),
);
await app.ready();
assert.ok(app.swagger().paths?.["/discovery/moonshots"]);
const ok = await app.inject("/discovery/moonshots");
assert.equal(ok.statusCode, 200);
assert.equal(ok.json().items.length, 1);
const err = await app.inject("/discovery/moonshots");
assert.equal(err.statusCode, 503);
assert.equal(err.headers["retry-after"], "60");
assert.equal(reads, 2);
await app.close();
console.log(
  "Moonshots: domain, economics, model, freshness and API/OpenAPI OK.",
);
