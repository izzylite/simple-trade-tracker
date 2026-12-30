-- pg_cron logs every run in cron.job_run_details and never deletes anything.
-- By 2026-12-30 it held ~668k rows (205 MB, 73% of the database), dating back
-- to 2025-10. On the Nano compute (~0.5 GB RAM) that table cannot stay cached,
-- so every job run's insert + update cost disk reads. The database ran out of
-- its daily disk-IO burst budget earlier each night (02:55 → 00:31 over a week,
-- then 23:05), and stayed starved until the budget reset at 06:52: statement
-- timeouts, "job startup timeout" on every cron job, and the app stuck on its
-- loading screen.
--
-- 1. Keep the last 3 days and TRUNCATE the rest. Deleting 660k rows would burn
--    WAL and IO on an instance that has just recovered; TRUNCATE frees the
--    file at once and writes almost nothing.
-- 2. Purge rows older than 3 days daily, so the table stays at a few thousand
--    rows (~1,900 runs/day).

CREATE TEMP TABLE keep_job_run_details ON COMMIT DROP AS
  SELECT * FROM cron.job_run_details
  WHERE start_time > now() - interval '3 days';

TRUNCATE cron.job_run_details;

INSERT INTO cron.job_run_details SELECT * FROM keep_job_run_details;

SELECT cron.schedule(
  'purge-cron-job-run-details',
  '40 4 * * *',
  $$DELETE FROM cron.job_run_details WHERE end_time < now() - interval '3 days'$$
);
