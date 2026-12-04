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
  minuteEvidence,
  screenLocal,
  nextRepair,
  urgentMoonTokens,
} from "./services/moonshots-screen.js";
import {
  editorialPass,
  modelOrder,
  rankMoonFacts,
  MOON_CATALYST_MIN_SCORE,
  diverseEditorialOrder,
  storiesFor,
} from "./services/moonshots-catalyst.js";
import {
  scoreReadyBooks,
  dispatchMoonEditorial,
} from "./services/moonshots-editorial.js";
import { selectMoonshot, selectionKey } from "./services/moonshots-selector.js";
import {
  linkMoonshots,
  linkRequest,
  packMoonLinks,
  moonLinkAccepted,
  MOON_LINK_CHOICES,
  readMoonLink,
} from "./services/moonshots-link.js";
import {
  confirmedPreviousMoonIdeas,
  moonLinkKey,
  moonTopEligible,
  retrievalIdeas,
} from "./services/moonshots-retrieval.js";
import { DEFAULT_JEV_MODEL } from "./lib/jev-model-identity.js";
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
  const news = [
    { ...facts[0], key: "concrete", vector: [1, 0] },
    {
      ...facts[0],
      key: "unrelated",
      headline: "Another event",
      url: "https://other.example.com/story",
      vector: [0, 1],
    },
  ];
  const ideas = retrievalIdeas(
    [{ card, quote: { bid: "0.027", ask: "0.03", asOf: iso(now) } }],
    new Map([[card.market.marketId, [1, 0]]]),
    news,
  );
  assert.equal(ideas[0].digest, idea.digest);
  assert.equal(ideas[0].evidenceKey, "concrete");
  assert.notEqual(moonLinkKey(ideas[0]), moonLinkKey(ideas[1]));
  assert.ok(moonTopEligible(ideas[0], now));
  assert.ok(!moonTopEligible(ideas[0], now + 60_000));
  assert.deepEqual(retrievalIdeas([{ card }], new Map(), news), []);
  const cached = JSON.stringify({
    headline: facts[0].headline,
    summary: facts[0].summary,
    sourceUrl: facts[0].url,
    publishedAt: facts[0].publishedAt,
    confirmation: "confirmed",
  });
  assert.equal(
    (
      await confirmedPreviousMoonIdeas(
        { mGet: async () => [cached] },
        ideas,
        now,
      )
    ).length,
    1,
  );
  assert.deepEqual(
    await confirmedPreviousMoonIdeas(
      { mGet: async () => [cached.replace("confirmed", "developing")] },
      ideas,
      now,
    ),
    [],
  );
  assert.deepEqual(
    await confirmedPreviousMoonIdeas(
      {
        mGet: async (keys) =>
          keys.map((k) =>
            k.includes(":evidence-url:") ? '{"id":"correction"}' : cached,
          ),
      },
      [ideas[0]],
      now,
    ),
    [],
  );
  const request = linkRequest(ideas, now);
  assert.ok(request);
  const question = JSON.parse(request);
  assert.equal(question.state.pairs.p0.side, "YES");
  assert.equal(
    question.state.sources[question.state.pairs.p0.sourceIndex].summary,
    facts[0].summary,
  );
  assert.ok(
    !linkRequest(
      Array.from({ length: 13 }, () => ideas[0]),
      now,
    ),
  );
  const oversized = {
    ...ideas[0],
    card: {
      ...card,
      market: { ...card.market, resolutionCondition: "A".repeat(16_000) },
    },
  };
  assert.deepEqual(
    packMoonLinks(
      [...Array.from({ length: 12 }, () => oversized), ideas[0]],
      now,
    ),
    [ideas[0]],
  );
  const answer = (choice: string) => ({
    type: "choice",
    choice,
    confidence: 1,
    probabilities: Object.fromEntries(
      MOON_LINK_CHOICES.map((k) => [k, Number(k === choice)]),
    ),
  });
  const response = await linkMoonshots(
    ideas,
    now,
    "mock",
    new AbortController().signal,
    async () =>
      Response.json({
        model: DEFAULT_JEV_MODEL,
        usage: { cost: 0.00016 },
        answers: { p0: answer("attention"), p1: answer("unrelated") },
      }),
  );
  assert.deepEqual(response.links, ["attention", "unrelated"]);
  assert.equal(response.costMicros, 160);
  assert.equal(moonLinkAccepted(readMoonLink('{"link":"attention"}')), true);
  assert.equal(
    moonLinkAccepted(readMoonLink('{"link":"context_only"}')),
    false,
  );
  const partial = await linkMoonshots(
    ideas,
    now,
    "mock",
    new AbortController().signal,
    async () =>
      Response.json({
        model: DEFAULT_JEV_MODEL,
        usage: { cost: 0.00016 },
        answers: { p0: answer("wrong_label"), p1: answer("direct") },
      }),
  );
  assert.deepEqual(partial.links, [null, "direct"]);
  const failed = await linkMoonshots(
    ideas,
    now,
    "mock",
    new AbortController().signal,
    async () => new Response(null, { status: 429 }),
  );
  assert.equal(failed.costMicros, RESERVE_MICROS);
  assert.deepEqual(failed.links, [null, null]);
}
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
  const roundup = news(
    "2028 U.S. Presidential Election — Primary Polls and Candidates",
    "roundup",
    "Donald Trump Jr., Thomas Massie and Ted Cruz are listed among other possible candidates.",
  );
  const quantum = news(
    "Tech companies urge an accelerated transition to post-quantum cryptography",
    "pqc",
  );
  for (const [title, event, f, eligible] of [
    [
      "Donald Trump Jr.",
      "Republican Presidential Nominee 2028",
      news(
        "Emerson releases new 2028 Republican presidential primary poll",
        "emerson-jr",
        "Donald Trump Jr. leads the Republican primary poll at 37%, up 12 points since last month.",
      ),
      true,
    ],
    [
      "25 bps decrease",
      "Fed Decision in March?",
      news(
        "Fed Meeting Schedule: next decision March 10",
        "fed-two",
        "The possible outcomes at the Fed meeting are a 25 bps decrease, a rate increase, or no change.",
      ),
      false,
    ],
    [
      "25 bps decrease",
      "Fed Decision in March?",
      news(
        "Fed chair signals a 25 bps decrease at the March meeting",
        "fed-real",
      ),
      true,
    ],
    [
      "March 31, 2027",
      "Will the RSA-2048 challenge number be factored by...?",
      news("Why post-quantum cryptography standards are urgent", "pqc-primer2"),
      false,
    ],
    [
      "December 31, 2027",
      "Quantum breaks Bitcoin by ___?",
      news(
        "NIST announces post-quantum cryptography standards for Bitcoin and banks",
        "pqc-btc",
        "Bitcoin private keys are an example of a possible future concern.",
      ),
      false,
    ],
    [
      "Donald Trump Jr.",
      "Republican Presidential Nominee 2028",
      news(
        "Republican contenders for 2028: our complete list",
        "roundup-2",
        "The list of Republican candidates, published Tuesday, includes Donald Trump Jr. and Thomas Massie.",
      ),
      false,
    ],
    [
      "Kamala Harris",
      "Democratic Presidential Nominee 2028",
      news(
        "New Emerson primary poll: Kamala Harris surges to 41%; Newsom trails",
        "emerson",
      ),
      true,
    ],
    [
      "March 31, 2027",
      "Will the RSA-2048 challenge number be factored by...?",
      news("Post-quantum cryptography standards: a primer", "pqc-primer"),
      false,
    ],
    [
      "March 31, 2027",
      "Will the RSA-2048 challenge number be factored by...?",
      news(
        "Post-quantum cryptography",
        "pqc-news",
        "Technology companies urged customers to accelerate the migration.",
      ),
      true,
    ],
    [
      "Donald Trump Jr.",
      "Republican Presidential Nominee 2028",
      roundup,
      false,
    ],
    ["Kamala Harris", "Democratic Presidential Nominee 2028", poll, true],
    [
      "March 31, 2027",
      "Will Jensen Huang join SpaceX by...?",
      news(
        "Jensen Huang returns: timeline of the resignation and comeback",
        "returns",
      ),
      false,
    ],
    [
      "March 31, 2027",
      "Will Jensen Huang join SpaceX by...?",
      news("SpaceX confirms talks with Jensen Huang", "spacex"),
      true,
    ],
    [
      "25 bps decrease",
      "Fed Decision in March?",
      news("Fed Meeting Schedule: next decision March 10", "fed"),
      false,
    ],
    [
      "March 31, 2027",
      "Will the RSA-2048 challenge number be factored by...?",
      quantum,
      true,
    ],
    ["December 31, 2027", "Quantum breaks Bitcoin by ___?", quantum, false],
  ] as const)
    assert.equal(
      make(sourceCard(title, event), [f]).score >= MOON_CATALYST_MIN_SCORE,
      eligible,
      event,
    );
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
  assert.equal(make().status, expected ? "checking" : "no_qualifying_picks");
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
assert.equal(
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
  ).status,
  "checking",
);
const rest = await listingEdges(listingRepo, listingSrc, part, now);
assert.equal(rest.hasMore, false);
assert.equal(rest.id, "2049");
assert.ok(listingSrc.events.has("polymarket:123"));
{
  const source = await trendSources(
    {
      get: async (key) =>
        key.endsWith(":latest")
          ? "r"
          : JSON.stringify({
              run: { runId: "r" },
              generatedAt: iso(now),
              config: { dryRun: false },
              calls: [],
              evidence: [
                {
                  assignedNodeId: "tech",
                  confirmation: "confirmed",
                  sourceUrl: "https://news.example.com/pqc-upgrade",
                  headline: "Post-quantum cryptography",
                  summary:
                    "Technology companies urged customers to accelerate the migration.",
                  publishedAt: iso(now - 1000),
                },
                {
                  assignedNodeId: "tech",
                  confirmation: "unverified",
                  sourceUrl: "https://news.example.com/pqc-rumor",
                  headline:
                    "A country mandates migration to post-quantum cryptography",
                  publishedAt: iso(now - 1000),
                },
              ],
            }),
      mGet: async () => [JSON.stringify([{ eventId: "polymarket:321" }])],
    },
    { query: async () => [] },
    now,
  );
  const tail = await listingEdges(
    {
      query: async () => [], // already past the existing RSA listing
    },
    source,
    rest,
    now,
  );
  assert.equal(tail.id, rest.id);
  assert.deepEqual(
    source.events.get("polymarket:1482030")?.map((f) => f.url),
    ["https://news.example.com/pqc-upgrade"],
  );
}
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
    score: MOON_CATALYST_MIN_SCORE,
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
    assert.equal(
      snapshot().status,
      unknown ? "checking" : "no_qualifying_picks",
    );
  }
  const weak = await screenLocal(
    {
      mGet: async () => {
        throw Error("weak idea must not read prices or editorial cache");
      },
    },
    [idea],
    now,
    "d:",
  );
  assert.equal(weak.byEvent.E.counts.screen_catalyst_weak, 1);
  assert.deepEqual(weak.byEvent.E.price, []);
}
const good = evidence("123", bk);
assert.ok(good);
{
  const withToken = (tokenId: string): Idea => ({
    ...idea,
    card: baseCard.parse({
      ...card,
      selection: {
        ...card.selection,
        instrument: { ...card.selection.instrument, tokenId },
      },
    }),
  });
  const ranked = [
    "123",
    "90",
    "80",
    "70",
    "60",
    "50",
    "40",
    "30",
    "20",
    "10",
  ].map(withToken);
  assert.deepEqual(
    urgentMoonTokens(
      ranked,
      new Set(["123", "90", "80", "70", "60", "50", "40", "30", "20", "10"]),
      new Map([["123", good]]),
      now,
    ),
    ["90", "80", "70", "60", "50", "40", "30", "20"],
  );
}
{
  const cards = new Map([[identity(card), card]]),
    books = new Map([["123", good]]);
  const score = (
    at: number,
    dec: string | null = null,
    u = new Set<string>(),
  ) => scoreReadyBooks([idea], [dec], cards, u, new Map(), books, at);
  assert.equal(score(now).length, 1);
  assert.equal(score(now + 60000).length, 0);
  let minuteAt = now + 52000;
  const admitted: string[] = [];
  await minuteEvidence(
    async () => books,
    (first) => {
      admitted.push(
        ...scoreReadyBooks(
          [idea],
          [null],
          cards,
          new Set(),
          new Map(),
          first,
          minuteAt,
        ).map((i) => i.digest),
      );
    },
    async (first) => {
      minuteAt += 12000;
      assert.equal(
        scoreReadyBooks(
          [idea],
          [null],
          cards,
          new Set(),
          new Map(),
          first,
          minuteAt,
        ).length,
        0,
      );
      return first;
    },
  );
  assert.deepEqual(admitted, [idea.digest]);
  assert.equal(score(now, "{}").length, 0);
  assert.equal(score(now, null, new Set([identity(card)])).length, 0);
  cards.set(identity(card), {
    ...card,
    market: { ...card.market, resolutionCondition: "Changed contract" },
  });
  assert.equal(score(now).length, 0);
  const make = (digest: string, headline: string, summary: string) => ({
    ...idea,
    digest,
    facts: [
      { ...facts[0], url: "https://example.org/" + digest, headline, summary },
    ],
  });
  const a = make(
      "a",
      "2028 primary polling averages",
      "Dec 2 update: Vance leads GOP at 35.8%, Harris leads Dems at 20.9% in aggregate.",
    ),
    b = make(
      "b",
      "2028 Presidential Candidates: Who is running?",
      "Updated Dec 2 poll: Harris leads Dems at 19%, Vance leads GOP, no declarations.",
    ),
    c = make(
      "c",
      "First presidential debate confirmed for June",
      "Organizers announce venue, moderators and date.",
    );
  const groups = storiesFor([c, b, a]);
  const diverse = [a, b, c, { ...c, digest: "d" }, { ...c, digest: "e" }].map(
    (x, n) => ({
      ...x,
      facts: [
        {
          ...x.facts[0],
          headline: "Story " + n,
          url: "https://news.example.com/story/" + n,
        },
      ],
      score: 100 - n,
      card: {
        ...x.card,
        market: {
          ...x.card.market,
          eventId: ["race", "race", "race", "ipo", "summit"][n],
        },
      },
    }),
  );
  assert.deepEqual(
    diverseEditorialOrder(diverse, (x) => x.digest)
      .slice(0, 3)
      .map((x) => x.card.market.eventId),
    ["race", "ipo", "summit"],
  );
  const poll1 = make(
    "p1",
    "Emerson releases new New Hampshire Republican primary poll: Vance leads",
    "The survey of likely Republican primary voters puts Vance first at 31%.",
  );
  const poll2 = make(
    "p2",
    "YouGov releases new New Hampshire Republican primary poll: Rubio leads",
    "The survey of likely Republican primary voters puts Rubio first at 28%.",
  );
  assert.equal(new Set(storiesFor([poll1, poll2]).values()).size, 2);
  assert.equal(groups.get("a"), groups.get("b"));
  assert.notEqual(groups.get("a"), groups.get("c"));
  const alias = { ...b, facts: [{ ...b.facts[0], url: a.facts[0].url }] };
  const wire = {
    ...c,
    facts: [{ ...c.facts[0], headline: alias.facts[0].headline }],
  };
  const chain = storiesFor([wire, a, alias]);
  assert.equal(new Set(chain.values()).size, 1);
  assert.notEqual(selectionKey([a, b], "old"), selectionKey([a, b], "new"));
  const bad = await selectMoonshot(
    [a, b],
    now,
    "QA",
    new AbortController().signal,
    async () =>
      Response.json({
        model: "unexpected",
        answers: { focus: { choice: "A" } },
      }),
  );
  assert.equal(bad.choice, null);
  // An executable candidate becomes ready eleven minutes after a sweep. A
  // failed advisory selector falls back to Sol; a replaced checkpoint cannot send.
  for (const scenario of [
    "current",
    "obsolete",
    "changed_after_admission",
    "pending_alternate",
    "midnight_after_admission",
  ] as const) {
    const alternate = scenario === "pending_alternate",
      obsolete = scenario === "obsolete",
      changed = scenario === "changed_after_admission";
    const midnight = scenario === "midnight_after_admission";
    const savedNow = Date.now;
    const t = midnight ? Date.parse("2026-12-03T23:59:59.999Z") : Date.now(),
      pass = { owner: "scan", started: t - 11 * 60000 };
    let who = "",
      sent = 0,
      settled = 0,
      durableSettled = 0,
      cancelled = 0,
      admitted = 0;
    const live = { ...good, at: t, result: bookCheck(bk, "123", t) };
    const store = {
      claim: async (o: string) => {
        who = o;
        return true;
      },
      get: async () => null,
      release: async () => true,
      mGet: async (keys: string[]) =>
        keys.length === 3 && keys[0].endsWith("pool-id")
          ? [
              obsolete || (changed && admitted > 0) ? "other" : "pool",
              "scan",
              who,
            ]
          : keys.map(() => JSON.stringify(live)),
      admit: async () => true,
      settle: async () => {
        settled++;
        return true;
      },
      put: async () => true,
    };
    const deps = {
      store: async () => store,
      admit: async () => {
        admitted++;
        if (midnight) Date.now = () => t + 2;
        return "admitted";
      },
      cancel: async () => {
        cancelled++;
      },
      settleCost: async () => {
        durableSettled++;
      },
      judge: async (chosen: Idea) => {
        if (alternate) assert.equal(chosen.digest, c.digest);
        sent++;
        return { decision: null, error: "test", costMicros: 0 };
      },
    };
    if (midnight) Date.now = () => t;
    try {
      await dispatchMoonEditorial(
        {
          poolId: "pool",
          pass,
          ideas: [a, b, c],
          ready: alternate ? [a] : [a, b],
          pending: alternate ? [c] : [],
          signal: new AbortController().signal,
          db: {
            query: async () => ({
              rows: alternate
                ? [
                    {
                      pass_ms: String(pass.started),
                      pass_calls: 1,
                      pass_stories: [groups.get(a.digest)],
                      charged_micros: "40000",
                    },
                  ]
                : [],
            }),
          } as never,
          policy: async () => ({
            effective: DEFAULT_MOONSHOTS_POLICY,
            invalidOverride: false,
          }),
          enabled: async () => true,
          key: "fixture",
        },
        deps as never,
      );
    } finally {
      Date.now = savedNow;
    }
    assert.equal(sent, scenario === "current" || alternate ? 1 : 0);
    assert.equal(durableSettled, sent);
    assert.equal(settled, obsolete ? 0 : 1);
    assert.equal(cancelled, changed || midnight ? 1 : 0);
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
for (const title of ["Before January 2027", "December 31, 2026"]) {
  assert.equal(
    eligibleCard({ ...card, market: { ...card.market, title } }, now),
    false,
  );
}
const cutoff = {
  ...card,
  market: {
    ...card.market,
    resolutionCondition:
      'This market will resolve to "Yes" if the acquisition is announced by April 8, 2027. The CEO was hired by January 2024.',
  },
  timing: {
    ...card.timing,
    closeAt: null,
    marketEndAt: "2027-10-01T00:00:00.000Z",
    eventEndAt: null,
  },
};
const beforeCutoff = Date.parse("2027-01-08T00:00:00.000Z");
assert.equal(eligibleCard(cutoff, beforeCutoff), true);
assert.equal(eligibleCard(cutoff, beforeCutoff + 3 * DAY), false);
for (const resolutionCondition of [
  'This market will resolve to "Yes" if the acquisition is announced no later than April 8, 2027.',
  'This market will resolve to "Yes" if the acquisition is announced. To qualify, the announcement must be dated by April 8, 2027.',
]) {
  assert.equal(
    eligibleCard(
      { ...cutoff, market: { ...cutoff.market, resolutionCondition } },
      beforeCutoff + 3 * DAY,
    ),
    false,
  );
}
assert.equal(
  eligibleCard(
    {
      ...cutoff,
      market: {
        ...card.market,
        resolutionCondition:
          'This contract will resolve using the venue rules. This contract will resolve to "Yes" if the acquisition is announced by 2027-04-08.',
      },
    },
    beforeCutoff + 3 * DAY,
  ),
  false,
);
assert.equal(
  eligibleCard(
    {
      ...cutoff,
      market: {
        ...card.market,
        title: "Will the acquisition be announced by Apr 8, 2027?",
      },
    },
    beforeCutoff + 3 * DAY,
  ),
  false,
);
assert.equal(
  eligibleCard(
    { ...card, market: { ...card.market, title: "June 2027" } },
    now,
  ),
  true,
);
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
assert.equal(
  makeMoonSnapshot(
    [idea],
    books,
    new Map([[identity(revised), revised]]),
    [JSON.stringify(dec)],
    now,
    now,
    1,
  ).status,
  "checking",
);
const replaced = structuredClone(card);
if (replaced.selection.instrument)
  replaced.selection.instrument.generation = "g2";
assert.equal(
  makeMoonSnapshot(
    [idea],
    books,
    new Map([[identity(replaced), replaced]]),
    [JSON.stringify(dec)],
    now,
    now,
    1,
  ).status,
  "checking",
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
assert.equal(
  makeMoonSnapshot([idea], new Map(), live, [JSON.stringify(dec)], now, now, 1)
    .status,
  "checking",
);
assert.equal(
  makeMoonSnapshot([idea], books, live, [null], now, now, 1).status,
  "checking",
);
assert.equal(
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
  ).status,
  "checking",
);
assert.equal(
  makeMoonSnapshot([], books, live, [], now, now, 0, 1).status,
  "checking",
);
assert.equal(
  makeMoonSnapshot([], books, live, [], now, now, 0, 0, 1).status,
  "checking",
);
assert.equal(
  makeMoonSnapshot([], books, live, [], now, now, 0, 0, 0, 1).status,
  "checking",
);
assert.equal(
  makeMoonSnapshot([], books, live, [], now, now, 0).status,
  "no_qualifying_picks",
);
assert.throws(() => readableSnapshot(JSON.stringify(snap), now + 90000));
assert.equal(readableSnapshot(null, now, now + 1).status, "checking");
assert.throws(() => readableSnapshot(null, now, now), /snapshot_unavailable/);
const short = structuredClone(snap);
short.items[0].reason.reviewBy = iso(now + 15000);
short.diagnostics.remaining_events = 2;
assert.equal(
  readableSnapshot(JSON.stringify(short), now + 16000).status,
  "checking",
);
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
    if (reads++ === 0) return snap;
    if (reads === 2)
      return makeMoonSnapshot(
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
        false,
        new Set(),
        { catalog_warming: 1 },
      );
    if (reads === 3)
      return makeMoonSnapshot([], new Map(), new Map(), [], now, now, 0);
    throw Error();
  }),
);
await app.ready();
assert.ok(app.swagger().paths?.["/discovery/moonshots"]);
const ok = await app.inject("/discovery/moonshots");
assert.equal(ok.statusCode, 200);
assert.equal(ok.json().items.length, 1);
assert.equal(ok.json().status, "ready");
for (const status of ["checking", "no_qualifying_picks"]) {
  const res = await app.inject("/discovery/moonshots");
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().status, status);
  assert.deepEqual(res.json().items, []);
}
const err = await app.inject("/discovery/moonshots");
assert.equal(err.statusCode, 503);
assert.equal(err.headers["retry-after"], "60");
assert.equal(reads, 4);
await app.close();
console.log(
  "Moonshots: domain, economics, model, freshness and API/OpenAPI OK.",
);
