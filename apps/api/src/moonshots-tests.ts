import assert from "node:assert/strict";
import {
  MOON_FOCUS_NEWS_INDEX,
  moonEvidenceDocKey,
  moonEvidenceEmbeddingKey,
  moonEvidenceRevisionKeys,
  moonEvidenceUrlKey,
  moonFocusedEvidenceId,
  selectMoonEvidenceRevision,
} from "./lib/moonshot-evidence-keys.js";
import { createHash } from "node:crypto";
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
  BOOK_MS,
  BOOK_TICK_MS,
  cleanFacts,
  DAY,
  eligibleCard,
  explicitOutcomeCutoff,
  identity,
  ideaDigest,
  moonIdeaMatches,
  REVISION,
  IDEAS_MS,
  MOON_MIN_HORIZON_DAYS,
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
  moonApprovalSlots,
  moonPublishNeedsBook,
  planMoonDepthRefresh,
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
  moonLinkRound,
  packLateMoonLinks,
} from "./services/moonshots-editorial.js";
import {
  dedupeMoonPairs,
  moonFlowFactAnchor,
  moonResearchPriority,
  moonResearchBonus,
  rankMoonResearch,
  moonFactRanker,
  moonRerouteRuleRanker,
  planMoonTopRefresh,
  selectMoonReverseNews,
} from "./services/moonshots-ranking.js";
import {
  moonFlowPage,
  readMoonFlow,
  MOON_FLOW_SQL,
} from "./services/moonshots-intel.js";
import { replaySql, replayReport } from "./services/moonshots-replay.js";
import { reviewSample } from "./services/moonshots-review.js";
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
  collectMoonRetrieval,
  confirmedPreviousMoonIdeas,
  mergeMoonSourceCandidates,
  reconcilePreviousMoonIdeas,
  moonLinkKey,
  moonReverseLookup,
  moonTopEligible,
  MOON_REROUTE_EVENT_SQL,
  readMoonMarketPage,
  readMoonPriorityPage,
  selectMoonCatalogPage,
  retrievalIdeas,
} from "./services/moonshots-retrieval.js";
import {
  buildMoonshotSearchSeeds,
  moonshotSearchNodeId,
  moonshotSearchPrompt,
  moonshotSearchSlots,
  readMoonshotSearchNode,
  readMoonshotSearchTargets,
} from "./services/moonshots-search-target.js";
import {
  collectMoonReroutes,
  moonRerouteParkingReason,
  moonRerouteQuoteProbe,
  moonRerouteShortlist,
  readMoonRerouteHint,
  retainMoonRerouteParked,
  selectMoonRerouteWake,
} from "./services/moonshots-reroute.js";
import { DEFAULT_JEV_MODEL } from "./lib/jev-model-identity.js";
import {
  embeddingCachePrefix,
  embeddingVectorBuffer,
  LEGACY_EMBEDDING_GENERATION,
} from "@hunch/embeddings";
import {
  moonDepthKey,
  moonTopRejection,
  parseMoonEvidence,
  resolvePolymarketMarketAssets,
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
  const a = {
    ...idea,
    digest: "a",
    facts: [
      {
        ...facts[0],
        headline: "Istanbul talks receive official backing",
        summary: "The delegation accepted the invitation.",
      },
    ],
  };
  const b = {
    ...idea,
    digest: "b",
    facts: [
      {
        ...facts[0],
        url: "https://another.example.net/source",
        headline: "Mediator requests new ceasefire framework",
        summary: "Istanbul talks will cover the framework.",
      },
    ],
  };
  const research = (other: Idea) =>
    moonResearchPriority([a, other], new Set(["M/YES"]), now, new Set(["a"]));
  assert.equal(
    moonResearchPriority([a, b], new Set(), now, new Set()).trends.size,
    0,
  );
  const signals = research(b);
  assert.ok(signals.trends.has(identity(card)));
  assert.equal(signals.trendPairs.size, 2);
  assert.equal(moonResearchBonus(a, signals), 0.07);
  const proposal = (
    eventTitle: string,
    title: string,
    headline: string,
    summary = "",
    outcomeLabel = "Yes",
    resolutionCondition = "",
  ): Idea => ({
    ...idea,
    card: {
      ...card,
      market: { ...card.market, eventTitle, title, resolutionCondition },
      selection: { ...card.selection, outcomeLabel },
    },
    facts: [{ ...facts[0], headline, summary }],
  });
  const nvidia = (title: string, headline: string) =>
    proposal(
      "Next CEO of NVIDIA?",
      title,
      headline,
      "",
      "Yes",
      "The first individual announced as CEO.",
    );
  assert.ok(
    moonFlowFactAnchor(
      nvidia("Colette Kress", "Nvidia interim CEO Kress addresses staff"),
    ),
  );
  assert.ok(
    !moonFlowFactAnchor(
      nvidia("Tim Cook", "Nvidia interim CEO Kress addresses staff"),
    ),
  );
  assert.ok(
    !moonFlowFactAnchor(
      nvidia("Colette Kress", "Nvidia hires Jane Kress as CEO"),
    ),
  );
  assert.ok(
    !moonFlowFactAnchor(
      nvidia("Colette Kress", "NVIDIA HIRES JANE KRESS AS CEO"),
    ),
  );
  const kress = nvidia(
    "Colette Kress",
    "Nvidia interim CEO Kress addresses staff",
  );
  assert.equal(
    moonResearchBonus(
      kress,
      moonResearchPriority(
        [kress, nvidia("Jane Kress", "Separate article")],
        new Set(["M/YES"]),
        now,
        new Set(),
      ),
    ),
    0,
  );
  assert.ok(
    !moonFlowFactAnchor(
      nvidia("Donald Trump Jr.", "Trump hosts CEO while Fred Jr. leaves"),
    ),
  );
  assert.ok(
    !moonFlowFactAnchor(
      nvidia("Donald Trump", "Nvidia welcomes Donald Trump Jr."),
    ),
  );
  assert.ok(
    !moonFlowFactAnchor(
      proposal(
        "Which movie opens highest?",
        "Spider-Man: Brand New Day",
        "Brand new day for box office records",
      ),
    ),
  );
  assert.ok(
    !moonFlowFactAnchor(
      proposal(
        "Alpha vs Beta",
        "Alpha vs Beta",
        "Alpha reports a new signing",
        "",
        "Beta",
      ),
    ),
  );
  assert.ok(
    moonFlowFactAnchor(
      proposal(
        "Venezuela leader end of 2026?",
        "Delcy Rodríguez",
        "Venezuela after Maduro’s ouster",
        "Interim government under Delcy Rodriguez faces criticism.",
      ),
    ),
  );
  assert.ok(
    !moonFlowFactAnchor(
      proposal(
        "NATO x Russia military clash by...?",
        "December 31",
        "Russia maintains attacks on Ukraine",
      ),
    ),
  );
  assert.ok(
    !moonFlowFactAnchor(
      proposal(
        "NATO x Russia military clash by...?",
        "December 31",
        "World roundup",
        "NATO discusses procurement. Russia attacks Ukraine.",
      ),
    ),
  );
  assert.ok(
    moonFlowFactAnchor(
      proposal(
        "NATO x Russia military clash by...?",
        "December 31",
        "NATO reports clash with Russia",
      ),
    ),
  );
  assert.ok(
    moonFlowFactAnchor(
      proposal(
        "Next Israeli government formed by...?",
        "June 30, 2027",
        "Israel inches toward new government",
      ),
    ),
  );
  const btc = (headline: string) =>
    proposal(
      "What price will Bitcoin hit in 2026?",
      "↑ 100,000",
      headline,
      "",
      "Yes",
      "The 1 minute candle for Bitcoin (BTC/USDT) is used.",
    );
  assert.ok(moonFlowFactAnchor(btc("BTC slips to 48,192")));
  assert.ok(!moonFlowFactAnchor(btc("USDT market sees 100,000 new accounts")));
  const regime = "Will the Iranian regime fall before 2027?";
  assert.ok(
    !moonFlowFactAnchor(
      proposal(regime, regime, "Iranian oil exports fall sharply"),
    ),
  );
  assert.ok(
    moonFlowFactAnchor(
      proposal(
        regime,
        regime,
        "Iran update",
        "Iran’s regime prioritizes survival.",
      ),
    ),
  );
  const unrelated =
    "Israeli runner wins marathon. A French government formed following elections.";
  for (const [headline, summary] of [
    [unrelated, ""],
    ["World news", unrelated],
    [
      "Israeli runner wins marathon",
      "A French government formed following elections.",
    ],
  ])
    assert.ok(
      !moonFlowFactAnchor(
        proposal(
          "Next Israeli government formed by...?",
          "December 31",
          headline,
          summary,
        ),
      ),
    );
  assert.ok(
    moonFlowFactAnchor(
      proposal("What price will XYZ hit?", "↑ 100", "XYZ rises on earnings"),
    ),
  );
  assert.ok(
    !moonFlowFactAnchor(
      proposal(
        "New York vs New Jersey",
        "December 31",
        "New York reports stronger defense",
      ),
    ),
  );
  assert.ok(!moonFlowFactAnchor({ ...btc("Bitcoin rises"), facts: [] }));
  for (const change of [
    { summary: "" },
    { url: "https://www.news.example.com/b" },
    { summary: "Paris talks begin" },
    { publishedAt: iso(now - 4 * DAY) },
    { publishedAt: iso(now + 1) },
    { ...a.facts[0], url: b.facts[0].url },
  ]) {
    assert.equal(
      research({ ...b, facts: [{ ...b.facts[0], ...change }] }).trends.size,
      0,
    );
  }
  const named = [a, b].map((i, n) => ({
    ...i,
    card: {
      ...card,
      market: {
        ...card.market,
        title: "Donald Trump Jr.",
        eventTitle: "2028 Republican presidential nominee",
      },
    },
    facts: [
      {
        ...i.facts[0],
        headline: n
          ? "Donald Trump hosts ambassadors"
          : "Donald Trump reviews budget",
      },
    ],
  }));
  assert.equal(
    moonResearchPriority(named, new Set(), now, new Set(["a"])).trends.size,
    0,
  );
  const shortlist = Array.from({ length: 13 }, (_, j) => ({
    ...idea,
    score: j === 12 ? 0.48 : 0.5,
    digest: String(j),
    card: { ...card, market: { ...card.market, eventId: String(j) } },
    facts: [
      {
        ...facts[0],
        url: "https://news.example.com/" + j,
        headline: "Distinct development " + j,
      },
    ],
  }));
  const order = rankMoonResearch(shortlist, { "12": 0.04 }, (i) => i.digest);
  assert.equal(order[0], shortlist[12]);
  assert.equal(order[0].score, 0.48);
  assert.deepEqual(
    rankMoonResearch(shortlist, {}, (i) => i.digest),
    diverseEditorialOrder(shortlist, (i) => i.digest),
  );
}
{
  assert.match(MOON_FLOW_SQL, /snapshotSource/);
  assert.match(MOON_FLOW_SQL, /d.created_at<=statement_timestamp\(\)/);
  const { DiscoveryRepository } = await import("./repos/discovery.js");
  const statements: string[] = [];
  const repository = new DiscoveryRepository({
    connect: async () => ({
      query: async (sql: string) => {
        statements.push(sql);
        return { rows: [] };
      },
      release() {},
    }),
  } as never);
  assert.deepEqual(await readMoonFlow(repository), { rows: [], failed: false });
  assert.equal(statements.at(-3), "SET LOCAL enable_indexscan = off");
  assert.equal(statements.at(-2), MOON_FLOW_SQL);
  assert.equal(statements.at(-1), "ROLLBACK");
  statements.length = 0;
  await repository.query("select 1", []);
  assert.ok(!statements.some((sql) => sql.includes("enable_indexscan")));
  const unavailable = await readMoonFlow({
    query: async () => {
      throw new Error("timeout");
    },
  });
  assert.deepEqual(unavailable, { rows: [], failed: true });
  for (const size of [10, 80]) {
    const rows = Array.from({ length: size }, (_, i) =>
      Array.from({ length: 3 }, (_, n) => ({
        event_id: String(i),
        market_id: i + "-" + n,
        cheap_yes: true,
      })),
    ).flat();
    const seen = new Set();
    for (let tick = 0; tick < 96; tick++) {
      const page = moonFlowPage(rows, tick * IDEAS_MS);
      assert.equal(new Set(page.map((r) => r.event_id)).size, 6);
      page.forEach((r) => seen.add(r.market_id));
    }
    assert.equal(seen.size, rows.length);
  }
}
{
  const label = {
    ...card,
    market: {
      ...card.market,
      eventTitle: "French presidential election",
      title: "Xavier Bertrand",
    },
  };
  const close = {
    ...facts[0],
    key: "close",
    headline: "Xavier Bertrand announces bid for French presidency",
    summary:
      "The French presidential election gained a candidate when Xavier Bertrand filed.",
  };
  const noisy = {
    ...facts[0],
    key: "noisy",
    headline: "PSG match preview in France",
    summary: "A football match in France.",
    eventScope: new Set([card.market.eventId]),
  };
  const rank = moonFactRanker([close, noisy]);
  assert.ok(rank(label, close, 0.43).score > rank(label, noisy, 0.61).score);
  const roundup = {
    ...close,
    key: "roundup",
    headline: "Xavier Bertrand opens a business conference",
    summary:
      "Meanwhile, a French presidential election briefing discussed other candidates.",
  };
  const together = moonFactRanker([close, roundup]);
  assert.ok(
    together(label, close, 0.43).specificity >
      together(label, roundup, 0.63).specificity,
  );
  // Not an exact-text filter: a plausible transformed or indirect account
  // remains eligible for semantic ranking and model judgment.
  assert.ok(together(label, roundup, 0.63).score >= 0.63 * 0.42);
  const bitcoin = {
    ...card,
    market: {
      ...card.market,
      title: "Will Bitcoin reach $100,000?",
      eventTitle: "Bitcoin threshold",
    },
  };
  const right = {
    ...facts[0],
    key: "right",
    headline: "Bitcoin forecast reaches $100,000",
  };
  const wrong = {
    ...facts[0],
    key: "wrong",
    headline: "Bitcoin forecast reaches $150,000",
  };
  const priceRank = moonFactRanker([right, wrong]);
  assert.ok(
    priceRank(bitcoin, right, 0.51).score >
      priceRank(bitcoin, wrong, 0.52).score,
  );
  const valuation = {
    ...card,
    market: {
      ...card.market,
      eventTitle: "Variational FDV above ___ one day after launch?",
      title: "$200M",
    },
  };
  const boxOffice = {
    ...facts[0],
    key: "movie",
    headline: "Film grosses $200M in theaters",
    summary: "Box office sales passed $200M.",
  };
  const company = {
    ...facts[0],
    key: "asset",
    headline: "Variational discloses a $200M FDV target for the launch",
    summary: "Variational said that $200M was its target FDV.",
  };
  const valuationRank = moonFactRanker([boxOffice, company]);
  assert.equal(valuationRank(valuation, boxOffice, 0.6).specificity, 0);
  assert.equal(valuationRank(valuation, boxOffice, 0.6).score, 0.6 * 0.42);
  assert.ok(
    valuationRank(valuation, company, 0.4).score >
      valuationRank(valuation, boxOffice, 0.6).score,
  );
  const impostor = {
    ...boxOffice,
    key: "polaris",
    headline: "Polaris reaches a $200M FDV one day after launch",
  };
  const otherAmount = {
    ...impostor,
    key: "other-amount",
    headline: impostor.headline.replace("$200M", "$150M"),
  };
  const namesTitle = {
    ...valuation,
    market: {
      ...valuation.market,
      eventTitle: "Crypto token launch FDV threshold",
      title: "Will Variational exceed $200M?",
    },
  };
  const namedCompany = {
    ...company,
    key: "named",
    headline: "Variational disclosed a $200M fair value",
    summary: "The company filed its valuation.",
  };
  const namedOtherAmount = {
    ...namedCompany,
    key: "named-other-amount",
    headline: namedCompany.headline.replace("$200M", "$150M"),
  };
  const anchorRank = moonFactRanker([
    impostor,
    otherAmount,
    namedCompany,
    namedOtherAmount,
  ]);
  assert.equal(
    anchorRank(valuation, impostor, 0.56).score,
    anchorRank(valuation, otherAmount, 0.56).score,
  );
  assert.ok(
    anchorRank(namesTitle, namedCompany, 0.5).score >
      anchorRank(namesTitle, namedOtherAmount, 0.5).score,
  );
  assert.ok(
    anchorRank(valuation, namedCompany, 0.46).score >
      anchorRank(valuation, impostor, 0.56).score,
  );
  const semanticOnly = {
    ...company,
    key: "paraphrase",
    url: "https://wire.example.com/paraphrase",
    headline: "A derivatives protocol advances towards public trading",
    summary:
      "Existing participants receive the circulation schedule from the founders.",
  };
  const semanticNews = [
    [namedCompany, 0.46],
    [{ ...impostor, url: "https://wire.example.com/polaris" }, 0.56],
    [{ ...otherAmount, url: "https://wire.example.com/polaris-update" }, 0.56],
    [semanticOnly, 0.95],
  ] as const;
  const finalists = retrievalIdeas(
    [{ card: valuation }],
    new Map([[valuation.market.marketId, [1, 0]]]),
    semanticNews.map(([f, x]) => ({ ...f, vector: [x, Math.sqrt(1 - x * x)] })),
  );
  assert.equal(finalists.length, 3);
  assert.equal(finalists[0]?.evidenceKey, "named");
  assert.ok(finalists.some((i) => i.evidenceKey === "paraphrase"));
  const ipoCard = {
    ...valuation,
    market: {
      ...valuation.market,
      eventTitle: "OpenAI IPO Closing Market Cap",
      title: "750B–1T",
    },
  };
  const namedIpo = {
    ...namedCompany,
    key: "named-ipo",
    headline:
      "OpenAI extends subscriptions after lowering private funding target and delaying IPO",
    summary: "The IPO timing is still uncertain.",
  };
  const competitorIpo = {
    ...namedIpo,
    key: "competitor-ipo",
    headline: "Anthropic reaches a record market cap after IPO",
    summary: "OpenAI is also considering an IPO.",
  };
  const ipoRank = moonFactRanker([namedIpo, competitorIpo]);
  assert.ok(
    ipoRank(ipoCard, namedIpo, 0.68).score >
      ipoRank(ipoCard, competitorIpo, 0.8).score,
  );
  const rental = {
    ...valuation,
    market: {
      ...valuation.market,
      eventTitle: "B300 average rental price in September 2027?",
      title: "Above $28.00",
    },
  };
  const b300 = {
    ...company,
    key: "b300",
    headline: "B300 rent reaches $28.00 in September",
    summary: "An independent provider posted prices.",
  };
  const b200 = {
    ...b300,
    key: "b200",
    headline: b300.headline.replace("B300", "B200"),
  };
  const b200OtherAmount = {
    ...b200,
    key: "b200-other",
    headline: b200.headline.replace("$28.00", "$24.00"),
  };
  const hardwareRank = moonFactRanker([b300, b200, b200OtherAmount]);
  assert.equal(
    hardwareRank(rental, b200, 0.5).score,
    hardwareRank(rental, b200OtherAmount, 0.5).score,
  );
  assert.ok(
    hardwareRank(rental, b300, 0.5).score >
      hardwareRank(rental, b200, 0.5).score,
  );
  const clone = {
    ...idea,
    digest: "another-url",
    facts: [{ ...facts[0], url: "https://wire.example.com/reprint" }],
    score: 0.1,
  };
  assert.deepEqual(dedupeMoonPairs([clone, idea]), [idea]);
  const approvalPair = (verb: string, snippet: string, t: number) => ({
    ...idea,
    digest: verb,
    facts: [
      {
        ...facts[0],
        headline: `Regulator ${verb} Acme launch license`,
        summary: `The federal regulator announced that the Acme launch project ${snippet} proceed under its application.`,
        url: "https://wire.example.com/" + verb,
        publishedAt: iso(now - t),
      },
    ],
  });
  const denial = approvalPair("rejects", "cannot", 120000);
  const approval = approvalPair("approves", "can", 60000);
  assert.equal(
    dedupeMoonPairs([denial, approval], new Set([denial.digest])).length,
    2,
  );
  const alternativeNews = [denial, approval].map((x) => ({
    ...x.facts[0],
    key: x.digest,
    vector: [1, 0],
  }));
  assert.equal(
    retrievalIdeas(
      [{ card }],
      new Map([[card.market.marketId, [1, 0]]]),
      alternativeNews,
    ).length,
    2,
  );
  const news = Array.from({ length: 10 }, (_, i) => ({
    ...facts[0],
    key: String(i),
  }));
  const first = selectMoonReverseNews(news, "G", null);
  assert.deepEqual(
    first.selected.map((n) => n.key),
    ["0", "1", "9", "8"],
  );
  const burst = new Set(["0", "1", "2", "3", "4"]);
  const newBatch = selectMoonReverseNews(news, "G", null, undefined, burst);
  assert.equal(newBatch.freshBatch, true);
  assert.deepEqual(
    newBatch.selected.map((n) => n.key),
    ["0", "1", "2", "9"],
  );
  const delayed = [...news, { ...close, key: "late-vector" }];
  const nextFresh = selectMoonReverseNews(
    delayed,
    "G",
    newBatch.advance(["0", "1", "2", "9"]),
    undefined,
    new Set([...burst, "late-vector"]),
  );
  assert.deepEqual(
    nextFresh.selected.map((n) => n.key),
    ["3", "4", "late-vector", "8"],
  );
  const differentCopy = new Map([
    ["0", "shared"],
    ["1", "shared"],
    ["2", "shared"],
    ["3", "shared"],
  ]);
  assert.equal(
    selectMoonReverseNews(news, "G", null, differentCopy, burst).freshBatch,
    false,
  );
  const second = selectMoonReverseNews(
    [{ ...close, key: "new" }, ...news],
    "G",
    first.advance(["0", "1", "9"]),
  );
  assert.deepEqual(
    second.selected.map((n) => n.key),
    ["new", "2", "8", "7"],
  );
  const completed = first.advance(news.map((n) => n.key));
  assert.equal(selectMoonReverseNews(news, "G", completed).selected.length, 0);
  assert.deepEqual(
    selectMoonReverseNews(news, "G", {
      ...completed,
      routeVersion: undefined,
      archiveAfter: "unchanged-archive-position",
    }).selected.map((n) => n.key),
    ["0", "1", "9", "8"],
  );
  assert.equal(
    selectMoonReverseNews(news, "NEW", second.advance(["new", "2", "8", "7"]))
      .selected[0].key,
    "0",
  );
  const archiveFixture = (keys: string[]) =>
    keys.map((key) => ({ ...facts[0], key }));
  const pageA = archiveFixture(["a", "b", "c", "d", "e"]),
    pageB = archiveFixture(["f", "g", "i", "j", "k"]);
  const a = selectMoonReverseNews(pageA, "scope", null);
  const b = selectMoonReverseNews(
    pageB,
    "scope",
    a.advance(a.selected.map((i) => i.key)),
  );
  const resumed = selectMoonReverseNews(
    pageA,
    "scope",
    b.advance(b.selected.map((i) => i.key)),
  );
  assert.deepEqual(
    resumed.selected.map((i) => i.key),
    ["c"],
  );
  const storyKeys = new Map([
    ["0", "story-a"],
    ["1", "story-a"],
    ["9", "story-a"],
  ]);
  const diverseFacts = selectMoonReverseNews(news, "G", null, storyKeys);
  assert.deepEqual(
    diverseFacts.selected.map((i) => i.key),
    ["0", "2", "8", "7"],
  );
  const duplicateOnly = selectMoonReverseNews(
    news.slice(0, 2),
    "G",
    diverseFacts.advance(["0"]),
    storyKeys,
  );
  assert.deepEqual(
    duplicateOnly.selected.map((i) => i.key),
    ["1"],
  );
  const recovering = selectMoonReverseNews(news, "G", null);
  const scheduled = recovering.advance(["0", "1"], new Set(["0"]));
  assert.equal(scheduled.retry?.[0]?.key, "0");
  const retryRun = selectMoonReverseNews(news, "G", scheduled);
  assert.equal(retryRun.selected.at(-1)?.key, "0");
  assert.equal(retryRun.selected.length, 4);
  const burstRetry = selectMoonReverseNews(
    news,
    "G",
    scheduled,
    undefined,
    new Set(["2", "3", "4"]),
  );
  assert.equal(burstRetry.freshBatch, true);
  assert.deepEqual(
    burstRetry.selected.map((n) => n.key),
    ["2", "3", "4", "0"],
  );
  assert.equal(burstRetry.advance(["2", "3", "4"]).retry?.[0]?.key, "0");
  const withArchive = new Set(["8", "9"]);
  const retryFirst = selectMoonReverseNews(
    news,
    "G",
    scheduled,
    undefined,
    new Set(["2", "3", "4"]),
    withArchive,
  );
  assert.equal(retryFirst.archiveOpportunity, false);
  const archiveNext = selectMoonReverseNews(
    news,
    "G",
    retryFirst.advance(["0", "2", "3", "4"], new Set(), new Set(["0"])),
    undefined,
    new Set(["5", "6", "7"]),
    withArchive,
  );
  assert.equal(archiveNext.archiveOpportunity, true);
  assert.deepEqual(
    archiveNext.selected.map((n) => n.key),
    ["5", "6", "7", "9"],
  );
  assert.equal(archiveNext.advance(["5", "6", "7", "9"]).retry?.[0]?.key, "0");
  assert.equal(retryRun.advance(["0"], new Set(["0"])).retry?.length, 0);
  assert.equal(retryRun.advance([]).retry?.[0]?.key, "0");
  const outsideBand = retryRun.advance(["0"], new Set(), new Set(["0"]));
  const priceMoved = selectMoonReverseNews(news, "G", outsideBand);
  assert.equal(priceMoved.selected.at(-1)?.key, "0");
  assert.equal(priceMoved.advance(["0"]).retry?.length, 0);
  const revised = {
    ...news[0],
    summary: "A previously announced meeting was cancelled.",
  };
  const correction = selectMoonReverseNews(
    [revised, ...news.slice(1)],
    "G",
    scheduled,
  );
  assert.equal(correction.selected.filter((f) => f.key === "0").length, 1);
  assert.equal(correction.selected[0]?.summary, revised.summary);
  const crowded = Array.from({ length: 26 }, (_, i) => ({
    ...facts[0],
    key: String(i),
  }));
  const already = crowded.slice(0, 24),
    oldIds = already.map((f) => f.key);
  const full = selectMoonReverseNews(already, "G", null).advance(
    oldIds,
    new Set(),
    new Set(oldIds),
  );
  const newestFirst = [...crowded.slice(24), ...already];
  const fromFull = selectMoonReverseNews(newestFirst, "G", full);
  const withNew = fromFull.advance(
    ["24", "25", "0"],
    new Set(),
    new Set(["24", "25", "0"]),
  );
  assert.equal(withNew.retry?.length, 24);
  assert.ok(withNew.retry?.some((entry) => entry.key === "24"));
  assert.ok(
    selectMoonReverseNews(newestFirst, "G", withNew).selected.some(
      (f) => f.key === "25",
    ),
  );
  const topIdeas = Array.from({ length: 10 }, (_, i) => ({
    ...idea,
    digest: String(i),
    score: 20 - i,
    card: {
      ...card,
      selection: {
        ...card.selection,
        instrument: card.selection.instrument
          ? { ...card.selection.instrument, tokenId: String(i) }
          : null,
      },
    },
  }));
  const r1 = planMoonTopRefresh(
    [...topIdeas, topIdeas[0]],
    new Set(["0"]),
    7,
    {},
  );
  assert.deepEqual(r1.urgent, ["1", "2", "3", "4"]);
  assert.equal(r1.normal.length, 3);
  const r2 = planMoonTopRefresh(topIdeas, new Set(["0"]), 7, r1);
  assert.deepEqual(r2.urgent, ["5", "6", "7", "8"]);
  assert.ok(!r2.normal.some((x) => r2.urgent.includes(x)));
  assert.equal(
    moonLinkRound(new Set(["moon-link-v1", "moon-link-v1-late"])),
    null,
  );
  assert.equal(
    packMoonLinks(
      [idea, clone, { ...idea, digest: "three" }],
      now,
      () => "same",
    ).length,
    1,
  );
  const sibling = {
    ...clone,
    card: { ...card, market: { ...card.market, marketId: "sibling" } },
  };
  assert.deepEqual(
    packMoonLinks([idea, clone, sibling], now, () => "same"),
    [idea, sibling],
  );
  const distinct = {
    ...clone,
    digest: "distinct",
    card: {
      ...card,
      market: { ...card.market, marketId: "distinct", eventId: "different" },
    },
  };
  assert.deepEqual(
    packMoonLinks([idea, sibling, distinct], now).map((i) => i.digest),
    [idea.digest, distinct.digest, sibling.digest],
  );
  const fresher = {
    ...distinct,
    digest: "novel-story",
    facts: [
      {
        ...facts[0],
        url: "https://wire.example.com/foundry",
        headline: "Foundry announces new chip plant",
        summary: "The facility will open in January.",
      },
    ],
  };
  // Optional overflow must not replace a sendable newly executable pair.
  const repeatedLate = {
    ...distinct,
    card: {
      ...distinct.card,
      market: { ...distinct.card.market, marketId: "late-reprint" },
    },
  };
  assert.deepEqual(
    packLateMoonLinks(
      [sibling, repeatedLate],
      [fresher],
      now,
      (i) => (i === fresher ? "foundry" : "old"),
      new Set(["group:old"]),
    ),
    [sibling, repeatedLate, fresher],
  );
  assert.deepEqual(
    packLateMoonLinks(
      [sibling, fresher],
      [],
      now,
      (i) => (i === fresher ? "foundry" : "old"),
      new Set(["group:old"]),
    ),
    [fresher, sibling],
  );
  const withRules = (i: Idea, tag: string, eventId: string) => ({
    ...i,
    digest: tag,
    card: {
      ...i.card,
      market: {
        ...i.card.market,
        marketId: tag,
        eventId,
        resolutionCondition: tag.repeat(1500),
      },
    },
  });
  const novelA = withRules(idea, "tag-A", "new-event");
  const novelB = withRules(idea, "tag-B", "new-event");
  const repeat = withRules(idea, "repeat", "another-event");
  assert.ok(linkRequest([novelA, novelB], now));
  assert.equal(linkRequest([novelA, novelB, repeat], now), null);
  assert.deepEqual(
    packLateMoonLinks(
      [repeat, novelA, novelB],
      [],
      now,
      (i) => i.digest,
      new Set(["group:repeat"]),
    ),
    [novelA, novelB],
  );
  // Quoting a sibling must not push an unrelated event behind the urgent cap.
  const quoteDistinct = {
    ...topIdeas[9],
    facts: [
      {
        ...facts[0],
        url: "https://wire.example.com/new",
        headline: "Foundry opens new chip facility",
        summary: "The factory opens next month.",
      },
    ],
    card: {
      ...topIdeas[9].card,
      market: { ...topIdeas[9].card.market, eventId: "different" },
    },
  };
  assert.deepEqual(
    planMoonTopRefresh(
      [...topIdeas.slice(0, 9), quoteDistinct],
      new Set(),
      4,
      {},
    ).urgent.slice(0, 2),
    ["0", "9"],
  );
}
{
  const at = Date.now();
  const pass = { owner: "sweep", started: at - 1000 };
  const queue = new Map<string, string>();
  const used: string[] = [];
  const asked: string[][] = [];
  let lease = "";
  const store = {
    claim: async (owner: string) => {
      lease = owner;
      return true;
    },
    get: async (k: string) => queue.get(k) ?? null,
    mGet: async (_keys: string[]) => ["pid", pass.owner, lease],
    release: async () => true,
    admit: async () => true,
    settle: async () => true,
    put: async (_owner: string, k: string, v: string) => {
      queue.set("discovery:moonshots:v1:" + k, v);
      return true;
    },
  };
  const deps = {
    store: async () => store,
    admit: async (
      _db: unknown,
      _at: number,
      _digest: string,
      _budget: number,
      _pass: number,
      _calls: number,
      story: string,
    ) => {
      used.push(story);
      return "admitted";
    },
    cancel: async () => {
      throw Error("no cancellation expected");
    },
    settleCost: async () => {},
    link: async (i: Idea[]) => {
      asked.push(i.map((x) => x.digest));
      return { links: i.map(() => null), costMicros: 10 };
    },
    judge: async () => {
      throw Error("no book should reach editor");
    },
  };
  const pair = (digest: string) => ({
    ...idea,
    digest,
    card: {
      ...card,
      market: { ...card.market, marketId: `polymarket:${digest}` },
    },
    quote: { bid: "0.028", ask: "0.03", asOf: iso(Date.now()) },
  });
  const early = pair("early"),
    earlyTwo = pair("early-two"),
    overflow = pair("overflow"),
    late = pair("late"),
    after = pair("after");
  const dispatch = (
    intake: Idea[],
    refreshIntake?: () => Promise<Idea[]>,
    overrides: {
      enabled?: () => Promise<boolean>;
      confirm?: (i: Idea[]) => Promise<boolean>;
    } = {},
  ) =>
    dispatchMoonEditorial(
      {
        poolId: "pid",
        pass,
        ideas: intake,
        intake,
        refreshIntake,
        ready: [],
        db: {
          query: async () => ({
            rows: [
              {
                pass_ms: pass.started,
                pass_calls: used.length,
                pass_stories: [...used],
                charged_micros: used.length * 10,
              },
            ],
          }),
        } as never,
        signal: new AbortController().signal,
        key: "fixture",
        enabled: overrides.enabled ?? (async () => true),
        confirm: overrides.confirm ?? (async () => true),
        policy: async () => ({
          effective: DEFAULT_MOONSHOTS_POLICY,
          invalidOverride: false,
        }),
      },
      deps as never,
    );
  await dispatch([early, earlyTwo, overflow]);
  // The cheap overflow was eligible but not sent. Do not spend the reserved
  // second round until a late candidate arrives; then use spare capacity.
  await dispatch([early, earlyTwo, overflow]);
  assert.equal(asked.length, 1);
  const tooLarge = pair("oversized-late");
  tooLarge.card.market.resolutionCondition = "A".repeat(24_000);
  await dispatch([overflow, tooLarge]);
  assert.equal(asked.length, 1);
  const fades = pair("fades-before-reserve");
  await dispatch([overflow, fades], undefined, {
    enabled: async () => {
      fades.quote.asOf = iso(Date.now() - 65_000);
      return true;
    },
  });
  assert.equal(asked.length, 1);
  await dispatch(
    [early, earlyTwo, overflow, { ...late, quote: undefined }],
    async () => [late],
  );
  await dispatch([early, late, after]);
  assert.deepEqual(asked, [
    [early.digest, earlyTwo.digest],
    [late.digest, overflow.digest],
  ]);
  assert.deepEqual(used, ["moon-link-v1", "moon-link-v1-late"]);
  // An optional pair whose confirmation changed cannot block the late pair.
  used.length = 1;
  await dispatch([overflow, late], undefined, {
    confirm: async (batch) => !batch.includes(overflow),
  });
  assert.deepEqual(asked.at(-1), [late.digest]);
  assert.equal(used.length, 2);
  // During a rolling upgrade the old marker can't prove who was actually sent.
  queue.set(
    "discovery:moonshots:v1:link-sent:" + pass.started,
    JSON.stringify([early, earlyTwo, overflow].map(moonLinkKey)),
  );
  used.length = 1;
  await dispatch([early, earlyTwo, overflow, late]);
  assert.deepEqual(asked.at(-1), [late.digest]);
}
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
  const atMax = {
    ...ideas[0],
    quote: { bid: "0.049", ask: "0.05", asOf: iso(now) },
  };
  assert.ok(moonTopEligible(atMax, now));
  assert.ok(
    !moonTopEligible(
      { ...atMax, quote: { ...atMax.quote, ask: "0.050001" } },
      now,
    ),
  );
  assert.deepEqual(
    classifyMoonSides([atMax], new Map(), now).byEvent[card.market.eventId]
      .depth,
    [card.selection.instrument?.tokenId],
  );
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
            k.includes(":evidence-url:")
              ? '{"id":"correction"}'
              : k.endsWith(":correction")
                ? null
                : cached,
          ),
      },
      [ideas[0]],
      now,
    ),
    [],
  );
  const published = { ...ideas[0], link: "attention" as const };
  const revision = (changes: Record<string, unknown>, id = "correction") => ({
    mGet: async (keys: string[]) =>
      keys.map((k) =>
        k.includes(":evidence-url:")
          ? JSON.stringify({ id })
          : k.endsWith(":" + id)
            ? JSON.stringify({ ...JSON.parse(cached), ...changes })
            : null,
      ),
  });
  const repackaged = revision({
    sourceUrl: facts[0].url + "?utm_source=archive",
    headline: " " + facts[0].headline + " ",
    summary: facts[0].summary.replaceAll(" ", " \n  "),
  });
  const [kept] = await confirmedPreviousMoonIdeas(repackaged, [published], now);
  assert.equal(kept.digest, published.digest);
  assert.equal(kept.link, "attention");
  assert.equal(kept.evidenceKey, "correction");
  assert.deepEqual(kept.facts, published.facts);
  const repackagedFact = {
    ...published.facts[0],
    url: published.facts[0].url + "?utm_source=archive",
  };
  const rediscovered = {
    ...kept,
    digest: ideaDigest(kept.card, [repackagedFact]),
    facts: [repackagedFact],
    score: 100,
  };
  assert.equal(rediscovered.digest, published.digest);
  const legacyFact = published.facts[0].url + "?utm_source=old-bundle";
  const exact = kept.card;
  const legacy = {
    ...kept,
    facts: [{ ...kept.facts[0], url: legacyFact }],
    digest: createHash("sha256")
      .update(
        JSON.stringify([
          REVISION,
          identity(exact),
          exact.market.eventTitle,
          exact.market.title,
          exact.market.resolutionCondition,
          exact.selection.outcomeLabel,
          exact.timing,
          [
            [
              legacyFact,
              kept.facts[0].headline,
              kept.facts[0].summary,
              kept.facts[0].publishedAt,
            ],
          ],
        ]),
      )
      .digest("hex"),
  };
  assert.notEqual(legacy.digest, rediscovered.digest);
  assert.equal(moonIdeaMatches(exact, legacy), true);
  assert.deepEqual(
    mergeMoonSourceCandidates([legacy], [rediscovered]).map((i) => i.digest),
    [legacy.digest],
  );
  let reads = 0;
  assert.deepEqual(
    await confirmedPreviousMoonIdeas(
      {
        mGet: async (keys) => {
          reads++;
          return keys.map((k) =>
            k.includes(":evidence-url:")
              ? JSON.stringify({ id: reads === 1 ? "new-copy" : "retracted" })
              : cached,
          );
        },
      },
      [published],
      now,
    ),
    [],
  );
  assert.equal(reads, 2);
  // Both a new revision ID and a summary overwritten under the same ID
  // invalidate public reuse and enqueue a new exact-side identity to assess.
  for (const id of ["correction", "concrete"]) {
    const updated = revision(
      { summary: "The announced meeting was cancelled." },
      id,
    );
    const replacement = (
      await reconcilePreviousMoonIdeas(updated, [published], now)
    ).get(published.digest);
    assert.ok(replacement?.revised);
    assert.equal(replacement.idea.sourceRevised, true);
    assert.notEqual(replacement.idea.digest, published.digest);
    assert.equal(identity(replacement.idea.card), identity(published.card));
    assert.equal(replacement.idea.link, undefined);
    assert.equal(dedupeMoonPairs([published, replacement.idea]).length, 2);
    assert.deepEqual(
      await confirmedPreviousMoonIdeas(updated, [published], now),
      [],
    );
  }
  for (const change of [
    { confirmation: "developing" },
    { sourceUrl: "https://other.example.com/story" },
    { publishedAt: iso(now + 1000) },
  ]) {
    assert.equal(
      (await reconcilePreviousMoonIdeas(revision(change), [published], now))
        .size,
      0,
    );
  }
  const request = linkRequest(ideas, now);
  assert.ok(request);
  const labeled = ["Oslo", "Stockholm"].map((city, i) => ({
    ...card,
    market: {
      ...card.market,
      eventTitle: "Nordic peace summit",
      title: "Which city will host the summit?",
    },
    selection: {
      ...card.selection,
      side: i ? ("NO" as const) : ("YES" as const),
      outcomeLabel: city,
    },
  }));
  const venues = ["Oslo", "Stockholm"].map((city) => ({
    ...facts[0],
    key: city,
    url: `https://wire.example.com/${city}`,
    headline: `${city} bids to host the Nordic peace summit`,
    vector: [1, 0],
  }));
  const sideIdeas = retrievalIdeas(
    labeled.map((card) => ({ card })),
    new Map([[card.market.marketId, [1, 0]]]),
    venues,
  );
  assert.equal(
    sideIdeas.find((i) => i.card.selection.side === "YES")?.evidenceKey,
    "Oslo",
  );
  assert.equal(
    sideIdeas.find((i) => i.card.selection.side === "NO")?.evidenceKey,
    "Stockholm",
  );
  const question = JSON.parse(request);
  assert.match(question.state.policy, /deadline under 7 days/);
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
      market: { ...card.market, resolutionCondition: "A".repeat(24_000) },
    },
  };
  assert.deepEqual(
    packMoonLinks(
      [...Array.from({ length: 12 }, () => oversized), ideas[0]],
      now,
    ),
    [ideas[0]],
  );
  const broadRules = Array.from({ length: 10 }, (_, n) => ({
    ...ideas[0],
    digest: `long-rule-${n}`,
    card: {
      ...card,
      market: {
        ...card.market,
        marketId: `contract-${n}`,
        eventId: `event-${n}`,
        resolutionCondition: `Rule ${n}: ${"a".repeat(1_100)}`,
      },
    },
  }));
  const wide = packMoonLinks(broadRules, now);
  assert.equal(wide.length, 10);
  assert.ok(Buffer.byteLength(linkRequest(wide, now) ?? "") > 16_000);
  const withRules = (resolutionCondition: string) => ({
    ...ideas[0],
    card: { ...card, market: { ...card.market, resolutionCondition } },
  });
  const framing = Buffer.byteLength(linkRequest([withRules("")], now) ?? "");
  const boundary = "é" + "a".repeat(24_000 - framing - 2);
  assert.equal(
    Buffer.byteLength(linkRequest([withRules(boundary)], now) ?? ""),
    24_000,
  );
  assert.equal(linkRequest([withRules(boundary + "a")], now), null);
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
        answers: { p0: answer("attention"), p1: answer("context_only_fact") },
      }),
  );
  assert.deepEqual(response.links, ["attention", "context_only_fact"]);
  assert.equal(response.costMicros, 160);
  assert.equal(moonLinkAccepted(readMoonLink('{"link":"attention"}')), true);
  assert.equal(
    moonLinkAccepted(readMoonLink('{"link":"context_only"}')),
    false,
  );
  assert.equal(
    moonLinkAccepted(readMoonLink('{"link":"context_only_fact"}')),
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
  const slots = moonApprovalSlots();
  assert.ok(slots.claim("same instrument", false)); // accepted alternate already showing
  assert.ok(slots.claim("same instrument", true)); // corrected evidence can still reach Sol
  assert.equal(slots.claim("same instrument", true), false);
  assert.equal(slots.claim("same instrument", false), false);
  assert.ok(slots.claim("different instrument", false));
}
{
  const cutoff = "2027-04-04T00:00:00.000Z";
  const row = (n: number) => ({ volume_cursor: "3.25", market_id: "m" + n });
  const calls: { params: unknown[]; limit: number }[] = [];
  const emit = (sql: string, a: unknown[], timeout?: number) => {
    assert.equal(timeout, 15_000);
    const limit = Number(/LIMIT (30|120)\b/.exec(sql)?.[1]);
    assert.ok(limit === 30 || limit === 120);
    calls.push({ params: a, limit });
    const previous = typeof a[1] === "string" ? Number(a[1].slice(1)) : 0;
    return Array.from({ length: limit }, (_, n) => row(previous + n + 1));
  };
  const normal = await readMoonMarketPage(
    { query: async (sql, a, timeout) => emit(sql, a, timeout) },
    null,
    cutoff,
  );
  assert.deepEqual(normal, {
    rows: Array.from({ length: 360 }, (_, n) => row(n + 1)),
    cursor: { volume: "3.25", id: "m360" },
    timedOut: false,
  });
  assert.deepEqual(
    calls.map((x) => x.limit),
    [120, 120, 120],
  );
  calls.length = 0;
  const read = async (sql: string, a: unknown[], timeout?: number) => {
    const result = emit(sql, a, timeout);
    if (calls.length === 2 || calls.length === 4)
      throw Object.assign(Error("timeout"), { code: "57014" });
    return result;
  };
  const page = await readMoonMarketPage({ query: read }, null, cutoff);
  assert.deepEqual(calls, [
    { params: [null, null, cutoff], limit: 120 },
    { params: ["3.25", "m120", cutoff], limit: 120 },
    { params: ["3.25", "m120", cutoff], limit: 30 },
    { params: ["3.25", "m150", cutoff], limit: 30 },
  ]);
  assert.deepEqual(page, {
    rows: Array.from({ length: 150 }, (_, n) => row(n + 1)),
    cursor: { volume: "3.25", id: "m150" },
    timedOut: true,
  });
  const next = await readMoonMarketPage(
    {
      query: async (_sql, a) => {
        assert.deepEqual(a, ["3.25", "m150", cutoff]);
        return [row(151)];
      },
    },
    page.cursor,
    cutoff,
  );
  assert.deepEqual(next, { rows: [row(151)], cursor: null, timedOut: false });
  let attempts = 0;
  const neverRead = await readMoonMarketPage(
    {
      query: async () => {
        attempts++;
        throw Object.assign(Error("timeout"), { code: "57014" });
      },
    },
    page.cursor,
    cutoff,
  );
  assert.deepEqual(neverRead, {
    rows: [],
    cursor: page.cursor,
    timedOut: true,
  });
  assert.equal(attempts, 2);
}
{
  const row = (id: string) => ({
    market_id: id,
    event_id: "event-" + id,
    cheap_yes: true,
    volume_cursor: "100",
  });
  const catalog = Array.from({ length: 72 }, (_, n) => row(`m${n + 1}`));
  const priority = [
    catalog[0],
    ...Array.from({ length: 39 }, (_, n) => row(`p${n + 1}`)),
  ];
  const page = {
    rows: catalog,
    cursor: { volume: "100", id: "m72" },
    timedOut: false,
  };
  const ordinary = selectMoonCatalogPage(page, []);
  assert.equal(ordinary.picked.length, 64);
  assert.deepEqual(ordinary.cursor, { volume: "100", id: "m64" });
  assert.equal(ordinary.priorityCount, 0);
  const combined = selectMoonCatalogPage(page, priority);
  const flowPage = selectMoonCatalogPage(page, priority, [
    row("f1"),
    row("f2"),
    row("p1"),
  ]);
  assert.equal(flowPage.picked.length, 64);
  assert.equal(flowPage.priorityCount, 32);
  assert.equal(flowPage.picked[0].market_id, "f1");
  assert.equal(new Set(flowPage.picked.map((r) => r.market_id)).size, 64);
  assert.deepEqual(flowPage.cursor, combined.cursor);
  assert.equal(combined.priorityCount, 32);
  assert.equal(combined.picked.length, 64);
  assert.equal(new Set(combined.picked.map((r) => r.market_id)).size, 64);
  assert.ok(combined.walkedIds.has("m1"));
  assert.ok(combined.walkedIds.has("m33"));
  assert.ok(!combined.walkedIds.has("p1"));
  assert.ok(!combined.walkedIds.has("m34"));
  assert.deepEqual(combined.cursor, { volume: "100", id: "m33" });
  assert.equal(combined.picked.at(-1)?.market_id, combined.cursor.id);
  assert.ok(combined.picked.every((r) => r.market_id !== "m34"));
  assert.deepEqual(
    selectMoonCatalogPage(
      { rows: [], cursor: page.cursor, timedOut: true },
      priority,
    ).cursor,
    page.cursor,
  );
  const cutoff = "2027-04-04T00:00:00.000Z";
  let queries = 0;
  const repo = {
    query: async (sql: string, args: unknown[], timeout = 0) => {
      queries++;
      assert.match(sql, /LIMIT 240\b/);
      assert.deepEqual(args, [null, null, cutoff]);
      assert.equal(timeout, 15_000);
      return priority;
    },
  };
  assert.deepEqual(await readMoonPriorityPage(repo, null, cutoff), {
    rows: [],
    failed: false,
  });
  assert.equal(queries, 0);
  assert.deepEqual(await readMoonPriorityPage(repo, page.cursor, cutoff), {
    rows: priority,
    failed: false,
  });
  assert.equal(queries, 1);
  const failed = await readMoonPriorityPage(
    {
      query: async () => {
        throw Object.assign(Error("timeout"), { code: "57014" });
      },
    },
    page.cursor,
    cutoff,
  );
  assert.deepEqual(failed, { rows: [], failed: true });
  assert.deepEqual(selectMoonCatalogPage(page, failed.rows), ordinary);
}
{
  const generation = LEGACY_EMBEDDING_GENERATION;
  const cutoff = "2027-04-04T00:00:00.000Z";
  const old = Array.from({ length: 8 }, (_, i) => `market:${i}`);
  const event = Array.from({ length: 40 }, (_, i) => `event:${i}`);
  const reader = {
    relatedPolymarket: async () => old,
    relatedPolymarketEvents: async () => [event[0], ...event],
  };
  const repo = {
    query: async (sql: string, args: unknown[], timeout = 0) => {
      assert.match(
        sql,
        /ORDER BY market_pick\.family_pick, family\.topic_rank/,
      );
      assert.deepEqual(args, [event.slice(0, 32), cutoff]);
      assert.equal(timeout, 15_000);
      return [...old.slice(0, 1), "rsa", "ipo", "other", "alternate"].map(
        (id) => ({ id }),
      );
    },
  };
  const found = await moonReverseLookup(reader, repo, generation, [1], cutoff);
  assert.deepEqual(found, {
    ids: ["rsa", "ipo", "other", "alternate", ...old.slice(0, 4)],
    eventMatches: 4,
    partial: false,
  });
  const overlap = await moonReverseLookup(
    reader,
    {
      query: async () =>
        [...old.slice(0, 4), "rsa", "ipo", "other", "alternate"].map((id) => ({
          id,
        })),
    },
    generation,
    [1],
    cutoff,
  );
  assert.deepEqual(overlap, found);
  const unavailable = async () => {
    throw Error("deadline");
  };
  assert.deepEqual(
    await moonReverseLookup(
      reader,
      { query: unavailable },
      generation,
      [1],
      cutoff,
    ),
    { ids: old, eventMatches: 0, partial: true },
  );
  assert.deepEqual(
    await moonReverseLookup(
      { ...reader, relatedPolymarket: unavailable },
      repo,
      generation,
      [1],
      cutoff,
    ),
    {
      ids: [old[0], "rsa", "ipo", "other", "alternate"],
      eventMatches: 5,
      partial: true,
    },
  );
  await assert.rejects(
    moonReverseLookup(
      { ...reader, relatedPolymarket: unavailable },
      { query: unavailable },
      generation,
      [1],
      cutoff,
    ),
    /deadline/,
  );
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
{
  const row = (market: string, side: "YES" | "NO", overrides = {}) => ({
    ...nativeRow,
    title: "Test contract with exact condition",
    description:
      "This market will resolve to Yes if Acme files for a merger by June 30, 2027.",
    event_id: "polymarket:42",
    event_title: "Acme merger",
    id: "polymarket:" + market,
    side,
    token_id: market + (side === "YES" ? "1" : "2"),
    metadata: {
      polymarketProtocol: resolvePolymarketMarketAssets({
        version: "v1",
        conditionId: "0x" + "1".repeat(64),
        clobTokenIds: [market + "1", market + "2"],
        outcomes: ["Yes", "No"],
      }),
    },
    best_bid: "0.019",
    best_ask: "0.02",
    quote_at: iso(now),
    pm_accepting_orders: true,
    ...overrides,
  });
  const yes = row("161", "YES"),
    no = row("161", "NO");
  const later = row("162", "NO", { event_id: "polymarket:43" });
  const sides = [yes, no, later].flatMap((raw) => {
    const c = moonCandidate(raw, now);
    return c
      ? [{ card: c.card, quote: moonQuote(raw, c.card.quote.asOf) }]
      : [];
  });
  const covered = { ...idea, card: sides[0].card };
  const flowOnly = moonResearchPriority(
    [],
    new Set(["polymarket:162/NO"]),
    now,
    new Set(),
    sides,
  );
  assert.deepEqual([...flowOnly.activity], [identity(sides[2].card)]);
  assert.equal(
    buildMoonshotSearchSeeds(sides, [], [], now, flowOnly)[0].marketId,
    "polymarket:162",
  );
  assert.deepEqual(
    buildMoonshotSearchSeeds([sides[0]], [covered], [covered], now),
    [],
  );
  const seeds = buildMoonshotSearchSeeds(sides, [covered], [covered], now);
  assert.deepEqual(
    seeds.map((x) => [x.marketId, x.side]),
    [
      ["polymarket:161", "NO"],
      ["polymarket:162", "NO"],
    ],
  );
  const packed = JSON.stringify({ written: now, searchSeeds: seeds });
  const repo = {
    marketCards: async (ids: string[]) => {
      assert.deepEqual(ids, ["polymarket:161", "polymarket:162"]);
      return [yes, no, later];
    },
  };
  const targets = await readMoonshotSearchTargets(packed, repo, now, 3);
  assert.equal(targets[0].rules, no.description);
  assert.equal(targets[0].cutoff, "2027-07-01T00:00:00.000Z");
  assert.equal(targets[0].side, "NO");
  assert.equal(
    (
      await readMoonshotSearchTargets(
        packed,
        repo,
        now,
        1,
        new Set(),
        new Set([no.id]),
      )
    )[0]?.marketId,
    later.id,
  );
  const reject = {
    marketCards: async () => [
      row("161", "NO", { best_ask: "0.08" }),
      row("162", "NO", {
        event_id: "polymarket:43",
        pm_accepting_orders: false,
      }),
    ],
  };
  assert.deepEqual(await readMoonshotSearchTargets(packed, reject, now, 3), []);
  assert.deepEqual(
    await readMoonshotSearchTargets(packed, repo, now + 2 * IDEAS_MS, 3),
    [],
  );
  assert.deepEqual(
    await readMoonshotSearchTargets("invalid", repo, now, 3),
    [],
  );
  assert.deepEqual(
    [15, 16, 32, 48, 96].map(moonshotSearchSlots),
    [0, 1, 2, 3, 3],
  );
  const prompt = moonshotSearchPrompt(targets[0], 10);
  assert.ok(prompt.includes(no.description));
  assert.ok(prompt.includes('"side":"NO"'));
  assert.match(prompt, /NO_EVIDENCE/);
  const nodeId = moonshotSearchNodeId(no.id, "NO");
  assert.deepEqual(readMoonshotSearchNode(nodeId), {
    marketId: no.id,
    side: "NO",
  });
  assert.equal(readMoonshotSearchNode("ordinary:node"), null);
  // Focused news can reach the exact side even with an empty KNN result
  // and a market outside the volume page and the map.
  const generation = LEGACY_EMBEDDING_GENERATION;
  const vector = [1, ...Array(generation.dimensions - 1).fill(0)];
  const f = {
    ...facts[0],
    sourceUrl: facts[0].url,
    nodeId,
    confirmation: "confirmed",
    capturedAt: iso(now - 1000),
  };
  const publicId = "exact-source";
  const focusId = moonFocusedEvidenceId(publicId);
  const focusVersion = JSON.stringify({ id: focusId, run: 2 });
  const olderPublicVersion = JSON.stringify({ id: publicId, run: 1 });
  const publicCorrection = JSON.stringify({ id: publicId, run: 3 });
  assert.notEqual(moonEvidenceDocKey(focusId), moonEvidenceDocKey(publicId));
  assert.notEqual(
    moonEvidenceEmbeddingKey("prefix", focusId),
    moonEvidenceEmbeddingKey("prefix", publicId),
  );
  assert.notEqual(
    moonEvidenceUrlKey(focusId, f.sourceUrl),
    moonEvidenceUrlKey(publicId, f.sourceUrl),
  );
  assert.equal(moonEvidenceRevisionKeys(publicId, f.sourceUrl).length, 1);
  assert.equal(
    selectMoonEvidenceRevision([focusVersion, olderPublicVersion]),
    focusVersion,
  );
  assert.equal(
    selectMoonEvidenceRevision([focusVersion, publicCorrection]),
    publicCorrection,
  );
  const routed = await collectMoonRetrieval(
    {
      get: async () => null,
      mGet: async (keys) =>
        keys.map((k) =>
          k === moonEvidenceDocKey(focusId)
            ? JSON.stringify(f)
            : k ===
                moonEvidenceEmbeddingKey(
                  embeddingCachePrefix(generation),
                  focusId,
                )
              ? JSON.stringify(vector)
              : k === moonEvidenceUrlKey(focusId, f.sourceUrl)
                ? focusVersion
                : k === moonEvidenceUrlKey(publicId, f.sourceUrl)
                  ? olderPublicVersion
                  : null,
        ),
      newsPage: async (key) =>
        key === MOON_FOCUS_NEWS_INDEX ? [[focusId], []] : [[], []],
      marketVectors: async (keys) =>
        keys.map(() => embeddingVectorBuffer(vector, generation)),
      relatedPolymarket: async () => [],
    },
    {
      query: async () => [],
      marketCards: async (ids: string[]) => {
        assert.deepEqual(ids, [no.id]);
        return [yes, no];
      },
    },
    null,
    now,
  );
  assert.deepEqual(
    routed.ideas.map((i) => [i.card.market.marketId, i.card.selection.side]),
    [[no.id, "NO"]],
  );
  assert.ok(routed.ideas.every((i) => !("link" in i)));
}
for (const flag of [null, undefined])
  assert.equal(
    moonCandidate({ ...nativeRow, pm_accepting_orders: flag }, now)
      ?.acceptanceUnknown,
    true,
  );
{
  const row = (id: string, side: "YES" | "NO", ask?: string) => ({
    ...nativeRow,
    id: `polymarket:${id}`,
    event_id: "polymarket:family",
    event_title: "Shipping activity through the strait",
    side,
    token_id: `${id}${side === "YES" ? "1" : "2"}`,
    metadata: {
      polymarketProtocol: resolvePolymarketMarketAssets({
        version: "v1",
        conditionId: "0x" + "1".repeat(64),
        clobTokenIds: [`${id}1`, `${id}2`],
        outcomes: ["Yes", "No"],
      }),
    },
    pm_accepting_orders: true,
    best_bid: ask ? (ask === "0.99" ? "0.98" : "0.019") : null,
    best_ask: ask ?? null,
    quote_at: iso(now),
  });
  const sourceCard = moonCandidate(row("123", "YES", "0.02"), now);
  assert.ok(sourceCard);
  const f = {
    ...facts[0],
    headline: "Port authority suspends ship transits",
    summary:
      "The port authority announced a temporary suspension after a collision.",
  };
  const seed = {
    card: baseCard.parse(sourceCard.card),
    facts: [f],
    evidenceKey: "route-fact",
    score: 0.6,
    digest: ideaDigest(baseCard.parse(sourceCard.card), [f]),
  };
  const candidateRows = [
    row("123", "YES", "0.02"),
    row("123", "NO", "0.02"),
    row("124", "YES"),
    row("124", "NO"),
    row("125", "YES", "0.99"),
    row("126", "NO"),
    row("127", "YES", "0.02"),
    row("128", "YES"),
  ];
  const terminal = moonCandidate(candidateRows[6], now);
  assert.ok(terminal);
  const terminalDigest = ideaDigest(baseCard.parse(terminal.card), [f]);
  const cached = moonCandidate(candidateRows[5], now);
  assert.ok(cached);
  const cachedDigest = ideaDigest(baseCard.parse(cached.card), [f]);
  const routedKey = (digest: string) => "j:" + moonLinkKey({ ...seed, digest });
  const doc = (fact: typeof f) =>
    JSON.stringify({ ...fact, sourceUrl: fact.url, confirmation: "confirmed" });
  const vector = JSON.stringify([
    1,
    ...Array(LEGACY_EMBEDDING_GENERATION.dimensions - 1).fill(0),
  ]);
  const evidence = new Map([[seed.evidenceKey, f]]);
  let queries = 0;
  const args = {
    reader: {
      mGet: async (keys: string[]) =>
        keys[0]?.startsWith("ai:map_search:v1:evidence:")
          ? (() => {
              const key = keys[0].split(":").at(-1) ?? "";
              const fact = evidence.get(key);
              return fact
                ? [doc(fact), JSON.stringify({ id: key }), vector]
                : [null, null, null];
            })()
          : keys.map((k) =>
              k === routedKey(terminalDigest)
                ? '{"link":"context_only_fact"}'
                : k === routedKey(cachedDigest)
                  ? '{"link":"attention"}'
                  : null,
            ),
      relatedPolymarket: async () => [],
      relatedPolymarketEvents: async () => ["polymarket:neighbors"],
    },
    repo: {
      query: async (sql: string, params: unknown[], timeout?: number) => {
        queries++;
        assert.equal(sql, MOON_REROUTE_EVENT_SQL);
        assert.deepEqual(params, [
          ["polymarket:family", "polymarket:neighbors"],
          iso(now + 7 * DAY),
        ]);
        assert.equal(timeout, 15_000);
        return candidateRows.slice(2, 7).map((r) => ({ id: r.id }));
      },
      marketCards: async (ids: string[]) =>
        candidateRows.filter((r) => ids.includes(r.id)),
    },
    generation: LEGACY_EMBEDDING_GENERATION,
    seeds: [seed, { ...seed }],
    receipts: [],
    linkPrefix: "j:",
    now,
  };
  const out = await collectMoonReroutes(args);
  assert.deepEqual(readMoonRerouteHint(JSON.stringify(seed)), [seed]);
  assert.deepEqual(readMoonRerouteHint('{"digest":"incomplete"}'), []);
  assert.equal(out.attempted, 1);
  assert.equal(queries, 1);
  assert.equal(out.receipts.length, 1);
  assert.deepEqual(
    out.ideas.map((i) => [i.card.market.marketId, i.card.selection.side]),
    [
      ["polymarket:123", "NO"],
      ["polymarket:124", "NO"],
      ["polymarket:126", "NO"],
    ],
  );
  assert.ok(
    out.ideas.every(
      (i) =>
        i.rerouted && i.facts[0] === f && i.evidenceKey === seed.evidenceKey,
    ),
  );
  assert.equal(out.ideas.filter((i) => moonTopEligible(i, now)).length, 1);
  assert.equal(
    (await collectMoonReroutes({ ...args, receipts: out.receipts })).attempted,
    0,
  );
  const missing = await collectMoonReroutes({
    ...args,
    reader: { ...args.reader, mGet: async () => [null, null, null] },
  });
  assert.equal(missing.ideas.length, 0);
  assert.equal(missing.pending.length, 0);
  const missingVector = await collectMoonReroutes({
    ...args,
    reader: {
      ...args.reader,
      mGet: async () => [
        doc(f),
        JSON.stringify({ id: seed.evidenceKey }),
        null,
      ],
    },
  });
  assert.deepEqual(missingVector.pending, [{ seed, retried: true }]);
  assert.equal(missingVector.receipts.length, 0);
  const noCapacity = await collectMoonReroutes({
    ...args,
    alternateCapacity: 0,
  });
  assert.deepEqual(noCapacity.pending, [{ seed, retried: false }]);
  assert.equal(noCapacity.attempted, 0);
  assert.equal(
    (await collectMoonReroutes({ ...args, seeds: [out.ideas[0]] })).attempted,
    0,
  );
  assert.equal(queries, 1);
  for (const alternateCapacity of [1, 2]) {
    const partialCapacity = await collectMoonReroutes({
      ...args,
      alternateCapacity,
    });
    assert.equal(partialCapacity.attempted, 1);
    assert.equal(partialCapacity.ideas.length, alternateCapacity);
    assert.equal(partialCapacity.receipts.length, 0);
    assert.equal(partialCapacity.pending[0].issued?.length, alternateCapacity);
    const tail = await collectMoonReroutes({
      ...args,
      seeds: [],
      pending: partialCapacity.pending,
      alternateCapacity: 3,
    });
    assert.equal(tail.receipts.length, 1);
    assert.equal(tail.ideas.length, 3 - alternateCapacity);
    assert.ok(
      tail.ideas.every(
        (i) => !partialCapacity.pending[0].issued?.includes(i.digest),
      ),
    );
  }
  const known = await collectMoonReroutes({
    ...args,
    alternateCapacity: 1,
    excludedAlternates: new Set([out.ideas[0].digest]),
  });
  assert.equal(known.ideas.length, 1);
  assert.notEqual(known.ideas[0].digest, out.ideas[0].digest);
  const temporary = await collectMoonReroutes({
    ...args,
    repo: {
      ...args.repo,
      query: async () => {
        throw Error("timeout");
      },
    },
  });
  assert.deepEqual(temporary.pending, [{ seed, retried: true }]);
  assert.equal(temporary.receipts.length, 0);
  assert.deepEqual(
    (
      await collectMoonReroutes({
        ...args,
        seeds: [],
        pending: temporary.pending,
      })
    ).ideas,
    out.ideas,
  );
  const partial = await collectMoonReroutes({
    ...args,
    reader: {
      ...args.reader,
      relatedPolymarket: async () => {
        throw Error("Qwen timeout");
      },
    },
  });
  assert.equal(partial.ideas.length, 0);
  assert.equal(partial.receipts.length, 0);
  assert.deepEqual(partial.pending, [{ seed, retried: true }]);
  const staleOpposite = {
    ...row("123", "NO", "0.99"),
    quote_at: iso(now - 120_000),
  };
  const stale = await collectMoonReroutes({
    ...args,
    repo: { ...args.repo, marketCards: async () => [staleOpposite] },
  });
  assert.equal(stale.ideas.length, 1);
  assert.equal(moonTopEligible(stale.ideas[0], now), false);
  const freshCostly = await collectMoonReroutes({
    ...args,
    repo: { ...args.repo, marketCards: async () => [row("123", "NO", "0.99")] },
  });
  assert.equal(freshCostly.ideas.length, 0);
  const extras = [
    {
      ...f,
      headline: "Minister suspends highway patrols",
      summary: "All patrols stood down after a budget freeze.",
    },
    {
      ...f,
      headline: "Bank chief resigns",
      summary: "The bank board appointed an interim governor.",
    },
  ].map((fact, n) => {
    const key = `archive-${n}`;
    const article = { ...fact, url: new URL(key, f.url).href };
    evidence.set(key, article);
    return {
      ...seed,
      evidenceKey: key,
      facts: [article],
      digest: ideaDigest(seed.card, [article]),
    };
  });
  const full = await collectMoonReroutes({ ...args, seeds: [seed, ...extras] });
  assert.equal(full.attempted, 2);
  assert.equal(full.pending.length, 1);
  const rotated = await collectMoonReroutes({
    ...args,
    seeds: [],
    pending: full.pending,
    receipts: full.receipts,
  });
  assert.equal(rotated.attempted, 1);
  assert.equal(rotated.pending.length, 0);
  assert.equal(rotated.receipts.length, 3);
  const tight = await collectMoonReroutes({
    ...args,
    seeds: [seed, ...extras],
    alternateCapacity: 2,
  });
  assert.equal(tight.attempted, 2);
  assert.equal(tight.ideas.length, 2);
  assert.equal(new Set(tight.ideas.map((i) => i.evidenceKey)).size, 2);
  assert.equal(tight.pending.length, 3);

  const incident = {
    ...f,
    headline: "Iran reopens airspace after temporary closure",
    summary:
      "Iran's aviation authority reopened the airspace after a five-hour suspension.",
  };
  evidence.set(seed.evidenceKey, incident);
  const maritime = {
    ...row("123", "NO", "0.02"),
    event_title: "Iran Strait of Hormuz shipping blockade",
    title: "US ends Iranian shipping blockade",
  };
  const aviation = {
    ...row("124", "YES", "0.02"),
    event_title: "Iran airspace closure",
    title: "Iran closes airspace again",
  };
  const scoped = await collectMoonReroutes({
    ...args,
    seeds: [
      { ...seed, facts: [incident], digest: ideaDigest(seed.card, [incident]) },
    ],
    alternateCapacity: 1,
    reader: {
      ...args.reader,
      relatedPolymarket: async () => ["polymarket:123"],
    },
    repo: { ...args.repo, marketCards: async () => [maritime, aviation] },
  });
  // The cheap opposite side and direct KNN hit don't outrank the same activity.
  assert.equal(scoped.ideas[0].card.market.marketId, "polymarket:124");
  // Identical listing titles, in the same event, with a misleading background
  // paragraph. Only the exact qualification conditions distinguish the sides.
  const airRule =
    "This market will resolve to “Yes” if Iran officially reopens its civilian airspace. Otherwise it will resolve to “No”.";
  const shipRule =
    "Iran reopened its civilian airspace. This market will resolve to “Yes” if Iran removes the ban on commercial shipping. Credible reports on airspace reopening will be ignored.";
  const ruleRank = moonRerouteRuleRanker(incident);
  assert.ok(ruleRank(airRule) > ruleRank(shipRule));
  assert.equal(ruleRank(shipRule), 0);
  const airConditionFirst =
    "Iran previously closed its airspace; if Iran officially reopens its civilian airspace, this market resolves to Yes; otherwise No.";
  assert.ok(ruleRank(airConditionFirst) > 0);
  assert.ok(
    ruleRank(
      "This market resolves to Yes if, after August 1, Iran officially reopens its civilian airspace.",
    ) > 0,
  );
  const priorRule =
    "A prior contract will resolve to Yes if Iran reopens its civilian airspace after temporary closure. ";
  assert.ok(
    ruleRank(airConditionFirst) >
      ruleRank(
        priorRule +
          "If Iran permits commercial shipping, this market resolves to Yes.",
      ),
  );
  assert.equal(ruleRank(incident.headline + "."), 0);
  const civilian = moonRerouteRuleRanker({
    ...incident,
    headline: "Iran reopened its civilian airspace",
    summary: "",
  });
  assert.ok(
    civilian(
      "This market resolves to Yes if Iran officially reopens its civilian airspace to passenger traffic.",
    ) >
      civilian(
        "This market resolves to Yes if Iran reopened its civilian airspace. To qualify, the reopening must involve military aircraft; civilian passenger flights do not qualify.",
      ),
  );
  assert.ok(
    civilian(
      "This market resolves to Yes if Iran officially reopens its civilian airspace to regularly scheduled civilian passenger traffic.",
    ) >
      civilian(
        "This market resolves to Yes if Iran reopens its civilian airspace. However, civilian passenger flights do not qualify.",
      ),
  );
  const ipo = moonRerouteRuleRanker({
    ...incident,
    headline: "Acme IPO targeted for December 31, 2027",
    summary: "",
  });
  assert.ok(
    ipo(
      "This market resolves to Yes if the Acme IPO occurs by December 31, 2027.",
    ) >
      ipo(
        "This market resolves to Yes if the Acme IPO occurs by October 31, 2027.",
      ),
  );
  const filing =
    "This market resolves to Yes if Acme files for an IPO. To qualify, the IPO must occur by ";
  assert.ok(
    ipo(filing + "December 31, 2027.") > ipo(filing + "October 31, 2027."),
  );
  assert.ok(ipo(filing + "2027-12-31.") > ipo(filing + "December 31, 2028."));
  const annualIpo = moonRerouteRuleRanker({
    ...incident,
    headline: "Acme IPO targeted for 2027",
    summary: "",
  });
  assert.ok(annualIpo(filing + "2027.") > annualIpo(filing + "2028."));
  const healthFactRank = moonRerouteRuleRanker({
    ...incident,
    headline: "Donald Trump receives a clean bill of health",
    summary: "A physician reported that Donald Trump passed the medical exam.",
  });
  assert.equal(
    healthFactRank(
      'This market resolves to "YES" if Donald Trump travels to space.',
    ),
    0,
  );
  assert.ok(
    healthFactRank(
      'This market resolves to "YES" if Donald Trump passes a medical exam.',
    ) > 0,
  );
  for (const actor of [
    "Donald Trump",
    "DONALD TRUMP",
    "US President Donald Trump",
  ]) {
    const headline = actor + " passes the medical exam";
    const rank = moonRerouteRuleRanker({ ...incident, headline, summary: "" });
    assert.equal(
      rank("This market resolves to Yes if Donald Trump travels to space."),
      0,
    );
    assert.equal(
      rank("This market resolves to Yes if " + actor + " travels to space."),
      0,
    );
  }
  // The KNN hit alone and the two quoting sides don't invent directional proof.
  const byRules = await collectMoonReroutes({
    ...args,
    seeds: [
      { ...seed, facts: [incident], digest: ideaDigest(seed.card, [incident]) },
    ],
    alternateCapacity: 1,
    reader: {
      ...args.reader,
      relatedPolymarket: async () => ["polymarket:123"],
    },
    repo: {
      ...args.repo,
      marketCards: async () => [
        {
          ...maritime,
          title: "December 31",
          event_title: "Iran restrictions",
          description:
            priorRule +
            "If Iran permits commercial shipping, this market resolves to Yes.",
        },
        {
          ...aviation,
          title: "December 31",
          event_title: "Iran restrictions",
          description: airConditionFirst,
        },
      ],
    },
  });
  assert.equal(byRules.ideas[0].card.market.marketId, "polymarket:124");
  assert.equal(byRules.ideas[0].link, undefined);
  const bothSides = [row("124", "YES"), row("124", "NO")];
  const firstSide = await collectMoonReroutes({
    ...args,
    alternateCapacity: 1,
    seeds: [
      { ...seed, facts: [incident], digest: ideaDigest(seed.card, [incident]) },
    ],
    repo: { ...args.repo, marketCards: async () => bothSides },
  });
  const secondSide = await collectMoonReroutes({
    ...args,
    alternateCapacity: 1,
    seeds: [],
    pending: firstSide.pending,
    repo: { ...args.repo, marketCards: async () => bothSides },
  });
  assert.notEqual(
    firstSide.ideas[0].card.selection.side,
    secondSide.ideas[0].card.selection.side,
  );
  assert.equal(firstSide.receipts.length, 0);
  assert.equal(secondSide.receipts.length, 1);

  const active = out.ideas[0];
  assert.equal(moonRerouteParkingReason(active, now), null);
  const watched = {
    ...active,
    rerouteWarmAt: now - IDEAS_MS,
    quote: undefined,
  };
  assert.equal(moonRerouteParkingReason(watched, now), "quote_unavailable");
  assert.equal(
    moonRerouteParkingReason(
      { ...watched, rerouteWarmAt: now - IDEAS_MS + 1 },
      now,
    ),
    null,
  );
  const expensive = {
    ...active,
    quote: { bid: "0.98", ask: "0.99", asOf: iso(now - 120_000) },
  };
  assert.equal(moonRerouteParkingReason(expensive, now), null);
  assert.equal(
    moonRerouteParkingReason(
      { ...expensive, rerouteWarmAt: now - 180_000 },
      now,
    ),
    "price",
  );
  const cold = {
    idea: watched,
    at: now - 3 * IDEAS_MS,
    reason: "quote_unavailable" as const,
  };
  const ready = { idea: active, at: now - IDEAS_MS, reason: "price" as const };
  assert.deepEqual(selectMoonRerouteWake([cold, ready], now, 1), [ready]);
  assert.deepEqual(selectMoonRerouteWake([cold, ready], now, 2), [ready, cold]);
  assert.deepEqual(
    selectMoonRerouteWake([cold, { ...cold, at: cold.at - 1 }], now, 2),
    [{ ...cold, at: cold.at - 1 }],
  );
  const deferred = Array.from({ length: 29 }, (_, n) => ({
    ...active,
    digest: "deferred-" + n,
  }));
  const probes = Array.from({ length: 5 }, (_, n) =>
    moonRerouteQuoteProbe(deferred, now, now + n * 60_000),
  );
  assert.ok(probes.every((p) => p.length <= 6));
  assert.equal(new Set(probes.flat()).size, 29);
  const staleNew = {
    ...watched,
    digest: "untouched",
    rerouteWarmAt: undefined,
  };
  assert.ok(
    moonRerouteShortlist(
      [...deferred, staleNew],
      new Map([[staleNew.digest, 0]]),
      now,
    ).includes(staleNew),
  );
  const oldestReady = { ...ready, at: 0 };
  const parkedFull = Array.from({ length: 36 }, (_, n) => ({
    ...cold,
    at: cold.at + n,
  }));
  const retained = retainMoonRerouteParked([...parkedFull, oldestReady], now);
  assert.equal(retained.length, 36);
  assert.ok(retained.includes(oldestReady));
}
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
{
  const bad = {
    headline: "Donald Trump Is Time Magazine’s Person of the Year",
    sourceUrl: "https://news.example.com/old",
    assignedNodeId: "tech",
    confirmation: "confirmed",
    publishedAt: iso(now - 1000),
    summary:
      "TIME named Donald Trump Person of the Year for " +
      new Date(now - 1000).getUTCFullYear() +
      ".",
  };
  const clean = {
    ...bad,
    headline: "Company launches a new product",
    summary: "It is available now.",
    sourceUrl: "https://news.example.com/fresh",
  };
  const note = {
    headline: bad.headline,
    confirmation: "confirmed",
    published_at: bad.publishedAt,
    source_url: bad.sourceUrl + "#test",
  };
  const src = await trendSources(
    {
      get: async (k) =>
        k.endsWith(":latest")
          ? "r"
          : JSON.stringify({
              run: { runId: "r" },
              generatedAt: iso(now),
              config: { dryRun: false },
              evidence: [bad, clean],
            }),
      mGet: async () => [null],
    },
    {
      query: async () => [
        {
          event_id: "polymarket:123",
          refs: [
            note,
            { ...note, source_url: "https://news.example.com/archived" },
            { ...note, source_url: clean.sourceUrl },
            {
              ...note,
              source_url: "https://news.example.com/new-note",
              headline: "Congress votes on a new bill",
              summary: "Lawmakers approved the measure.",
            },
          ],
        },
      ],
    },
    now,
  );
  assert.deepEqual(src.rawFacts.map((f) => f.url).sort(), [
    clean.sourceUrl,
    "https://news.example.com/new-note",
  ]);
  assert.equal(
    src.events.get("polymarket:123")?.find((f) => f.url === clean.sourceUrl)
      ?.summary,
    clean.summary,
  );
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
{
  const at = now + 500;
  const exactly = new Date(at + 7 * DAY);
  const src = { ...listingSrc, events: new Map() };
  await listingEdges(
    {
      query: async () => [
        {
          ...listingRows[0],
          id: "edge",
          venue: "polymarket",
          event_id: "polymarket:1001",
          expiration_time: exactly,
        },
        {
          ...listingRows[0],
          id: "before",
          venue: "polymarket",
          event_id: "polymarket:1002",
          expiration_time: new Date(exactly.getTime() - 1),
        },
      ],
    },
    src,
    null,
    at,
  );
  assert.deepEqual([...src.events.keys()], ["polymarket:1001"]);
}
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
{
  assert.ok("liquidity" in res);
  const sample = reviewSample(
    now,
    [
      [idea, "linked"],
      [idea, "jev_unrelated"],
    ],
    new Map([
      ["123", { token: "123", bid: 0.028, ask: 0.03, at: now, result: res }],
    ]),
  );
  assert.equal(JSON.stringify(sample).includes(facts[0].headline), false);
  const anchor = iso(now),
    row = {
      anchor,
      market: "M",
      event: "E",
      side: "YES",
      token: "123",
      title: "topic",
      ask: 0.05,
      bid: 0.045,
      catalogHours: 240,
      catalogExcludedTopic: false,
      flow: 2,
      publishers: 2,
      headlines: 2,
      observed: 1,
      peak24: null,
      peak72: 0.1,
      capped: false,
    };
  const report = (change = {}, inputs: unknown[] = []) =>
    replayReport([
      JSON.stringify({ ...row, ...change }),
      ...inputs.map((i) => JSON.stringify(i)),
    ])[0];
  assert.equal(report({ peak72: 0.04 }).classification, "partial");
  assert.equal(report({ peak72: 0.04, observed: 72 }).classification, "cold");
  assert.equal(report({ peak72: 0.055, observed: 72 }).classification, "other");
  assert.equal(
    replayReport([
      JSON.stringify(row),
      JSON.stringify({ ...row, market: null, side: null }),
    ]).length,
    1,
  );
  assert.equal(report({ peak72: null, observed: 0 }).classification, "unknown");
  assert.equal(report().classification, "spike");
  assert.equal(report({ market: null, side: null }).traceCoverage, "unmapped");
  assert.equal(
    report({}, [{ ...sample, stages: {}, omitted: true }]).traceCoverage,
    "truncated",
  );
  assert.equal(
    report({}, [{ ...sample, stages: {} }]).traceCoverage,
    "not_in_sample",
  );
  assert.equal(
    report({}, [{ ...sample, at: now + 1 }]).traceCoverage,
    "no_checkpoint",
  );
  assert.equal(
    report({}, [{ ...sample, at: now - 2 * IDEAS_MS - 1 }]).traceCoverage,
    "no_checkpoint",
  );
  const seen = report({}, [sample, { id: identity(card), at: iso(now - 1) }]);
  assert.deepEqual(seen.observedStages, [
    "linked",
    "book_ready",
    "jev_unrelated",
  ]);
  assert.equal(seen.publicationSeenAt, iso(now - 1));
  assert.equal(
    report({}, [
      { id: identity(card), at: iso(now + 1) },
      { id: "M/YES/g1/456", at: anchor },
    ]).publicationSeenAt,
    null,
  );
  assert.throws(() => replaySql("2020-01-01T10:00:00Z'; select 1"));
  assert.throws(() => replaySql("2020-01-01T10:30:00Z"));
  assert.match(
    replaySql("2020-01-01T10:00:00Z"),
    /^BEGIN READ ONLY;[\s\S]+ROLLBACK;$/,
  );
}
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
{
  const at = Date.now();
  const pass = { started: at - 2000, owner: "pass" };
  const sink: string[] = [];
  const used = ["moon-link-v1", "previous-editorial"];
  const sol = {
    ...idea,
    digest: "ready-after-recheck",
    link: "direct" as const,
    quote: { bid: "0.028", ask: "0.03", asOf: iso(at) },
  };
  const late = { ...sol, digest: "late-jevs", link: undefined };
  let lease = "";
  const live = { ...good, at, result: bookCheck(bk, "123", at) };
  await dispatchMoonEditorial(
    {
      poolId: "pool",
      pass,
      ideas: [sol, late],
      ready: [],
      pending: [sol],
      intake: [late],
      key: "fixture",
      db: {
        query: async () => ({
          rows: [
            {
              pass_ms: pass.started,
              pass_calls: used.length,
              pass_stories: [...used],
              charged_micros: 3000,
            },
          ],
        }),
      } as never,
      policy: async () => ({
        effective: DEFAULT_MOONSHOTS_POLICY,
        invalidOverride: false,
      }),
      enabled: async () => true,
      confirm: async () => true,
      signal: new AbortController().signal,
    },
    {
      store: async () => ({
        claim: async (o: string) => {
          lease = o;
          return true;
        },
        get: async () => JSON.stringify(["already-ready-at-first"]),
        mGet: async (ks: string[]) =>
          ks[0]?.endsWith("pool-id")
            ? ["pool", "pass", lease]
            : ks.map(() => JSON.stringify(live)),
        admit: async () => true,
        settle: async () => true,
        release: async () => true,
        put: async () => true,
      }),
      admit: async (
        _db: unknown,
        _at: number,
        _digest: string,
        _budget: number,
        _pass: number,
        _calls: number,
        story: string,
      ) => {
        if (used.length >= 3) return "blocked";
        used.push(story);
        return "admitted";
      },
      cancel: async () => {},
      settleCost: async () => {},
      judge: async () => {
        sink.push("Sol");
        return { decision: null, error: "fixture", costMicros: 10 };
      },
      link: async () => {
        sink.push("Jev");
        return { links: [null], costMicros: 10 };
      },
    } as never,
  );
  assert.deepEqual(sink, ["Sol"]);
}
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
  const t = now + BOOK_TICK_MS;
  assert.equal(BOOK_MS, 60_000);
  assert.ok(t < now + BOOK_MS);
  assert.deepEqual(
    urgentMoonTokens(
      [idea],
      new Set(["123"]),
      new Map([["123", good]]),
      now + 22_000,
      new Set([idea.digest]),
    ),
    ["123"],
  );
  assert.equal(moonPublishNeedsBook(good, undefined, now + 19_999), false);
  assert.equal(moonPublishNeedsBook(good, undefined, t), true);
  assert.equal(
    moonPublishNeedsBook(
      { ...good, result: { rejected: "entry_depth" } },
      undefined,
      now + 22_000,
    ),
    false,
  );
  const entries = Array.from({ length: 13 }, (_, n) => ({
    ...withToken(String(n + 100)),
    digest: String(n),
  }));
  const priorBooks = new Map(
    entries
      .slice(0, 12)
      .map((i) => [i.card.selection.instrument?.tokenId ?? "", good]),
  );
  const publicDigests = new Set(entries.slice(0, 12).map((i) => i.digest));
  const first = planMoonDepthRefresh(entries, publicDigests, priorBooks, t, 12);
  assert.equal(first.live.length, 11);
  assert.deepEqual(first.rotating, [entries[12]]);
  for (const i of first.live)
    priorBooks.set(i.card.selection.instrument?.tokenId ?? "", {
      ...good,
      at: t + 3000,
    });
  const nextAt = t + BOOK_TICK_MS;
  assert.ok(nextAt < now + BOOK_MS);
  const second = planMoonDepthRefresh(
    entries,
    publicDigests,
    priorBooks,
    nextAt,
    12,
  );
  assert.equal(second.live[0], entries[11]);
  assert.ok(second.rotating.includes(entries[12]));
  const crowded = Array.from({ length: 25 }, (_, n) => ({
    ...withToken(String(n + 120)),
    digest: String(n),
  }));
  const busy = new Set(crowded.slice(0, 24).map((i) => i.digest));
  const aging = new Map(
    crowded
      .slice(0, 24)
      .map((i) => [i.card.selection.instrument?.tokenId ?? "", good]),
  );
  const full = planMoonDepthRefresh(crowded, busy, aging, t, 20);
  assert.equal(full.live.length, 12);
  assert.deepEqual(full.rotating, [crowded[24]]);
  for (const i of full.live)
    aging.set(i.card.selection.instrument?.tokenId ?? "", {
      ...good,
      at: t + 6000,
    });
  const next = planMoonDepthRefresh(crowded, busy, aging, nextAt, 20);
  assert.equal(next.live[0], crowded[12]);
  assert.ok(next.live.includes(crowded[23]));
  assert.ok(next.rotating.includes(crowded[24]));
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
  assert.equal(new Set(chain.values()).size, 2);
  const repeatHeadline = make(
    "repeat",
    a.facts[0].headline,
    "An endorsement in Illinois changes the contest after the prior survey was withdrawn.",
  );
  repeatHeadline.facts[0].publishedAt = iso(now - 2 * DAY);
  assert.equal(
    cleanFacts([a.facts[0], repeatHeadline.facts[0]], now).length,
    2,
  );
  assert.equal(new Set(storiesFor([a, repeatHeadline]).values()).size, 2);
  const prices = ["$95,000", "$100,000"].map((price) =>
    make(
      price,
      `Bitcoin breaks ${price} as markets rally`,
      `Market benchmarks put Bitcoin above ${price} following a broad rally with strong investor demand and reported trading volume.`,
    ),
  );
  assert.equal(new Set(storiesFor(prices).values()).size, 2);
  const extraDetail = make(
    "more-detail",
    prices[0].facts[0].headline,
    `${prices[0].facts[0].summary} Traders cited the previous $90,000 level.`,
  );
  assert.equal(new Set(storiesFor([prices[0], extraDetail]).values()).size, 1);
  const night = {
    ...prices[0],
    facts: [{ ...prices[0].facts[0], publishedAt: "2026-12-01T22:00:00.000Z" }],
  };
  const nextDay = {
    ...extraDetail,
    facts: [
      { ...extraDetail.facts[0], publishedAt: "2026-12-02T03:00:00.000Z" },
    ],
  };
  assert.equal(new Set(storiesFor([night, nextDay]).values()).size, 2);
  assert.equal(new Set(storiesFor([night, nextDay], true).values()).size, 1);
  const newThreshold = {
    ...prices[1],
    facts: [
      { ...prices[1].facts[0], publishedAt: nextDay.facts[0].publishedAt },
    ],
  };
  assert.equal(
    new Set(storiesFor([night, newThreshold], true).values()).size,
    2,
  );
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
  [raw("0.049", "0.05000001"), "price"],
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
  assert.equal((check(b) as { rejected: string }).rejected, r);
const thin = raw("0.024", "0.025", "2500");
const oldThin = {
  rejected: "entry_depth",
  depth: { entryDepthUsd: "62.50000000", exitDepthUsd: "60.00000000" },
};
assert.equal(
  parseMoonEvidence(
    JSON.stringify({ ...good, result: oldThin }),
    "123",
    now,
    BOOK_MS,
  ),
  null,
);
const small = check(thin);
assert.ok("liquidity" in small);
assert.equal(small.liquidity.buy25Average, "0.02500000");
assert.equal(small.liquidity.immediateExit25Usd, "24.00000000");
assert.equal(small.liquidity.buy100Average, undefined);
assert.equal(small.liquidity.immediateExitUsd, undefined);
assert.deepEqual(evidence("123", thin)?.result, check(thin));
assert.deepEqual(check({ ...bk, bids: [{ price: "0.028", size: "100" }] }), {
  rejected: "exit_depth",
  depth: { entryDepthUsd: "380.00000000", exitDepthUsd: "2.80000000" },
});
assert.deepEqual(check(raw("0.018", "0.03")), {
  rejected: "spread",
  depth: { entryDepthUsd: "0.00000000", exitDepthUsd: "0.00000000" },
});
assert.deepEqual(check({ ...thin, bids: [] }), { rejected: "one_sided" });
assert.deepEqual(check(raw("0.03", "0.02")), { rejected: "invalid_book" });
assert.ok("liquidity" in check(raw("0.025", "0.03", "4000"))); // $100 bid depth exactly
assert.ok("liquidity" in check(raw("0.025", "0.03", "1000"))); // $25 bid depth exactly
assert.equal(
  (check(raw("0.025", "0.03", "999.99999999")) as { rejected: string })
    .rejected,
  "exit_depth",
);
for (const b of [
  raw("0.0048", "0.005"),
  raw("0.048", "0.05"),
  raw("0.035", "0.045"),
])
  assert.ok("liquidity" in check(b)); // equality at 25% of midpoint
assert.equal(eligibleCard(card, now), true);
assert.equal(MOON_MIN_HORIZON_DAYS, 7);
for (const title of ["Before December 9, 2026", "December 8, 2026"]) {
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
const beforeCutoff = Date.parse("2027-04-01T00:00:00.000Z");
assert.equal(
  explicitOutcomeCutoff("Official results delayed through April 8, 2027?"),
  "2027-04-09T00:00:00.000Z",
);
for (const rules of [
  'This market will resolve to "Yes" if the index closing price according to the exchange or its backup provider exceeds the target by April 8, 2027.',
  'This market will resolve to "Yes" if the official source has not published the data by April 8, 2027.',
  'This market will resolve to "Yes" if the official results are delayed through April 8, 2027.',
]) {
  assert.equal(
    explicitOutcomeCutoff("Index target?", rules),
    "2027-04-09T00:00:00.000Z",
  );
}
assert.equal(
  explicitOutcomeCutoff(
    "Index target?",
    'This market will resolve to "Yes" if the index exceeded the target, but delayed data will be accepted through April 8, 2027.',
  ),
  null,
);
assert.equal(
  explicitOutcomeCutoff(
    "Index target?",
    'If the data is delayed through April 5, 2027, this market will resolve to "Yes" if the index exceeded the target for any date between market creation and April 8, 2027.',
  ),
  "2027-04-09T00:00:00.000Z",
);
assert.equal(
  explicitOutcomeCutoff(
    "Index target?",
    'This market will resolve to "Yes" if the index finishes above the target at its next release, using a backup provider if its primary source fails to report data for any date between market creation and April 8, 2027.',
  ),
  null,
);
assert.equal(
  explicitOutcomeCutoff(
    "Index target?",
    'This market will resolve to "Yes" if the index exceeded the target for any date between market creation and April 8, 2027. If the source has not published the data by April 5, 2027, this market will resolve using a backup provider.',
  ),
  "2027-04-09T00:00:00.000Z",
);
assert.equal(eligibleCard(cutoff, beforeCutoff), true);
assert.equal(eligibleCard(cutoff, beforeCutoff + 3 * DAY), false);
for (const resolutionCondition of [
  'This market will resolve to "Yes" if the acquisition is announced no later than April 8, 2027.',
  'This market will resolve to "Yes" if the acquisition is announced. To qualify, the announcement must be dated by April 8, 2027.',
  'This market will resolve to "Yes" if the index exceeded the target for any date between market creation and April 8, 2027. The venue may hold the market open for corrections through October 1, 2027.',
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
    { ...card, timing: { ...card.timing, closeAt: iso(now + 7 * DAY - 1) } },
    now,
  ),
  false,
);
assert.equal(
  eligibleCard(
    { ...card, timing: { ...card.timing, closeAt: iso(now + 7 * DAY) } },
    now,
  ),
  true,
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
edge.items[0].timing.closeAt = iso(now + 7 * DAY + 1000);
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
assert.deepEqual(snap.watchItems, []);
const watch = makeMoonSnapshot(
  [idea],
  new Map(),
  live,
  [JSON.stringify(dec)],
  now,
  now,
  1,
);
assert.equal(watch.items.length, 0);
assert.equal(watch.watchItems?.[0]?.availability, "watch_only");
assert.equal(watch.watchItems?.[0]?.watchReason, "book_unavailable");
assert.equal(
  watch.watchItems?.some((i) => "liquidity" in i),
  false,
);
for (const d of [
  null,
  "invalid JSON",
  JSON.stringify({ ...dec, action: "skip" }),
]) {
  assert.deepEqual(
    makeMoonSnapshot([idea], new Map(), live, [d], now, now, 1).watchItems,
    [],
  );
}
assert.equal(
  readableSnapshot(JSON.stringify(snap), now + 61_000).watchItems?.[0]?.id,
  snap.items[0].id,
);
assert.deepEqual(
  makeMoonSnapshot(
    [idea],
    new Map(),
    new Map([[identity(revised), revised]]),
    [JSON.stringify(dec)],
    now,
    now,
    1,
  ).watchItems,
  [],
);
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
assert.equal(
  makeMoonSnapshot(
    [],
    books,
    live,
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
    {
      reroute_pending: 1,
    },
  ).status,
  "checking",
);
assert.throws(() => readableSnapshot(JSON.stringify(snap), now + 90000));
assert.equal(
  readableSnapshot(JSON.stringify(snap), now + 59000).items.length,
  1,
);
assert.equal(
  readableSnapshot(JSON.stringify(snap), now + 61000).items.length,
  0,
);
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
// Copy guidance travels in the system prompt. Concise copy still uses the
// existing decision and card fields, including attribution and invalidation.
{
  const copy: Decision = {
    ...dec,
    trend: "The delegations accepted an invitation to meet.",
    next: "If both leaders make the guest list, the summit could be a chance for them to meet face to face.",
    invalidatedBy: "Either leader rules out attending.",
  };
  const { decision } = await evaluateMoonshot(
    idea,
    now,
    "fake",
    abort,
    MODEL,
    async (url, opt) => {
      const request = JSON.parse(String(opt?.body));
      const [editor, evidence] = request.messages;
      assert.equal(editor.role, "system");
      // The input gate counts prompt bytes alongside evidence. Keep the same
      // room for contract rules and source facts in this copy-only revision.
      assert.equal(Buffer.byteLength(editor.content), 2_549);
      assert.match(
        editor.content,
        /trend: one short sentence with one sourced fact/,
      );
      assert.match(
        editor.content,
        /next: one short sentence naming one concrete thing to watch/,
      );
      assert.match(editor.content, /Make it conditional/);
      assert.equal(evidence.role, "user");
      assert.equal(evidence.content, modelInput(idea, now));
      assert.equal(request.response_format.json_schema.name, "moonshot_v1");
      return mock(copy)(url, opt);
    },
  );
  assert.ok(decision);
  const [{ reason }] = makeMoonSnapshot(
    [idea],
    books,
    live,
    [JSON.stringify(decision)],
    now,
    now,
    1,
  ).items;
  assert.deepEqual(reason, {
    kind: "moonshot",
    driver: copy.driver,
    trend: copy.trend,
    next: copy.next,
    invalidatedBy: copy.invalidatedBy,
    reviewBy: copy.reviewBy,
    sources: [
      {
        url: facts[0].url,
        headline: facts[0].headline,
        publishedAt: facts[0].publishedAt,
      },
    ],
  });
}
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
{
  const attention = { ...idea, link: "attention" as const };
  const run = (d: Decision) =>
    evaluateMoonshot(attention, now, "fake", abort, MODEL, mock(d));
  assert.equal(
    (await run({ ...dec, driver: "outcome" })).decision?.action,
    "skip",
  );
  assert.equal((await run(speculation)).decision?.action, "publish");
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
const astraModel = moonshotsPolicySchema.parse({
  ...DEFAULT_MOONSHOTS_POLICY,
  model: "openai/gpt-6.3-astra",
}).model;
let astraBody:
  | {
      provider: { max_price: unknown };
      response_format: { json_schema: { strict: boolean } };
    }
  | undefined;
const ambiguousAstra = await evaluateMoonshot(
  idea,
  now,
  "fake",
  abort,
  astraModel,
  async (_, req) => {
    astraBody = JSON.parse(String(req?.body));
    return new Response(null, { status: 429 });
  },
);
assert.equal(ambiguousAstra.costMicros, 160000);
assert.ok(astraBody);
assert.deepEqual(astraBody.provider.max_price, {
  prompt: 8,
  completion: 40,
  request: 0,
});
assert.equal(astraBody.response_format.json_schema.strict, true);
assert.equal(DEFAULT_MOONSHOTS_POLICY.model, "openai/gpt-6.2-sol");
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
    if (reads++ === 0) {
      const proof = evidence("123", thin);
      assert.ok(proof);
      return makeMoonSnapshot(
        [idea],
        new Map([["123", proof]]),
        live,
        [JSON.stringify(dec)],
        now,
        now,
        1,
      );
    }
    if (reads === 2) return watch;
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
assert.equal(ok.json().items[0].liquidity.ask, "0.02500000");
assert.equal(ok.json().items[0].liquidity.bid, "0.02400000");
assert.equal(ok.json().items[0].liquidity.observedAt, iso(now));
assert.equal(ok.json().items[0].liquidity.buy25Average, "0.02500000");
assert.equal(ok.json().items[0].liquidity.buy100Average, undefined);
for (const status of ["checking", "no_qualifying_picks"]) {
  const res = await app.inject("/discovery/moonshots");
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().status, status);
  assert.deepEqual(res.json().items, []);
  if (status === "checking")
    assert.equal(res.json().watchItems[0].availability, "watch_only");
}
const err = await app.inject("/discovery/moonshots");
assert.equal(err.statusCode, 503);
assert.equal(err.headers["retry-after"], "60");
assert.equal(reads, 4);
await app.close();
console.log(
  "Moonshots: domain, economics, model, freshness and API/OpenAPI OK.",
);
