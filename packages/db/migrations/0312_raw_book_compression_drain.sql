-- A small late write makes an already compressed chunk eligible again.
-- With a one-chunk limit such rewrites can starve whole days of raw data.
-- TimescaleDB 2.14 defaults to no cap when the key is absent. Its native
-- policy still works serially and commits each chunk separately. Only edit
-- the established rolling policy; no compression/retention runs at deploy.
SELECT alter_job(
  compression_job.job_id,
  config => compression_job.config - 'maxchunks_to_compress'
)
FROM timescaledb_information.jobs AS compression_job
WHERE compression_job.hypertable_schema = 'public'
  AND compression_job.hypertable_name = 'unified_book_top'
  AND compression_job.proc_name = 'policy_compression'
  AND compression_job.scheduled AND NOT compression_job.fixed_schedule
  AND compression_job.schedule_interval = INTERVAL '6 hours'
  AND compression_job.config @> '{"compress_after":"3 days","maxchunks_to_compress":1}'::jsonb
  AND NOT (compression_job.config ? 'compress_created_before');
