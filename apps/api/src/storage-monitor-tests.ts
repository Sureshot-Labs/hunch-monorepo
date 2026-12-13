import assert from "node:assert/strict";
import { storageReport } from "./services/storage-monitor.js";

const now = new Date("2026-12-13T10:00:00Z");
const before = new Date("2026-12-11T21:59:59Z");
const sizes = { wallet: 240, markets: 100 };
const progress = {
  heap_block: "7",
  updated_at: now,
  last_wrap_at: null,
  installed_at: before,
  scanned_blocks: "100",
  candidates: "87",
  removed: "32",
  candidates_today: 45,
};
const healthy = storageReport(
  now,
  sizes,
  120,
  progress,
  now.toISOString(),
  '{"wallet":200,"markets":110}',
  true,
);
assert.equal(healthy.status, "ok");
assert.deepEqual(healthy.delta_24h_bytes, { wallet: 40, markets: -10 });
const stalled = storageReport(
  now,
  sizes,
  120,
  { ...progress, updated_at: null },
  null,
  null,
  true,
);
assert.deepEqual(stalled.issues, ["market_cleanup_late", "wallet_sweep_late"]);
assert.equal(stalled.delta_24h_bytes, null);
assert.deepEqual(
  storageReport(
    now,
    sizes,
    120,
    { ...progress, last_wrap_at: new Date("2026-07-01T00:00Z") },
    now.toISOString(),
    null,
    true,
  ).issues,
  ["market_sweep_late"],
);
const cold = storageReport(
  now,
  sizes,
  120,
  { ...progress, updated_at: null, installed_at: now },
  null,
  null,
  true,
);
assert.equal(cold.status, "pending");
assert.deepEqual(
  storageReport(now, sizes, 120, progress, null, null, false).issues,
  ["history_unavailable"],
);
assert.deepEqual(
  storageReport(now, sizes, 120, progress, now.toISOString(), "bad", true)
    .issues,
  ["bad_baseline"],
);
console.log(
  "storage monitoring: cold start, stale maintenance, deltas and missing cache passed",
);
