# Orion SQL under an RLS-bound role (proposed — needs owner approval)

**Status:** proposed 2026-11-30. Stopgap live: `_shared/orionSqlGuard.ts` (ai-trading-agent v500).

## Problem
Orion's `execute_sql` goes through Supabase MCP (`read_only=true`) authenticated with the
project-wide `AGENT_SUPABASE_ACCESS_TOKEN`. MCP executes as `supabase_read_only_user`:
`BYPASSRLS`, member of `pg_read_all_data` — it can read `vault.decrypted_secrets`, `auth.users`
and every user's rows. The only scoping was the prompt ("apply user_id from USER CONTEXT").
The guard now blocks secrets/auth/catalogs/sensitive tables, but **cross-user reads inside
trades/calendars/notes are still only prevented by the prompt** (an Orion user can ask for
`WHERE user_id <> me`, or injected web/webhook text can).

## Proposed design
Replace the MCP `execute_sql` with an in-database function that runs the model's SQL as a
restricted role whose row visibility is fixed by RLS — no project token, no BYPASSRLS.

1. **Role** `orion_sql_reader` (NOLOGIN, NOBYPASSRLS, no memberships). `GRANT SELECT` only on
   `trades, calendars, notes, economic_events` (columns as needed). Nothing else.
2. **Identity that the SQL cannot forge.** GUCs (`request.jwt.claims`, custom settings) are
   writable by any role via `set_config`, and Supabase can't revoke that from PUBLIC — so a
   GUC-based `auth.uid()` can be overwritten inside the model's own query. Instead the runner
   writes the user id into a per-call temp table that the restricted role can't modify from a
   SELECT (data-modifying CTEs are illegal inside the subquery wrapper; utility statements
   can't appear in it). RLS policies for `orion_sql_reader` compare `user_id` against
   `orion_current_user()` which reads that temp table.
3. **Runner** `orion_run_readonly_sql(p_user_id uuid, p_sql text) RETURNS jsonb`,
   `SECURITY DEFINER` owned by `orion_sql_reader`, called only by service_role:
   `SET LOCAL statement_timeout = '8s'`, `transaction_read_only`, wrap as
   `SELECT jsonb_agg(t) FROM (<sql>) t LIMIT 500`, keep the guard as pre-filter.
4. `economic_events`: policy `USING (true)` for the role (global data).
5. `list_tables` → static schema description (already in SCHEMA_REFERENCE) instead of MCP.

## Verification before shipping
Adversarial test suite against a branch DB: `set_config` overrides, `WHERE user_id <> me`,
joins to other users' calendars, vault/auth reads, `pg_*`, multiple statements, writes,
`pg_sleep` DoS, oversized results — all must return only the caller's rows or an error.
Then the Orion QC battery (execute_sql-heavy domains) on Claude.

## Effort / risk
~1 day incl. adversarial tests. Touches DB roles + RLS; Orion's analytics path changes from
MCP to an RPC (same SQL dialect). Remove `AGENT_SUPABASE_ACCESS_TOKEN` from edge env afterwards.
