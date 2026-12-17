import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import {
  account,
  latestHouseSetup,
  requestHouseSetupCheck,
  boundary,
  confirmHousePreview,
  enqueue,
  finishHouseZeroFill,
  hasHouseExitInFlight,
  houseExitInFlightSql,
  houseAiExitAttemptSql,
  readHouseAiExitAttempt,
  houseAdminActivitySql,
  houseBuyEligibility,
  houseBuyEligibilitySql,
  houseSellPosition,
  pollSignals,
  recordHouseWorker,
  reserveBuy,
  reserveHouseModelCost,
  type Action,
} from "./services/house-trader-store.js";
import { houseTraderDefault } from "./services/house-trader-policy.js";
import { houseSourcesSql } from "./services/house-trader-source.js";
import { advanceHouseTrailSql } from "./services/house-trader-trailing.js";
import {
  housePortfolioTotalsSql,
  reconcileHouseMarkedLots,
} from "./services/house-trader-period.js";
import {
  houseQueuedWorkSql,
  housePositionMarketSql,
  houseClaimConflictSql,
} from "./services/house-trader-work-sql.js";
import {
  originalHouseSignal,
  recentHouseEvidenceSql,
} from "./services/house-trader-facts.js";
import { recordHouseModelUsage } from "./services/house-trader-ai-usage.js";
import {
  addHouseChats,
  deliverHouseJournal,
  houseNoticeFactsSql,
  listHouseChats,
} from "./services/house-trader-telegram.js";
import {
  houseDecisionWindowSql,
  houseSaveSettingsSql,
  readHouseContext,
} from "./services/house-trader-context.js";
import {
  buildPolymarketAssetContext,
  resolvePolymarketMarketAssets,
} from "@hunch/shared";
import {
  houseStoredFillLocatorsSql,
  houseStoredOrderSql,
  readHouseStoredOrder,
} from "./services/house-trader-fill-evidence.js";
import { houseTraderProtectedMarketReferencesSql } from "./services/house-trader-retention.js";
import {
  houseSweepBoundarySql,
  houseSweepRevertedSql,
} from "./services/house-trader-withdrawal.js";

const connectionString = process.env.HOUSE_FIXTURE_URL;
assert.ok(connectionString);
const target = new URL(connectionString);
assert.ok(
  target.hostname === "127.0.0.1" && target.pathname === "/house_fixture",
);
const schema = `house_trader_fixture_${randomBytes(6).toString("hex")}`;
const db = new Pool({
  connectionString,
  max: 8,
  options: `-c search_path=${schema}`,
});
const migration = (name: string) =>
  readFile(
    new URL(`../../../packages/db/migrations/${name}`, import.meta.url),
    "utf8",
  );
try {
  const {
    rows: [server],
  } = await db.query(
    "select current_database() as db, current_setting('server_version_num') as version",
  );
  assert.equal(server.db, "house_fixture");
  assert.equal(Math.floor(Number(server.version) / 10000), 16);
  await db.query(`create schema ${schema}`);
  await db.query(
    "create table users(id uuid primary key default gen_random_uuid())",
  );
  await db.query(`create table unified_markets(id text primary key,event_id text,venue text,category text,status text,
    token_yes text,token_no text,close_time timestamptz,expiration_time timestamptz,metadata jsonb)`);
  await db.query("create table wallets(id uuid primary key,address text)");
  await db.query(
    "create table unified_market_tokens(market_id text, token_id text, outcome_side text)",
  );
  for (const name of ["0079_ai_notes.sql", "0302_house_trader.sql"])
    await db.query(await migration(name));
  const user = (await db.query("insert into users default values returning id"))
    .rows[0].id;
  await db.query(
    `insert into house_trader_account(user_id,deposit_wallet,active,settings,cursor_at)
    values($1,'fixture',true,$2,now()-interval '10 minutes')`,
    [user, { ...houseTraderDefault, dailyBuyUsd: "2" }],
  );
  const reportDb = await db.connect();
  try {
    await reportDb.query("begin");
    const lots = (
      await reportDb.query(
        `insert into house_trader_actions(account_user_id,action_key,kind,state,revision,result)
    select $1,'period-'||n,'buy','filled',1,'{"cashDeltaRaw":"-10000000","fillSharesRaw":"10000000"}'::jsonb from generate_series(1,21) as seq(n) returning id`,
        [user],
      )
    ).rows;
    const lastLot = lots[20].id;
    await reportDb.query(
      `insert into house_trader_actions(account_user_id,action_key,kind,state,revision,request,result)
    values($1,'manual-part','sell','done',1,jsonb_build_object('positionId',$2::text),'{"cashDeltaRaw":"10000000","fillSharesRaw":"5000000"}')`,
      [user, lastLot],
    );
    const report = (await reportDb.query(housePortfolioTotalsSql, [user]))
      .rows[0];
    assert.equal(report.periodRealizedRaw, "5000000");
    const cached = new Map(lots.map((l) => [l.id, { sharesRaw: "10000000" }]));
    assert.equal(
      reconcileHouseMarkedLots(report.openQuantities, cached).length,
      21,
    );
    assert.equal(
      cached.has(lastLot),
      false,
      "a prior page cannot count the 5 sold shares again",
    );
    console.log(
      "PG16 ledger totals:",
      (
        await reportDb.query(
          "explain (analyze,format json,buffers) " + housePortfolioTotalsSql,
          [user],
        )
      ).rows[0]["QUERY PLAN"][0]["Execution Time"],
      "ms",
    );
  } finally {
    await reportDb.query("rollback");
    reportDb.release();
  }
  await db.query(`insert into unified_markets values
    ('polymarket:1','event:1','polymarket','sports','ACTIVE',null,null,now()+interval '2 hours',null),
    ('polymarket:2','event:2','polymarket','sports','ACTIVE',null,null,now()+interval '2 hours',null)`);
  await db.query(`insert into unified_market_tokens values
    ('polymarket:1','100','YES'),('polymarket:1','101','NO'),('polymarket:2','200','YES')`);
  const frozen = {
    publicationDecisionV1: {
      version: 1,
      authority: "holder_research_quality_gate",
      status: "PUBLISH",
    },
    signalPriceSnapshotV1: {
      version: 1,
      marketId: "polymarket:1",
      venue: "polymarket",
      displaySide: "YES",
      displayPriceSource: "midpoint",
      displayPrice: 0.49,
      asOf: new Date(Date.now() - 120_000).toISOString(),
      YES: { ask: 0.5, bid: 0.48, mark: 0.49 },
      NO: { ask: null, bid: null, mark: null },
    },
    socialInstrumentV1: {
      marketId: "polymarket:1",
      venue: "polymarket",
      outcome: "YES",
      tokenId: "100",
      generation: "137:0x0000000000000000000000000000000000000033:v2",
    },
  };
  for (const [label, revision, status, minutes, snapshot] of [
    ["eligible", "initial", "active", 1, frozen],
    ["update", "update", "active", 1, frozen],
    ["retracted", "initial", "retracted", 1, frozen],
    ["old", "initial", "active", 20, frozen],
    [
      "no-publish",
      "initial",
      "active",
      1,
      { ...frozen, publicationDecisionV1: null },
    ],
    [
      "wrong-token",
      "initial",
      "active",
      1,
      {
        ...frozen,
        socialInstrumentV1: { ...frozen.socialInstrumentV1, tokenId: "101" },
      },
    ],
  ] as const) {
    const note = (
      await db.query(
        `insert into ai_notes(note_key,note_type,status,title,description,source_kind,source_id,producer_type,producer_run_id,direction,lineage,metrics,created_at)
      values($1,'signal',$2,'fixture','fixture','market','polymarket:1','holder_research','run','up',
      jsonb_build_object('revision_kind',$3::text),$4,now()-$5::int*interval '1 minute') returning id`,
        [label, status, revision, snapshot, minutes],
      )
    ).rows[0].id;
    await db.query(
      "insert into ai_note_targets(note_id,target_kind,target_id,is_primary) values($1,'market','polymarket:1',true)",
      [note],
    );
  }
  await pollSignals(db);
  await pollSignals(db);
  let first = (await db.query("select * from house_trader_actions")).rows[0];
  assert.equal(first.token_id, "100");
  assert.equal(
    (await db.query("select id from house_trader_actions")).rowCount,
    1,
  );
  // Replaying the same native cursor must not enqueue a second BUY.
  await db.query(
    "update house_trader_account set cursor_at=now()-interval '90 seconds'",
  );
  await pollSignals(db);
  assert.equal(
    (await db.query("select id from house_trader_actions")).rowCount,
    1,
  );
  const a = await account(db);
  assert.ok(a);
  assert.equal(await houseBuyEligibility(db, a, first), null);
  assert.equal(
    (await db.query(houseSourcesSql, [[first.request.noteId]])).rowCount,
    0,
    "absent source evidence is not a reported exit",
  );
  const observedEvidence = (
    await db.query(recentHouseEvidenceSql, [first.market_id, first.event_id])
  ).rows;
  assert.ok(observedEvidence.length > 0 && observedEvidence.length <= 6);
  // Use another event so these fixtures cannot enter the signal selector.
  await db.query(`with sample_notes as (
    insert into ai_notes(note_key,note_type,status,title,description,source_kind,source_id,producer_type,producer_run_id,direction,lineage,metrics,created_at)
    select 'review-'||s.n,'signal','active','fixture','fact','event','review-fixture','map_signals','fixture','up','{}','{}',now()-s.n*interval '1 hour' from generate_series(1,7) s(n)
    returning id
  ) insert into ai_note_targets(note_id,target_kind,target_id,is_primary) select id,'event','review-fixture',true from sample_notes`);
  const ranked = async () =>
    (
      await db.query(recentHouseEvidenceSql, ["missing", "review-fixture"])
    ).rows.map((r) => r.id);
  const six = await ranked();
  assert.equal(six.length, 6);
  await db.query(
    "update ai_notes set updated_at=now() where note_key='review-7'",
  );
  assert.deepEqual(
    await ranked(),
    six,
    "touching seventh note cannot displace real news",
  );
  const firstNote = first.request.noteId;
  await db.query(
    "update unified_markets set close_time=now()+interval '1 minute' where id=$1",
    [first.market_id],
  );
  assert.equal(
    await houseBuyEligibility(db, a, first),
    "market_outside_close_window",
  );
  await db.query(
    "update unified_markets set close_time=now()+interval '2 hours' where id=$1",
    [first.market_id],
  );
  assert.equal(
    await houseBuyEligibility(
      db,
      { ...a, settings: { ...houseTraderDefault, categories: ["crypto"] } },
      first,
    ),
    "category_filtered",
  );
  await db.query(
    "update ai_notes set created_at=now()-interval '31 minutes' where id=$1",
    [firstNote],
  );
  assert.equal(await houseBuyEligibility(db, a, first), "signal_expired");
  await db.query(
    "update ai_notes set created_at=now()-interval '1 minute' where id=$1",
    [firstNote],
  );
  await db.query(
    "update unified_market_tokens set token_id='102' where market_id=$1 and outcome_side='YES'",
    [first.market_id],
  );
  assert.equal(
    await houseBuyEligibility(db, a, first),
    "signal_or_instrument_inactive",
  );
  await db.query(
    "update unified_market_tokens set token_id='100' where market_id=$1 and outcome_side='YES'",
    [first.market_id],
  );
  const opposite = await enqueue(db, a, {
    key: "already_open_same_market",
    kind: "buy",
    market: first.market_id,
    event: first.event_id,
    token: "101",
    outcome: "NO",
  });
  assert.ok(opposite);
  await db.query(
    "update house_trader_actions set state='submitted',budget_raw=1 where id=$1",
    [opposite.id],
  );
  assert.equal(await houseBuyEligibility(db, a, first), "position_open");
  await db.query(
    "update house_trader_actions set state='skipped' where id=$1",
    [opposite.id],
  );
  const secondMark = {
    ...frozen,
    socialInstrumentV1: {
      ...frozen.socialInstrumentV1,
      marketId: "polymarket:2",
      tokenId: "200",
    },
  };
  const secondNote = (
    await db.query<{ id: string }>(
      `insert into ai_notes(note_key,note_type,status,title,description,source_kind,source_id,producer_type,producer_run_id,direction,lineage,metrics)
       values('second','signal','active','fixture','fixture','market','polymarket:2','holder_research','run','up',
       '{"revision_kind":"initial"}',$1) returning id`,
      [secondMark],
    )
  ).rows[0].id;
  await db.query(
    "insert into ai_note_targets(note_id,target_kind,target_id,is_primary) values($1,'market','polymarket:2',true)",
    [secondNote],
  );
  let second = await enqueue(db, a, {
    key: "second",
    kind: "buy",
    market: "polymarket:2",
    event: "event:2",
    token: "200",
    outcome: "YES",
    request: {
      automatic: true,
      noteId: secondNote,
      generation: secondMark.socialInstrumentV1.generation,
    },
  });
  assert.ok(second);
  await db.query(
    "update house_trader_actions set state='working',claim_token=gen_random_uuid(),created_at=now()-interval '3 days' where id in ($1,$2)",
    [first.id, second.id],
  );
  first = (
    await db.query("select * from house_trader_actions where id=$1", [first.id])
  ).rows[0];
  second = (
    await db.query("select * from house_trader_actions where id=$1", [
      second.id,
    ])
  ).rows[0];
  assert.ok(second);
  await assert.rejects(
    boundary(db, first, "without-reservation"),
    /submission_already_claimed/,
  );
  await db.query(
    'update house_trader_account set settings=settings || \'{"aiDailyUsd":"0.025"}\'',
  );
  assert.equal(
    await reserveHouseModelCost(db, { ...first, claim_token: null }, 25_000n),
    "ai_budget_or_claim_unavailable",
  );
  const basisForFixture = { versions: [], price: 5100 };
  const modelReservations = await Promise.all([
    reserveHouseModelCost(db, first, 25_000n, basisForFixture),
    reserveHouseModelCost(db, second, 25_000n, basisForFixture),
  ]);
  assert.equal(
    modelReservations.filter((reservation) => reservation === null).length,
    1,
  );
  assert.deepEqual(
    (
      await db.query(
        "select result->'aiExitBasis' as basis from house_trader_actions where result ? 'aiReservedRaw'",
      )
    ).rows[0].basis,
    basisForFixture,
  );
  assert.equal(
    await reserveHouseModelCost(db, first, 25_000n),
    "ai_budget_or_claim_unavailable",
  );
  const reserves = await Promise.all([
    reserveBuy(db, first, 1_500_000n, 10_000_000n),
    reserveBuy(db, second, 1_500_000n, 10_000_000n),
  ]);
  assert.equal(reserves.filter((value) => value === null).length, 1);
  const winner = reserves[0] === null ? first : second;
  const loser = reserves[0] === null ? second : first;
  await assert.rejects(
    boundary(
      db,
      { ...winner, claim_token: "00000000-0000-0000-0000-000000000000" },
      "stale-worker",
    ),
    /submission_already_claimed/,
  );
  await db.query(
    "update unified_markets set close_time=now()+interval '1 minute' where id=$1",
    [winner.market_id],
  );
  await assert.rejects(
    boundary(db, winner, "reject-stale-window"),
    /market_outside_close_window/,
  );
  await db.query(
    "update unified_markets set close_time=now()+interval '2 hours' where id=$1",
    [winner.market_id],
  );
  await assert.rejects(
    boundary(db, winner, "expired-book", {
      bookExpiresAt: "2000-01-01T00:00:00.000Z",
    }),
    /stale_orderbook/,
  );
  await boundary(db, winner, "fixture-hash", {
    bookExpiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  await assert.rejects(
    boundary(db, winner, "duplicate"),
    /submission_already_claimed/,
  );
  await db.query("update house_trader_actions set state='filled' where id=$1", [
    winner.id,
  ]);
  const sell = {
    ...winner,
    kind: "sell",
    request: { positionId: winner.id },
  } satisfies Action;
  assert.equal((await houseSellPosition(db, sell))?.id, winner.id);
  assert.equal(await houseSellPosition(db, { ...sell, token_id: "999" }), null);
  assert.equal(await houseSellPosition(db, { ...sell, outcome: "NO" }), null);
  assert.equal(
    await houseSellPosition(db, {
      ...sell,
      request: { positionId: "invalid" },
    }),
    null,
  );
  assert.equal(
    await reserveBuy(db, loser, 1_500_000n, 10_000_000n),
    "daily_limit",
  );
  await db.query(
    "update house_trader_account set active=false,revision=revision+1 where singleton",
  );
  await assert.rejects(
    boundary(db, loser, "paused"),
    /strategy_changed_or_paused/,
  );
  await db.query(
    `update house_trader_actions set result='{"cashDeltaRaw":"-1500000","fillSharesRaw":"3000000"}' where id=$1`,
    [winner.id],
  );
  await db.query(
    `insert into house_trader_actions(account_user_id,action_key,kind,state,revision,request,result)
    values($1,'partial sell','sell','done',0,jsonb_build_object('positionId',$2::text),
      '{"cashDeltaRaw":"1000000","fillSharesRaw":"1500000"}')`,
    [user, winner.id],
  );
  const {
    rows: [accounting],
  } = await db.query(housePortfolioTotalsSql, [user]);
  assert.equal(accounting.pnlUsd, "0.250000");
  const explain = await db.query(
    `explain (analyze,buffers,format json) ${housePortfolioTotalsSql}`,
    [user],
  );
  assert.ok(explain.rows[0]["QUERY PLAN"][0]["Execution Time"] >= 0);
  const handoffReference = "batch:7:2000000000";
  const withdrawal = (
    await db.query<{ id: string }>(
      `insert into house_trader_actions(account_user_id,action_key,kind,state,revision,reference,result)
       values($1,'withdrawal','withdraw','submitted',0,$2,'{"phase":"handoff","relayerId":"fixture"}')
       returning id`,
      [user, handoffReference],
    )
  ).rows[0];
  const firstLegHash = `0x${"a".repeat(64)}`;
  const revertedSweepHash = `0x${"b".repeat(64)}`;
  const nextSweepHash = `0x${"c".repeat(64)}`;
  const startSweep = (hash: string, nonce: number) =>
    db.query(houseSweepBoundarySql, [
      withdrawal.id,
      hash,
      handoffReference,
      "encrypted-fixture",
      nonce,
      firstLegHash,
    ]);
  assert.equal((await startSweep(revertedSweepHash, 10)).rowCount, 1);
  assert.equal((await startSweep(nextSweepHash, 11)).rowCount, 0);
  assert.equal(
    (await db.query(houseSweepRevertedSql, [withdrawal.id, nextSweepHash]))
      .rowCount,
    0,
  );
  assert.equal(
    (await db.query(houseSweepRevertedSql, [withdrawal.id, revertedSweepHash]))
      .rowCount,
    1,
  );
  const resumed = (
    await db.query(
      "select reference,protected_submission,result from house_trader_actions where id=$1",
      [withdrawal.id],
    )
  ).rows[0];
  assert.equal(resumed.reference, handoffReference);
  assert.equal(resumed.result.phase, "handoff");
  assert.equal(resumed.result.transactionHash, firstLegHash);
  assert.equal(resumed.protected_submission, null);
  assert.equal((await startSweep(nextSweepHash, 11)).rowCount, 1);
  const newPreview = async (label: string) => {
    const item = (
      await db.query<{ id: string }>(
        `insert into house_trader_actions(account_user_id,action_key,kind,state,revision,reason,request,
          market_id,event_id,token_id,outcome)
       values($1,$2,'sell','review',0,'confirm_preview',jsonb_build_object('positionId',$3::text),
         $4,$5,$6,$7)
       returning id`,
        [
          user,
          label,
          winner.id,
          winner.market_id,
          winner.event_id,
          winner.token_id,
          winner.outcome,
        ],
      )
    ).rows[0];
    return item.id;
  };
  const preview = await newPreview("preview");
  const other = await newPreview("other preview");
  assert.equal(await hasHouseExitInFlight(db, user, winner.id, "ai"), true);
  assert.deepEqual(await confirmHousePreview(db, user, preview, "test-admin"), {
    ok: true,
  });
  assert.deepEqual(await confirmHousePreview(db, user, other, "test-admin"), {
    error: "position_exit_already_pending",
  });
  assert.deepEqual(await confirmHousePreview(db, user, preview, "test-admin"), {
    error: "preview_expired_or_used",
  });
  const eligibleAfterFailure = (
    await db.query<Action>(
      `update house_trader_actions set state='working',claim_token=gen_random_uuid(),
        request=request || jsonb_build_object('confirmedAt',now()-interval '4 minutes') where id=$1 returning *`,
      [preview],
    )
  ).rows[0];
  await assert.rejects(
    boundary(db, eligibleAfterFailure, "late-submit"),
    /manual_confirmation_expired/,
  );
  await db.query(
    "update house_trader_actions set state='skipped',updated_at=now()-interval '4 minutes' where id in ($1,$2)",
    [preview, other],
  );
  assert.equal(
    await hasHouseExitInFlight(db, user, winner.id, "ai"),
    false,
    "expired previews don't hold a position",
  );
  await recordHouseWorker(db, user, { status: "running" });
  await recordHouseWorker(db, user, { status: "completed", observed: 1 });
  assert.deepEqual((await account(db))?.worker_status, {
    status: "completed",
    observed: 1,
  });
  await db.query(
    "update house_trader_actions set created_at=now()-interval '14 days' where id=$1",
    [withdrawal.id],
  );
  await db.query(
    `insert into house_trader_actions(account_user_id,action_key,kind,state,revision)
      select $1,'history:' || fixture_row.sequence,'buy','skipped',1
      from generate_series(1,3000) as fixture_row(sequence)`,
    [user],
  );
  await db.query("analyze house_trader_actions");
  const activity = (await db.query(houseAdminActivitySql, [user])).rows;
  assert.equal(
    activity.filter((row) => row.id === withdrawal.id).length,
    1,
    "an older pending withdrawal remains visible",
  );
  assert.ok(activity.length <= 80);
  const before = await account(db);
  assert.ok(before);
  await db.query(
    `insert into house_trader_actions(account_user_id,action_key,kind,state,revision)
    select $1,'not-a-decision:' || fixture_row.row_num,'buy','queued',$2
    from generate_series(1,81) as fixture_row(row_num)`,
    [user, before.revision],
  );
  assert.equal((await readHouseContext(db, before)).memory.decisions.length, 8);
  const clearedAt = (
    await db.query("select clock_timestamp() as cleared_at")
  ).rows[0].cleared_at.toISOString();
  await db.query(houseSaveSettingsSql, [
    { ...before.settings, memoryClearedAt: clearedAt },
    0,
  ]);
  const after = await account(db);
  assert.ok(after);
  assert.equal(after.revision, before.revision);
  assert.equal((await readHouseContext(db, after)).memory.decisions.length, 0);
  assert.equal(
    (
      await db.query(
        "select count(*)::int as n from house_trader_actions where account_user_id=$1 and revision=$2 and state='queued' and action_key like 'not-a-decision:%'",
        [user, after.revision],
      )
    ).rows[0].n,
    81,
  );
  await db.query(houseSaveSettingsSql, [before.settings, 1]);
  assert.equal((await account(db))?.revision, before.revision + 1);
  const eligibilityBind = [
    firstNote,
    first.market_id,
    first.outcome,
    first.token_id,
    first.request.generation,
    { publicationDecisionV1: frozen.publicationDecisionV1 },
    30,
    user,
    first.id,
    first.event_id,
  ];
  const readPlan = async (sql: string, values: unknown[]) => {
    const explain = (
      await db.query(`explain (analyze,buffers,format json) ${sql}`, values)
    ).rows[0]["QUERY PLAN"][0];
    type PlanNode = { "Index Name"?: string; Plans?: PlanNode[] };
    const findIndexes = (plan: PlanNode): string[] => [
      ...(plan["Index Name"] ? [plan["Index Name"]] : []),
      ...(plan.Plans ?? []).flatMap(findIndexes),
    ];
    return {
      ms: explain["Execution Time"],
      sharedHits: explain.Plan["Shared Hit Blocks"],
      returned: explain.Plan["Actual Rows"],
      indexes: [...new Set(findIndexes(explain.Plan))],
    };
  };
  console.info("PG16 local EXPLAIN", {
    eligibility: await readPlan(houseBuyEligibilitySql, eligibilityBind),
    adminActivity: await readPlan(houseAdminActivitySql, [user]),
    decisionMemory: await readPlan(houseDecisionWindowSql, [
      user,
      "-infinity",
      8,
    ]),
  });
  await db.query(
    "insert into unified_markets(id) values ('polymarket:retention-fixture')",
  );
  const retentionRow = (
    await db.query<{ id: string }>(
      `insert into house_trader_actions(account_user_id,action_key,kind,state,revision,market_id)
     values($1,'retention-fixture','buy','filled',0,'polymarket:retention-fixture') returning id`,
      [user],
    )
  ).rows[0];
  await assert.rejects(
    db.query(
      "delete from unified_markets where id='polymarket:retention-fixture'",
    ),
    /house_trader_actions_protected_market_id_fkey/,
  );
  await db.query(
    "update house_trader_actions set state='skipped',reason='category_filtered' where id=$1",
    [retentionRow.id],
  );
  assert.equal(
    (
      await db.query(
        "delete from unified_markets where id='polymarket:retention-fixture'",
      )
    ).rowCount,
    1,
  );
  const audit = (
    await db.query(
      "select market_id,protected_market_id from house_trader_actions where id=$1",
      [retentionRow.id],
    )
  ).rows[0];
  assert.deepEqual(audit, {
    market_id: "polymarket:retention-fixture",
    protected_market_id: null,
  });
  // A retention batch selected before an action was queued must not win a
  // race with an uncommitted FK reference from the worker.
  await db.query(
    "insert into unified_markets(id) values ('polymarket:retention-race')",
  );
  const queueClient = await db.connect();
  const deleteClient = await db.connect();
  try {
    await queueClient.query("begin");
    await queueClient.query(
      `insert into house_trader_actions(account_user_id,action_key,kind,state,revision,market_id)
        values($1,'retention-race','buy','queued',0,'polymarket:retention-race')`,
      [user],
    );
    await deleteClient.query("begin");
    await deleteClient.query("set local lock_timeout = '150ms'");
    await assert.rejects(
      deleteClient.query(
        "delete from unified_markets where id='polymarket:retention-race'",
      ),
      { code: "55P03" },
    );
    await deleteClient.query("rollback");
    await queueClient.query("commit");
    await assert.rejects(
      deleteClient.query(
        "delete from unified_markets where id='polymarket:retention-race'",
      ),
      { code: "23503" },
    );
  } finally {
    await queueClient.query("rollback").catch(() => {});
    await deleteClient.query("rollback").catch(() => {});
    queueClient.release();
    deleteClient.release();
  }
  await db.query(`create table orders(id uuid primary key default gen_random_uuid(),
    user_id uuid not null, venue text, order_hash text, venue_order_id text,
    wallet_address text, signer_address text, token_id text, side text, order_payload jsonb,
    status text, filled_size numeric);
    create index idx_orders_order_hash on orders(order_hash);
    create table order_fills(order_id uuid not null,venue_trade_id text,provider_tx_hash text,provider_status text);
    create index idx_order_fills_order_id on order_fills(order_id);`);
  const asset = buildPolymarketAssetContext(
    "polymarket:1",
    resolvePolymarketMarketAssets({
      version: "v1",
      conditionId: `0x${"1".repeat(64)}`,
      clobTokenIds: ["100", "101"],
      outcomes: ["YES", "NO"],
    }),
    "100",
  );
  const identity = {
    userId: user,
    asset,
    hash: `0x${"a".repeat(64)}`,
    owner: `0x${"2".repeat(40)}`,
    signer: `0x${"3".repeat(40)}`,
    side: "BUY" as const,
  };
  assert.deepEqual(await readHouseStoredOrder(db, identity), {
    state: "ok",
    venueOrderId: null,
    fills: [],
    hasExecution: false,
  });
  const storedOrder = (
    await db.query<{ id: string }>(
      `insert into orders(user_id,venue,order_hash,venue_order_id,wallet_address,signer_address,token_id,side,order_payload)
      values($1,'polymarket',$2,'fixture',$3,$4,'100','BUY',$5) returning id`,
      [
        user,
        identity.hash,
        identity.owner,
        identity.signer,
        { assetContext: asset },
      ],
    )
  ).rows[0];
  const locator = `0x${"b".repeat(64)}`;
  await db.query("insert into order_fills values($1,'trade-one',$2,'MINED')", [
    storedOrder.id,
    locator,
  ]);
  await db.query(
    "update orders set status='matched',filled_size=123 where id=$1",
    [storedOrder.id],
  );
  assert.deepEqual(await readHouseStoredOrder(db, identity), {
    state: "ok",
    venueOrderId: "fixture",
    hasExecution: true,
    fills: [
      {
        venue_trade_id: "trade-one",
        provider_tx_hash: locator,
        provider_status: "MINED",
      },
    ],
  });
  assert.deepEqual(
    await readHouseStoredOrder(db, { ...identity, side: "SELL" }),
    { state: "conflict" },
  );
  assert.deepEqual(
    await readHouseStoredOrder(db, { ...identity, signer: identity.owner }),
    { state: "conflict" },
  );
  const pendingOrder = (
    await db.query<Action>(
      `insert into house_trader_actions(account_user_id,action_key,kind,state,revision,reference,budget_raw)
      values($1,'zero-fill-race','buy','submitted',0,$2,1000000) returning *`,
      [user, identity.hash],
    )
  ).rows[0];
  await finishHouseZeroFill(db, pendingOrder, identity.hash);
  assert.deepEqual(
    (
      await db.query(
        "select state,reason,budget_raw from house_trader_actions where id=$1",
        [pendingOrder.id],
      )
    ).rows[0],
    {
      state: "submitted",
      reason: "clob_zero_fill_conflicts_with_saved_execution",
      budget_raw: "1000000",
    },
  );
  await db.query("delete from order_fills where order_id=$1", [storedOrder.id]);
  await db.query(
    "update orders set status='unmatched',filled_size=0 where id=$1",
    [storedOrder.id],
  );
  await finishHouseZeroFill(db, pendingOrder, identity.hash);
  const cleared = (
    await db.query(
      "select state,reason from house_trader_actions where id=$1",
      [pendingOrder.id],
    )
  ).rows[0];
  assert.deepEqual(cleared, { state: "skipped", reason: "venue_no_fill" });
  await db.query(
    `insert into order_fills
    select $1,'extra:' || series.row_num,$2,'MINED' from generate_series(1,33) series(row_num)`,
    [storedOrder.id, locator],
  );
  assert.deepEqual(await readHouseStoredOrder(db, identity), {
    state: "limit",
  });
  await db.query(
    `insert into orders(user_id,venue,order_hash,venue_order_id,status)
       select $1,'polymarket','0x'||lpad(to_hex(series.row_num),64,'0'),
           'test-'||series.row_num,'matched' from generate_series(1,50000) series(row_num)`,
    [user],
  );
  await db.query(`insert into order_fills(order_id,venue_trade_id,provider_status)
      select order_row.id,'historic:'||series.ordinality,'MINED'
      from orders order_row cross join generate_series(1,2) series(ordinality)
      where order_row.venue_order_id like 'test-%';
    insert into unified_markets(id) select 'polymarket:bulk' || series.row_num
      from generate_series(1,4000) series(row_num);`);
  await db.query(
    `insert into house_trader_actions(account_user_id,action_key,kind,state,revision,market_id)
      select $1,'historic-terminal:' || series.row_num,'buy','skipped',0,
             'polymarket:bulk'||(series.row_num%4000+1)
      from generate_series(1,30000) series(row_num)`,
    [user],
  );
  await db.query(
    "analyze orders; analyze order_fills; analyze house_trader_actions; analyze unified_markets",
  );
  const protectedSql = `with review_candidates as materialized (
      select id as market_id from unified_markets order by id limit 1000)
    ${houseTraderProtectedMarketReferencesSql("review_candidates")}`;
  const protectedRows = (await db.query(protectedSql)).rows;
  assert.ok(protectedRows.some((row) => row.market_id === winner.market_id));
  assert.ok(
    protectedRows.every(
      (row) => !(row.market_id as string).startsWith("polymarket:bulk"),
    ),
  );
  const plans = {
    storedOrder: await readPlan(houseStoredOrderSql, [identity.hash, user]),
    storedFills: await readPlan(houseStoredFillLocatorsSql, [
      storedOrder.id,
      33,
    ]),
    retention: await readPlan(protectedSql, []),
  };
  assert.ok(plans.storedOrder.indexes.includes("idx_orders_order_hash"));
  assert.ok(plans.storedFills.indexes.includes("idx_order_fills_order_id"));
  assert.ok(
    plans.retention.indexes.includes(
      "house_trader_actions_protected_market_ref",
    ),
  );
  console.info(
    "PG16 scale fixtures (50k orders, 100k fills, 30k historical House actions)",
    plans,
  );
  console.info(
    "PG16 migration, native signal admission/dedup, edits before submit, trade caps, pause fencing, confirmation fencing, portfolio and sweep recovery passed",
  );
  await db.query(
    "alter table unified_markets add column title text, add column description text, add column updated_at timestamptz",
  );
  assert.equal(
    (await originalHouseSignal(db, first))?.originalSignal.headline,
    "fixture",
  );
  assert.equal(
    (await originalHouseSignal(db, first))?.previousOppositeSignal,
    null,
  );
  for (const [label, minutes, generation, tokenId] of [
    ["other generation", 15, "other", "101"],
    ["wrong token", 16, frozen.socialInstrumentV1.generation, "200"],
    ["too old", 1500, frozen.socialInstrumentV1.generation, "101"],
    ["later", 0, frozen.socialInstrumentV1.generation, "101"],
    ["actual opposite", 60, frozen.socialInstrumentV1.generation, "101"],
  ] as const) {
    await db.query(
      `with inserted_note as (
      insert into ai_notes(note_key,note_type,status,title,description,source_kind,source_id,producer_type,producer_run_id,direction,lineage,metrics,created_at)
      values($1,'signal','active',$1,'fixture','market','polymarket:1','holder_research','run','down',
      '{"revision_kind":"initial"}',$2,now()-$3::int*interval '1 minute') returning id)
      insert into ai_note_targets(note_id,target_kind,target_id,is_primary) select id,'market','polymarket:1',true from inserted_note`,
      [
        label,
        {
          ...frozen,
          socialInstrumentV1: {
            ...frozen.socialInstrumentV1,
            generation,
            tokenId,
            outcome: "NO",
          },
        },
        minutes,
      ],
    );
    assert.equal(
      (await originalHouseSignal(db, first))?.previousOppositeSignal?.headline,
      label === "actual opposite" ? label : undefined,
    );
  }
  assert.equal(
    await originalHouseSignal(db, { ...first, token_id: "other" }),
    null,
  );
  assert.equal(
    await originalHouseSignal(db, {
      ...first,
      request: { ...first.request, generation: "other" },
    }),
    null,
  );
  await db.query(await migration("0310_house_trader_telegram.sql"));
  await db.query("create table unified_events(id text primary key,title text)");
  await db.query("insert into unified_events values ('event:1','G2 vs NIP')");
  await db.query("alter table unified_markets add column outcomes text");
  await db.query(
    `update unified_markets set title='Match Winner',outcomes='["G2","NIP"]' where id='polymarket:1'`,
  );
  await db.query(
    `update ai_notes set title='Signal from the original match',metrics=metrics || $2::jsonb where id=$1`,
    [
      firstNote,
      {
        telegramMarketIdentityV1: {
          version: 1,
          venue: "polymarket",
          marketId: "polymarket:1",
          selectedSide: "YES",
          selectedSideLabel: "G2",
          eventTitle: "Counter-Strike: G2 vs NIP",
        },
      },
    ],
  );
  const chat = { id: "-100012345", title: "Fixture ops", type: "supergroup" };
  assert.equal((await listHouseChats(db)).rowCount, 0);
  assert.equal(await addHouseChats(db, [chat, chat]), true);
  assert.equal((await listHouseChats(db)).rowCount, 1);
  assert.equal(
    (await db.query("select journal_id from house_telegram_events")).rowCount,
    0,
  );
  const newAction = (
    await db.query(
      `insert into house_trader_actions(account_user_id,action_key,kind,state,revision,market_id,event_id,token_id,outcome,request)
       values($1,'tg-test','buy','queued',1,'polymarket:1','event:1','100','YES',$2) returning id`,
      [
        user,
        { noteId: firstNote, generation: frozen.socialInstrumentV1.generation },
      ],
    )
  ).rows[0].id;
  await db.query(
    "update house_trader_actions set state='working',reason=null where id=$1",
    [newAction],
  );
  await recordHouseModelUsage(
    db,
    newAction,
    {
      cost: 0.000125,
      prompt_tokens: 1234,
      prompt_tokens_details: { cached_tokens: 1024 },
    },
    {
      action: "buy",
      reason: "supports_signal",
      explanation: "Strong\u0000 new evidence.\n",
    },
  );
  const usageRow = (
    await db.query("select result from house_trader_actions where id=$1", [
      newAction,
    ])
  ).rows[0].result;
  assert.equal(usageRow.aiCachedTokens, 1024);
  assert.equal(usageRow.aiChargedRaw, "125");
  assert.equal(usageRow.aiExplanation, "Strong new evidence.");
  await db.query(
    "update house_trader_actions set result=result,updated_at=now() where id=$1",
    [newAction],
  );
  await db.query(
    "update house_trader_account set revision=revision+1 where singleton",
  );
  assert.equal(
    (await db.query("select journal_id from house_telegram_events")).rowCount,
    4,
  );
  await deliverHouseJournal(
    db,
    {
      sendMessage: async () => ({
        ok: false,
        error: "other",
        message: "rate-limited",
        retryAfterSec: 10,
      }),
    },
    true,
  );
  assert.equal((await listHouseChats(db)).rows[0].status, "rate_limited");
  assert.equal(
    (
      await db.query(
        "select journal_id from house_telegram_events where delivery_attempt is null",
      )
    ).rowCount,
    4,
  );
  await db.query(
    "update house_telegram_destinations set next_attempt_at=now()",
  );
  const notices: string[] = [];
  const sender = {
    sendMessage: async (x: { text: string; chat_id: string }) => {
      assert.equal(x.chat_id, chat.id);
      notices.push(x.text);
      return { ok: true as const, messageId: 1 };
    },
  };
  await Promise.all([
    deliverHouseJournal(db, sender),
    deliverHouseJournal(db, sender),
  ]);
  assert.equal(notices.length, 1);
  assert.doesNotMatch(notices[0], /Bought|working|AI |reserved/);
  assert.match(notices[0], /Strategy saved/);
  await db.query(
    "update house_trader_actions set state='submitting' where id=$1",
    [newAction],
  );
  await deliverHouseJournal(db, sender);
  assert.equal(
    notices.length,
    1,
    "internal transitions alone must not trigger a report",
  );
  assert.equal(
    (await db.query("select journal_id from house_telegram_events")).rowCount,
    0,
  );
  await db.query(
    "update house_trader_actions set state='filled',result=result || jsonb_build_object('cashDeltaRaw','-1000001','fillSharesRaw','2000000') where id=$1",
    [newAction],
  );
  await deliverHouseJournal(db, {
    sendMessage: async (message) => {
      assert.match(message.text, /Bought · G2.*\nCounter-Strike: G2 vs NIP/);
      assert.match(message.text, /Signal: Signal from the original match/);
      assert.match(message.text, /AI cost: <\$0\.01/);
      assert.equal(message.entities?.[0].type, "bold");
      return {
        ok: false,
        error: "ambiguous",
        message: "lost reply",
      };
    },
  });
  assert.equal((await listHouseChats(db)).rows[0].uncertain_count, 1);
  await db.query(
    "update house_telegram_destinations set next_attempt_at=now()",
  );
  await deliverHouseJournal(db, sender);
  assert.equal(notices.length, 1);
  await db.query("update house_trader_actions set state='done' where id=$1", [
    newAction,
  ]);
  assert.equal(
    (
      await db.query(
        "select details from house_telegram_events where action_id=$1",
        [newAction],
      )
    ).rows[0].details.cash,
    undefined,
  );
  await db.query(
    "update house_telegram_events set recorded_at=now()-interval '3 days'",
  );
  await deliverHouseJournal(db, null, true);
  assert.equal(
    (await db.query("select journal_id from house_telegram_events")).rowCount,
    0,
  );
  const redeemed = (
    await db.query(
      `insert into house_trader_actions(account_user_id,action_key,kind,state,revision,market_id,event_id,token_id,outcome,request,result)
    values($1,'tg-redeem','redeem','done',1,'polymarket:1','event:1','100','YES',$2,'{"cashDeltaRaw":"2000000","fillSharesRaw":"2000000"}') returning id`,
      [user, { positionId: newAction }],
    )
  ).rows[0].id;
  const noticePlan = await readPlan(houseNoticeFactsSql, [
    [newAction, redeemed],
  ]);
  console.info("PG16 Telegram lookup", noticePlan);
  assert.equal(noticePlan.returned, 2);
  assert.ok(noticePlan.indexes.includes("house_trader_actions_pkey"));
  await db.query(
    `insert into house_trader_actions(account_user_id,action_key,kind,state,revision,market_id,event_id,token_id,outcome,reason,request)
    select $1,'tg-skip-'||n,'buy','skipped',1,'polymarket:1','event:1','101','NO','price','{"noteId":"bad"}' from generate_series(1,9) as seq(n)`,
    [user],
  );
  await deliverHouseJournal(db, sender);
  await deliverHouseJournal(db, sender);
  assert.equal(notices.length, 3);
  assert.match(notices[1], /Settled · G2.*\nCounter-Strike: G2 vs NIP/);
  assert.match(notices[1], /Realized P&L: \+1.00 pUSD/);
  assert.equal(notices.join("\n").match(/Skipped · NIP/g)?.length, 9);
  assert.equal(
    (await db.query("select journal_id from house_telegram_events")).rowCount,
    0,
  );
  await db.query(
    "update house_trader_account set revision=revision+1 where singleton",
  );
  await db.query("delete from house_telegram_destinations where chat_id=$1", [
    chat.id,
  ]);
  assert.equal(
    (await db.query("select journal_id from house_telegram_events")).rowCount,
    0,
  );
  console.info(
    "PG16 Telegram opt-in, no backfill, journal transitions/cost, concurrent claim, retry, uncertain send and unsubscribe passed",
  );
  const fixturePosition = newAction;
  const lot = (
    await db.query(
      "insert into house_trader_actions(account_user_id,action_key,kind,state,revision) values($1,'peak-test','buy','filled',0) returning id,updated_at",
      [user],
    )
  ).rows[0];
  const current = (
    await db.query(
      "select revision,active from house_trader_account where user_id=$1",
      [user],
    )
  ).rows[0];
  await db.query(
    "update house_trader_account set active=true where user_id=$1",
    [user],
  );
  const peak = { revision: current.revision, multipleBps: 13000 };
  assert.equal(
    (
      await db.query(advanceHouseTrailSql, [
        lot.id,
        user,
        current.revision,
        peak,
        null,
      ])
    ).rowCount,
    1,
  );
  assert.equal(
    (
      await db.query(advanceHouseTrailSql, [
        lot.id,
        user,
        current.revision,
        { ...peak, multipleBps: 12500 },
        null,
      ])
    ).rowCount,
    0,
  );
  assert.equal(
    (
      await db.query(advanceHouseTrailSql, [
        lot.id,
        user,
        current.revision + 1,
        peak,
        peak,
      ])
    ).rowCount,
    0,
  );
  const retained = (
    await db.query(
      "select result,updated_at from house_trader_actions where id=$1",
      [lot.id],
    )
  ).rows[0];
  assert.deepEqual(retained.result.trailingPeak, peak);
  assert.equal(retained.updated_at.getTime(), lot.updated_at.getTime());
  await db.query("update house_trader_account set active=$2 where user_id=$1", [
    user,
    current.active,
  ]);
  const aiExitId = (
    await db.query<{ id: string }>(
      `insert into house_trader_actions(account_user_id,action_key,kind,state,revision,reason,request)
     values($1,'exit-cooldown-fixture','sell','skipped',1,'insufficient_evidence',
       jsonb_build_object('positionId',$2::text,'trigger','ai','automatic',true)) returning id`,
      [user, fixturePosition],
    )
  ).rows[0].id;
  const gate = (trigger: "ai" | "price" | "redeem" | null) =>
    hasHouseExitInFlight(db, user, fixturePosition, trigger);
  assert.equal(await gate("ai"), true);
  for (const otherTrigger of ["price", "redeem", null] as const)
    assert.equal(
      await gate(otherTrigger),
      false,
      "HOLD must not block other exits",
    );
  assert.equal(
    (await readHouseAiExitAttempt(db, user, fixturePosition, aiExitId))?.reason,
    "insufficient_evidence",
  );
  assert.equal(
    await readHouseAiExitAttempt(db, user, winner.id, aiExitId),
    undefined,
  );
  await db.query(
    "update house_trader_actions set state='submitted', reference='fixture-hash' where id=$1",
    [aiExitId],
  );
  for (const trigger of ["price", "ai", "redeem", null] as const)
    assert.equal(
      await gate(trigger),
      true,
      "unknown send blocks all exit paths",
    );
  console.info("PG16 local exit EXPLAIN", {
    inFlight: await readPlan(houseExitInFlightSql, [
      user,
      fixturePosition,
      "price",
      null,
    ]),
    aiAttempt: await readPlan(houseAiExitAttemptSql, [
      aiExitId,
      user,
      fixturePosition,
    ]),
  });
  await db.query(
    "alter table unified_markets add column resolved_outcome text",
  );
  assert.equal(
    (await db.query(housePositionMarketSql, ["polymarket:1"])).rows.length,
    1,
  );
  const readyAccount = await account(db);
  assert.ok(readyAccount);
  await requestHouseSetupCheck(db, readyAccount, "fixture");
  const setupCheck = await latestHouseSetup(db, user);
  assert.ok(setupCheck);
  await requestHouseSetupCheck(db, readyAccount, "fixture");
  assert.equal((await latestHouseSetup(db, user))?.id, setupCheck.id);
  assert.equal(
    (await db.query(houseQueuedWorkSql, [user, false])).rows.some(
      (row) => row.kind === "buy" || row.kind === "sell",
    ),
    false,
  );
  await db.query(
    "update house_trader_actions set state='submitted',reference='batch:4:5' where id=$1",
    [setupCheck.id],
  );
  assert.equal(
    (await db.query(houseClaimConflictSql, [user, "sell", "101"])).rowCount,
    1,
  );
  await requestHouseSetupCheck(db, readyAccount, "fixture");
  assert.equal((await latestHouseSetup(db, user))?.state, "submitted");
  await db.query(
    "update house_trader_actions set state='review',reason='wallet_approvals_retry_required' where id=$1",
    [setupCheck.id],
  );
  assert.ok(await requestHouseSetupCheck(db, readyAccount, "fixture"));
  assert.equal((await latestHouseSetup(db, user))?.state, "queued");
  await db.query("update house_trader_actions set state='done' where id=$1", [
    setupCheck.id,
  ]);
  assert.ok(await requestHouseSetupCheck(db, readyAccount, "fixture"));
  assert.notEqual((await latestHouseSetup(db, user))?.id, setupCheck.id);
} finally {
  await db.end();
}
