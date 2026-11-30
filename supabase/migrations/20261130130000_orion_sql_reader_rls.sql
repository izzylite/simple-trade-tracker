-- Orion SQL under an RLS-bound role (design: .planning/architecture/orion-sql-rls.md)
--
-- Orion's execute_sql used Supabase MCP as supabase_read_only_user (BYPASSRLS +
-- pg_read_all_data: vault, auth.users, every user's rows). Model-written SQL now runs
-- inside orion_sql.run() as orion_sql_reader:
--   * NOLOGIN, NOBYPASSRLS, SELECT only on trades/calendars/notes/economic_events.
--   * Row visibility = a RESTRICTIVE policy keyed on orion_sql.current_user_id(), which
--     reads a per-call temp table. Not a GUC: the existing TO-public policies use
--     auth.uid() (request.jwt.claims), which a query could forge via set_config().
--     Restrictive policies are AND-ed with every permissive one, so public policies
--     (incl. public_shared_trades_read) can never widen what the reader sees.
--   * The query runs read-only (no writes even through SECURITY DEFINER functions or
--     pg_net), with a statement timeout, a 500-row cap, and no nesting.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'orion_sql_reader') THEN
    CREATE ROLE orion_sql_reader NOLOGIN NOBYPASSRLS NOINHERIT;
  END IF;
END $$;

-- postgres must be a member to hand ownership of the runner to the reader.
GRANT orion_sql_reader TO postgres;

CREATE SCHEMA IF NOT EXISTS orion_sql AUTHORIZATION postgres;
REVOKE ALL ON SCHEMA orion_sql FROM PUBLIC;
-- CREATE is required for the reader to own functions here; the model's SQL can never
-- issue DDL (it only ever runs as a subquery), so this grants nothing to the query.
GRANT USAGE, CREATE ON SCHEMA orion_sql TO orion_sql_reader;
GRANT USAGE ON SCHEMA orion_sql TO service_role;

GRANT USAGE ON SCHEMA public TO orion_sql_reader;
GRANT SELECT ON public.trades, public.calendars, public.notes, public.economic_events
  TO orion_sql_reader;

-- Identity for the current orion_sql.run() call (NULL outside one → no rows visible).
CREATE OR REPLACE FUNCTION orion_sql.current_user_id()
  RETURNS uuid
  LANGUAGE plpgsql
  STABLE
  SECURITY INVOKER
  SET search_path = ''
AS $function$
DECLARE
  v uuid;
BEGIN
  EXECUTE 'SELECT uid FROM pg_temp.orion_sql_ctx LIMIT 1' INTO v;
  RETURN v;
EXCEPTION WHEN undefined_table THEN
  RETURN NULL;
END;
$function$;
ALTER FUNCTION orion_sql.current_user_id() OWNER TO orion_sql_reader;

-- Policies: permissive (so the reader can see anything at all) + restrictive (so it can
-- never see more than its user). (SELECT ...) wrapper = evaluated once per query.
DROP POLICY IF EXISTS orion_sql_reader_own ON public.trades;
DROP POLICY IF EXISTS orion_sql_reader_scope ON public.trades;
CREATE POLICY orion_sql_reader_own ON public.trades FOR SELECT TO orion_sql_reader
  USING (user_id = (SELECT orion_sql.current_user_id())::text);
CREATE POLICY orion_sql_reader_scope ON public.trades AS RESTRICTIVE FOR SELECT
  TO orion_sql_reader USING (user_id = (SELECT orion_sql.current_user_id())::text);

DROP POLICY IF EXISTS orion_sql_reader_own ON public.calendars;
DROP POLICY IF EXISTS orion_sql_reader_scope ON public.calendars;
CREATE POLICY orion_sql_reader_own ON public.calendars FOR SELECT TO orion_sql_reader
  USING (user_id = (SELECT orion_sql.current_user_id())::text);
CREATE POLICY orion_sql_reader_scope ON public.calendars AS RESTRICTIVE FOR SELECT
  TO orion_sql_reader USING (user_id = (SELECT orion_sql.current_user_id())::text);

DROP POLICY IF EXISTS orion_sql_reader_own ON public.notes;
DROP POLICY IF EXISTS orion_sql_reader_scope ON public.notes;
CREATE POLICY orion_sql_reader_own ON public.notes FOR SELECT TO orion_sql_reader
  USING (user_id = (SELECT orion_sql.current_user_id()));
CREATE POLICY orion_sql_reader_scope ON public.notes AS RESTRICTIVE FOR SELECT
  TO orion_sql_reader USING (user_id = (SELECT orion_sql.current_user_id()));

DROP POLICY IF EXISTS orion_sql_reader_all ON public.economic_events;
CREATE POLICY orion_sql_reader_all ON public.economic_events FOR SELECT
  TO orion_sql_reader USING (true);

-- The runner. SECURITY DEFINER owned by the reader → the model's SQL executes as the
-- reader. Callable only by service_role (the ai-trading-agent edge function).
CREATE OR REPLACE FUNCTION orion_sql.run(p_user_id uuid, p_sql text)
  RETURNS jsonb
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = public, pg_temp
  SET statement_timeout = '8s'
AS $function$
DECLARE
  v_result jsonb;
BEGIN
  IF p_user_id IS NULL OR p_sql IS NULL OR btrim(p_sql) = '' THEN
    RAISE EXCEPTION 'orion_sql.run: user and query are required';
  END IF;
  -- Created once per pooled connection; rows cleared at commit (no per-call catalog churn).
  CREATE TEMP TABLE IF NOT EXISTS orion_sql_ctx (uid uuid NOT NULL) ON COMMIT DELETE ROWS;
  IF EXISTS (SELECT 1 FROM orion_sql_ctx) THEN
    RAISE EXCEPTION 'orion_sql.run: nested calls are not allowed';
  END IF;
  INSERT INTO orion_sql_ctx VALUES (p_user_id);
  -- From here nothing may write (temp tables excepted), even via DEFINER functions.
  PERFORM set_config('transaction_read_only', 'on', true);
  EXECUTE format(
    'SELECT coalesce(jsonb_agg(q), ''[]''::jsonb) FROM (SELECT * FROM (%s) s LIMIT 500) q',
    regexp_replace(p_sql, ';\s*$', '')
  ) INTO v_result;
  RETURN v_result;
END;
$function$;
ALTER FUNCTION orion_sql.run(uuid, text) OWNER TO orion_sql_reader;
REVOKE ALL ON FUNCTION orion_sql.run(uuid, text) FROM PUBLIC, anon, authenticated;
-- The owner itself must not be able to re-enter (a query calling run() for another user).
REVOKE EXECUTE ON FUNCTION orion_sql.run(uuid, text) FROM orion_sql_reader;
GRANT EXECUTE ON FUNCTION orion_sql.run(uuid, text) TO service_role;

-- PostgREST only exposes `public`; a thin service_role-only entry point.
-- statement_timeout lives HERE: PostgREST hoists it into the transaction before the RPC
-- statement starts (db-hoisted-tx-settings). A SET on the inner function would not
-- apply to the already-running statement — verified: an unbounded query ran 59s.
CREATE OR REPLACE FUNCTION public.orion_run_sql(p_user_id uuid, p_sql text)
  RETURNS jsonb
  LANGUAGE sql
  SECURITY INVOKER
  SET search_path = ''
  SET statement_timeout = '8s'
AS $function$
  SELECT orion_sql.run(p_user_id, p_sql);
$function$;
REVOKE ALL ON FUNCTION public.orion_run_sql(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.orion_run_sql(uuid, text) TO service_role;

-- Schema description for Orion's list_tables tool: only what the reader can query.
CREATE OR REPLACE FUNCTION public.orion_list_tables()
  RETURNS jsonb
  LANGUAGE sql
  STABLE
  SECURITY INVOKER
  SET search_path = ''
AS $function$
  SELECT coalesce(jsonb_agg(t ORDER BY t.table_name), '[]'::jsonb)
  FROM (
    SELECT c.table_name,
           jsonb_agg(jsonb_build_object('column', c.column_name, 'type', c.data_type)
                     ORDER BY c.ordinal_position) AS columns
    FROM information_schema.columns c
    WHERE c.table_schema = 'public'
      AND c.table_name IN ('trades', 'calendars', 'notes', 'economic_events')
    GROUP BY c.table_name
  ) t;
$function$;
REVOKE ALL ON FUNCTION public.orion_list_tables() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.orion_list_tables() TO service_role;
