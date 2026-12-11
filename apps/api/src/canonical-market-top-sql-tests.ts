#!/usr/bin/env tsx

import assert from "node:assert/strict";
import { selectDiscoveryIds } from "./services/discovery-selection.js";
import {
  buildMarketMapSidebarQuery,
  emptyMarketMapSidebarQualityFloors,
  readNewActivityPage,
} from "./repos/market-map-sidebar-candidates.js";

for (const kind of [
  "trendingNow",
  "volumeMovers24h",
  "liquidityMovers24h",
  "topMovers24h",
] as const) {
  const query = buildMarketMapSidebarQuery({
    kind,
    venues: ["polymarket"],
    limit: 100,
    quality: emptyMarketMapSidebarQualityFloors(),
  });
  assert.match(query.text, /ranked_events as materialized/);
  assert.match(query.text, /e.status = 'ACTIVE'/);
  assert.match(query.text, /limit \$9/);
  assert.match(query.text, /limit \$2/);
  assert.deepEqual(query.values, [["polymarket"], 100, 0, 0, 0, 0, 0, 0, 1000]);
}

for (const kind of ["newVolumeActivity", "newLiquidityActivity"] as const) {
  const { text, values } = buildMarketMapSidebarQuery({
    kind,
    venues: ["polymarket"],
    limit: 25,
    quality: emptyMarketMapSidebarQualityFloors(),
  });
  assert.match(text, /ranked_events as not materialized/);
  assert.match(text, /activity\.\w+ > 0/);
  assert.doesNotMatch(text, /abs\(/i);
  assert.match(
    text,
    /order by activity\.\w+ desc nulls last, activity\.event_id/,
  );
  assert.match(text, /limit \$9[\s\S]*where exists[\s\S]*limit \$2/);
  assert.equal(values[8], 250);
}
{
  const ranked = [1, 2, 3, 4, 5, 6];
  const pages: number[][] = [];
  const full = await readNewActivityPage(ranked, 2, async (batch) => {
    pages.push(batch);
    return batch;
  });
  assert.deepEqual(full, { items: [1, 2], failure: null });
  assert.deepEqual(pages, [[1, 2]]);
  let time = 0;
  const budgets: number[] = [];
  const sparse = await readNewActivityPage(
    ranked,
    2,
    async (batch, ms) => {
      budgets.push(ms);
      time += 140;
      return batch.filter((n) => n !== 1);
    },
    () => time,
  );
  assert.deepEqual(budgets, [600, 460]);
  assert.deepEqual(sparse, { items: [2, 3], failure: null });
  const partial = await readNewActivityPage(ranked, 2, async (batch) => {
    if (batch[0] === 1) return [2];
    throw Object.assign(new Error("statement timeout"), { code: "57014" });
  });
  assert.deepEqual(partial, { items: [2], failure: "57014" });
  const expired = await readNewActivityPage(
    ranked,
    2,
    async () => {
      time += 610;
      return [];
    },
    () => time,
  );
  assert.deepEqual(expired, { items: [], failure: "budget_exhausted" });
  for (const [ids, limit] of [
    [[], 5],
    [ranked, 0],
  ] as const) {
    assert.deepEqual(
      await readNewActivityPage([...ids], limit, async () => assert.fail()),
      { items: [], failure: null },
    );
  }
}
console.log(
  "ok - new activity reads only usable ranked pages within one budget",
);

const blended = selectDiscoveryIds(
  [
    { ids: ["a", "b", "c", "d", "e", "f", "g", "h"], share: 0.6 },
    { ids: ["a", "m", "n"], share: 0.2 },
    { ids: ["a", "x", "y"], share: 0.2 },
  ],
  10,
);
assert.equal(blended.length, 10);
assert.equal(new Set(blended).size, 10);
assert.ok(blended.slice(0, 5).includes("m"));
assert.ok(blended.slice(0, 5).includes("x"));
assert.deepEqual(
  selectDiscoveryIds(
    [
      { ids: ["a", "b", "c"], share: 0.6 },
      { ids: [], share: 0.4 },
    ],
    3,
  ),
  ["a", "b", "c"],
);
assert.deepEqual(selectDiscoveryIds([{ ids: ["a"], share: 1 }], 0), []);

import type { Pool } from "@hunch/infra";
import { canonicalMarketTokenPairSql } from "./repos/canonical-market-token-sql.js";

import {
  buildObservedCanonicalMarketProbabilityPredicateSql,
  buildObservedCanonicalMarketProbabilitySql,
  buildObservedCanonicalProbabilityFromTopSql,
  fetchFeedEventIds,
  fetchFeedMarkets,
  fetchObservedCanonicalProbabilityMarketIds,
} from "./repos/unified-read.js";

const observedMarket = buildObservedCanonicalMarketProbabilitySql({
  marketAlias: "m",
});
assert.match(observedMarket, /unified_token_top_latest canonical_yes_top/i);
assert.match(observedMarket, /unified_token_top_latest canonical_no_top/i);
assert.doesNotMatch(observedMarket, /interval '10 minutes'|\.ts\s*[<>]=?/i);
assert.match(observedMarket, /abs\(/i);
assert.match(observedMarket, /1 -/i);
assert.doesNotMatch(observedMarket, /m\.best_bid|m\.best_ask/i);
console.log("ok - feed probability uses observed canonical token tops");

assert.match(
  canonicalMarketTokenPairSql("selected_market"),
  /distinct on \(umt.outcome_side\)/,
);
assert.match(
  canonicalMarketTokenPairSql("selected_market"),
  /umt.updated_at desc nulls last, umt.token_id asc/,
);
assert.throws(
  () => canonicalMarketTokenPairSql("m; drop table x"),
  /Unsafe SQL alias/,
);
assert.throws(() => canonicalMarketTokenPairSql("m.id"), /Unsafe SQL alias/);
await fetchFeedMarkets(
  {
    connect: async () => {
      throw new Error("Empty page must not query");
    },
  } as unknown as Pool,
  {
    limit: 100,
    offset: 0,
    minVol: 0,
    minLiquidity: 0,
    view: "events",
    sort: "trending_v2",
    sortDir: "desc",
    nowParam: "2026-09-21T12:00:00Z",
    sevenDaysAgo: "2026-09-14T12:00:00Z",
    sevenDaysFromNow: "2026-09-28T12:00:00Z",
  },
  [],
);

for (const directTokenLookup of [undefined, false, true]) {
  for (const cachedChange of [false, true]) {
    let captured = "";
    const client = {
      query: async (sql: string) => {
        if (sql.trim().startsWith("with ")) captured = sql;
        return { rows: [] };
      },
      release() {},
    };
    await fetchFeedMarkets(
      { connect: async () => client } as unknown as Pool,
      {
        limit: 25,
        offset: 100,
        minVol: 0,
        minLiquidity: 0,
        view: "events",
        sort: cachedChange ? "change24h" : "trending_v2",
        sortDir: "desc",
        nowParam: "2026-09-21T12:00:00Z",
        sevenDaysAgo: "2026-09-14T12:00:00Z",
        sevenDaysFromNow: "2026-09-28T12:00:00Z",
      },
      ["polymarket:example"],
      { directTokenLookup, useCachedChange24h: cachedChange },
    );
    assert.match(captured, /market_rank <= \$\d+/);
    assert.match(captured, /market_base as materialized/);
    if (directTokenLookup !== false) {
      assert.match(captured, /event_base as materialized/);
      assert.match(captured, /join event_base e on e.id = eo.event_id/);
      assert.match(
        captured,
        /from \(select distinct event_id from event_order\) selected_event/,
      );
      assert.match(captured, /m.event_id = selected_event.event_id/);
      assert.match(captured, /distinct on \(umt.outcome_side\)/);
      assert.doesNotMatch(captured, /latest_book as|book_24h as|token_set as/);
      assert.match(captured, /left join unified_token_top_latest yes_top/);
      assert.match(captured, /left join unified_token_top_latest no_top/);
      assert.equal(captured.match(/jsonb_to_record\(/g)?.length, 1);
      assert.equal(
        captured.match(/selected_market\.metadata \|\| '\{\}'::jsonb/g)?.length,
        1,
      );
      assert.match(
        captured,
        /as expanded_metadata\s+offset 0\s*\) metadata_expand/,
      );
      assert.match(
        captured,
        /when jsonb_typeof\(metadata_expand\.expanded_metadata\) = 'object'\s+then metadata_expand\.expanded_metadata\s+else '\{\}'::jsonb/,
      );
      const materializedMarketProjection = captured.match(
        /market_base as materialized\s*\(\s*select ([\s\S]*?)\s+from \(select distinct event_id/,
      )?.[1];
      assert.ok(materializedMarketProjection);
      assert.doesNotMatch(
        materializedMarketProjection,
        /expanded_metadata|metadata_expand\.\*/,
      );
      assert.match(
        captured,
        /e\.metadata->>'venueExchange' as event_venue_exchange/,
      );
      assert.match(
        captured,
        /e\.metadata->>'venueAdapter' as event_venue_adapter/,
      );
      assert.match(
        captured,
        /coalesce\(m\.metadata_venue_exchange, e\.event_venue_exchange\) as venue_exchange/,
      );
      assert.match(
        captured,
        /coalesce\(m\.metadata_trade_type, 'clob'\) = 'amm'/,
      );
      assert.match(captured, /m\.metadata as market_metadata/);
      assert.doesNotMatch(
        captured,
        /m\.metadata->>'(?:venueExchange|venueAdapter|address|tradeType)'/,
      );
      assert.equal(
        (
          captured.match(
            /from unified_token_change_24h\s+where token_id = m.resolved_token_(?:yes|no)/g,
          ) ?? []
        ).length,
        cachedChange ? 0 : 2,
      );
      if (!cachedChange) {
        assert.equal(
          (
            captured.match(
              /and feed_current_probability.probability is not null/g,
            ) ?? []
          ).length,
          2,
        );
        assert.match(captured, /feed_historical_probability.probability = 0/);
        assert.doesNotMatch(captured, /unified_book_top\b/);
      }
    } else {
      assert.match(captured, /latest_book as materialized/);
      if (!cachedChange) assert.match(captured, /book_24h as materialized/);
      assert.doesNotMatch(captured, /metadata_expand|jsonb_to_record/);
      assert.match(
        captured,
        /coalesce\(m\.metadata->>'tradeType', 'clob'\) = 'amm'/,
      );
      assert.match(captured, /m\.metadata->>'address' as market_address/);
    }
    if (cachedChange) {
      assert.doesNotMatch(
        captured,
        /unified_token_change_24h|book_24h|yes_24h|no_24h/,
      );
      assert.match(captured, /cached_change\.calculation_version = 2/);
    }
  }
}
console.log(
  "ok - event hydration defaults to indexed token lookups and skips unused history",
);

const predicate = buildObservedCanonicalMarketProbabilityPredicateSql({
  marketAlias: "m",
  minProbParam: "$1",
  maxProbParam: "$2",
});
assert.ok(predicate);
assert.match(predicate, /canonical_probability\.probability >= \$1/i);
assert.match(predicate, /canonical_probability\.probability <= \$2/i);
assert.equal(
  predicate.match(/unified_token_top_latest canonical_yes_top/gi)?.length,
  1,
);
assert.equal(
  predicate.match(/unified_token_top_latest canonical_no_top/gi)?.length,
  1,
);
console.log(
  "ok - observed probability predicate performs one canonical lookup",
);

const observed = buildObservedCanonicalProbabilityFromTopSql({
  yesAlias: "yes_top",
  noAlias: "no_top",
});
assert.doesNotMatch(observed, /interval '10 minutes'/i);
assert.match(observed, /yes_top\.best_bid <= yes_top\.best_ask/i);
assert.match(observed, /no_top\.best_bid <= no_top\.best_ask/i);
assert.match(observed, /abs\(/i);
assert.match(observed, /1 -/i);
console.log(
  "ok - observed probability keeps age out of presentation semantics",
);

let candidateSql = "";
let topSql = "";
const topParams: unknown[][] = [];
let eventSql = "";
const localStatements: string[] = [];
const probabilityMarketSourceQuery =
  /from probability_candidate_events candidate_event\s+join lateral/i;
const client = {
  query: async (sql: string, params: unknown[] = []) => {
    localStatements.push(sql);
    if (probabilityMarketSourceQuery.test(sql)) {
      candidateSql = sql;
      return {
        rows: [
          {
            market_id: "market-1",
            token_yes: "yes-1",
            token_no: "no-1",
            clob_token_ids: null,
          },
          {
            market_id: "market-2",
            token_yes: null,
            token_no: null,
            clob_token_ids: JSON.stringify(["yes-2", "no-2"]),
          },
        ],
        rowCount: 2,
      };
    }
    if (/from unified_token_top_latest\s+where token_id = any/i.test(sql)) {
      topSql = sql;
      topParams.push(params);
      return {
        rows: [
          { token_id: "yes-1", best_bid: "0.79", best_ask: "0.81" },
          { token_id: "no-1", best_bid: "0.19", best_ask: "0.21" },
          { token_id: "yes-2", best_bid: "0.49", best_ask: "0.51" },
          { token_id: "no-2", best_bid: "0.49", best_ask: "0.51" },
        ],
        rowCount: 4,
      };
    }
    if (/orderable_market_candidates as materialized/i.test(sql)) {
      eventSql = sql;
      return { rows: [], rowCount: 0 };
    }
    return { rows: [], rowCount: 0 };
  },
  release: () => undefined,
};
const pool = {
  connect: async () => client,
} as unknown as Pool;
const now = new Date("2026-07-17T12:00:00.000Z");
const commonInputs = {
  limit: 20,
  offset: 0,
  minVol: 0,
  minLiquidity: 0,
  nowParam: now.toISOString(),
  sevenDaysAgo: new Date(now.getTime() - 7 * 86_400_000).toISOString(),
  sevenDaysFromNow: new Date(now.getTime() + 7 * 86_400_000).toISOString(),
  sort: "trending",
  sortDir: "desc" as const,
  view: "events" as const,
};

for (const emptyScope of [
  { candidateEventIds: [] },
  { candidateMarketIds: [] },
]) {
  const queryCount = localStatements.length;
  assert.deepEqual(
    await fetchObservedCanonicalProbabilityMarketIds(pool, {
      ...commonInputs,
      minProb: 0.4,
      maxProb: 0.6,
      ...emptyScope,
    }),
    [],
  );
  assert.equal(localStatements.length, queryCount);
}
console.log("ok - empty probability scopes never scan the market universe");

{
  const queryCount = localStatements.length;
  assert.deepEqual(
    // @ts-expect-error Missing scopes must be rejected statically and stay bounded at runtime.
    await fetchObservedCanonicalProbabilityMarketIds(pool, commonInputs),
    [],
  );
  assert.equal(localStatements.length, queryCount);
}
console.log("ok - missing probability scopes cannot trigger a global query");

assert.deepEqual(
  await fetchObservedCanonicalProbabilityMarketIds(pool, {
    ...commonInputs,
    minProb: 0.7,
    maxProb: undefined,
    candidateEventIds: ["event-1", "event-2"],
    venues: ["polymarket", "limitless"],
    categories: ["sports"],
    endWithin: new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString(),
  }),
  ["market-1"],
);
assert.doesNotMatch(candidateSql, /interval '10 minutes'|\.ts\s*[<>]=?/i);
assert.doesNotMatch(
  candidateSql,
  /probability_market_candidates_strict_market_base/i,
);
assert.match(
  candidateSql,
  /probability_candidate_events as materialized[\s\S]*?lower\(e\.category\)/i,
);
assert.match(
  candidateSql,
  /unnest\(\$\d+::text\[\]\) as selected_event\(event_id\)[\s\S]*?join unified_events e on e\.id = selected_event\.event_id/i,
);
assert.match(
  candidateSql,
  /from probability_candidate_events candidate_event[\s\S]*?join lateral[\s\S]*?where m\.event_id = candidate_event\.id/i,
);
assert.match(candidateSql, /m\.status = 'ACTIVE'/i);
assert.match(candidateSql, /candidate_event\.status = 'ACTIVE'/i);
assert.match(candidateSql, /e\.venue = ANY\(\$\d+::text\[\]\)/i);
assert.match(candidateSql, /e\.end_date is not null/i);
assert.doesNotMatch(candidateSql, /observed_top_candidate_markets/i);
assert.match(
  candidateSql,
  /select\s+strict_market\.market_id,\s+strict_market\.token_yes,\s+strict_market\.token_no,\s+strict_market\.clob_token_ids/i,
);
assert.match(
  candidateSql,
  /probability_grace_market_ids as materialized[\s\S]*?pm_filter\.id = any\(grace_market_ids\.venue_market_ids\)/i,
);
assert.match(candidateSql, probabilityMarketSourceQuery);
assert.doesNotMatch(candidateSql, /unified_market_tokens/i);
assert.doesNotMatch(candidateSql, /left join lateral/i);
assert.match(
  candidateSql,
  /idx_unified_markets_active_event_id|m\.event_id = candidate_event\.id/i,
);
assert.doesNotMatch(candidateSql, /canonical_token_rows as materialized/i);
assert.doesNotMatch(candidateSql, /canonical_top_rows as materialized/i);
assert.doesNotMatch(candidateSql, /canonical_probabilities as materialized/i);
assert.doesNotMatch(candidateSql, /probability\s*[<>]=\s*\$\d+/i);
assert.match(topSql, /from unified_token_top_latest/i);
assert.match(topSql, /where token_id = any\(\$1::text\[\]\)/i);
assert.doesNotMatch(topSql, /canonical_token_pairs|array_agg|initplan/i);
assert.deepEqual(topParams, [[["yes-1", "yes-2"]], [["no-1"]]]);
assert.ok(
  localStatements.some((sql) =>
    /SET LOCAL statement_timeout = '\d+ms'/i.test(sql),
  ),
);
const candidateBatchQueryCount = localStatements.filter((sql) =>
  probabilityMarketSourceQuery.test(sql),
).length;
assert.deepEqual(
  await fetchObservedCanonicalProbabilityMarketIds(pool, {
    ...commonInputs,
    minProb: 0.4,
    maxProb: 0.6,
    candidateEventIds: ["event-2", "event-1"],
    venues: ["polymarket", "limitless"],
    categories: ["sports"],
    endWithin: new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString(),
  }),
  ["market-2"],
);
assert.equal(
  localStatements.filter((sql) => probabilityMarketSourceQuery.test(sql))
    .length,
  candidateBatchQueryCount + 1,
);
assert.deepEqual(topParams.slice(-2), [[["yes-1", "yes-2"]], [["no-2"]]]);
console.log("ok - candidate event batches narrow NO tops for each range");
console.log("ok - feed probability candidates are scoped and time-bounded");
assert.match(candidateSql, /probability_market_sources as materialized/);
assert.equal((candidateSql.match(/from unified_markets m/g) ?? []).length, 1);
assert.match(
  candidateSql,
  /from probability_market_sources\s+where not is_strict/,
);
console.log("ok - strict and grace probability reuse one market read");

{
  let scopedCandidateSql = "";
  let scopedCandidateParams: unknown[] = [];
  const scopedTopParams: unknown[][] = [];
  const scopedClient = {
    query: async (sql: string, params: unknown[] = []) => {
      if (
        /select\s+selected_market\.market_id,\s+m\.token_yes,\s+m\.token_no,\s+m\.clob_token_ids/i.test(
          sql,
        )
      ) {
        scopedCandidateSql = sql;
        scopedCandidateParams = [...params];
        return {
          rows: [
            {
              market_id: "scoped-market-1",
              token_yes: "scoped-yes-1",
              token_no: "scoped-no-1",
              clob_token_ids: null,
            },
            {
              market_id: "scoped-market-2",
              token_yes: null,
              token_no: null,
              clob_token_ids: JSON.stringify(["scoped-yes-2", "scoped-no-2"]),
            },
          ],
          rowCount: 2,
        };
      }
      if (/from unified_token_top_latest\s+where token_id = any/i.test(sql)) {
        scopedTopParams.push(params);
        return {
          rows: [
            {
              token_id: "scoped-yes-1",
              best_bid: "0.79",
              best_ask: "0.81",
            },
            {
              token_id: "scoped-no-1",
              best_bid: "0.19",
              best_ask: "0.21",
            },
            {
              token_id: "scoped-yes-2",
              best_bid: "0.49",
              best_ask: "0.51",
            },
            {
              token_id: "scoped-no-2",
              best_bid: "0.49",
              best_ask: "0.51",
            },
          ],
          rowCount: 4,
        };
      }
      return { rows: [], rowCount: 0 };
    },
    release: () => undefined,
  };
  const scopedPool = {
    connect: async () => scopedClient,
  } as unknown as Pool;

  assert.deepEqual(
    await fetchObservedCanonicalProbabilityMarketIds(scopedPool, {
      ...commonInputs,
      minProb: 0.4,
      maxProb: 0.6,
      candidateMarketIds: ["scoped-market-1", "scoped-market-2"],
    }),
    ["scoped-market-2"],
  );
  assert.match(
    scopedCandidateSql,
    /from unnest\(\$1::text\[\]\)\s+as selected_market\(market_id\)\s+join unified_markets m on m\.id = selected_market\.market_id/i,
  );
  assert.doesNotMatch(
    scopedCandidateSql,
    /unified_market_tokens|probability_candidate_events|probability_market_candidates_strict_market_base|orderable_market_candidates/i,
  );
  assert.deepEqual(scopedCandidateParams, [
    ["scoped-market-1", "scoped-market-2"],
  ]);
  assert.deepEqual(scopedTopParams, [
    [["scoped-yes-1", "scoped-yes-2"]],
    [["scoped-no-2"]],
  ]);
}
console.log("ok - market probability maps only the ranked candidate batch");

const probabilityQueryCountBeforeSingleFlight = localStatements.filter((sql) =>
  probabilityMarketSourceQuery.test(sql),
).length;
const sharedScopeInputs = {
  ...commonInputs,
  candidateEventIds: ["event-1", "event-2"],
  venues: ["polymarket", "limitless"],
  endWithin: new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString(),
};
const [highRangeIds, middleRangeIds] = await Promise.all([
  fetchObservedCanonicalProbabilityMarketIds(pool, {
    ...sharedScopeInputs,
    minProb: 0.71,
    maxProb: 0.91,
  }),
  fetchObservedCanonicalProbabilityMarketIds(pool, {
    ...sharedScopeInputs,
    minProb: 0.4,
    maxProb: 0.6,
  }),
]);
assert.deepEqual(highRangeIds, ["market-1"]);
assert.deepEqual(middleRangeIds, ["market-2"]);
assert.equal(
  localStatements.filter((sql) => probabilityMarketSourceQuery.test(sql))
    .length,
  probabilityQueryCountBeforeSingleFlight + 2,
);
console.log("ok - probability ranges keep independent exact narrowed caches");

assert.deepEqual(
  await fetchFeedEventIds(pool, {
    ...commonInputs,
    marketIds: ["market-1"],
  }),
  [],
);
assert.match(
  eventSql,
  /orderable_market_candidates_strict_market_base as materialized[\s\S]*?from unified_markets m[\s\S]*?join unnest\(\$\d+::text\[\]\) as candidate_filter\(market_id\) on candidate_filter\.market_id = m\.id/i,
);
assert.match(
  eventSql,
  /orderable_market_candidates_pm_recent_candidates as materialized[\s\S]*?join unnest\(\$\d+::text\[\]\) as candidate_filter\(market_id\)[\s\S]*?m\.close_time[\s\S]*?or \([\s\S]*?m\.expiration_time[\s\S]*?union[\s\S]*?join unnest\(\$\d+::text\[\]\) as candidate_filter\(market_id\)[\s\S]*?e\.end_date/i,
);
assert.doesNotMatch(eventSql, /m\.id = ANY\(\$\d+::text\[\]\)/i);
console.log(
  "ok - event pagination drives every orderable branch from preselected market ids",
);
