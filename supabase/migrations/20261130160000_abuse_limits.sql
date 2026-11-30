-- Abuse limits for public / cheap-to-call edge functions.
--
-- 1) Generic durable rate limiter (public.rate_limit_buckets +
--    public.check_and_bump_rate_limit). Generalizes the per-user fixed-window
--    limiter from 20260526153410_custom_tool_test_tool_rate_limit.sql to any
--    (bucket, subject) pair, so edge functions can key limits by user id OR a
--    hashed client IP. Postgres-backed on purpose: Supabase Edge spreads
--    requests across isolates, so in-memory counters are trivially bypassed.
--    Callers (edge functions, service role only):
--      suggest-tag-definition  bucket 'suggest_tag_definition'  subject = user id
--      verify-invite           bucket 'verify_invite'           subject = sha256(client IP)
--      consume-invite          bucket 'consume_invite'          subject = user id
--    Window/max are passed by the caller (named constants in each function).
--
-- 2) Atomic invite redemption (public.redeem_invite_code). consume-invite did
--    read-modify-write on used_count/uses_remaining (two concurrent sign-ups
--    could both redeem a single-use code) and ignored expires_at. One UPDATE
--    with every validity predicate in its WHERE closes both: under READ
--    COMMITTED a concurrent UPDATE re-evaluates the WHERE against the new row
--    version, so the second redeemer of a 1-use code matches zero rows.
--
-- 3) Drop the "Anyone can read active invite links" RLS policy. It let anon
--    `GET /rest/v1/invite_links?select=code` list every live invite code,
--    making the verify-invite rate limit moot. Nothing in the frontend reads
--    invite_links directly; verify-invite / consume-invite / send-invite-email
--    all use the service role.

-- ============================================================================
-- 1. Generic rate limiter
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.rate_limit_buckets (
  bucket       text        NOT NULL,
  subject      text        NOT NULL,
  window_start timestamptz NOT NULL DEFAULT now(),
  count        integer     NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket, subject),
  CONSTRAINT rate_limit_buckets_bucket_len CHECK (char_length(bucket) BETWEEN 1 AND 64),
  CONSTRAINT rate_limit_buckets_subject_len CHECK (char_length(subject) BETWEEN 1 AND 128)
);

COMMENT ON TABLE public.rate_limit_buckets IS
  'Fixed-window rate-limit counters keyed by (bucket, subject). Subject is a user id '
  'or a SHA-256 of a client IP (never a raw IP). Service-role only; rows older than '
  '1 day are purged hourly by the rate-limit-buckets-purge cron job.';

-- Supports the purge job's range scan.
CREATE INDEX IF NOT EXISTS idx_rate_limit_buckets_window_start
  ON public.rate_limit_buckets (window_start);

ALTER TABLE public.rate_limit_buckets ENABLE ROW LEVEL SECURITY;
-- No policies: anon/authenticated are denied; service role bypasses RLS.
REVOKE ALL ON TABLE public.rate_limit_buckets FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.check_and_bump_rate_limit(
  p_bucket         text,
  p_subject        text,
  p_window_seconds integer,
  p_max            integer
)
RETURNS TABLE (allowed boolean, retry_after_seconds integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_window       interval;
  v_window_start timestamptz;
  v_count        integer;
BEGIN
  IF p_bucket IS NULL OR p_bucket = '' OR p_subject IS NULL OR p_subject = '' THEN
    RAISE EXCEPTION 'check_and_bump_rate_limit: bucket and subject are required'
      USING ERRCODE = '22023';
  END IF;
  -- Upper bound keeps the 1-day purge job from deleting a live window.
  IF p_window_seconds IS NULL OR p_window_seconds < 1 OR p_window_seconds > 86400 THEN
    RAISE EXCEPTION 'check_and_bump_rate_limit: window_seconds must be 1..86400'
      USING ERRCODE = '22023';
  END IF;
  IF p_max IS NULL OR p_max < 1 THEN
    RAISE EXCEPTION 'check_and_bump_rate_limit: max must be >= 1' USING ERRCODE = '22023';
  END IF;

  v_window := make_interval(secs => p_window_seconds);

  -- Atomic upsert: roll the window if it expired, otherwise increment in place.
  -- The row lock taken by ON CONFLICT DO UPDATE serializes concurrent callers.
  INSERT INTO public.rate_limit_buckets AS b (bucket, subject, window_start, count)
  VALUES (p_bucket, p_subject, now(), 1)
  ON CONFLICT (bucket, subject) DO UPDATE
  SET
    window_start = CASE WHEN b.window_start < now() - v_window
                        THEN now() ELSE b.window_start END,
    count        = CASE WHEN b.window_start < now() - v_window
                        THEN 1 ELSE b.count + 1 END
  RETURNING b.window_start, b.count INTO v_window_start, v_count;

  IF v_count > p_max THEN
    RETURN QUERY SELECT
      false,
      greatest(1, p_window_seconds - extract(epoch FROM (now() - v_window_start))::integer);
    RETURN;
  END IF;

  RETURN QUERY SELECT true, 0;
END;
$$;

REVOKE ALL ON FUNCTION public.check_and_bump_rate_limit(text, text, integer, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_and_bump_rate_limit(text, text, integer, integer)
  TO service_role;

-- Hourly purge of stale windows (max window is 1 day, enforced above).
SELECT cron.unschedule('rate-limit-buckets-purge')
  WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'rate-limit-buckets-purge');

SELECT cron.schedule(
  'rate-limit-buckets-purge',
  '17 * * * *',
  $$DELETE FROM public.rate_limit_buckets WHERE window_start < now() - interval '1 day'$$
);

-- ============================================================================
-- 2. Atomic invite redemption
-- ============================================================================

-- Returns one of:
--   'redeemed'          this call consumed one use
--   'already_redeemed'  p_user_id had already redeemed this code (idempotent retry)
--   'invalid'           unknown, inactive, expired, or exhausted (not distinguished)
CREATE OR REPLACE FUNCTION public.redeem_invite_code(p_code text, p_user_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid text := p_user_id::text;
  v_id  uuid;
BEGIN
  IF p_code IS NULL OR p_code = '' OR p_user_id IS NULL THEN
    RAISE EXCEPTION 'redeem_invite_code: code and user id are required' USING ERRCODE = '22023';
  END IF;

  UPDATE public.invite_links AS il
  SET
    used_count     = coalesce(il.used_count, 0) + 1,
    uses_remaining = CASE WHEN il.uses_remaining IS NULL THEN NULL
                          ELSE il.uses_remaining - 1 END,
    is_active      = NOT (
                       (il.uses_remaining IS NOT NULL AND il.uses_remaining - 1 <= 0)
                       OR (il.max_uses IS NOT NULL
                           AND coalesce(il.used_count, 0) + 1 >= il.max_uses)
                     ),
    last_used_at   = now(),
    used_by_users  = array_append(coalesce(il.used_by_users, '{}'::text[]), v_uid)
  WHERE il.code = p_code
    AND il.is_active IS TRUE
    AND (il.expires_at IS NULL OR il.expires_at > now())
    AND (il.uses_remaining IS NULL OR il.uses_remaining > 0)
    AND (il.max_uses IS NULL OR coalesce(il.used_count, 0) < il.max_uses)
    AND NOT (v_uid = ANY (coalesce(il.used_by_users, '{}'::text[])))
  RETURNING il.id INTO v_id;

  IF v_id IS NOT NULL THEN
    UPDATE public.users SET invite_code_used = p_code WHERE id = p_user_id;
    RETURN 'redeemed';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.invite_links il
    WHERE il.code = p_code
      AND v_uid = ANY (coalesce(il.used_by_users, '{}'::text[]))
  ) THEN
    RETURN 'already_redeemed';
  END IF;

  RETURN 'invalid';
END;
$$;

REVOKE ALL ON FUNCTION public.redeem_invite_code(text, uuid) FROM PUBLIC, anon, authenticated;
-- consume-invite calls this with the service-role client, passing the user id
-- it verified from the caller's JWT. Never grant to authenticated: p_user_id is
-- caller-supplied.
GRANT EXECUTE ON FUNCTION public.redeem_invite_code(text, uuid) TO service_role;

-- ============================================================================
-- 3. Stop exposing live invite codes to anon
-- ============================================================================

DROP POLICY IF EXISTS "Anyone can read active invite links" ON public.invite_links;
