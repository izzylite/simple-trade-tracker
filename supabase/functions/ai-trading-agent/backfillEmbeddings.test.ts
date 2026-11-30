// Run with: deno test --allow-env supabase/functions/ai-trading-agent/backfillEmbeddings.test.ts
import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';

Deno.env.set('SUPABASE_URL', 'https://example.supabase.co');
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'service-role-secret');
Deno.env.set('REMINDERS_DISPATCHER_SECRET', 'dispatcher-secret');
const { handleBackfillEmbeddings, parseBackfillLimit } = await import(
  './tools/recall-conversations.ts'
);

/** A request whose body stream has already been consumed — as in index.ts. */
async function consumedRequest(secret?: string): Promise<Request> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (secret) headers['X-Reminders-Dispatcher-Secret'] = secret;
  const req = new Request('https://x/fn', {
    method: 'POST',
    headers,
    body: JSON.stringify({ mode: 'backfill_embeddings', limit: 7 }),
  });
  await req.json();
  return req;
}

/** Stub PostgREST: record every URL, answer the select with zero rows. */
async function withRestStub<T>(urls: string[], fn: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  globalThis.fetch = (input: RequestInfo | URL) => {
    urls.push(String(input instanceof Request ? input.url : input));
    return Promise.resolve(new Response('[]', {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
  };
  try {
    return await fn();
  } finally {
    globalThis.fetch = real;
  }
}

Deno.test('parseBackfillLimit: defaults, clamps, floors, rejects non-numbers', () => {
  assertEquals(parseBackfillLimit(undefined), 500);
  assertEquals(parseBackfillLimit(7), 7);
  assertEquals(parseBackfillLimit(7.9), 7);
  assertEquals(parseBackfillLimit(0), 1);
  assertEquals(parseBackfillLimit(-5), 1);
  assertEquals(parseBackfillLimit(5000), 1000);
  assertEquals(parseBackfillLimit('25'), 500);
  assertEquals(parseBackfillLimit(Number.NaN), 500);
  assertEquals(parseBackfillLimit(null), 500);
});

Deno.test('backfill: uses the limit from the already-parsed body', async () => {
  const urls: string[] = [];
  const res = await withRestStub(urls, async () =>
    handleBackfillEmbeddings(await consumedRequest('dispatcher-secret'), { limit: 7 })
  );
  assertEquals(res.status, 200);
  const select = urls.find((u) => u.includes('/rest/v1/ai_conversations'));
  assertEquals(select !== undefined, true);
  assertEquals(new URL(select!).searchParams.get('limit'), '7');
});

Deno.test('backfill: rejects a wrong secret before touching the database', async () => {
  const urls: string[] = [];
  const res = await withRestStub(urls, async () =>
    handleBackfillEmbeddings(await consumedRequest('wrong'), { limit: 7 })
  );
  assertEquals(res.status, 401);
  assertEquals(urls.length, 0);
});

Deno.test('backfill: rejects a missing secret header', async () => {
  const urls: string[] = [];
  const res = await withRestStub(urls, async () =>
    handleBackfillEmbeddings(await consumedRequest(), {})
  );
  assertEquals(res.status, 401);
  assertEquals(urls.length, 0);
});
