-- year_stats_sweep_call() is SECURITY DEFINER and was created without revoking
-- EXECUTE from PUBLIC, so anon/authenticated could trigger sweeps over the REST
-- API. Only pg_cron (postgres) needs it.
REVOKE ALL ON FUNCTION public.year_stats_sweep_call() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.year_stats_sweep_call() TO postgres;
