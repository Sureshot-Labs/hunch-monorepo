#!/usr/bin/env tsx

import assert from "node:assert/strict";
import "./integration-test-database-guard.js";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import { pool } from "./db.js";

const execFileAsync = promisify(execFile);
const monorepoRoot = path.resolve(import.meta.dirname, "../../..");

type JsonRecord = Record<string, unknown>;

async function test(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    console.log(`ok - ${name}`);
  } catch (error) {
    console.error(`not ok - ${name}`);
    throw error;
  }
}

function randomEmail(): string {
  return `market-retention-${crypto.randomUUID()}@example.com`;
}

function randomEvmAddress(): string {
  return `0x${crypto.randomBytes(20).toString("hex")}`;
}

function numericTokenId(): string {
  return `${crypto.randomInt(100_000_000, 999_999_999)}${crypto.randomInt(
    100_000_000,
    999_999_999,
  )}`;
}

async function createTestUser(): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `
      insert into users (email, is_active, is_verified)
      values ($1, true, true)
      returning id
    `,
    [randomEmail()],
  );
  const userId = rows[0]?.id;
  assert.ok(userId);
  return userId;
}

async function runApiScriptJson(
  scriptName: string,
  args: string[],
): Promise<JsonRecord> {
  const { stdout } = await execFileAsync(
    "pnpm",
    [
      "-C",
      monorepoRoot,
      "-F",
      "api",
      "exec",
      "tsx",
      `src/${scriptName}`,
      "--",
      ...args,
    ],
    {
      cwd: monorepoRoot,
      env: process.env,
      maxBuffer: 10 * 1024 * 1024,
    },
  );
  const start = stdout.indexOf("{");
  const end = stdout.lastIndexOf("}");
  assert.ok(start >= 0 && end > start, stdout);
  return JSON.parse(stdout.slice(start, end + 1)) as JsonRecord;
}

function summaryRows(report: JsonRecord, key: string): JsonRecord[] {
  const rows = report[key];
  assert.ok(Array.isArray(rows), `expected ${key} to be an array`);
  return rows as JsonRecord[];
}

function countFor(rows: JsonRecord[], input: Partial<JsonRecord>): number {
  const row = rows.find((candidate) =>
    Object.entries(input).every(([key, value]) => candidate[key] === value),
  );
  return Number(row?.markets ?? row?.rows ?? 0);
}

await test("retention selector reports and cleans ephemeral Telegram trade intents before markets", async () => {
  const source = readFileSync(
    new URL("./market-retention-selector.ts", import.meta.url),
    "utf8",
  );
  assert.match(source, /telegram_trade_intents_ephemeral_cleanup/);
  assert.match(source, /setupTransactions/);
  assert.match(
    source,
    /'executing', 'submitted', 'filled', 'reconcile_required'/,
  );
  for (const status of [
    "draft",
    "previewed",
    "confirming",
    "expired",
    "cancelled",
    "failed",
  ]) {
    assert.match(source, new RegExp(`"${status}"`));
  }
  assert.ok(
    source.indexOf('"telegram_trade_intents_ephemeral_cleanup"') <
      source.indexOf('"unified_markets"'),
  );
});

async function insertUnifiedLimitlessMarket(params: {
  marketId: string;
  rawTokenId: string;
}): Promise<void> {
  const eventId = `event-${params.marketId}`;
  await pool.query(
    `
      insert into unified_events (
        id,
        venue,
        venue_event_id,
        title,
        status,
        start_date,
        end_date,
        volume_total,
        volume_24h,
        liquidity,
        slug,
        created_at,
        updated_at
      )
      values (
        $1,
        'limitless',
        $1,
        'Retention test event',
        'SETTLED',
        now() - interval '120 days',
        now() - interval '100 days',
        0,
        0,
        0,
        $2,
        now(),
        now()
      )
    `,
    [eventId, `slug-${eventId}`],
  );

  await pool.query(
    `
      insert into unified_markets (
        id,
        venue,
        venue_market_id,
        event_id,
        title,
        status,
        market_type,
        open_time,
        close_time,
        expiration_time,
        best_bid,
        best_ask,
        last_price,
        volume_total,
        volume_24h,
        liquidity,
        open_interest,
        outcomes,
        token_yes,
        token_no,
        slug,
        resolved_outcome,
        created_at,
        updated_at
      )
      values (
        $1,
        'limitless',
        $1,
        $2,
        'Retention test market',
        'SETTLED',
        'binary',
        now() - interval '120 days',
        now() - interval '100 days',
        now() - interval '100 days',
        0,
        0,
        null,
        0,
        0,
        0,
        0,
        '["Yes","No"]',
        $3,
        $4,
        $5,
        'YES',
        now(),
        now()
      )
    `,
    [
      params.marketId,
      eventId,
      params.rawTokenId,
      `other-${params.rawTokenId}`,
      `slug-${params.marketId}`,
    ],
  );
}

async function cleanupUnifiedRetentionTest(
  userId: string,
  marketId: string,
  tokenIds: string[],
): Promise<void> {
  await pool.query("delete from orders where user_id = $1", [userId]);
  await pool.query("delete from positions where user_id = $1", [userId]);
  await pool.query(
    "delete from unified_market_tokens where token_id = any($1::text[])",
    [tokenIds],
  );
  await pool.query(
    "delete from unified_tokens where token_id = any($1::text[])",
    [tokenIds],
  );
  await pool.query("delete from unified_markets where id = $1", [marketId]);
  await pool.query("delete from unified_events where id = $1", [
    `event-${marketId}`,
  ]);
  await pool.query("delete from users where id = $1", [userId]);
}

async function insertLimitlessSourceMarket(params: {
  eventId: string;
  marketId: string;
  rawTokenId: string;
}): Promise<void> {
  const expirationMs = Date.now() - 100 * 24 * 60 * 60 * 1000;
  await pool.query(
    `
      insert into limitless_events (
        id,
        title,
        status,
        market_type,
        expiration_timestamp,
        outcome_tokens,
        raw
      )
      values ($1, 'Retention source event', 'SETTLED', 'single', $2, $3, '{}'::jsonb)
      on conflict (id) do nothing
    `,
    [
      params.eventId,
      expirationMs,
      [params.rawTokenId, `other-${params.rawTokenId}`],
    ],
  );

  await pool.query(
    `
      insert into limitless_markets (
        id,
        event_id,
        title,
        status,
        market_type,
        expiration_timestamp,
        tokens_yes,
        tokens_no,
        raw
      )
      values ($1, $2, 'Retention source market', 'SETTLED', 'single', $3, $4, $5, '{}'::jsonb)
    `,
    [
      params.marketId,
      params.eventId,
      expirationMs,
      params.rawTokenId,
      `other-${params.rawTokenId}`,
    ],
  );
}

async function cleanupSourceRetentionTest(
  userId: string,
  eventIds: string[],
  marketIds: string[],
): Promise<void> {
  await pool.query("delete from orders where user_id = $1", [userId]);
  await pool.query("delete from positions where user_id = $1", [userId]);
  await pool.query("delete from limitless_markets where id = any($1::text[])", [
    marketIds,
  ]);
  await pool.query("delete from limitless_events where id = any($1::text[])", [
    eventIds,
  ]);
  await pool.query("delete from users where id = $1", [userId]);
}

await test("unified retention protects Limitless token_yes/token_no position variants", async () => {
  const rawTokenId = numericTokenId();
  const scopedTokenId = `limitless:${rawTokenId}`;
  const marketId = `retention-limitless:${crypto.randomUUID()}`;
  const walletAddress = randomEvmAddress();
  const userId = await createTestUser();

  try {
    await insertUnifiedLimitlessMarket({ marketId, rawTokenId });
    await pool.query(
      `
          insert into positions (
            user_id,
            wallet_address,
            venue,
            position_scope,
            token_id,
            side,
            size,
            average_price,
            unrealized_pnl,
            realized_pnl,
            last_updated_at,
            created_at,
            updated_at
          )
          values ($1, $2, 'limitless', 'own', $3, 'LONG', 1, 0.5, 0, 0, now(), now(), now())
        `,
      [userId, walletAddress, scopedTokenId],
    );

    const report = await runApiScriptJson("market-retention-selector.ts", [
      "--venue=limitless",
      "--cutoff-days=30",
      "--limit=50000",
      "--sample=200",
      "--json",
    ]);
    const rows = summaryRows(report, "batchSummary");
    assert.ok(
      countFor(rows, {
        section: "protected_by_reason",
        label: "positions",
      }) >= 1,
    );
    const samples = summaryRows(report, "removableSamples");
    assert.equal(
      samples.some((row) => row.marketId === marketId),
      false,
    );
  } finally {
    await cleanupUnifiedRetentionTest(userId, marketId, [
      rawTokenId,
      scopedTokenId,
      `other-${rawTokenId}`,
    ]);
  }
});

// The executable global sweep deliberately accepts no venue override.
// Exercise real deletion only in an empty, explicitly named throwaway DB.
if (
  process.env.HUNCH_TEST_EXPECT_DATABASE?.startsWith("hunch_retention_test_")
) {
  await test("scheduled sweep advances over protected rows; rollback and dry-run preserve the checkpoint", async () => {
    const blank = await pool.query(
      "select current_database() as db_name,not exists(select 1 from unified_markets) and not exists(select 1 from market_retention_progress) as empty_fixture",
    );
    assert.equal(blank.rows[0].db_name, process.env.HUNCH_TEST_EXPECT_DATABASE);
    assert.equal(blank.rows[0].empty_fixture, true);
    const userId = await createTestUser();
    const prefix = "sweep-" + crypto.randomUUID();
    const ids = ["a", "b", "c"].map((s) => prefix + s);
    const tokens = ids.map(() => numericTokenId());
    for (const [i, marketId] of ids.entries())
      await insertUnifiedLimitlessMarket({ marketId, rawTokenId: tokens[i] });

    const { collectPage, readCursor, saveCursor, START, remainingToday } =
      await import("./lib/market-retention-sweep.js");
    const initial = await collectPage(pool, START, 90, 10, 1);
    assert.equal(initial.ids.length, 3);
    const [held, unheld, newer] = initial.ids;
    await pool.query(
      "update unified_markets set close_time=now() where id=$1",
      [newer],
    );
    await pool.query(
      `insert into positions(user_id,wallet_address,venue,position_scope,token_id,side,size,average_price,unrealized_pnl,realized_pnl,last_updated_at,created_at,updated_at)
      values ($1,$2,'limitless','own',$3,'LONG',1,.5,0,0,now(),now(),now())`,
      [userId, randomEvmAddress(), "limitless:" + tokens[ids.indexOf(held)]],
    );
    const client = await pool.connect();
    try {
      await client.query("begin");
      await saveCursor(client, await collectPage(client, START, 90, 1, 1), 0);
      assert.notDeepEqual(await readCursor(client), START);
    } finally {
      await client.query("rollback");
      client.release();
    }
    const args = ["--sweep", "--cutoff-days=90", "--limit=1", "--json"];
    const run = (write: boolean) =>
      runApiScriptJson("market-retention-selector.ts", [
        ...args,
        ...(write ? ["--execute", "--confirm-delete"] : []),
      ]);
    const preview = await run(false);
    assert.equal(preview.scannedCandidates, 1);
    assert.deepEqual(await readCursor(pool), START);
    assert.deepEqual(summaryRows(preview, "batches")[0].removableSamples, []);
    await run(true);
    assert.notDeepEqual(await readCursor(pool), START);
    assert.equal(
      (await pool.query("select count(*) from unified_markets")).rows[0].count,
      "3",
    );
    assert.equal(await remainingToday(pool), 49999);
    await pool.query(
      "update market_retention_progress set candidates_today=50000 where singleton",
    );
    const pausedAt = await readCursor(pool);
    assert.equal((await run(true)).scannedCandidates, 0);
    assert.deepEqual(await readCursor(pool), pausedAt);
    await pool.query(
      "update market_retention_progress set updated_at=now()-interval '1 day' where singleton",
    );
    assert.equal(await remainingToday(pool), 50000);
    await run(true);
    assert.equal(await remainingToday(pool), 49999);
    assert.deepEqual(await readCursor(pool), START);
    const survivors = await pool.query("select id from unified_markets");
    assert.deepEqual(
      new Set(survivors.rows.map((r) => r.id)),
      new Set([held, newer]),
    );
    assert.notEqual(held, unheld);
    const { confirmOrphans } = await import("./lib/retention-locks.js");
    const cleanup = await pool.connect();
    const writer = await pool.connect();
    try {
      const eventId = "race-" + prefix;
      await pool.query(
        "insert into unified_events(id,venue,venue_event_id,title,status,slug) values ($1,'limitless',$1,'Race test','ACTIVE',$1)",
        [eventId],
      );
      await cleanup.query("begin isolation level read committed");
      await cleanup.query("set local lock_timeout='3s'");
      await cleanup.query(
        "create temp table tmp_market_retention_orphan_events (event_id text,venue text) on commit drop",
      );
      await cleanup.query(
        "insert into tmp_market_retention_orphan_events values ($1,'limitless')",
        [eventId],
      );
      const pid = (
        await cleanup.query("select pg_backend_pid() as backend_pid")
      ).rows[0].backend_pid;
      await writer.query("begin");
      await writer.query(
        "update unified_markets set event_id=$1,status='ACTIVE' where id=$2",
        [eventId, newer],
      );
      const pending = confirmOrphans(cleanup, "unified").then(
        () => null,
        (e) => e,
      );
      let waiting = false;
      const until = Date.now() + 1800;
      while (Date.now() < until && !waiting) {
        waiting = (
          await writer.query(
            "select pg_backend_pid()=any(pg_blocking_pids($1::int)) as waiting",
            [pid],
          )
        ).rows[0].waiting;
      }
      await writer.query("commit");
      assert.equal(await pending, null);
      assert.ok(waiting, "orphan check waited on sibling FK");
      assert.equal(
        (
          await cleanup.query(
            "select * from tmp_market_retention_orphan_events",
          )
        ).rowCount,
        0,
      );
      await cleanup.query(
        "create temp table tmp_market_source_retention_orphan_events(venue text,source_event_id text) on commit drop",
      );
      await confirmOrphans(cleanup, "limitless");
      await confirmOrphans(cleanup, "polymarket");
      await cleanup.query("rollback");
      await pool.query("update unified_markets set event_id=$1 where id=$2", [
        "event-" + newer,
        newer,
      ]);
      await pool.query("delete from unified_events where id=$1", [eventId]);
    } finally {
      await cleanup.query("rollback");
      await writer.query("rollback");
      cleanup.release();
      writer.release();
    }
    for (const id of ids) await cleanupUnifiedRetentionTest(userId, id, []);
    await pool.query("delete from market_retention_progress where singleton");
  });
}

await test("retention preserves failed Telegram intents with submit evidence", async () => {
  const rawTokenId = numericTokenId();
  const marketId = `retention-telegram-setup:${crypto.randomUUID()}`;
  const userId = await createTestUser();
  let intentId: string | null = null;

  try {
    await insertUnifiedLimitlessMarket({ marketId, rawTokenId });
    const inserted = await pool.query<{ id: string }>(
      `
        insert into telegram_trade_intents (
          telegram_user_id,
          user_id,
          action,
          venue,
          market_id,
          side,
          amount_usd,
          status,
          result,
          expires_at,
          idempotency_key
        ) values (
          $1,
          $2::uuid,
          'buy',
          'limitless',
          $3,
          'YES',
          1,
          'failed',
          $4::jsonb,
          now() - interval '1 day',
          $5
        )
        returning id
      `,
      [
        String(crypto.randomInt(100_000_000, 999_999_999)),
        userId,
        marketId,
        JSON.stringify({
          setupTransactions: [
            { kind: "approval", txHash: "0xretained-setup-transaction" },
          ],
        }),
        `retention-telegram-setup:${crypto.randomUUID()}`,
      ],
    );
    intentId = inserted.rows[0]?.id ?? null;
    assert.ok(intentId);

    const report = await runApiScriptJson("market-retention-selector.ts", [
      "--venue=limitless",
      "--cutoff-days=30",
      "--limit=50000",
      "--sample=200",
      "--json",
    ]);
    const rows = summaryRows(report, "batchSummary");
    assert.ok(
      countFor(rows, {
        section: "protected_by_reason",
        label: "telegram_trade_intents_durable",
      }) >= 1,
    );
    assert.equal(
      summaryRows(report, "removableSamples").some(
        (row) => row.marketId === marketId,
      ),
      false,
    );

    await pool.query(
      `update telegram_trade_intents
       set result = '{}'::jsonb,
           submit_started_at = now(),
           updated_at = now()
       where id = $1::uuid`,
      [intentId],
    );
    const submitStartedReport = await runApiScriptJson(
      "market-retention-selector.ts",
      [
        "--venue=limitless",
        "--cutoff-days=30",
        "--limit=50000",
        "--sample=200",
        "--json",
      ],
    );
    assert.ok(
      countFor(summaryRows(submitStartedReport, "batchSummary"), {
        section: "protected_by_reason",
        label: "telegram_trade_intents_durable",
      }) >= 1,
    );
    assert.equal(
      summaryRows(submitStartedReport, "removableSamples").some(
        (row) => row.marketId === marketId,
      ),
      false,
    );
  } finally {
    if (intentId) {
      await pool.query("delete from telegram_trade_intents where id = $1", [
        intentId,
      ]);
    }
    await cleanupUnifiedRetentionTest(userId, marketId, [
      rawTokenId,
      `other-${rawTokenId}`,
    ]);
  }
});

await test("unified retention protects markets referenced by funding operations", async () => {
  const rawTokenId = numericTokenId();
  const marketId = `retention-funding:${crypto.randomUUID()}`;
  const userId = await createTestUser();
  let quoteId: string | null = null;
  let operationId: string | null = null;

  try {
    await insertUnifiedLimitlessMarket({ marketId, rawTokenId });
    const quoteResult = await pool.query<{ id: string }>(
      `
        insert into funding_quotes (
          user_id,
          discovery_projection_id,
          selected_source_option_snapshot,
          destination_option_snapshot,
          plan_snapshot,
          policy_version,
          policy_revision,
          canonical_request_hash,
          plan_hash,
          consent_token_hash,
          expires_at,
          consumed_at
        )
        values (
          $1,
          'retention-test',
          '{}'::jsonb,
          '{}'::jsonb,
          '{}'::jsonb,
          1,
          'retention-test',
          repeat('a', 64),
          repeat('b', 64),
          repeat('c', 64),
          now() + interval '1 hour',
          now()
        )
        returning id
      `,
      [userId],
    );
    quoteId = quoteResult.rows[0]?.id ?? null;
    assert.ok(quoteId);
    const operationResult = await pool.query<{ id: string }>(
      `
        insert into funding_operations (
          user_id,
          quote_id,
          purpose,
          status,
          progress_stage,
          experience_mode,
          plan_kind,
          idempotency_key,
          commit_request_hash,
          plan_hash,
          policy_version,
          policy_revision,
          destination_target_snapshot,
          market_id,
          placement_snapshot,
          quote_snapshot,
          consent_snapshot,
          original_subject_lookup_hmac,
          subject_lookup_key_version,
          expires_at,
          completed_at
        )
        values (
          $1,
          $2,
          'trade_shortfall',
          'completed',
          'terminal',
          'instant',
          'already_available',
          $3,
          repeat('d', 64),
          repeat('b', 64),
          1,
          'retention-test',
          '{}'::jsonb,
          $4,
          '{}'::jsonb,
          '{}'::jsonb,
          '{}'::jsonb,
          repeat('e', 64),
          1,
          now() + interval '1 hour',
          now()
        )
        returning id
      `,
      [userId, quoteId, `retention:${crypto.randomUUID()}`, marketId],
    );
    operationId = operationResult.rows[0]?.id ?? null;
    assert.ok(operationId);

    const report = await runApiScriptJson("market-retention-selector.ts", [
      "--venue=limitless",
      "--cutoff-days=30",
      "--limit=50000",
      "--sample=200",
      "--json",
    ]);
    const rows = summaryRows(report, "batchSummary");
    assert.ok(
      countFor(rows, {
        section: "protected_by_reason",
        label: "funding_operations",
      }) >= 1,
    );
    const samples = summaryRows(report, "removableSamples");
    assert.equal(
      samples.some((row) => row.marketId === marketId),
      false,
    );
  } finally {
    if (operationId) {
      await pool.query("delete from funding_operations where id = $1", [
        operationId,
      ]);
    }
    if (quoteId) {
      await pool.query("delete from funding_quotes where id = $1", [quoteId]);
    }
    await cleanupUnifiedRetentionTest(userId, marketId, [
      rawTokenId,
      `other-${rawTokenId}`,
    ]);
  }
});

await test("unified retention protects markets referenced by preparation runs", async () => {
  const rawTokenId = numericTokenId();
  const marketId = `limitless:${crypto.randomUUID()}`;
  const userId = await createTestUser();
  let runId: string | null = null;

  try {
    await insertUnifiedLimitlessMarket({ marketId, rawTokenId });
    const runResult = await pool.query<{ id: string }>(
      `
        insert into funding_preparation_runs (
          user_id,
          request_fingerprint,
          request_snapshot,
          inspection_revision,
          status,
          expires_at
        )
        values (
          $1,
          $2,
          jsonb_build_object(
            'venueBindingOptionId', 'retention-binding',
            'purpose', 'buy',
            'marketContextId', $3::text,
            'marketClass', null,
            'positionActionRef', null,
            'controllerWalletRef', null,
            'expectedInspectionRevision', 'retention-inspection'
          ),
          'retention-inspection',
          'action_required',
          now() + interval '1 hour'
        )
        returning id
      `,
      [userId, `preparation_${crypto.randomUUID()}`, marketId],
    );
    runId = runResult.rows[0]?.id ?? null;
    assert.ok(runId);

    const report = await runApiScriptJson("market-retention-selector.ts", [
      "--venue=limitless",
      "--cutoff-days=30",
      "--limit=50000",
      "--sample=200",
      "--json",
    ]);
    const rows = summaryRows(report, "batchSummary");
    assert.ok(
      countFor(rows, {
        section: "protected_by_reason",
        label: "funding_preparation_runs",
      }) >= 1,
    );
    const samples = summaryRows(report, "removableSamples");
    assert.equal(
      samples.some((row) => row.marketId === marketId),
      false,
    );
  } finally {
    if (runId) {
      await pool.query("delete from funding_preparation_runs where id = $1", [
        runId,
      ]);
    }
    await cleanupUnifiedRetentionTest(userId, marketId, [
      rawTokenId,
      `other-${rawTokenId}`,
    ]);
  }
});

await test("unified retention protects live funding projections and reports expired cleanup", async () => {
  const rawTokenId = numericTokenId();
  const marketId = `retention-funding-projection:${crypto.randomUUID()}`;
  const userId = await createTestUser();
  const activeProjectionId = `projection_${crypto.randomUUID()}`;
  const expiredProjectionId = `projection_${crypto.randomUUID()}`;

  try {
    await insertUnifiedLimitlessMarket({ marketId, rawTokenId });
    await pool.query(
      `
        insert into funding_liquidity_projections (
          id,
          user_id,
          request_snapshot,
          projection_snapshot,
          planner_snapshot,
          policy_version,
          policy_revision,
          ownership_revision,
          expires_at
        )
        values (
          $1,
          $2,
          '{}'::jsonb,
          '{}'::jsonb,
          jsonb_build_object(
            'marketContext',
            jsonb_build_object('marketId', $3::text)
          ),
          1,
          'retention-policy',
          'retention-ownership',
          now() + interval '1 hour'
        )
      `,
      [activeProjectionId, userId, marketId],
    );

    const activeReport = await runApiScriptJson(
      "market-retention-selector.ts",
      [
        "--venue=limitless",
        "--cutoff-days=30",
        "--limit=50000",
        "--sample=200",
        "--json",
      ],
    );
    const activeRows = summaryRows(activeReport, "batchSummary");
    assert.ok(
      countFor(activeRows, {
        section: "protected_by_reason",
        label: "funding_liquidity_projections",
      }) >= 1,
    );
    assert.equal(
      summaryRows(activeReport, "removableSamples").some(
        (row) => row.marketId === marketId,
      ),
      false,
    );

    await pool.query(
      "delete from funding_liquidity_projections where id = $1",
      [activeProjectionId],
    );
    await pool.query(
      `
        insert into funding_liquidity_projections (
          id,
          user_id,
          request_snapshot,
          projection_snapshot,
          planner_snapshot,
          policy_version,
          policy_revision,
          ownership_revision,
          expires_at,
          created_at
        )
        values (
          $1,
          $2,
          '{}'::jsonb,
          '{}'::jsonb,
          jsonb_build_object(
            'marketContext',
            jsonb_build_object('marketId', $3::text)
          ),
          1,
          'retention-policy',
          'retention-ownership',
          now() - interval '1 hour',
          now() - interval '2 hours'
        )
      `,
      [expiredProjectionId, userId, marketId],
    );

    const expiredReport = await runApiScriptJson(
      "market-retention-selector.ts",
      [
        "--venue=limitless",
        "--cutoff-days=30",
        "--limit=50000",
        "--sample=200",
        "--json",
      ],
    );
    const expiredRows = summaryRows(expiredReport, "batchSummary");
    assert.ok(
      countFor(expiredRows, {
        section: "derived_by_table",
        label: "funding_liquidity_projections_expired_cleanup",
      }) >= 1,
    );
    assert.equal(
      summaryRows(expiredReport, "removableSamples").some(
        (row) => row.marketId === marketId,
      ),
      true,
    );
  } finally {
    await pool.query(
      "delete from funding_liquidity_projections where id = any($1::text[])",
      [[activeProjectionId, expiredProjectionId]],
    );
    await cleanupUnifiedRetentionTest(userId, marketId, [
      rawTokenId,
      `other-${rawTokenId}`,
    ]);
  }
});

await test("unified retention protects Telegram outbox market references", async () => {
  const rawTokenId = numericTokenId();
  const marketId = `retention-telegram:${crypto.randomUUID()}`;
  const userId = await createTestUser();

  try {
    await insertUnifiedLimitlessMarket({ marketId, rawTokenId });
    await pool.query(
      `
        insert into telegram_notification_outbox (
          user_id,
          event_key,
          topic,
          event_occurred_at,
          payload,
          status
        )
        values (
          $1::uuid,
          $2,
          'order_filled',
          now(),
          jsonb_build_object(
            'kind', 'activity',
            'data', jsonb_build_object('marketId', $3::text)
          ),
          'sent'
        )
      `,
      [userId, `telegram-retention:${marketId}`, marketId],
    );

    const report = await runApiScriptJson("market-retention-selector.ts", [
      "--venue=limitless",
      "--cutoff-days=30",
      "--limit=50000",
      "--sample=200",
      "--json",
    ]);
    const rows = summaryRows(report, "batchSummary");
    assert.ok(
      countFor(rows, {
        section: "protected_by_reason",
        label: "telegram_notification_outbox",
      }) >= 1,
    );
    const samples = summaryRows(report, "removableSamples");
    assert.equal(
      samples.some((row) => row.marketId === marketId),
      false,
    );
  } finally {
    await cleanupUnifiedRetentionTest(userId, marketId, [
      rawTokenId,
      `other-${rawTokenId}`,
    ]);
  }
});

await test("source retention protects Limitless source markets referenced by positions and orders", async () => {
  const positionRawTokenId = numericTokenId();
  const orderRawTokenId = numericTokenId();
  const positionMarketId = `ret-src-pos-${crypto.randomUUID()}`;
  const orderMarketId = `ret-src-order-${crypto.randomUUID()}`;
  const eventId = `ret-src-event-${crypto.randomUUID()}`;
  const walletAddress = randomEvmAddress();
  const userId = await createTestUser();

  try {
    await insertLimitlessSourceMarket({
      eventId,
      marketId: positionMarketId,
      rawTokenId: positionRawTokenId,
    });
    await insertLimitlessSourceMarket({
      eventId,
      marketId: orderMarketId,
      rawTokenId: orderRawTokenId,
    });
    await pool.query(
      `
          insert into positions (
            user_id,
            wallet_address,
            venue,
            position_scope,
            token_id,
            side,
            size,
            average_price,
            unrealized_pnl,
            realized_pnl,
            last_updated_at,
            created_at,
            updated_at
          )
          values ($1, $2, 'limitless', 'own', $3, 'LONG', 1, 0.5, 0, 0, now(), now(), now())
        `,
      [userId, walletAddress, `limitless:${positionRawTokenId}`],
    );
    await pool.query(
      `
          insert into orders (
            user_id,
            wallet_address,
            venue,
            venue_order_id,
            token_id,
            side,
            order_type,
            price,
            size,
            status,
            posted_at,
            last_update
          )
          values ($1, $2, 'limitless', $3, $4, 'BUY', 'GTC', 0.5, 1, 'filled', now(), now())
        `,
      [
        userId,
        walletAddress,
        `retention-order-${crypto.randomUUID()}`,
        `limitless:${orderRawTokenId}`,
      ],
    );

    const report = await runApiScriptJson("market-source-retention.ts", [
      "--venue=limitless",
      "--cutoff-days=30",
      "--limit=50000",
      "--sample=200",
      "--json",
    ]);
    const rows = summaryRows(report, "summary");
    assert.ok(
      countFor(rows, {
        section: "source_market_protected_by_reason",
        venue: "limitless",
        label: "positions",
      }) >= 1,
    );
    assert.ok(
      countFor(rows, {
        section: "source_market_protected_by_reason",
        venue: "limitless",
        label: "orders",
      }) >= 1,
    );
    const samples = summaryRows(report, "samples");
    assert.equal(
      samples.some((row) =>
        [positionMarketId, orderMarketId].includes(String(row.sourceMarketId)),
      ),
      false,
    );
  } finally {
    await cleanupSourceRetentionTest(
      userId,
      [eventId],
      [positionMarketId, orderMarketId],
    );
  }
});
