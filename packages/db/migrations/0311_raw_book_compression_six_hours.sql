-- Advance only the ordinary rolling policy installed by 0293. Leave paused,
-- fixed, missing and custom policies alone. No quote changes or manual job.
-- Keep earlier starts; pull the next ordinary 12h slot forward by 6h only
-- when the new slot is still in the future (don't start work during deploy).
SELECT alter_job(
  compression_job.job_id,
  schedule_interval => INTERVAL '6 hours',
  next_start => CASE
    WHEN compression_job.next_start > now() + INTERVAL '6 hours'
      AND compression_job.next_start <= now() + INTERVAL '12 hours'
      THEN compression_job.next_start - INTERVAL '6 hours'
    ELSE compression_job.next_start
  END,
  if_exists => true
)
FROM timescaledb_information.jobs AS compression_job
WHERE compression_job.hypertable_schema = 'public'
  AND compression_job.hypertable_name = 'unified_book_top'
  AND compression_job.proc_name = 'policy_compression'
  AND compression_job.schedule_interval = INTERVAL '12 hours'
  AND NOT compression_job.fixed_schedule
  AND compression_job.config @> '{"compress_after":"3 days","maxchunks_to_compress":1}'::jsonb
  AND NOT (compression_job.config ? 'compress_created_before')
  AND compression_job.scheduled;
