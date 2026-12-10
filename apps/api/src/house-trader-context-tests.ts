import assert from "node:assert/strict";
import {
  baselineHousePeriod,
  housePeriodView,
  reconcileHouseMarkedLots,
} from "./services/house-trader-period.js";
const partiallyAvailable = new Map([
  ["lot", { sharesRaw: "80", ledgerSharesRaw: "100", valuation: null }],
]);
reconcileHouseMarkedLots({ lot: "100" }, partiallyAvailable);
assert.equal(
  partiallyAvailable.get("lot")?.sharesRaw,
  "80",
  "fresh wallet inventory stays sellable without a valuation",
);
reconcileHouseMarkedLots({ lot: "50" }, partiallyAvailable);
assert.equal(
  partiallyAvailable.size,
  0,
  "later ledger sale invalidates that page",
);
const periodStamp = "2026-12-05T10:00:00.000Z",
  at = Date.parse(periodStamp),
  period = { id: "p", requestedAt: periodStamp };
const baseSnapshot = {
  asOf: periodStamp,
  periodRealizedRaw: "8000000",
  positionsAwaitingBalance: 0,
  valuation: {
    valuedPositions: 1,
    openPositions: 1,
    pnlRaw: "-2000000",
    validUntil: new Date(at + 60000).toISOString(),
  },
};
assert.equal(baselineHousePeriod(period, baseSnapshot, at - 1, at), null);
const baseline = baselineHousePeriod(period, baseSnapshot, at, at);
assert.ok(baseline);
assert.equal(housePeriodView(baseline, baseSnapshot, at)?.totalRaw, "0");
// Realizing an already-marked loss is not a second loss for the new period.
assert.equal(
  housePeriodView(
    baseline,
    {
      ...baseSnapshot,
      periodRealizedRaw: "6000000",
      valuation: {
        ...baseSnapshot.valuation,
        pnlRaw: "0",
        openPositions: 0,
        valuedPositions: 0,
      },
    },
    at,
  )?.totalRaw,
  "0",
);
assert.equal(
  housePeriodView(baseline, baseSnapshot, at + 60001)?.totalRaw,
  null,
);
assert.equal(
  housePeriodView(baseline, baseSnapshot, at + 60001)?.realizedRaw,
  "0",
);
assert.equal(
  baselineHousePeriod(
    period,
    { ...baseSnapshot, positionsAwaitingBalance: 1 },
    at,
    at,
  )?.openRaw,
  null,
);
import { houseContext } from "./services/house-trader-context.js";
import { houseTraderDefault } from "./services/house-trader-policy.js";
import {
  readOpenRouterBilling,
  traderOpenRouterKey,
} from "./services/openrouter-billing.js";
import { account, type Account } from "./services/house-trader-store.js";
import type { DbQuery } from "./db.js";

// Loading a new pilot preset is opt-in. Test the account reader, not just the
// constants: an older saved strategy may lack newly introduced properties.
const legacyAccount = await account({
  query: async () => ({ rows: [{ settings: { fixedBuyUsd: "1.25" } }] }),
} as unknown as DbQuery);
assert.equal(legacyAccount?.settings?.fixedBuyUsd, "1.25");
assert.equal(legacyAccount?.settings?.aiEntry, false);
assert.equal(legacyAccount?.settings?.aiDailyUsd, "0");
assert.equal(legacyAccount?.settings?.capitalUsd, "3");
assert.equal(legacyAccount?.settings?.maxCloseMinutes, 10080);
import { scanHouseSignals } from "./services/house-trader-scan.js";
import { recordHouseModelUsage } from "./services/house-trader-ai-usage.js";
import {
  houseChatRef,
  resolveHouseChat,
} from "./services/house-trader-telegram.js";
import {
  houseNotice,
  visibleHouseEvent,
  type NoticeFacts,
} from "./services/house-trader-notices.js";

const wallet = {
  settings: { ...houseTraderDefault, aiHistoryLimit: 1 },
  snapshot: {
    positions: [
      {
        market: "m",
        title: "t",
        valuation: { validUntil: "2020-01-01", valueRaw: "42" },
      },
    ],
  },
} as unknown as Account;
const row = {
  kind: "buy",
  state: "filled",
  created_at: new Date("2026-10-01"),
  result: { decisionReason: "supports_signal", relayerId: "sensitive" },
  request: {},
  id: "1",
  market_id: "m",
  reason: null,
  outcome: "YES",
} as const;
assert.equal(
  houseContext(wallet, [row]).portfolio.positions[0]?.valuePusdRaw,
  null,
);
assert.equal(
  houseContext(wallet, [row]).memory.decisions[0]?.reason,
  "supports_signal",
);
assert(!JSON.stringify(houseContext(wallet, [row])).includes("sensitive"));
const manual = {
  ...row,
  kind: "sell" as const,
  state: "done",
  request: { manualSell: true },
  result: { manualLotBeforeRaw: "1200000", fillSharesRaw: "300000" },
};
const manualDecision = (v: typeof manual) =>
  houseContext(wallet, [v]).memory.decisions[0];
assert.equal(manualDecision(manual)?.remainingTrackedSharesRaw, "900000");
assert.equal(manualDecision(manual)?.positionEffect, "reduced");
assert.equal(
  manualDecision({
    ...manual,
    result: { ...manual.result, fillSharesRaw: "1200000" },
  })?.positionEffect,
  "closed",
);
assert.equal(
  manualDecision({ ...manual, state: "submitted" })?.positionEffect,
  undefined,
);
assert.equal(
  manualDecision({ ...manual, state: "submitted" })?.origin,
  "operator",
);
assert.equal(
  houseContext(wallet, [row, { ...row, kind: "withdraw" }]).memory.decisions
    .length,
  1,
);
const newer = { ...row, id: "2", created_at: new Date("2026-11-01") };
assert.equal(
  houseContext(wallet, [row, newer]).memory.decisions[0]?.created,
  newer.created_at.toISOString(),
);
assert.ok(wallet.settings);
wallet.settings.memoryClearedAt = "2026-12-01T00:00:00.000Z";
assert.equal(houseContext(wallet, [newer]).memory.decisions.length, 0);
assert.equal(houseContext(wallet, [newer]).portfolio.knownPositions, 1);
assert.equal(traderOpenRouterKey("s", "d"), "d");
assert.equal(traderOpenRouterKey("s", ""), "s");
const ok = await readOpenRouterBilling("secret", async (url, init) => {
  assert.equal(
    new Headers(init?.headers).get("authorization"),
    "Bearer secret",
  );
  return Response.json({
    data: String(url).endsWith("credits")
      ? { total_credits: 11, total_usage: 3 }
      : {
          usage: 10,
          usage_daily: 0,
          usage_weekly: 1,
          usage_monthly: 4.5,
          limit: 10,
          limit_reset: "monthly",
          limit_remaining: 0,
          label: "sensitive",
        },
  });
});
assert.equal(ok.accountRemainingUsd, 8);
assert.equal(ok.keyRemainingUsd, 0);
assert.deepEqual(
  [
    ok.keyDayUsd,
    ok.keyWeekUsd,
    ok.keyMonthUsd,
    ok.keyLimitUsd,
    ok.keyLimitReset,
  ],
  [0, 1, 4.5, 10, "monthly"],
);
assert(!JSON.stringify(ok).includes("sensitive"));
const denied = await readOpenRouterBilling(
  "bad",
  async () => new Response(null, { status: 403 }),
);
assert.equal(denied.accountRemainingUsd, null);
assert.equal(denied.keyDayUsd, null);
assert.equal(denied.keyUncapped, false);
const clock = Date.now();
const scanAccount = {
  ...wallet,
  active: true,
  revision: 7,
  worker_status: {
    scanRevision: 7,
    lastSignalScanAt: new Date(clock).toISOString(),
  },
};
let polls = 0;
const poll = async () => {
  polls++;
  return { read: 32, queued: 0, missingEvidence: 32 };
};
assert.equal(
  (await scanHouseSignals(scanAccount, clock, poll)).signalScanStatus,
  "not_due",
);
assert.equal(
  (await scanHouseSignals(scanAccount, clock + 60_000, poll)).scanBacklog,
  true,
);
assert.equal(
  (await scanHouseSignals({ ...scanAccount, revision: 8 }, clock, poll))
    .signalScanStatus,
  "ok",
);
assert.equal(
  (
    await scanHouseSignals(
      {
        ...scanAccount,
        worker_status: { ...scanAccount.worker_status, scanBacklog: true },
      },
      clock,
      poll,
    )
  ).signalScanStatus,
  "ok",
);
assert.equal(
  (
    await scanHouseSignals(
      { ...scanAccount, active: false },
      clock + 60_000,
      poll,
    )
  ).signalScanStatus,
  "not_due",
);
assert.equal(polls, 3);
const failed = await scanHouseSignals(scanAccount, clock + 60_000, async () => {
  throw new Error("private diagnostic");
});
assert.equal(failed.signalScanStatus, "failed");
assert.equal(failed.lastSignalScanAt, undefined);
for (const input of [
  "ExampleGroup",
  "@examplegroup",
  "https://t.me/ExampleGroup/",
  "t.me/examplegroup",
])
  assert.equal(houseChatRef(input), "@examplegroup");
for (const input of [
  "https://t.me/+invite",
  "https://evil.test/group",
  "https://t.me/abcgroup/42",
  "9007199254740992",
  "0",
])
  assert.equal(houseChatRef(input), null);
assert.equal(houseChatRef("-100123456789"), "-100123456789");
assert.deepEqual(
  await resolveHouseChat("fixture", "@examplegroup", async () =>
    Response.json({
      ok: true,
      result: {
        id: -1001,
        title: "Example",
        type: "supergroup",
        invite_link: "sensitive",
      },
    }),
  ),
  { id: "-1001", title: "Example", type: "supergroup" },
);
assert.equal(
  await resolveHouseChat("fixture", "123", async () =>
    Response.json({ ok: true, result: { id: 42, type: "private" } }),
  ),
  null,
);
assert.equal(
  await resolveHouseChat("fixture", "@personal", async () =>
    Response.json({ ok: true, result: { id: 42, type: "private" } }),
  ),
  null,
);
const g2 = {
  id: "action-1",
  event_title: "Counter-Strike: G2 vs NIP (BO3) - PGL Major Singapore Playoffs",
  market_title: "Match Winner",
  outcomes: '["G2","NIP"]',
  signal_title:
    "superior30 holds $15.3K on G2 to beat NIP in the Singapore Major quarterfinal",
  ai_cost: "4891",
};
const snapshot = {
  asOf: "2026-12-10T13:28:21.391Z",
  pusdRaw: "51417512",
  controllerPolRaw: "0",
  pnlUsd: "1.417512",
  valuation: { openPositions: 0, valuedPositions: 0 },
  aiChargedRaw: "15651",
  aiUnconfirmedRaw: "0",
  secret: "do-not-leak",
};
const fill = {
  recorded_at: new Date("2026-12-10T09:33:31Z"),
  action_id: g2.id,
  details: {
    kind: "buy",
    state: "filled",
    side: "YES",
    cash: "-1460040",
    shares: "2877552",
    reason: "supports_signal",
  },
};
const exit = {
  recorded_at: new Date("2026-12-10T13:27:21Z"),
  action_id: "exit",
  details: {
    kind: "redeem",
    state: "done",
    side: "YES",
    cash: "2877552",
    shares: "2877552",
  },
};
const facts = new Map<string, NoticeFacts>([
  [g2.id, g2],
  [
    exit.action_id,
    {
      ...g2,
      id: "exit",
      entry_cash: fill.details.cash,
      entry_shares: fill.details.shares,
      ai_cost: null,
    },
  ],
]);
const buyAndExit = houseNotice([fill, exit], snapshot, true, facts);
assert.match(buyAndExit.text, /Bought · G2.*09:33 UTC/);
assert.match(buyAndExit.text, /Spent 1.46 pUSD · 2.88 shares/);
assert.match(buyAndExit.text, /AI cost: <\$0\.01/);
assert.equal(buyAndExit.text.match(/House Trader/g)?.length, 1);
assert.match(buyAndExit.text, /Signal: superior30/);
assert.match(buyAndExit.text, /Settled · G2.*13:27 UTC/);
assert.match(
  buyAndExit.text,
  /Cost 1.46 → Received 2.88 pUSD\nRealized P&L: \+1.42 pUSD/,
);
assert.doesNotMatch(
  buyAndExit.text,
  /Match Winner|YES|position_closed|do-not-leak|action-1|cashDelta|supports_signal/,
);
assert.deepEqual(
  buyAndExit.entities.map((e) =>
    buyAndExit.text.slice(e.offset, e.offset + e.length),
  ),
  [
    "🟢 Bought · G2",
    "Spent 1.46 pUSD · 2.88 shares",
    "🟢 Settled · G2",
    "Realized P&L: +1.42 pUSD",
  ],
);
const report = houseNotice([], snapshot, true);
assert.match(
  report.text,
  /Cash: 51.42 pUSD\nRealized P&L: \+1.42 pUSD\nNo open positions/,
);
assert.match(report.text, /AI spend \(all time\): \$0.02/);
assert.match(report.text, /10 Dec.*13:28 UTC\n\nCash:/);
assert.match(report.text, /No open positions\n\nAI spend/);
assert.doesNotMatch(report.text, /unconfirmed|0\/0|do-not-leak|391Z/);
const skip = {
  ...fill,
  details: {
    kind: "buy",
    state: "skipped",
    reason: "opposing_evidence",
    side: "NO",
  },
};
assert.match(
  houseNotice([skip], snapshot, true, facts).text,
  /Skipped · NIP.*\nCounter-Strike: G2 vs NIP.*\nAI found evidence against this pick\./,
);
const partial = {
  ...exit,
  details: {
    ...exit.details,
    kind: "sell",
    cash: "500000",
    shares: "1438776",
    reason: "manual_sell",
  },
};
const exitFacts = facts.get(exit.action_id);
assert.ok(exitFacts);
const hardSale = houseNotice(
  [{ ...partial, details: { ...partial.details, reason: "supports_signal" } }],
  snapshot,
  true,
  new Map([
    [
      exit.action_id,
      {
        ...exitFacts,
        ai_choice: "hold",
        decision_reason: "stop_loss",
      },
    ],
  ]),
);
assert.match(hardSale.text, /stop-loss level was reached/);
assert.doesNotMatch(hardSale.text, /agreed|Held/);
assert.equal(
  visibleHouseEvent({
    ...exit,
    details: {
      kind: "redeem",
      state: "skipped",
      reason: "redeem_zero_not_finalized",
    },
  }),
  false,
);
assert.match(
  houseNotice([partial], snapshot, true, facts).text,
  /Cost 0.73 → Received 0.50 pUSD\nRealized P&L: −0.23 pUSD/,
);
assert.match(
  houseNotice(
    [{ ...exit, details: { ...exit.details, cash: "0" } }],
    snapshot,
    true,
    facts,
  ).text,
  /Realized P&L: −1.46 pUSD/,
);
assert.match(houseNotice([exit], snapshot, true).text, /Realized P&L: n\/a/);
const stale = houseNotice(
  [],
  {
    ...snapshot,
    positions: [
      {
        id: g2.id,
        side: "YES",
        balanceUnavailable: true,
        valuation: { pnlRaw: "50000", validUntil: "2099-01-01" },
      },
    ],
    valuation: {
      openPositions: 2,
      valuedPositions: 1,
      pnlRaw: "495000",
      validUntil: "2099-01-01",
    },
  },
  true,
  facts,
);
assert.match(stale.text, /Est. open P&L: n\/a/);
assert.match(stale.text, /• G2 · Counter-Strike.*n\/a/);
assert.doesNotMatch(stale.text, /0\.50|0\.05/);
assert.match(
  houseNotice([], { controllerPolRaw: "12345000000000001" }, false).text,
  /Withdrawal gas: 0\.0123 POL/,
);
assert.match(
  houseNotice([], { controllerPolRaw: "123" }, false).text,
  /Withdrawal gas: <0\.0001 POL/,
);
assert.match(
  houseNotice(
    [skip],
    snapshot,
    true,
    new Map([
      [
        g2.id,
        {
          ...g2,
          market_title: "$400m+",
          event_title: "Avengers opening weekend",
          outcomes: '["Yes","No"]',
        },
      ],
    ]),
  ).text,
  /No on \$400m\+.*\nAvengers opening weekend/,
);
assert.doesNotMatch(
  houseNotice(
    [skip],
    snapshot,
    true,
    new Map([[g2.id, { ...g2, outcomes: "malformed" }]]),
  ).text,
  /Skipped · NIP/,
);
const long = "🎮[*<b>&\u202e\n".repeat(80);
const batch = houseNotice(
  Array(8).fill(fill),
  snapshot,
  true,
  new Map([
    [
      g2.id,
      {
        ...g2,
        side_label: long,
        event_title: long,
        signal_title: long,
        market_title: long,
      },
    ],
  ]),
);
assert.equal(batch.text.match(/Bought/g)?.length, 8);
assert.ok(batch.text.length < 4096);
assert.doesNotMatch(batch.text, /[\uD800-\uDFFF]|\u202e/u);
for (const state of ["queued", "working", "submitting", "submitted", "done"]) {
  assert.equal(
    visibleHouseEvent({
      ...fill,
      details: { kind: "buy", state, reason: "position_closed" },
    }),
    false,
  );
}
for (const event of [
  fill,
  exit,
  skip,
  partial,
  {
    ...fill,
    details: { kind: "sell", state: "review", reason: "confirm_preview" },
  },
  {
    ...fill,
    details: {
      kind: "withdraw",
      state: "submitted",
      reason: "treasury_step_needs_polygon_gas",
    },
  },
])
  assert.ok(visibleHouseEvent(event));
const failingDb = {
  query: async () => {
    throw new Error("offline");
  },
};
await recordHouseModelUsage(
  failingDb,
  "fixture",
  {},
  { action: "buy", reason: "supports_signal" },
);
await assert.rejects(
  recordHouseModelUsage(failingDb, "fixture", { cost: 0.005 }, null),
  /offline/,
);
console.log(
  "House context, memory cutoff, billing redaction and key selection passed",
);
