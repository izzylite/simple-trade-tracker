// Run from supabase/functions:
//   DENO_NO_PACKAGE_JSON=1 deno test --no-check --no-lock --allow-env --allow-read \
//     suggest-tag-definition/index.test.ts
import { assert, assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import {
  json,
  loadServeHandler,
  quietly,
  type RecordedCall,
  withFetchStub,
} from '../_shared/__tests__/serveHarness.ts';

Deno.env.set('SUPABASE_URL', 'https://example.supabase.co');
Deno.env.set('SUPABASE_ANON_KEY', 'sb_publishable_anon');
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'sb_secret_service_role_key');
// Pin the provider so the LLM path reaches fetch (which the stub fails).
Deno.env.set('ORION_LLM_PROVIDER', 'gemini');
Deno.env.set('GOOGLE_API_KEY', 'test-google-key');

const handler = await loadServeHandler(() => import('./index.ts'));
// Already loaded by the harness above (module cache) — this only reads exports.
const { SUGGEST_RATE_LIMIT } = await import('./index.ts');

const post = (body: unknown) =>
  new Request('https://x/suggest-tag-definition', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer good-jwt' },
    body: JSON.stringify(body),
  });

const isAuth = (c: RecordedCall) => c.url.includes('/auth/v1/user');
const isRateRpc = (c: RecordedCall) => c.url.includes('/rest/v1/rpc/check_and_bump_rate_limit');
const isLlm = (c: RecordedCall) => !c.url.startsWith('https://example.supabase.co');

function route(rate: { allowed?: boolean; status?: number }) {
  return (c: RecordedCall) => {
    if (isAuth(c)) return json({ id: 'user-123', aud: 'authenticated' });
    if (isRateRpc(c)) {
      if (rate.status) return json({ message: 'db down' }, rate.status);
      return json([{ allowed: rate.allowed ?? true, retry_after_seconds: 1800 }]);
    }
    return json({ error: 'llm stubbed out' }, 500);
  };
}

Deno.test('limit is a named 20/hour policy', () => {
  assertEquals(SUGGEST_RATE_LIMIT, { bucket: 'suggest_tag_definition', windowSeconds: 3600, max: 20 });
});

Deno.test('over the limit → 429 JSON with Retry-After, and no LLM call', async () => {
  const { result, calls } = await withFetchStub(
    route({ allowed: false }),
    () => quietly(() => handler(post({ tags: ['Setup:Order Block'] }))),
  );
  assertEquals(result.status, 429);
  assertEquals(result.headers.get('Retry-After'), '1800');
  const body = await result.json();
  assertEquals(body.success, false);
  assert(typeof body.error === 'string' && body.error.includes('30 min'));
  assertEquals(calls.filter(isLlm).length, 0);
  assertEquals(JSON.parse(calls.find(isRateRpc)!.body!), {
    p_bucket: 'suggest_tag_definition',
    p_subject: 'user-123',
    p_window_seconds: 3600,
    p_max: 20,
  });
});

Deno.test('under the limit → proceeds to the LLM', async () => {
  const { calls } = await withFetchStub(
    route({ allowed: true }),
    () => quietly(() => handler(post({ tags: ['Setup:Order Block'] }))),
  );
  assertEquals(calls.filter(isRateRpc).length, 1);
  assert(calls.filter(isLlm).length >= 1);
});

Deno.test('limiter RPC failure → fails open (still reaches the LLM)', async () => {
  const { calls } = await withFetchStub(
    route({ status: 500 }),
    () => quietly(() => handler(post({ tags: ['Setup:Order Block'] }))),
  );
  assert(calls.filter(isLlm).length >= 1);
});

Deno.test('invalid requests are rejected before they count against the limit', async () => {
  for (const body of [{ tags: [] }, { tags: Array.from({ length: 26 }, (_, i) => `t${i}`) }]) {
    const { result, calls } = await withFetchStub(
      route({ allowed: true }),
      () => quietly(() => handler(post(body))),
    );
    assertEquals(result.status, 400);
    assertEquals(calls.filter(isRateRpc).length, 0);
  }
});
