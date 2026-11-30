// Run with: deno test --allow-env supabase/functions/ai-trading-agent/callerAuth.test.ts
import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';

Deno.env.set('SUPABASE_URL', 'https://example.supabase.co');
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'service-role-secret');
const { authenticateCaller } = await import('./callerAuth.ts');

const req = (auth?: string) =>
  new Request('https://x/fn', { method: 'POST', headers: auth ? { Authorization: auth } : {} });

/** Stub the GoTrue /auth/v1/user endpoint: `good-jwt` → user-123, anything else → 401. */
async function withAuthServer<T>(fn: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
    if (!url.includes('/auth/v1/user')) return real(input, init);
    const ok = headers.get('Authorization') === 'Bearer good-jwt';
    return Promise.resolve(new Response(
      JSON.stringify(ok ? { id: 'user-123', aud: 'authenticated' } : { msg: 'invalid JWT' }),
      { status: ok ? 200 : 401, headers: { 'Content-Type': 'application/json' } },
    ));
  };
  try {
    return await fn();
  } finally {
    globalThis.fetch = real;
  }
}

Deno.test('service-role bearer → service caller (body userId trusted)', async () => {
  assertEquals(await authenticateCaller(req('Bearer service-role-secret')), { kind: 'service' });
});

Deno.test('valid user JWT → that user', async () => {
  const auth = await withAuthServer(() => authenticateCaller(req('Bearer good-jwt')));
  assertEquals(auth, { kind: 'user', userId: 'user-123' });
});

Deno.test('invalid JWT, missing header, non-Bearer → rejected', async () => {
  const warn = console.warn;
  console.warn = () => {};
  try {
    await withAuthServer(async () => {
      assertEquals(await authenticateCaller(req('Bearer forged')), null);
      assertEquals(await authenticateCaller(req()), null);
      assertEquals(await authenticateCaller(req('Basic abc')), null);
    });
  } finally {
    console.warn = warn;
  }
});
