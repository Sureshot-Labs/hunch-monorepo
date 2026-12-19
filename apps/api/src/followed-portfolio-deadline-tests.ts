import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import {
  withFollowedPortfolioDeadline,
  catalogRecoverySlot,
  type FollowedPhase,
} from "./services/followed-portfolio-deadline.js";

let clock = 0;
const recover = catalogRecoverySlot();
const budget = "followedPolymarketPositions:catalog:budget";
assert.equal(recover("portfolio_commit", budget), false);
assert.equal(
  recover("catalog_verify", "followedPolymarketPositions:catalog:stall"),
  false,
);
assert.equal(recover("catalog_verify", budget), true);
assert.equal(recover("catalog_verify", budget), false);
const run = <T>(fn: (checkpoint: (stage: string) => void) => Promise<T>) =>
  withFollowedPortfolioDeadline(
    { portfolioMs: 60000, catalogMs: 120000 },
    fn,
    (group, limit, cause) => Error(group + ":" + limit + ":" + cause),
    () => clock,
  );

assert.equal(
  await run(async (mark) => {
    mark("catalog_repair");
    clock += 40630;
    mark("catalog_verify");
    for (let i = 0; i < 60; i++) {
      clock += 1100;
      mark("catalog_verify");
    }
    mark("portfolio_lock");
    clock += 4;
    mark("portfolio_upsert");
    clock += 4644;
    return "written";
  }),
  "written",
  "productive public reads do not consume the private write budget",
);
await assert.rejects(
  run(async (mark) => {
    mark("catalog_repair");
    for (let i = 0; i < 6; i++) {
      clock += 21000;
      mark(i % 2 ? "catalog_repair" : "catalog_verify");
    }
  }),
  /catalog:120000:budget/,
  "pages and revalidation cannot replenish total catalog allowance",
);
await assert.rejects(
  run(async (mark) => {
    clock += 40000;
    mark("catalog_verify");
    clock += 15000;
    mark("portfolio_lock");
    clock += 21000;
    mark("portfolio_commit");
  }),
  /portfolio:60000:budget/,
  "do not reset the subscriber budget on ledger changes",
);
await assert.rejects(
  run(async (mark) => {
    mark("catalog_verify");
    clock += 61000;
    mark("portfolio_upsert");
  }),
  /catalog:60000:stall/,
);
let lateWrites = 0,
  release!: () => void;
const latch = new Promise<void>((resolve) => {
  release = resolve;
});
const keepAlive = delay(35);
await assert.rejects(
  withFollowedPortfolioDeadline(
    { portfolioMs: 10, catalogMs: 100 },
    async (mark) => {
      mark("catalog_verify");
      await latch;
      mark("portfolio_upsert");
      lateWrites++;
    },
    (p: FollowedPhase) => Error("timeout:" + p),
  ),
  /timeout:catalog/,
);
release();
await keepAlive;
assert.equal(
  lateWrites,
  0,
  "a read resolving after the deadline must not start a write",
);
console.log(
  "ok - measured whale phases, bounded productive reads, timeout and late write fence",
);
