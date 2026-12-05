import assert from "node:assert/strict";
import { houseContext } from "./services/house-trader-context.js";
import { houseTraderDefault } from "./services/house-trader-policy.js";
import {
  readOpenRouterBilling,
  traderOpenRouterKey,
} from "./services/openrouter-billing.js";
import type { Account } from "./services/house-trader-store.js";
import { scanHouseSignals } from "./services/house-trader-scan.js";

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
      : { usage: 10, limit_remaining: 0, label: "sensitive" },
  });
});
assert.equal(ok.accountRemainingUsd, 8);
assert.equal(ok.keyRemainingUsd, 0);
assert(!JSON.stringify(ok).includes("sensitive"));
const denied = await readOpenRouterBilling(
  "bad",
  async () => new Response(null, { status: 403 }),
);
assert.equal(denied.accountRemainingUsd, null);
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
console.log(
  "House context, memory cutoff, billing redaction and key selection passed",
);
