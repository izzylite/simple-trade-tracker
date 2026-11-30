-- Harden orion_sql.run (security review of 20261130130000_orion_sql_reader_rls.sql).
--
-- Flaw: run() was SECURITY DEFINER owned by orion_sql_reader, so the identity temp table
-- it created was OWNED by the reader. The model's SQL is spliced into the EXECUTE string,
-- and PL/pgSQL EXECUTE accepts multiple statements; temp-table writes are allowed even in
-- a read-only transaction. A payload like
--   select 1) s) q; update pg_temp.orion_sql_ctx set uid = '<victim>'; select ... (
-- switched identity and returned another user's rows (reproduced: 257 = user B's count).
-- The edge guard rejected ';' first, but the database must hold on its own.
--
-- Fix:
--   * run() is now owned by postgres: it creates/fills the identity table (owned by
--     postgres; the reader gets SELECT only) and is the only caller of exec().
--   * exec() is the only code running as orion_sql_reader and only executes the query.
--   * Single statement enforced in the DB; identity re-verified after execution.
--   * Pooled sessions may hold a reader-owned table from the old version: it is dropped
--     and recreated.

CREATE OR REPLACE FUNCTION orion_sql.exec(p_sql text)
  RETURNS jsonb
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = public, pg_temp
AS $function$
DECLARE
  v_result jsonb;
BEGIN
  EXECUTE format(
    'SELECT coalesce(jsonb_agg(q), ''[]''::jsonb) FROM (SELECT * FROM (%s) s LIMIT 500) q',
    p_sql
  ) INTO v_result;
  RETURN v_result;
END;
$function$;
ALTER FUNCTION orion_sql.exec(text) OWNER TO orion_sql_reader;
REVOKE ALL ON FUNCTION orion_sql.exec(text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE EXECUTE ON FUNCTION orion_sql.exec(text) FROM orion_sql_reader;
GRANT EXECUTE ON FUNCTION orion_sql.exec(text) TO postgres;

CREATE OR REPLACE FUNCTION orion_sql.run(p_user_id uuid, p_sql text)
  RETURNS jsonb
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = public, pg_temp
AS $function$
DECLARE
  v_sql text;
  v_ctx regclass;
  v_result jsonb;
  v_uids uuid[];
BEGIN
  IF p_user_id IS NULL OR p_sql IS NULL OR btrim(p_sql) = '' THEN
    RAISE EXCEPTION 'orion_sql.run: user and query are required';
  END IF;
  v_sql := regexp_replace(p_sql, ';\s*$', '');
  IF position(';' in v_sql) > 0 THEN
    RAISE EXCEPTION 'orion_sql.run: only a single statement is allowed';
  END IF;

  -- Identity table owned by THIS function's owner (postgres); the reader may only read it.
  v_ctx := to_regclass('pg_temp.orion_sql_ctx');
  IF v_ctx IS NOT NULL
     AND (SELECT relowner FROM pg_class WHERE oid = v_ctx)
         <> (SELECT oid FROM pg_roles WHERE rolname = current_user) THEN
    DROP TABLE pg_temp.orion_sql_ctx;  -- left over from the reader-owned version
    v_ctx := NULL;
  END IF;
  IF v_ctx IS NULL THEN
    CREATE TEMP TABLE orion_sql_ctx (uid uuid NOT NULL) ON COMMIT DELETE ROWS;
    GRANT SELECT ON pg_temp.orion_sql_ctx TO orion_sql_reader;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_temp.orion_sql_ctx) THEN
    RAISE EXCEPTION 'orion_sql.run: nested calls are not allowed';
  END IF;
  INSERT INTO pg_temp.orion_sql_ctx VALUES (p_user_id);

  -- From here nothing may write (temp tables excepted, and the reader can't write ours).
  PERFORM set_config('transaction_read_only', 'on', true);
  v_result := orion_sql.exec(v_sql);

  SELECT array_agg(uid) INTO v_uids FROM pg_temp.orion_sql_ctx;
  IF v_uids IS DISTINCT FROM ARRAY[p_user_id] THEN
    RAISE EXCEPTION 'orion_sql.run: identity changed during execution';
  END IF;
  RETURN v_result;
END;
$function$;
ALTER FUNCTION orion_sql.run(uuid, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION orion_sql.run(uuid, text) FROM PUBLIC, anon, authenticated, orion_sql_reader;
GRANT EXECUTE ON FUNCTION orion_sql.run(uuid, text) TO service_role;
