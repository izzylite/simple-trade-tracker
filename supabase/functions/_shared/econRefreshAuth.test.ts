// Run from supabase/functions:
//   DENO_NO_PACKAGE_JSON=1 deno test --no-check --no-lock --allow-env --allow-read _shared/econRefreshAuth.test.ts
import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { quietly } from './__tests__/serveHarness.ts';

Deno.env.set('SUPABASE_URL', 'https://example.supabase.co');
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'service-role-secret');
const { ECON_REFRESH_SECRET_HEADER, verifyEconRefreshSecret } = await import('./econRefreshAuth.ts');

const req = (secret?: string) =>
  new Request('https://x/fn', {
    method: 'POST',
    headers: secret === undefined ? {} : { [ECON_REFRESH_SECRET_HEADER]: secret },
  });
const loader = (value: string | null) => () => Promise.resolve(value);

Deno.test('fails closed (500) when the Vault secret cannot be loaded', async () => {
  const res = await quietly(() => verifyEconRefreshSecret(req('anything'), loader(null)));
  assertEquals(res.ok, false);
  if (!res.ok) assertEquals(res.response.status, 500);
});

Deno.test('missing header → 401', async () => {
  const res = await quietly(() => verifyEconRefreshSecret(req(), loader('s3cret')));
  assertEquals(res.ok, false);
  if (!res.ok) assertEquals(res.response.status, 401);
});

Deno.test('wrong header (incl. same-length) → 401', async () => {
  for (const bad of ['nope', 's3creT', '']) {
    const res = await quietly(() => verifyEconRefreshSecret(req(bad), loader('s3cret')));
    assertEquals(res.ok, false, bad);
    if (!res.ok) assertEquals(res.response.status, 401);
  }
});

Deno.test('correct header → ok, returns the secret for forwarding', async () => {
  assertEquals(await verifyEconRefreshSecret(req('s3cret'), loader('s3cret')), {
    ok: true,
    secret: 's3cret',
  });
});
