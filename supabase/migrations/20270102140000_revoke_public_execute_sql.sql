-- public.execute_sql(text) is a SECURITY DEFINER function owned by postgres that runs any
-- statement starting with SELECT and returns the rows: callable through /rest/v1/rpc with
-- the publishable key, it read every table past RLS (every user's data, auth.users, secrets).
-- Nothing in the app calls it (Orion runs SQL through orion_run_sql). Only the service role
-- (server-side) keeps EXECUTE.
REVOKE EXECUTE ON FUNCTION public.execute_sql(text) FROM PUBLIC, anon, authenticated;
