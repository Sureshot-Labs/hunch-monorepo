import type { FastifyBaseLogger } from "fastify";
import { tx, type Pool } from "@hunch/infra";
import { collectStorage } from "./storage-monitor.js";

// Measure the intended window, not the last job result. Partially compressed
// late-write chunks are not whole days of raw data. Anything older than raw
// retention belongs to retention diagnostics, not the compression backlog.
export const QUOTE_BACKLOG_SQL = `
WITH raw_policy AS (
  SELECT j.job_id, j.scheduled, j.fixed_schedule, j.config->>'compress_after' AS age_setting,
    j.config->>'maxchunks_to_compress' AS chunk_cap,
    extract(epoch FROM j.schedule_interval)::int AS interval_seconds,
    s.last_run_status,
    CASE WHEN isfinite(s.last_successful_finish) THEN s.last_successful_finish END AS last_successful_finish,
    CASE WHEN isfinite(s.next_start) THEN s.next_start END AS next_start
  FROM timescaledb_information.jobs j
  LEFT JOIN timescaledb_information.job_stats s ON s.job_id=j.job_id
  WHERE j.hypertable_schema='public' AND j.hypertable_name='unified_book_top'
    AND j.proc_name='policy_compression'
), backlog AS (
  SELECT count(*)::int AS eligible_chunks,
    coalesce(sum(pg_total_relation_size(format('%I.%I', c.chunk_schema, c.chunk_name)::regclass)),0)::bigint AS eligible_bytes,
    coalesce(floor(extract(epoch FROM now()-interval '3 days'-min(c.range_end))),0)::bigint AS oldest_lag_seconds
  FROM timescaledb_information.chunks c
  WHERE c.hypertable_schema='public' AND c.hypertable_name='unified_book_top'
    AND NOT c.is_compressed AND c.range_end < now()-interval '3 days'
    AND c.range_end >= now()-interval '30 days'
)
SELECT now() AS observed_at, backlog.*, raw_policy.* FROM backlog LEFT JOIN raw_policy ON true
`;

type Sample = {
  observed_at: Date;
  eligible_chunks: number;
  eligible_bytes: string;
  oldest_lag_seconds: string;
  job_id: number | null;
  scheduled: boolean | null;
  fixed_schedule: boolean | null;
  age_setting: string | null;
  chunk_cap: string | null;
  interval_seconds: number | null;
  last_run_status: string | null;
  last_successful_finish: Date | null;
  next_start: Date | null;
};

const cadenceSeconds = 6 * 3600;
export function describeQuoteCompression(row: Sample) {
  const lag = Number(row.oldest_lag_seconds);
  const issues: string[] = [];
  if (row.job_id == null) issues.push("missing_policy");
  else {
    if (!row.scheduled) issues.push("paused");
    if (
      row.fixed_schedule ||
      row.age_setting !== "3 days" ||
      row.interval_seconds !== cadenceSeconds ||
      Number(row.chunk_cap) > 0
    )
      issues.push("policy_drift");
    if (row.last_run_status === "Failed") issues.push("job_failed");
    // A brand new policy has no successful finish yet. Only treat it as
    // stale if even its scheduled start is long overdue.
    const referenceTime = row.last_successful_finish ?? row.next_start;
    if (
      referenceTime &&
      row.observed_at.getTime() - referenceTime.getTime() >
        2 * cadenceSeconds * 1000
    )
      issues.push("job_stale");
  }
  if (lag > cadenceSeconds) issues.push("overdue");
  return {
    ...row,
    eligible_bytes: Number(row.eligible_bytes),
    oldest_lag_seconds: lag,
    status: issues.length
      ? ("warning" as const)
      : row.eligible_chunks || !row.last_successful_finish
        ? ("pending" as const)
        : ("ok" as const),
    issues,
  };
}

export async function readQuoteCompression(pool: Pool) {
  return tx(pool, async (client) => {
    await client.query("SET TRANSACTION READ ONLY");
    await client.query("SET LOCAL statement_timeout = '5s'");
    await client.query("SET LOCAL lock_timeout = '1s'");
    const { rows } = await client.query<Sample>(QUOTE_BACKLOG_SQL);
    return describeQuoteCompression(rows[0]);
  });
}

type Snapshot =
  | ReturnType<typeof describeQuoteCompression>
  | { status: "unavailable"; observed_at: Date };
let latest: Snapshot | undefined;
export function quoteCompressionMetrics() {
  return latest;
}

// No database work on /health or /metrics. Do not block API startup or
// turn a metrics failure into an unhealthy trading service.
export function startQuoteCompressionMonitor(
  pool: Pool,
  log: Pick<FastifyBaseLogger, "info" | "warn">,
  cache?: Parameters<typeof collectStorage>[1],
) {
  let active: Promise<void> | undefined;
  const sample = async () => {
    try {
      const data = await readQuoteCompression(pool);
      latest = data;
      const fields = { event: "quote_compression", ...data };
      if (data.status === "warning")
        log.warn(fields, "Quote compression needs attention");
      else log.info(fields, "Quote compression backlog");
    } catch {
      latest = { status: "unavailable", observed_at: new Date() };
      log.warn(
        { event: "quote_compression", ...latest },
        "Quote compression check unavailable",
      );
    }
  };
  const tick = () => {
    if (!active)
      active = sample()
        .then(async () => {
          if (!cache) return;
          const data = await collectStorage(pool, cache);
          const fields = { event: "storage_maintenance", ...data };
          if (data.status === "unavailable" || data.status === "warning")
            log.warn(fields, "Storage maintenance needs attention");
          else log.info(fields, "Storage maintenance");
        })
        .finally(() => {
          active = undefined;
        });
  };
  const timer = setInterval(tick, 15 * 60_000);
  timer.unref();
  tick();
  return async () => {
    clearInterval(timer);
    await active;
  };
}
