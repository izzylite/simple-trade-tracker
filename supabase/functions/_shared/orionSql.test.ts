// Run with: deno test --allow-env supabase/functions/_shared/orionSql.test.ts
import { assert, assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { executeOrionSqlTool, ORION_SQL_TOOLS } from './orionSql.ts';

type Rpc = (fn: string, args?: Record<string, unknown>) =>
  Promise<{ data: unknown; error: { code?: string; message?: string } | null }>;

function fakeClient(rpc: Rpc, calls: Array<[string, unknown]>) {
  return {
    rpc: (fn: string, args?: Record<string, unknown>) => {
      calls.push([fn, args]);
      return rpc(fn, args);
    },
  } as unknown as Parameters<typeof executeOrionSqlTool>[3];
}

const UID = '3d72a36e-ce9a-4531-a1ee-5eb4b815ada1';

Deno.test('execute_sql runs via orion_run_sql bound to the caller', async () => {
  const calls: Array<[string, unknown]> = [];
  const client = fakeClient(() => Promise.resolve({ data: [{ n: 3 }], error: null }), calls);
  const out = await executeOrionSqlTool('execute_sql', { query: 'select count(*) n from trades' },
    UID, client);
  assertEquals(out, '[{"n":3}]');
  assertEquals(calls, [
    ['orion_run_sql', { p_user_id: UID, p_sql: 'select count(*) n from trades' }],
  ]);
});

Deno.test('guard refusal never reaches the database', async () => {
  const calls: Array<[string, unknown]> = [];
  const client = fakeClient(() => Promise.resolve({ data: [], error: null }), calls);
  const out = await executeOrionSqlTool('execute_sql',
    { query: 'select * from vault.decrypted_secrets' }, UID, client);
  assert(out.startsWith('Error: query refused'));
  assertEquals(calls.length, 0);
});

Deno.test('500-row results are flagged as truncated', async () => {
  const rows = Array.from({ length: 500 }, (_, i) => ({ i }));
  const client = fakeClient(() => Promise.resolve({ data: rows, error: null }), []);
  const out = await executeOrionSqlTool('execute_sql', { query: 'select * from trades' }, UID,
    client);
  assert(out.includes('truncated at 500 rows'));
});

Deno.test('DB errors become actionable Error: hints', async () => {
  const client = fakeClient(
    () => Promise.resolve({ data: null, error: { code: '57014', message: 'canceling...' } }), []);
  const out = await executeOrionSqlTool('execute_sql', { query: 'select 1 from trades' }, UID,
    client);
  assert(out.startsWith('Error: query took longer than 8 seconds'));
});

Deno.test('list_tables uses the fixed orion_list_tables RPC; declarations in sync', async () => {
  const calls: Array<[string, unknown]> = [];
  const rows = [{ table_name: 'trades' }];
  const client = fakeClient(() => Promise.resolve({ data: rows, error: null }), calls);
  await executeOrionSqlTool('list_tables', {}, UID, client);
  assertEquals(calls[0][0], 'orion_list_tables');
  assertEquals(ORION_SQL_TOOLS.map((t) => t.name), ['execute_sql', 'list_tables']);
});
