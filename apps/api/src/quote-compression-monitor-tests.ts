import assert from "node:assert/strict";
import type { Pool } from "@hunch/infra";
import {
  describeQuoteCompression,
  quoteCompressionMetrics,
  startQuoteCompressionMonitor,
} from "./services/quote-compression-monitor.js";

const current = {
  observed_at: new Date("2026-12-13T17:45:00Z"),
  eligible_chunks: 0,
  eligible_bytes: "0",
  oldest_lag_seconds: "0",
  job_id: 1014,
  scheduled: true,
  fixed_schedule: false,
  age_setting: "3 days",
  chunk_cap: null,
  interval_seconds: 21600,
  last_run_status: "Success",
  last_successful_finish: new Date("2026-12-13T12:45:00Z"),
  next_start: new Date("2026-12-13T18:45:00Z"),
};
assert.equal(describeQuoteCompression(current).status, "ok");
assert.deepEqual(
  describeQuoteCompression({ ...current, fixed_schedule: true }).issues,
  ["policy_drift"],
);
const newJob = {
  ...current,
  last_successful_finish: null,
  last_run_status: null,
};
assert.equal(describeQuoteCompression(newJob).status, "pending");
assert.deepEqual(
  describeQuoteCompression({
    ...newJob,
    next_start: new Date("2026-12-12T07:00Z"),
  }).issues,
  ["job_stale"],
);
const pending = {
  ...current,
  eligible_chunks: 1,
  eligible_bytes: "12400000000",
  oldest_lag_seconds: "300",
};
assert.equal(describeQuoteCompression(pending).status, "pending");
const overdue = describeQuoteCompression({
  ...pending,
  oldest_lag_seconds: "21601",
});
assert.deepEqual(
  overdue.issues,
  ["overdue"],
  "scheduler success must not hide a stalled backlog",
);
assert.equal(overdue.eligible_bytes, 12400000000);
assert.equal(
  describeQuoteCompression({ ...current, chunk_cap: "1" }).status,
  "warning",
);
assert.equal(
  describeQuoteCompression({ ...current, last_run_status: "Failed" }).status,
  "warning",
);
assert.ok(
  describeQuoteCompression({
    ...current,
    last_successful_finish: new Date("2026-12-12T07:00Z"),
  }).issues.includes("job_stale"),
);
assert.equal(
  describeQuoteCompression({ ...current, job_id: null }).status,
  "warning",
);

let warnings = 0;
const unavailable = {
  connect: async () => {
    throw new Error("unavailable");
  },
} as unknown as Pool;
const stop = startQuoteCompressionMonitor(unavailable, {
  info: () => {},
  warn: () => {
    warnings++;
  },
});
await stop();
assert.equal(warnings, 1);
assert.equal(quoteCompressionMetrics()?.status, "unavailable");
console.log(
  "Quote compression: backlog, policy drift, missing/stale job and unavailable probe passed",
);
