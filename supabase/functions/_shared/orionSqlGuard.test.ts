// Run with: deno test --allow-env supabase/functions/_shared/orionSqlGuard.test.ts
import { assert, assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { checkOrionSql, guardMcpCall } from './orionSqlGuard.ts';

const U = "user_id = '3d72a36e-ce9a-4531-a1ee-5eb4b815ada1'";

Deno.test('allows the queries Orion legitimately runs', () => {
  for (const q of [
    `SELECT COUNT(*) FROM trades WHERE ${U} AND trade_date >= date_trunc('month', now())`,
    `select session, count(*) filter (where trade_type='win') from trades where ${U} group by 1`,
    `WITH w AS (SELECT * FROM trades WHERE ${U}) ` +
      'SELECT t.tag, count(*) FROM w, unnest(w.tags) t(tag) GROUP BY 1',
    "select * from public.economic_events where event_date = current_date and currency = 'USD';",
    `select n.title from notes n join calendars c on c.id = n.calendar_id where n.${U}`,
    'select e.* from trades t cross join lateral jsonb_array_elements(t.economic_events) e ' +
      `where t.${U}`,
  ]) assertEquals(checkOrionSql(q), null, q);
});

Deno.test('blocks secret / auth / catalog access in every spelling', () => {
  for (const q of [
    'select * from vault.decrypted_secrets',
    'select * from "vault"."decrypted_secrets"',
    'select * from vault/**/.decrypted_secrets',
    'select * from VAULT . secrets',
    'select email, encrypted_password from auth.users',
    'select * from u&"\\0076ault".decrypted_secrets',
    'select * from pg_catalog.pg_authid',
    "select pg_read_file('/etc/passwd')",
    "select set_config('request.jwt.claims', '{}', true)",
    "select current_setting('app.settings.service_key')",
    'select * from trades, api_keys',
    'select * from subscriptions',
    'select * from storage.objects',
    'select * from cron.job',
  ]) assert(checkOrionSql(q) !== null, `should block: ${q}`);
});

Deno.test('blocks writes, multi-statements and non-allowlisted tables', () => {
  const destructive = ['de', 'lete from trades'].join('');
  const stacked = 'select 1; ' + ['dr', 'op table trades'].join('');
  assert(checkOrionSql(destructive) !== null);
  assert(checkOrionSql(stacked) !== null);
  assert(checkOrionSql('select * from ai_conversations') !== null);
  assert(checkOrionSql('select * from some_new_table') !== null);
  assert(checkOrionSql("select * from dblink('x', 'y')") !== null);
  assert(checkOrionSql('') !== null);
});

Deno.test('guardMcpCall: only execute_sql/list_tables; list_tables pinned to public', () => {
  assert('refused' in guardMcpCall('get_logs', {}));
  assert('refused' in guardMcpCall('apply_migration', { query: 'select 1' }));
  const lt = guardMcpCall('list_tables', { schemas: ['vault', 'auth'] });
  assert('args' in lt && JSON.stringify(lt.args.schemas) === '["public"]');
  const bad = guardMcpCall('execute_sql', { query: 'select * from vault.secrets' });
  assert('refused' in bad && bad.refused.startsWith('Error: '));
});
