# Raw quote compression after three days

The rolling TimescaleDB job on `public.unified_book_top` runs six hours
after the last run finishes. Each run processes **all eligible chunks**,
serially, committing each one separately. A daily chunk qualifies when
its end is older than three days. This is historical top-of-book data,
not full orderbooks or the live quote cache. Raw retention is still 30 days.
No changes to aggregates, indexes, quote slippage or trading.

## Policy and rollout

- 0293 set the age to three days and limited each run to one chunk.
  0311 shortened the rolling interval from twelve hours to six.
- 0312 removes only `maxchunks_to_compress` from that enabled six-hour
  policy. On TimescaleDB 2.14.2 an absent key means no chunk-count cap.
  A late write to an older compressed day can still trigger recompression,
  but can no longer consume the entire run's allowance.
- The migration neither runs the job nor changes its identity, next start,
  retry or runtime settings. Missing, paused, fixed or differently configured
  policies are left alone. Check the actual configuration after release.

## Monitoring

The API samples at startup and every 15 minutes. Inspect the structured
`quote_compression` log or the cached field of the same name on the
protected metrics route. Neither health nor metrics requests run this SQL.
Check `observed_at` before using the sample.

- `eligible_chunks` and `eligible_bytes` describe fully uncompressed days
  between the compression and retention cutoffs. Bytes include indexes;
  they are not a prediction of savings. Partial late writes and expired
  days are not counted as whole uncompressed days.
- `oldest_lag_seconds` measures time **since eligibility**. A short wait
  is `pending`; over six hours is `overdue` even if the last job succeeded.
  A new job with no successful run is also pending unless its next start
  is over 12 hours overdue or another warning applies.
- `warning` also covers a missing, paused, failed, stale (last success
  over 12 hours ago) or misconfigured policy. `unavailable` means the
  probe failed, not that the queue is empty. The next sample retries.

Use `ops/quote-compression-report.sql` for read-only inspection. Check
the job, remaining chunks, WAL, free space, disk waits, insert latency,
API health and aggregate refreshes. A large backlog can increase I/O
for several minutes per day. Do not start a parallel compression loop.

## Verification and recovery

The PG16 / TimescaleDB 2.14.2 integration test replays the migrations,
reproduces late-write starvation, and verifies that one policy invocation
drains six waiting days. It compares all quote fields in both directions
and rechecks the minute aggregate on a million-row fixture. It also checks
missing and disabled jobs, idempotency, job settings and retention.

If load threatens availability, an authorized operator can pause future
runs of this specific job via `alter_job` and resume once capacity recovers.
Pausing does not cancel an in-flight transaction. Job retries and subsequent
passes can continue from committed chunks. Inspect any persistent failure
before resuming. No bulk decompression, retention change or deletion is
needed for recovery.
