// Run with: deno test --allow-env supabase/functions/handle-calendar-changes/handler.test.ts
import { assert, assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';

Deno.env.set('SUPABASE_URL', 'https://example.supabase.co');
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'service-role-key');
const { handleCalendarChanges, resetWebhookSecretCacheForTests } = await import('./handler.ts');

const SECRET = 'calendar-webhook-secret';
const CAL_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';

interface Call { method: string; path: string; query: string }
interface DbState {
  secret: string | null;
  calendarRow: Record<string, unknown> | null;
}

/** Stub PostgREST: records every call; serves the secret RPC + calendar reads. */
async function withDb<T>(state: DbState, fn: (calls: Call[]) => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  const calls: Call[] = [];
  globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const fallback = input instanceof Request ? input.method : 'GET';
    const method = (init?.method ?? fallback).toUpperCase();
    calls.push({ method, path: url.pathname, query: url.search });
    const json = (body: unknown, status = 200) =>
      Promise.resolve(new Response(JSON.stringify(body), {
        status, headers: { 'Content-Type': 'application/json' },
      }));
    if (url.pathname === '/rest/v1/rpc/get_calendar_webhook_secret') {
      return state.secret === null ? json({ message: 'boom' }, 500) : json(state.secret);
    }
    if (method === 'GET' && url.pathname === '/rest/v1/calendars') {
      return json(state.calendarRow ? [state.calendarRow] : []);
    }
    if (method === 'GET' && url.pathname === '/rest/v1/trades') return json([]);
    if (method === 'DELETE') return json([]);
    return json({ message: `unexpected ${method} ${url.pathname}` }, 500);
  };
  const warn = console.warn;
  const error = console.error;
  const info = console.info;
  console.warn = console.error = console.info = () => {};
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = real;
    console.warn = warn;
    console.error = error;
    console.info = info;
    resetWebhookSecretCacheForTests();
  }
}

const post = (body: unknown, secret?: string) =>
  new Request('https://x/handle-calendar-changes', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(secret !== undefined ? { 'X-Calendar-Webhook-Secret': secret } : {}),
    },
    body: JSON.stringify(body),
  });

const forgedDelete = {
  table: 'calendars', operation: 'UPDATE', calendar_id: CAL_ID, user_id: USER_ID,
  old_record: {}, new_record: { id: CAL_ID, mark_for_deletion: true, deletion_date: '1' },
};

const deletes = (calls: Call[]) => calls.filter((c) => c.method === 'DELETE');
const nonRpc = (calls: Call[]) => calls.filter((c) => !c.path.startsWith('/rest/v1/rpc/'));

Deno.test('missing secret header → 401, only the secret RPC is touched', async () => {
  await withDb({ secret: SECRET, calendarRow: null }, async (calls) => {
    const res = await handleCalendarChanges(post(forgedDelete));
    assertEquals(res.status, 401);
    assertEquals(nonRpc(calls), []);
  });
});

Deno.test('wrong secret header → 401, no DB reads or deletes', async () => {
  await withDb({ secret: SECRET, calendarRow: null }, async (calls) => {
    const res = await handleCalendarChanges(post(forgedDelete, 'not-the-secret'));
    assertEquals(res.status, 401);
    assertEquals(nonRpc(calls), []);
  });
});

Deno.test('secret cannot be loaded → 500 (fail closed), nothing else touched', async () => {
  await withDb({ secret: null, calendarRow: null }, async (calls) => {
    const res = await handleCalendarChanges(post(forgedDelete, SECRET));
    assertEquals(res.status, 500);
    assertEquals(nonRpc(calls), []);
  });
});

Deno.test('authed UPDATE whose DB row is NOT marked → no deletes', async () => {
  const row = { id: CAL_ID, user_id: USER_ID, mark_for_deletion: false, deletion_date: null };
  await withDb({ secret: SECRET, calendarRow: row }, async (calls) => {
    const res = await handleCalendarChanges(post(forgedDelete, SECRET));
    assertEquals(res.status, 200);
    assertEquals(deletes(calls), []);
  });
});

Deno.test('authed UPDATE whose DB row IS marked → cleanup + guarded delete', async () => {
  const row = { id: CAL_ID, user_id: USER_ID, mark_for_deletion: true, deletion_date: '2026' };
  await withDb({ secret: SECRET, calendarRow: row }, async (calls) => {
    const res = await handleCalendarChanges(post(forgedDelete, SECRET));
    assertEquals(res.status, 200);
    const deleted = deletes(calls).map((c) => c.path);
    assert(deleted.includes('/rest/v1/trades'));
    assert(deleted.includes('/rest/v1/shared_trades'));
    assert(deleted.includes('/rest/v1/shared_calendars'));
    const calDelete = deletes(calls).find((c) => c.path === '/rest/v1/calendars');
    assert(calDelete, 'calendar row should be deleted');
    assert(calDelete.query.includes('mark_for_deletion=eq.true'));
  });
});

Deno.test('authed UPDATE with unchanged deletion_date → skipped, no DB read', async () => {
  const body = { ...forgedDelete, old_record: { deletion_date: '1' } };
  await withDb({ secret: SECRET, calendarRow: null }, async (calls) => {
    const res = await handleCalendarChanges(post(body, SECRET));
    assertEquals(res.status, 200);
    assertEquals(nonRpc(calls), []);
  });
});

Deno.test('authed DELETE while the calendar row still exists → 409, no deletes', async () => {
  const body = {
    table: 'calendars', operation: 'DELETE', calendar_id: CAL_ID, user_id: USER_ID,
    old_record: { id: CAL_ID, user_id: USER_ID },
  };
  const row = { id: CAL_ID, user_id: USER_ID, mark_for_deletion: false, deletion_date: null };
  await withDb({ secret: SECRET, calendarRow: row }, async (calls) => {
    const res = await handleCalendarChanges(post(body, SECRET));
    assertEquals(res.status, 409);
    assertEquals(deletes(calls), []);
  });
});

Deno.test('authed DELETE with non-UUID old_record.user_id → 400, nothing touched', async () => {
  const body = {
    table: 'calendars', operation: 'DELETE', calendar_id: CAL_ID, user_id: '../x',
    old_record: { id: CAL_ID, user_id: '../x' },
  };
  await withDb({ secret: SECRET, calendarRow: null }, async (calls) => {
    const res = await handleCalendarChanges(post(body, SECRET));
    assertEquals(res.status, 400);
    assertEquals(nonRpc(calls), []);
  });
});

Deno.test('authed DELETE after the row is gone → trades + share links cleaned', async () => {
  const body = {
    table: 'calendars', operation: 'DELETE', calendar_id: CAL_ID, user_id: USER_ID,
    old_record: { id: CAL_ID, user_id: USER_ID },
  };
  await withDb({ secret: SECRET, calendarRow: null }, async (calls) => {
    const res = await handleCalendarChanges(post(body, SECRET));
    assertEquals(res.status, 200);
    const deleted = deletes(calls).map((c) => c.path).sort();
    assertEquals(deleted, [
      '/rest/v1/shared_calendars',
      '/rest/v1/shared_trades',
      '/rest/v1/trades',
    ]);
  });
});
