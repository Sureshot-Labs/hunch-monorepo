// @requires-db
import assert from "node:assert/strict";
import { createIntegrationTestPool } from "./test-database-target.js";
import { getIntelPolicyDefaults } from "./services/runtime-policies.js";
import {
  buildHolderResearchCandidatesFromMarket,
  loadHolderResearchCandidateMarkets,
  selectHolderResearchCandidates,
} from "./services/holder-research.js";
import { selectHolderResearchJevShortlist } from "./services/holder-research-jev.js";
const pool = await createIntegrationTestPool({
  max: 1,
  options: "-c statement_timeout=15000",
});
const db = await pool.connect();
try {
  assert.equal(
    Math.floor(
      Number(
        (await db.query("show server_version_num")).rows[0].server_version_num,
      ) / 10000,
    ),
    16,
  );
  await db.query("begin");
  await db.query(`
    create temporary table wallets(id uuid primary key,address text,chain text,label text,metadata jsonb);
    create temporary table wallet_intel_selector_snapshot(wallet_id uuid,exposure_usd numeric,hedged_notional_usd numeric,hedge_ratio numeric,two_sided_markets int,metrics_volume_30d numeric,metrics_pnl_30d numeric,metrics_trades_30d int,metrics_win_rate_30d numeric,metrics_resolved_win_rate_edge_30d numeric,metrics_resolved_edge_z_score_30d numeric,metrics_resolved_edge_sample_count_30d int,metrics_resolved_stake_usd_30d numeric,last_activity_at timestamptz);
    create temporary table wallet_onchain_state(wallet_id uuid,wallet_kind text,owner_address text,wallet_usd_like_balance numeric,owner_usd_like_balance numeric);
    create temporary table wallet_position_snapshots(wallet_id uuid,venue text,market_id text,outcome_side text,size_usd numeric,snapshot_at timestamptz,shares numeric);
    create temporary table wallet_position_exposure(wallet_id uuid,open_positions_version int,as_of timestamptz,open_positions jsonb);
    create temporary table unified_events(id text,status text,end_date timestamptz,category text,title text,description text,slug text,series_key text,series_title text,metadata jsonb);
    create temporary table unified_markets(id text primary key,event_id text,venue text,title text,slug text,description text,metadata jsonb,outcomes jsonb,category text,close_time timestamptz,expiration_time timestamptz,status text,resolved_outcome text,best_bid numeric,best_ask numeric,last_price numeric,volume_24h numeric,liquidity numeric);
    create temporary table wallet_activity_events(id bigint,venue text,wallet_id uuid,market_id text,outcome_side text,size_usd numeric,delta_shares numeric,action text,activity_type text,occurred_at timestamptz,created_at timestamptz);
    create index on wallet_activity_events(wallet_id,market_id,outcome_side,venue,occurred_at desc);
    create temporary table holder_research_candidate_observations(source_market_id text,side text,observed_at timestamptz);
    create temporary table unified_market_change_24h(market_id text,change_24h numeric,calculation_version int);
    create temporary table unified_market_activity_metrics_24h(market_id text,volume_last_24h_change numeric,volume_last_24h_change_pct numeric,liquidity_change_24h numeric,liquidity_change_pct_24h numeric,open_interest_change_24h numeric,open_interest_change_pct_24h numeric,updated_at timestamptz);
    create temporary table unified_market_tokens(market_id text,outcome_side text,token_id text,updated_at timestamptz);
    create temporary table unified_token_change_24h(token_id text,avg_mid_24h numeric,bucket_24h timestamptz);
    insert into wallets values ('00000000-0000-0000-0000-000000000001','0x1111111111111111111111111111111111111111','polygon','fixture','{}');
    insert into wallet_intel_selector_snapshot select id,60000,0,0,0,90000,12500,100,.7,.25,3,100,90000,now() from wallets;
    insert into unified_markets(id,venue,title,status,category,close_time,best_bid,best_ask,last_price,volume_24h,liquidity)
      select fixture_id,'polymarket','Diplomatic agreement?','ACTIVE','Politics',now()+interval '3 days',.44,.45,.45,100000,50000 from unnest(array['fresh','already_seen','small_move','sold','ordinary','hedged','mixed']) fixture(fixture_id);
    insert into wallet_position_snapshots select w.id,'polymarket',m.id,'YES',case when m.id='ordinary' then 41000 else 15750 end,now(),32000 from wallets w cross join unified_markets m;
    insert into wallet_position_snapshots select id,'polymarket','hedged','NO',3000,now(),32000 from wallets;
    insert into wallet_position_snapshots select id,'polymarket','mixed','NO',2000,now(),30000 from wallets;
    insert into wallets select '00000000-0000-0000-0000-000000000002','0x2222222222222222222222222222222222222222','polygon','second','{}';
    insert into wallet_intel_selector_snapshot select id,60000,0,0,0,90000,12500,100,.7,.25,3,100,90000,now() from wallets where label='second';
    insert into wallet_position_snapshots select id,'polymarket','mixed','YES',30000,now(),60000 from wallets where label='second';
    insert into wallet_position_snapshots select id,'polymarket','ordinary','NO',2500,now(),5000 from wallets where label='second';
    insert into wallet_position_snapshots select id,'polymarket','fresh','YES',2499,now(),4998 from wallets where label='second';
    insert into wallet_position_exposure
      select s.wallet_id,1,now(),jsonb_agg(jsonb_build_object('venue',s.venue,'marketId',s.market_id,
        'outcomeSide',s.outcome_side,'sizeUsd',s.size_usd,'shares',s.shares,'snapshotAt',s.snapshot_at))
      from wallet_position_snapshots s group by s.wallet_id;
    insert into wallet_activity_events select 1,'polymarket',w.id,m.id,'YES',case when m.id='small_move' then 100 else 11874 end,5,case when m.id='sold' then 'SELL' else 'BUY' end,'delta',now()-interval '10 minutes',now()-interval '9 minutes' from wallets w cross join unified_markets m;
    insert into holder_research_candidate_observations values
      ('already_seen','YES',now()-interval '2 minutes'),
      ('fresh','YES',now()-interval '9 minutes 30 seconds');
  `);
  for (const holderResearchPositionSource of ["rollup", "legacy"] as const) {
    const p = {
      ...getIntelPolicyDefaults("holder_research"),
      holderResearchPositionSource,
    };
    const found = await loadHolderResearchCandidateMarkets(db, p);
    assert.deepEqual(found.map((m) => m.marketId).sort(), [
      "fresh",
      "mixed",
      "ordinary",
    ]);
    const mixed = found.find((m) => m.marketId === "mixed");
    const ordinary = found.find((m) => m.marketId === "ordinary")!;
    assert.equal(ordinary.secondaryPositions?.NO?.usd, 2500);
    assert.equal(ordinary.secondaryPositions?.NO?.shares, 5000);
    assert.equal(ordinary.sides.NO.sharpHolders, 0);
    assert.equal(ordinary.sides.NO.usd, 0);
    assert.equal(ordinary.holders.length, 1);
    assert.deepEqual(
      found.filter((m) => m.secondaryPositions).map((m) => m.marketId),
      ["ordinary"],
    );
    assert.equal(mixed?.sides.YES.sharpHolders, 1);
    assert.equal(mixed?.sides.YES.sharpUsd, 30000);
    assert.equal(mixed?.holders.length, 1);
    assert.equal(mixed?.holders[0]?.label, "second");
    const m = found.find((m) => m.marketId === "fresh");
    assert.ok(m?.smallExposureDiscoveryOnly);
    const change = m.holders[0]?.discoveryActivity;
    assert.ok(change?.at && change.lastSeen && change.availableAt);
    assert.ok(
      change.at < change.lastSeen && change.lastSeen < change.availableAt,
    );
    const candidates = buildHolderResearchCandidatesFromMarket(m, p);
    assert.ok(candidates.length > 0 && candidates.every((c) => c.researchOnly));
    assert.equal(
      selectHolderResearchCandidates(candidates, p).selected.length,
      0,
    );
    assert.equal(
      selectHolderResearchJevShortlist({ baseline: [], candidates, policy: p })
        .length,
      1,
    );
    const without = await loadHolderResearchCandidateMarkets(db, {
      ...p,
      jevPreTriageEnabled: false,
    });
    assert.deepEqual(without.map((m) => m.marketId).sort(), [
      "mixed",
      "ordinary",
    ]);
  }
  await db.query(
    "insert into holder_research_candidate_observations values ('fresh','YES',now()-interval '1 minute')",
  );
  const rescan = await loadHolderResearchCandidateMarkets(
    db,
    getIntelPolicyDefaults("holder_research"),
  );
  assert.deepEqual(rescan.map((m) => m.marketId).sort(), ["mixed", "ordinary"]);
  await db.query("savepoint watch_fixture");
  await db.query(`
    insert into unified_markets(id,venue,title,status,category,close_time,best_bid,best_ask,last_price,volume_24h,liquidity)
    select fixture_id,'polymarket','A vs. B','ACTIVE','sports',now()+interval '6 hours',.44,.45,.45,100000,50000 from unnest(array['watch','watch_exit','watch_hedged','watch_seen']) fixture(fixture_id);
    insert into wallet_position_snapshots select w.id,'polymarket',m.id,'YES',4400,now(),10000 from wallets w cross join unified_markets m where w.label='fixture' and m.id like 'watch%';
    insert into wallet_position_snapshots select id,'polymarket','watch_hedged','NO',100,now(),200 from wallets where label='fixture';
    insert into wallet_activity_events select 2,s.venue,s.wallet_id,s.market_id,s.outcome_side,4400,10000,case when s.market_id='watch_exit' then 'SELL' else 'BUY' end,'delta',now(),now() from wallet_position_snapshots s where s.market_id like 'watch%';
    insert into holder_research_candidate_observations values ('watch_seen','YES',now());
  `);
  const watchPolicy = {
    ...getIntelPolicyDefaults("holder_research"),
    dryRun: false,
    holderResearchPositionSource: "legacy" as const,
  };
  const watchMarkets = (
    await loadHolderResearchCandidateMarkets(db, watchPolicy)
  ).filter((m) => m.marketId.startsWith("watch"));
  assert.deepEqual(
    watchMarkets.map((m) => m.marketId),
    ["watch"],
  );
  assert.equal(watchMarkets[0]?.sides.YES.sharpHolders, 0);
  const mover = watchMarkets[0]?.secondaryPositions?.YES?.watch;
  assert.equal(mover?.zScore, 3);
  assert.equal(mover?.pnl30dUsd, 12500);
  assert.equal(mover?.positionShares, 10000);
  assert.equal(mover?.meanStake, 900);
  const probe = buildHolderResearchCandidatesFromMarket(
    watchMarkets[0]!,
    watchPolicy,
  );
  assert.deepEqual(
    probe.map((c) => c.researchOnly),
    ["watch_move"],
  );
  const cheapWatch = {
    ...probe[0]!,
    market: { ...probe[0]!.market, yesProbability: 0.078 },
  };
  const look = {
    candidates: [cheapWatch],
    baseline: [],
    policy: { ...watchPolicy, livePriceCheckEnabled: true },
    lookahead: true,
  };
  assert.equal(selectHolderResearchJevShortlist(look).length, 1);
  assert.equal(
    selectHolderResearchJevShortlist({ ...look, beforeComparison: true })
      .length,
    0,
  );
  assert.equal(
    selectHolderResearchJevShortlist({
      ...look,
      policy: { ...look.policy, livePriceCheckEnabled: false },
    }).length,
    0,
  );
  assert.equal(
    selectHolderResearchCandidates(probe, watchPolicy).selected.length,
    0,
  );
  assert.equal(
    selectHolderResearchJevShortlist({
      baseline: [],
      candidates: probe,
      policy: watchPolicy,
    }).length,
    1,
  );
  assert.equal(
    (
      await loadHolderResearchCandidateMarkets(db, {
        ...watchPolicy,
        pipelineV2Mode: "off",
      })
    ).some((m) => m.marketId === "watch"),
    false,
  );
  assert.equal(
    (
      await loadHolderResearchCandidateMarkets(db, {
        ...watchPolicy,
        maxCandidatePool: 1,
      })
    )[0]?.marketId,
    "ordinary",
  );
  await db.query(`
    update wallet_activity_events set action='SELL' where market_id not in ('ordinary','already_seen');
    insert into wallets(id,address,chain,label,metadata)
      select md5('seen_'||n)::uuid,'test'||n,'polygon','repeat','{}' from generate_series(1,1000) n;
    insert into wallet_intel_selector_snapshot select id,100000,0,0,0,90000,12500,100,.7,.25,3,100,90000,now()
      from wallets where label='repeat';
    insert into wallet_activity_events select 3,'polymarket',id,'already_seen','YES',30000,60000,'BUY','delta',now()-interval '10 minutes',now()-interval '9 minutes'
      from wallets where label='repeat';
    update wallet_activity_events set occurred_at=now()-interval '10 minutes',created_at=now()-interval '1 minute'
      where market_id='ordinary' and wallet_id=(select id from wallets where label='second');
    update wallet_activity_events set created_at=now()-interval '1 minute'
      where market_id='ordinary' and wallet_id=(select id from wallets where label='fixture');
    insert into holder_research_candidate_observations values ('ordinary','YES',now()-interval '2 minutes');
    insert into wallet_position_snapshots select id,'polymarket','already_seen','YES',30000,now(),60000 from wallets where label='repeat' limit 2;
  `);
  const crowded = await loadHolderResearchCandidateMarkets(db, {
    ...watchPolicy,
    maxCandidatePool: 1,
  });
  assert.equal(crowded[0]?.marketId, "ordinary");
  await db.query("rollback to savepoint watch_fixture");
  // A relative increase and a two-wallet accumulation can reach research,
  // never ordinary publication, even below the single move cutoff.
  await db.query(`
    insert into unified_markets(id,venue,title,status,category,close_time,best_bid,best_ask,last_price,volume_24h,liquidity)
      select fixture_id,'polymarket','Diplomatic talks?','ACTIVE','Politics',now()+interval '3 days',.44,.45,.45,100000,50000 from unnest(array['outlier','cohort','ineligible','stale']) fixture(fixture_id);
    update wallet_intel_selector_snapshot set metrics_resolved_stake_usd_30d=400000;
    insert into wallet_position_snapshots select w.id,'polymarket',m.id,'YES',case when m.id in ('outlier','stale') then 9000 else 6000 end,now(),20000 from wallets w cross join unified_markets m where m.id='cohort' or (m.id in ('outlier','ineligible','stale') and w.label='fixture');
    insert into wallet_activity_events select 2,s.venue,s.wallet_id,s.market_id,s.outcome_side,3000,6500,'BUY','delta',case when s.market_id='stale' then now()-interval '1 hour' else now() end,now() from wallet_position_snapshots s where s.market_id in ('outlier','cohort','stale','ineligible');
  `);
  const flowPolicy = {
    ...getIntelPolicyDefaults("holder_research"),
    holderResearchPositionSource: "legacy" as const,
  };
  const flow = await loadHolderResearchCandidateMarkets(db, flowPolicy);
  const withoutJev = await loadHolderResearchCandidateMarkets(db, {
    ...flowPolicy,
    maxCandidatePool: 1,
    jevPreTriageEnabled: false,
  });
  assert.equal(withoutJev.length, 1);
  assert.ok(!withoutJev[0].smallExposureDiscoveryOnly);
  assert.deepEqual(
    flow
      .filter((m) => m.smallExposureDiscoveryOnly)
      .map((m) => m.marketId)
      .sort(),
    ["cohort", "outlier"],
  );
  for (const entry of flow.filter((m) => m.smallExposureDiscoveryOnly)) {
    const leads = buildHolderResearchCandidatesFromMarket(entry, flowPolicy);
    assert.equal(leads.length, 1);
    assert.equal(leads[0].researchOnly, "fresh_small_side");
    assert.equal(
      selectHolderResearchCandidates(leads, flowPolicy).selected.length,
      0,
    );
  }
  // The same exact quantity is still present one hour later. A missed scan
  // may recover it, but never invent the original position or offset.
  const delayed = async () =>
    (await loadHolderResearchCandidateMarkets(db, flowPolicy)).find(
      (m) => m.marketId === "stale",
    );
  await db.query(
    `insert into wallet_position_snapshots select id,'polymarket','stale','YES',9150,now()-interval '1 hour',20000 from wallets where label='fixture'`,
  );
  assert.equal(
    (await delayed())?.holders[0]?.discoveryActivity?.flowLead,
    true,
  );
  // An old delta must clear both proportional and relative size checks
  // on the source snapshot, not only after a price change.
  for (const original of [13000, 7000]) {
    await db.query(
      "update wallet_position_snapshots set size_usd=$1 where market_id='stale' and snapshot_at<now()",
      [original],
    );
    assert.equal(await delayed(), undefined);
  }
  await db.query(
    "update wallet_position_snapshots set size_usd=9150 where market_id='stale' and snapshot_at<now()",
  );
  await db.query(
    `insert into wallet_position_snapshots select id,'polymarket','stale','NO',3000,now()-interval '1 hour',20000 from wallets where label='fixture'`,
  );
  assert.equal(await delayed(), undefined);
  await db.query(
    `update wallet_position_snapshots set shares=case outcome_side when 'YES' then 20001 else 0 end where market_id='stale' and snapshot_at<now()`,
  );
  assert.equal(await delayed(), undefined);
  await db.query(
    `update wallet_position_snapshots set shares=20000 where market_id='stale' and outcome_side='YES'`,
  );
  await db.query(
    `insert into wallet_activity_events select 3,'polymarket',id,'stale','YES',50,110,'SELL','delta',now(),now() from wallets where label='fixture'`,
  );
  assert.equal(await delayed(), undefined);
  // Production stores SELL quantities as absolute magnitudes. Both legs are
  // observed at the same instant; the opposite is below the holder USD floor.
  await db.query(`
    insert into wallet_position_snapshots select id,'polymarket','ordinary','NO',2000,now(),8000 from wallets where label='fixture';
    update wallet_activity_events set occurred_at=now(),action='SELL',delta_shares=5000 where market_id='ordinary';
    insert into wallet_activity_events select 2,'polymarket',id,'ordinary','NO',1000,2000,'BUY','delta',now(),now() from wallets where label='fixture';
  `);
  const delta = async () => {
    const rows = await loadHolderResearchCandidateMarkets(db, {
      ...getIntelPolicyDefaults("holder_research"),
      holderResearchPositionSource: "legacy",
    });
    return rows.find((m) => m.marketId === "ordinary")?.holders[0]
      ?.discoveryActivity;
  };
  assert.equal((await delta())?.deltaShares, -5000);
  assert.equal((await delta())?.unmatchedDelta, -7000);
  await db.query(
    "update wallet_activity_events set action='SELL' where market_id='ordinary' and outcome_side='NO'",
  );
  assert.equal((await delta())?.unmatchedDelta, -3000);
  await db.query(
    "update wallet_activity_events set action='BUY',delta_shares=5000 where market_id='ordinary'",
  );
  const neutral = await delta();
  assert.equal(neutral?.unmatchedDelta, 0);
  assert.equal(neutral?.usd, null);
  // Saturate the minimum 1,000-wallet budget with larger but inactive
  // qualified portfolios. Actual fresh actors must still be inspected.
  await db.query(`
    insert into wallet_intel_selector_snapshot
    select md5('inactive-'||n)::uuid,900000,0,0,0,90000,12500,100,.7,.25,3,100,90000,now()-interval '48 hours'
    from generate_series(1,1001) as sample_wallet(n);
    insert into wallets select wallet_id,'inactive','polygon','inactive','{}' from wallet_intel_selector_snapshot where exposure_usd=900000;
  `);
  for (const holderResearchPositionSource of ["rollup", "legacy"] as const) {
    const active = await loadHolderResearchCandidateMarkets(db, {
      ...flowPolicy,
      holderResearchPositionSource,
      maxCandidatePool: 32,
    });
    assert.ok(active.some((m) => m.marketId === "mixed"));
  }
  console.log(
    "PG16: old publication pool preserved; exact fresh sub-floor side found by legacy and rollup with no ordinary selection",
  );
} finally {
  try {
    await db.query("rollback");
  } finally {
    db.release();
    await pool.end();
  }
}
