import assert from "node:assert/strict";
import {
  nextHouseAiExitReview,
  houseExitBasis,
  legacyHouseExitBasis,
  type HouseAiExitAttempt,
  type HouseAiExitCheckpoint,
} from "./services/house-trader-exit-retry.js";

const t = Date.parse("2026-03-10T23:40:00Z");
const next = { hash: "facts", price: 5000, revision: 1, priceChangeBps: 100 };
const old = { ...next, actionId: "fresh-review", sequence: 3 };
const attempt = {
  updated_at: new Date(t),
  state: "skipped",
  reason: "ai_rate_limited",
  reference: null,
};
const review = (
  minutes: number,
  patch: Partial<HouseAiExitAttempt> = {},
  checkpoint: HouseAiExitCheckpoint = old,
  inputs = next,
) =>
  nextHouseAiExitReview(
    checkpoint,
    { ...attempt, ...patch },
    inputs,
    t + minutes * 60_000,
  );
assert.equal(review(4.99), null);
const stamp = new Date(t).toISOString();
const note = { id: "A", createdAt: stamp, at: stamp, text: "Fact A" };
const noteB = { ...note, id: "B", text: "Fact B" };
const queued = houseExitBasis([note], 5000);
const executed = houseExitBasis([noteB, note], 5100);
const migrated = legacyHouseExitBasis(
  { ...old, hash: "a".repeat(64) },
  old.revision,
  executed,
);
assert.ok(migrated);
assert.equal(legacyHouseExitBasis(migrated, old.revision, executed), null);
assert.equal(
  nextHouseAiExitReview(
    migrated,
    undefined,
    { ...next, basis: executed, priceChangeBps: 0 },
    t,
  ),
  null,
);
const hold = { ...attempt, reason: "risk" };
const watch = (before: string, after?: string) =>
  nextHouseAiExitReview(
    { ...old, basis: queued },
    { ...hold, state: "done", evaluated: { ...executed, sourceState: before } },
    {
      ...next,
      basis: houseExitBasis([noteB, note], 5100, after),
      priceChangeBps: 0,
    },
    t + 60_000,
  );
assert.equal(watch("retained", "reduced"), 0);
assert.equal(watch("reduced", "reduced"), null);
assert.equal(watch("reduced", "halved"), 0);
assert.equal(watch("halved", "opposite"), 0);
assert.equal(watch("halved"), null);
assert.equal(watch("halved", "retained"), null);
const change = (rows: (typeof note)[], price = 5100, evaluated = executed) =>
  nextHouseAiExitReview(
    { ...old, basis: queued },
    { ...hold, state: "done", evaluated },
    { ...next, price, basis: houseExitBasis(rows, price), priceChangeBps: 0 },
    t + 3600_000,
  );
assert.equal(change([]), null, "expiration is not news");
assert.equal(
  change([{ ...note, at: "later" }, noteB]),
  null,
  "actual evaluated B cannot trigger a second partial SELL",
);
assert.equal(
  change([{ ...note, id: "0", createdAt: "2026-03-01" }, noteB]),
  null,
  "older exposed note is not new",
);
assert.equal(change([{ ...noteB, text: "material correction" }]), 0);
assert.equal(change([{ ...noteB, id: "C" }]), 0);
assert.equal(change([noteB], 4400), null, "no price-only wake");
assert.equal(
  review(60, { reason: "insufficient_evidence" }, old, {
    ...next,
    price: 6500,
    priceChangeBps: 0,
  }),
  null,
);
assert.equal(
  review(60, { reason: "insufficient_evidence" }, old, {
    ...next,
    hash: "new fact",
    priceChangeBps: 0,
  }),
  0,
);
assert.equal(review(5), 1);
assert.equal(review(5, { reason: "ai_exit_quote_changed" }), 1);
assert.equal(
  review(60, { reason: "ai_exit_quote_changed", reference: "hash" }),
  null,
);
assert.equal(review(14.99, {}, { ...old, retryCount: 1 }), null);
assert.equal(review(15, {}, { ...old, retryCount: 1 }), 2);
assert.equal(review(59.99, {}, { ...old, retryCount: 2 }), null);
assert.equal(review(60, {}, { ...old, retryCount: 2 }), 2);
assert.equal(
  review(60, {}, { ...old, actionId: undefined }),
  null,
  "no historical replay",
);
assert.equal(
  review(60, { reason: "insufficient_evidence" }),
  null,
  "a real HOLD is final",
);
assert.equal(
  review(60, { state: "done" }),
  null,
  "a completed sale must not repeat",
);
assert.equal(
  review(60, { reason: "preflight_unavailable", reference: "hash" }),
  null,
);
assert.equal(review(5, { reason: "venue_no_fill", reference: "hash" }), 1);
assert.equal(
  review(5, { reason: "venue_definitive_rejection", reference: "hash" }),
  1,
);
const changed = { ...next, price: next.price + next.priceChangeBps };
assert.equal(
  review(
    1,
    { reason: "risk", state: "done", review_at: new Date(t - 600000) },
    old,
    changed,
  ),
  0,
  "fill-history updates do not extend a completed price review",
);
assert.equal(
  review(9.99, { reason: "insufficient_evidence" }, old, changed),
  null,
);
assert.equal(review(10, { reason: "insufficient_evidence" }, old, changed), 0);
assert.equal(
  review(1, { reason: "insufficient_evidence" }, old, {
    ...changed,
    hash: "genuinely new fact",
  }),
  0,
);
assert.equal(
  review(1, { reason: "insufficient_evidence" }, old, {
    ...changed,
    revision: 2,
  }),
  0,
);
assert.equal(
  review(60, { state: "submitted", reference: "hash" }, old, changed),
  null,
);
assert.equal(
  review(19.99, { reason: "ai_budget_or_claim_unavailable" }, old, changed),
  null,
);
assert.equal(review(20, { reason: "ai_budget_or_claim_unavailable" }), 1);
console.info(
  "House AI exit retry, cooldown, UTC budget reset and no replay passed",
);
