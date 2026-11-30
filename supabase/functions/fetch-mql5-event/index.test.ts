// Run from supabase/functions:
//   DENO_NO_PACKAGE_JSON=1 deno test --no-check --no-lock --allow-env --allow-read \
//     fetch-mql5-event/index.test.ts
import { assert, assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import {
  json,
  loadServeHandler,
  quietly,
  withFetchStub,
} from '../_shared/__tests__/serveHarness.ts';

Deno.env.set('SUPABASE_URL', 'https://example.supabase.co');
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'sb_secret_service_role_key');

const handler = await loadServeHandler(() => import('./index.ts'));
// Already loaded by the harness above (module cache) — this only reads exports.
const { MAX_BATCH_EVENTS } = await import('./index.ts');

const post = (body: unknown) =>
  new Request('https://x/fetch-mql5-event', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

const events = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ event_name: `Event ${i}`, country: 'United States' }));

Deno.test('batch cap is 25', () => {
  assertEquals(MAX_BATCH_EVENTS, 25);
});

Deno.test('oversize batch → 400 before any outbound fetch', async () => {
  const { result, calls } = await withFetchStub(
    () => json({}, 599),
    () => quietly(() => handler(post({ events: events(MAX_BATCH_EVENTS + 1) }))),
  );
  assertEquals(result.status, 400);
  const body = await result.json();
  assertEquals(body.success, false);
  assert(String(body.error).includes(`max ${MAX_BATCH_EVENTS}`));
  assertEquals(calls.length, 0);
});

Deno.test('batch at the cap passes validation and is processed', async () => {
  // DB/MQL5 are stubbed to fail; we only assert the request got past the cap.
  const { result } = await withFetchStub(
    () => json({ message: 'stub' }, 500),
    () => quietly(() => handler(post({ events: events(MAX_BATCH_EVENTS) }))),
  );
  assertEquals(result.status, 200);
  const body = await result.json();
  assertEquals(body.batch, true);
  assertEquals(body.total, MAX_BATCH_EVENTS);
});
