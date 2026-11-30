// Run from supabase/functions:
//   DENO_NO_PACKAGE_JSON=1 deno test --no-check --no-lock --allow-env --allow-read \
//     auto-refresh-economic-calendar/index.test.ts
// Auth must reject BEFORE the skip-check DB reads, and the secret must be
// forwarded to refresh-economic-calendar (with no Authorization bearer).
import { assert, assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { FakeTime } from 'https://deno.land/std@0.224.0/testing/time.ts';
import {
  json,
  loadServeHandler,
  quietly,
  type RecordedCall,
  withFetchStub,
} from '../_shared/__tests__/serveHarness.ts';

Deno.env.set('SUPABASE_URL', 'https://example.supabase.co');
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'service-role-secret');

const SECRET = 'econ-secret-456';
const handler = await loadServeHandler(() => import('./index.ts'));

const isRpc = (c: RecordedCall) => c.url.includes('/rest/v1/rpc/get_econ_refresh_secret');

const post = (secret?: string) =>
  new Request('https://x/auto-refresh-economic-calendar', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(secret === undefined ? {} : { 'X-Econ-Refresh-Secret': secret }),
    },
    body: '{}',
  });

Deno.test('missing / wrong secret → 401 with no DB reads or refresh call', async () => {
  for (const secret of [undefined, 'wrong']) {
    const { result, calls } = await withFetchStub(
      (c) => isRpc(c) ? json(SECRET) : json({}, 599),
      () => quietly(() => handler(post(secret))),
    );
    assertEquals(result.status, 401, String(secret));
    assertEquals(calls.filter((c) => !isRpc(c)).length, 0, String(secret));
  }
});

Deno.test('correct secret → forwards X-Econ-Refresh-Secret to refresh-economic-calendar', async () => {
  // Pin a Monday so the weekend skip can't short-circuit the refresh call.
  const time = new FakeTime(new Date('2026-11-30T10:00:00Z'));
  try {
    const { result, calls } = await withFetchStub(
      (c) => {
        if (isRpc(c)) return json(SECRET);
        if (c.url.includes('/rest/v1/economic_events')) {
          return json([{ id: 'e1', last_updated: '2026-11-30T06:00:00Z' }]);
        }
        if (c.url.endsWith('/functions/v1/refresh-economic-calendar')) {
          return json({ success: true, data: { updatedCount: 3 } });
        }
        return json({}, 599);
      },
      () => quietly(() => handler(post(SECRET))),
    );
    assertEquals(result.status, 200);
    const forwarded = calls.find((c) => c.url.endsWith('/functions/v1/refresh-economic-calendar'));
    assert(forwarded, 'expected a call to refresh-economic-calendar');
    assertEquals(forwarded.headers.get('X-Econ-Refresh-Secret'), SECRET);
    assertEquals(forwarded.headers.get('Authorization'), null);
  } finally {
    time.restore();
  }
});
