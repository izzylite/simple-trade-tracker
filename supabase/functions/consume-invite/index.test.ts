// Run from supabase/functions:
//   DENO_NO_PACKAGE_JSON=1 deno test --no-check --no-lock --allow-env --allow-read \
//     consume-invite/index.test.ts
import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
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

const handler = await loadServeHandler(() => import('./index.ts'));
// Already loaded by the harness above (module cache) — this only reads exports.
const { CONSUME_RATE_LIMIT } = await import('./index.ts');

const post = (body: unknown, auth = 'Bearer good-jwt') =>
  new Request('https://x/consume-invite', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: auth },
    body: JSON.stringify(body),
  });

const isAuth = (c: RecordedCall) => c.url.includes('/auth/v1/user');
const isRateRpc = (c: RecordedCall) => c.url.includes('/rest/v1/rpc/check_and_bump_rate_limit');
const isRedeemRpc = (c: RecordedCall) => c.url.includes('/rest/v1/rpc/redeem_invite_code');
const isTableWrite = (c: RecordedCall) =>
  c.url.includes('/rest/v1/invite_links') || c.url.includes('/rest/v1/users');

function route(opts: { redeem?: unknown; redeemStatus?: number; allowed?: boolean }) {
  return (c: RecordedCall) => {
    if (isAuth(c)) {
      const ok = c.headers.get('Authorization') === 'Bearer good-jwt';
      return ok ? json({ id: 'user-123', aud: 'authenticated' }) : json({ msg: 'bad jwt' }, 401);
    }
    if (isRateRpc(c)) return json([{ allowed: opts.allowed ?? true, retry_after_seconds: 60 }]);
    if (isRedeemRpc(c)) {
      return opts.redeemStatus ? json({ message: 'x' }, opts.redeemStatus) : json(opts.redeem);
    }
    return json({}, 599);
  };
}

const run = (opts: Parameters<typeof route>[0], req: Request) =>
  withFetchStub(route(opts), () => quietly(() => handler(req)));

Deno.test('redeems via the atomic RPC with the JWT-verified user id — no table writes', async () => {
  const { result, calls } = await run({ redeem: 'redeemed' }, post({ inviteCode: ' ABC123 ' }));
  assertEquals(result.status, 200);
  assertEquals(await result.json(), { success: true, message: 'Invite consumed successfully' });
  const redeem = calls.filter(isRedeemRpc);
  assertEquals(redeem.length, 1);
  assertEquals(JSON.parse(redeem[0].body!), { p_code: 'ABC123', p_user_id: 'user-123' });
  assertEquals(calls.filter(isTableWrite).length, 0);
});

Deno.test('already_redeemed → idempotent success', async () => {
  const { result } = await run({ redeem: 'already_redeemed' }, post({ inviteCode: 'ABC123' }));
  assertEquals(result.status, 200);
  assertEquals(await result.json(), { success: true, message: 'Invite already consumed' });
});

Deno.test('invalid (unknown/expired/exhausted) → 400', async () => {
  const { result } = await run({ redeem: 'invalid' }, post({ inviteCode: 'ABC123' }));
  assertEquals(result.status, 400);
  assertEquals(await result.json(), { success: false, error: 'Invalid invite code' });
});

Deno.test('RPC error → 500', async () => {
  const { result } = await run({ redeemStatus: 500 }, post({ inviteCode: 'ABC123' }));
  assertEquals(result.status, 500);
});

Deno.test('unauthenticated → 401 before any DB call', async () => {
  const { result, calls } = await run({ redeem: 'redeemed' }, post({ inviteCode: 'ABC123' }, 'Bearer forged'));
  assertEquals(result.status, 401);
  assertEquals(calls.filter((c) => !isAuth(c)).length, 0);
});

Deno.test('per-user rate limit: keyed by user id; blocked → 429 and no redemption', async () => {
  const { result, calls } = await run(
    { redeem: 'redeemed', allowed: false },
    post({ inviteCode: 'ABC123' }),
  );
  assertEquals(result.status, 429);
  assertEquals(result.headers.get('Retry-After'), '60');
  assertEquals(calls.filter(isRedeemRpc).length, 0);
  assertEquals(JSON.parse(calls.find(isRateRpc)!.body!), {
    p_bucket: CONSUME_RATE_LIMIT.bucket,
    p_subject: 'user-123',
    p_window_seconds: CONSUME_RATE_LIMIT.windowSeconds,
    p_max: CONSUME_RATE_LIMIT.max,
  });
});

Deno.test('malformed code → 400 without calling redeem', async () => {
  const { result, calls } = await run({ redeem: 'redeemed' }, post({ inviteCode: 'a b;--' }));
  assertEquals(result.status, 400);
  assertEquals(calls.filter(isRedeemRpc).length, 0);
});
