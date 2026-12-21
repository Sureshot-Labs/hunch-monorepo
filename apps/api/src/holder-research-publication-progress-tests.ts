import assert from "node:assert/strict";
import {
  createHolderResearchPublicationProgress,
  holderResearchCacheOutputAfterPersistence,
  holderResearchPersistenceTotals,
} from "./services/holder-research-publication-progress.js";

assert.deepEqual(
  holderResearchPersistenceTotals({ persisted: 0 }, { persisted: 1 }),
  {
    persistedPublished: 0,
    persistedContext: 1,
    persisted: 1,
  },
);
assert.deepEqual(
  holderResearchPersistenceTotals({ persisted: 2 }, { persisted: 1 }),
  {
    persistedPublished: 2,
    persistedContext: 1,
    persisted: 3,
  },
);
assert.deepEqual(holderResearchPersistenceTotals(null, { persisted: 0 }), {
  persistedPublished: 0,
  persistedContext: 0,
  persisted: 0,
});
import type {
  HolderResearchPersistDecision,
  HolderResearchPersistStats,
} from "./services/holder-research.js";

function decision(
  key: string,
  status = "PUBLISH",
): HolderResearchPersistDecision {
  return {
    candidate: {
      key,
      market: { marketId: key.split(":")[0], eventId: key.split(":")[0] },
    },
    output: { status },
    modelMeta: {},
  } as HolderResearchPersistDecision;
}
function result(
  key: string,
  status: "persisted" | "rejected" | "skipped_existing" | "error",
  reason?: string,
): HolderResearchPersistStats {
  return {
    considered: 1,
    persisted: Number(status === "persisted"),
    rejected: Number(status === "rejected"),
    rejectedByReason: status === "rejected" ? { no_meaningful_delta: 1 } : {},
    skippedExisting: Number(status === "skipped_existing"),
    superseded: 0,
    errors: Number(status === "error"),
    outcomesByKey: { [key]: { status, reason } },
  };
}

// Real run shape: four Luna investigations, first CONTEXT, second unsavable
// PUBLISH. Neither consumes the single publication slot; the third can save.
const persistedKeys: string[] = [];
const progress = createHolderResearchPublicationProgress({
  maxPublishPerRun: 1,
  persist: async (item) => {
    persistedKeys.push(item.candidate.key);
    return result(
      item.candidate.key,
      item.candidate.key === "blockade" ? "rejected" : "persisted",
    );
  },
});
let calls = 0;
for (const item of [
  decision("iran", "CONTEXT"),
  decision("blockade"),
  decision("hormuz"),
  decision("btc"),
]) {
  if (calls >= 4 || progress.stopped) break;
  calls += 1;
  await progress.record(item);
}
assert.equal(calls, 3);
assert.deepEqual(persistedKeys, ["blockade", "hormuz"]);
assert.equal(progress.stats?.persisted, 1);
assert.equal(progress.stats?.rejected, 1);
assert.equal(progress.stats?.considered, 3);
const pair = createHolderResearchPublicationProgress({
  maxPublishPerRun: 2,
  persist: async ({ candidate }) =>
    result(
      candidate.key,
      candidate.key === "game:first" ? "rejected" : "persisted",
    ),
});
await pair.record(decision("game:first"));
await pair.record(decision("game:context", "CONTEXT"));
assert.equal(pair.hasPublishedMarket("game"), false);
await pair.record(decision("game:no"));
assert.equal(pair.stopped, false);
assert.equal(pair.hasPublishedMarket("game"), true);
assert.equal(pair.hasPublishedMarket("another"), false);
const neighbor = decision("another");
neighbor.candidate.market.eventId = "game";
await pair.record(neighbor);
assert.equal(pair.hasPublishedEvent(null), true);
assert.equal(pair.stopped, false);
await pair.record(decision("other"));
assert.equal(pair.stopped, true);
assert.deepEqual(
  progress.publishedDecisions.map((item) => item.candidate.key),
  ["hormuz"],
);

for (const outcome of ["rejected", "skipped_existing", "error"] as const) {
  const state = createHolderResearchPublicationProgress({
    maxPublishPerRun: 1,
    persist: async (item) => result(item.candidate.key, outcome),
  });
  let attempts = 0;
  for (let index = 0; index < 6; index += 1) {
    if (attempts >= 4 || state.stopped) break;
    attempts += 1;
    await state.record(decision(String(index)));
  }
  assert.equal(attempts, 4);
  assert.equal(state.stats?.persisted, 0);
  assert.equal(state.publishedDecisions.length, 0);
}

const uncertain = createHolderResearchPublicationProgress({
  maxPublishPerRun: 1,
  persist: async (item) =>
    result(item.candidate.key, "error", "commit_outcome_unknown"),
});
await uncertain.record(decision("uncertain"));
assert.equal(uncertain.stopped, true);
assert.equal(uncertain.publishedDecisions.length, 0);

const preview = createHolderResearchPublicationProgress({
  maxPublishPerRun: 1,
  persist: null,
});
await preview.record(decision("preview"));
assert.equal(preview.stopped, false);
assert.equal(preview.stats, null);
assert.equal(preview.publishedDecisions.length, 0);

let zeroCalls = 0;
const disabled = createHolderResearchPublicationProgress({
  maxPublishPerRun: 0,
  persist: async (item) => {
    zeroCalls += 1;
    return result(item.candidate.key, "persisted");
  },
});
await disabled.record(decision("disabled"));
assert.equal(disabled.stopped, true);
assert.equal(zeroCalls, 0);
console.log(
  "[holder-research-publication-progress-tests] passed reject/duplicate/error continuation, committed cap, uncertain COMMIT and preview regressions",
);
for (const reason of [
  "no_meaningful_delta",
  "duplicate_delta",
  "unsupported_update_reason",
]) {
  const output = holderResearchCacheOutputAfterPersistence(decision("repeat"), {
    status: "rejected",
    reason,
  });
  assert.equal(output.status, "CONTEXT");
  assert.match(output.rationale, /Publication update check/);
}
for (const reason of [
  "missing_price_snapshot",
  "stale_price_snapshot",
  "commit_outcome_unknown",
]) {
  assert.equal(
    holderResearchCacheOutputAfterPersistence(decision("technical"), {
      status: "rejected",
      reason,
    }).status,
    "PUBLISH",
  );
}
assert.equal(
  holderResearchCacheOutputAfterPersistence(decision("saved"), {
    status: "persisted",
  }).status,
  "PUBLISH",
);
