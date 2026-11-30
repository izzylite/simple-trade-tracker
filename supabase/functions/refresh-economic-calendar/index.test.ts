// Run from supabase/functions:
//   DENO_NO_PACKAGE_JSON=1 deno test --no-check --no-lock --allow-env --allow-read \
//     refresh-economic-calendar/index.test.ts
// Auth must reject BEFORE any ScraperAPI / MyFXBook fetch or DB write.
import { assert, assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import {
  json,
  loadServeHandler,
  quietly,
  type RecordedCall,
  withFetchStub,
} from '../_shared/__tests__/serveHarness.ts';

Deno.env.set('SUPABASE_URL', 'https://example.supabase.co');
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'service-role-secret');
Deno.env.set('PROCESS_EVENTS_SECRET', 'process-secret');
Deno.env.delete('SCRAPER_API_KEY');

const SECRET = 'econ-secret-123';
const handler = await loadServeHandler(() => import('./index.ts'));

const isRpc = (c: RecordedCall) => c.url.includes('/rest/v1/rpc/get_econ_refresh_secret');
const isWork = (c: RecordedCall) => !isRpc(c);

const post = (secret?: string) =>
  new Request('https://x/refresh-economic-calendar', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(secret === undefined ? {} : { 'X-Econ-Refresh-Secret': secret }),
    },
    body: '{}',
  });

// Must run first: module-level cache is empty, so a failing RPC is observed.
Deno.test('fails closed (500) when the Vault RPC errors — no scrape', async () => {
  const { result, calls } = await withFetchStub(
    (c) => isRpc(c) ? json({ message: 'boom' }, 500) : json({}, 599),
    () => quietly(() => handler(post(SECRET))),
  );
  assertEquals(result.status, 500);
  assertEquals(calls.filter(isWork).length, 0);
});

Deno.test('missing / wrong secret → 401 with no scrape or DB work', async () => {
  for (const secret of [undefined, 'wrong', '']) {
    const { result, calls } = await withFetchStub(
      (c) => isRpc(c) ? json(SECRET) : json({}, 599),
      () => quietly(() => handler(post(secret))),
    );
    assertEquals(result.status, 401, String(secret));
    assertEquals(calls.filter(isWork).length, 0, String(secret));
  }
});

Deno.test('correct secret → proceeds to the MyFXBook fetch', async () => {
  const { result, calls } = await withFetchStub(
    (c) => isRpc(c) ? json(SECRET) : new Response('down', { status: 503 }),
    () => quietly(() => handler(post(SECRET))),
  );
  assert(calls.some((c) => c.url.includes('myfxbook.com')), 'expected a MyFXBook fetch');
  // The stubbed 503 surfaces as the refresh-failed path — i.e. auth passed.
  assertEquals(result.status, 500);
});
