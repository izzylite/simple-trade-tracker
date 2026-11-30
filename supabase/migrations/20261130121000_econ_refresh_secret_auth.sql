-- Economic-calendar refresh: Vault-backed shared-secret auth.
--
-- auto-refresh-economic-calendar and refresh-economic-calendar are deployed
-- verify_jwt=false with no auth of their own, so anyone could loop POSTs and
-- drain ScraperAPI credits / upsert economic_events. Both now require the
-- X-Econ-Refresh-Secret header (constant-time checked against this Vault
-- secret via get_econ_refresh_secret()); auto-refresh forwards it to refresh.
--
-- Same pattern as year_stats_sweep_secret (20260531233500) and
-- reminders_dispatcher_secret (20260507000005): the secret never appears in the
-- cron command text (pg_cron logs that on every run) — the command only calls a
-- SECURITY DEFINER wrapper that reads Vault and issues net.http_post.
--
-- OPERATOR NOTE: the previous 'auto-refresh-economic-calendar' job was created
-- in the dashboard, not in a migration. Diff its live command
--   SELECT command FROM cron.job WHERE jobname = 'auto-refresh-economic-calendar';
-- against public.auto_refresh_economic_calendar_call() below before applying
-- (URL, body, timeout_milliseconds). The old Authorization bearer is dropped
-- on purpose: the function is verify_jwt=false and authenticates via the
-- secret header only.

-- 1. Secret (Vault, generated server-side; idempotent — never rotates on re-run).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'econ_refresh_secret') THEN
    PERFORM vault.create_secret(
      encode(extensions.gen_random_bytes(32), 'hex'),
      'econ_refresh_secret',
      'Shared secret authenticating pg_cron -> auto-refresh-economic-calendar -> refresh-economic-calendar'
    );
  END IF;
END $$;

-- 2. service_role-only accessor used by both edge functions.
CREATE OR REPLACE FUNCTION public.get_econ_refresh_secret()
  RETURNS text LANGUAGE sql SECURITY DEFINER SET search_path = ''
AS $function$
  SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'econ_refresh_secret';
$function$;
REVOKE ALL ON FUNCTION public.get_econ_refresh_secret() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_econ_refresh_secret() TO service_role;

-- 3. Cron wrapper: read the secret from Vault, POST to auto-refresh with the header.
--    Locked to postgres (the pg_cron role): if anon/authenticated could EXECUTE
--    it via PostgREST RPC they could trigger refreshes and drain ScraperAPI.
CREATE OR REPLACE FUNCTION public.auto_refresh_economic_calendar_call()
  RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE
  v_secret text;
  v_request_id bigint;
BEGIN
  SELECT decrypted_secret INTO v_secret
  FROM vault.decrypted_secrets WHERE name = 'econ_refresh_secret';
  IF v_secret IS NULL THEN
    RAISE WARNING 'econ_refresh_secret missing from vault; skipping economic calendar refresh';
    RETURN NULL;
  END IF;

  SELECT net.http_post(
    url := 'https://gwubzauelilziaqnsfac.supabase.co/functions/v1/auto-refresh-economic-calendar',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'X-Econ-Refresh-Secret', v_secret
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000  -- matches the previous live job; refreshes outlast 5s
  ) INTO v_request_id;

  RETURN v_request_id;
END;
$function$;
REVOKE ALL ON FUNCTION public.auto_refresh_economic_calendar_call() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.auto_refresh_economic_calendar_call() TO postgres;

COMMENT ON FUNCTION public.auto_refresh_economic_calendar_call() IS
'Reads econ_refresh_secret from Vault and POSTs to auto-refresh-economic-calendar with
X-Econ-Refresh-Secret. Called by pg_cron job auto-refresh-economic-calendar.';

-- 4. Re-schedule the job with the SAME schedule (idempotent).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'auto-refresh-economic-calendar') THEN
    PERFORM cron.unschedule('auto-refresh-economic-calendar');
  END IF;
  PERFORM cron.schedule(
    'auto-refresh-economic-calendar',
    '0 6,10,14,18 * * *',
    'SELECT public.auto_refresh_economic_calendar_call();'
  );
END $$;
