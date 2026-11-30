-- Authenticate the calendar webhook with a shared secret.
--
-- handle-calendar-changes is verify_jwt=false (a DB trigger can't present a JWT)
-- and runs with the service-role client, so without a secret anyone could POST a
-- forged UPDATE/DELETE payload and have it delete a calendar's trades, images,
-- share links and the calendar row itself (audit Critical). Mirrors the trade
-- webhook fix (20260531231929_trade_webhook_secret_auth.sql). This migration:
--   1. Provisions a `calendar_webhook_secret` in Vault (generated server-side via
--      gen_random_bytes — the value never appears in this file, logs, or env).
--   2. Exposes it to the edge function via a service_role-only RPC
--      (get_calendar_webhook_secret). Single source of truth — no env/Vault copy.
--   3. Makes notify_calendar_deletions() send it as the `X-Calendar-Webhook-Secret`
--      header. Everything else (URL, payload shape, operations) is unchanged from
--      the previous definition (017_fix_webhook_authentication.sql).
-- The edge function fetches the expected secret via the RPC and rejects (401)
-- requests whose header doesn't match (constant-time), before reading the body.
--
-- The old `Authorization: Bearer <SUPABASE_SERVICE_ROLE_KEY>` header is dropped:
-- the function is verify_jwt=false so the gateway never needed it, and shipping
-- the service-role key on every calendar write is needless exposure.
--
-- SAFETY: if the Vault secret is somehow missing, the trigger RAISES WARNING and
-- skips the webhook (returns normally) rather than RAISE EXCEPTION — this trigger
-- fires on every calendar INSERT/UPDATE/DELETE, so erroring would block all
-- calendar writes.
--
-- DEPLOY ORDER: apply this migration BEFORE deploying the new handle-calendar-changes.
-- The currently deployed function ignores headers, so it keeps working with the new
-- trigger; the new function needs get_calendar_webhook_secret() to exist.

-- 1. Provision the secret in Vault (idempotent; server-side random).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'calendar_webhook_secret') THEN
    PERFORM vault.create_secret(
      encode(extensions.gen_random_bytes(32), 'hex'),
      'calendar_webhook_secret',
      'Shared secret authenticating the calendars -> handle-calendar-changes webhook'
    );
  END IF;
END $$;

-- 2. Service-role-only accessor for the edge function.
CREATE OR REPLACE FUNCTION public.get_calendar_webhook_secret()
  RETURNS text
  LANGUAGE sql
  SECURITY DEFINER
  SET search_path = ''
AS $function$
  SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'calendar_webhook_secret';
$function$;

REVOKE ALL ON FUNCTION public.get_calendar_webhook_secret() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_calendar_webhook_secret() TO service_role;

-- 3. Trigger sends the secret header (and drops the service-role Bearer header).
CREATE OR REPLACE FUNCTION public.notify_calendar_deletions()
  RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path TO 'public'
AS $function$
DECLARE
  v_payload jsonb;
  v_secret text;
  v_url text := 'https://gwubzauelilziaqnsfac.supabase.co/functions/v1/handle-calendar-changes';
BEGIN
  SELECT decrypted_secret INTO v_secret
  FROM vault.decrypted_secrets
  WHERE name = 'calendar_webhook_secret';

  IF v_secret IS NULL THEN
    -- Misconfiguration: do NOT block the calendar write.
    RAISE WARNING 'calendar_webhook_secret missing from vault; skipping handle-calendar-changes webhook';
    IF (TG_OP = 'DELETE') THEN RETURN OLD; ELSE RETURN NEW; END IF;
  END IF;

  IF (TG_OP = 'DELETE') THEN
    v_payload := jsonb_build_object(
      'table', TG_TABLE_NAME, 'operation', TG_OP,
      'old_record', row_to_json(OLD)::jsonb,
      'calendar_id', OLD.id, 'user_id', OLD.user_id
    );
  ELSIF (TG_OP = 'UPDATE') THEN
    v_payload := jsonb_build_object(
      'table', TG_TABLE_NAME, 'operation', TG_OP,
      'old_record', row_to_json(OLD)::jsonb, 'new_record', row_to_json(NEW)::jsonb,
      'calendar_id', NEW.id, 'user_id', NEW.user_id
    );
  ELSIF (TG_OP = 'INSERT') THEN
    v_payload := jsonb_build_object(
      'table', TG_TABLE_NAME, 'operation', TG_OP,
      'new_record', row_to_json(NEW)::jsonb,
      'calendar_id', NEW.id, 'user_id', NEW.user_id
    );
  END IF;

  PERFORM net.http_post(
    url := v_url,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'X-Calendar-Webhook-Secret', v_secret
    ),
    body := v_payload
  );

  IF (TG_OP = 'DELETE') THEN RETURN OLD; ELSE RETURN NEW; END IF;
END;
$function$;

COMMENT ON FUNCTION public.notify_calendar_deletions() IS
'Sends calendar INSERT/UPDATE/DELETE events to the handle-calendar-changes edge function, authenticated with the Vault-held calendar_webhook_secret (X-Calendar-Webhook-Secret header).';
