// Run from supabase/functions:
//   DENO_NO_PACKAGE_JSON=1 deno test --no-check --no-lock --allow-env --allow-read \
//     verify-invite/index.test.ts
import { assert, assertEquals, assertFalse } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import {
  json,
  loadServeHandler,
  quietly,
  type RecordedCall,
  withFetchStub,
} from '../_shared/__tests__/serveHarness.ts';
import { sha256Hex } from '../_shared/crypto.ts';

Deno.env.set('SUPABASE_URL', 'https://example.supabase.co');
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'sb_secret_service_role_key');

const handler = await loadServeHandler(() => import('./index.ts'));
// Already loaded by the harness above (module cache) — this only reads exports.
const { INVALID_INVITE_MESSAGE, VERIFY_RATE_LIMIT, isInviteRedeemable } = await import('./index.ts');

const FUTURE = '2099-01-01T00:00:00Z';
const PAST = '2000-01-01T00:00:00Z';
const live = { is_active: true, expires_at: FUTURE, uses_remaining: 1, max_uses: 1, used_count: 0 };

const post = (body: unknown, headers: Record<string, string> = { 'x-forwarded-for': '1.2.3.4' }) =>
  new Request('https://x/verify-invite', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

const isRateRpc = (c: RecordedCall) => c.url.includes('/rest/v1/rpc/check_and_bump_rate_limit');
const isInviteLookup = (c: RecordedCall) => c.url.includes('/rest/v1/invite_links');

function route(opts: { allowed?: boolean; rpcStatus?: number; invite?: unknown }) {
  return (c: RecordedCall) => {
    if (isRateRpc(c)) {
      if (opts.rpcStatus) return json({ message: 'db down' }, opts.rpcStatus);
      return json([{ allowed: opts.allowed ?? true, retry_after_seconds: 300 }]);
    }
    if (isInviteLookup(c)) {
      // maybeSingle() → PostgREST single-object response; 406-free empty → null.
      return opts.invite ? json(opts.invite) : json(null);
    }
    return json({}, 599);
  };
}

// ------------------------------------------------------------ rate limiting

Deno.test('rate limit keyed by SHA-256 of first x-forwarded-for IP (never raw IP)', async () => {
  const { calls } = await withFetchStub(
    route({ invite: live }),
    () => quietly(() => handler(post({ inviteCode: 'ABC123' }, {
      'x-forwarded-for': '203.0.113.7, 10.0.0.1',
      'cf-connecting-ip': '198.51.100.1',
    }))),
  );
  const rpc = calls.find(isRateRpc)!;
  const args = JSON.parse(rpc.body!);
  assertEquals(args, {
    p_bucket: VERIFY_RATE_LIMIT.bucket,
    p_subject: `ip:${await sha256Hex('203.0.113.7')}`,
    p_window_seconds: 600,
    p_max: 10,
  });
  assertFalse(rpc.body!.includes('203.0.113.7'));
});

Deno.test('falls back to cf-connecting-ip when x-forwarded-for is absent', async () => {
  const { calls } = await withFetchStub(
    route({ invite: live }),
    () => quietly(() => handler(post({ inviteCode: 'ABC123' }, { 'cf-connecting-ip': '198.51.100.1' }))),
  );
  const args = JSON.parse(calls.find(isRateRpc)!.body!);
  assertEquals(args.p_subject, `ip:${await sha256Hex('198.51.100.1')}`);
});

Deno.test('over the limit → 429 with Retry-After, and no invite lookup', async () => {
  const { result, calls } = await withFetchStub(
    route({ allowed: false, invite: live }),
    () => quietly(() => handler(post({ inviteCode: 'ABC123' }))),
  );
  assertEquals(result.status, 429);
  assertEquals(result.headers.get('Retry-After'), '300');
  const body = await result.json();
  assertEquals(body.valid, false);
  assertEquals(body.success, false);
  assert(typeof body.message === 'string' && body.message.length > 0);
  assertEquals(calls.filter(isInviteLookup).length, 0);
});

Deno.test('limiter RPC failure → fails closed (503), no invite lookup', async () => {
  const { result, calls } = await withFetchStub(
    route({ rpcStatus: 500, invite: live }),
    () => quietly(() => handler(post({ inviteCode: 'ABC123' }))),
  );
  assertEquals(result.status, 503);
  assertEquals((await result.json()).valid, false);
  assertEquals(calls.filter(isInviteLookup).length, 0);
});

Deno.test('malformed codes still count against the limit and never hit the table', async () => {
  for (const inviteCode of ['  ', 'a"><img>', 'x'.repeat(129)]) {
    const { result, calls } = await withFetchStub(
      route({ invite: live }),
      () => quietly(() => handler(post({ inviteCode }))),
    );
    const body = await result.json();
    assertEquals(body.valid ?? false, false, inviteCode);
    // per-IP bucket + global backstop, both counted before validation
    assertEquals(calls.filter(isRateRpc).length, 2, inviteCode);
    assertEquals(calls.filter(isInviteLookup).length, 0, inviteCode);
  }
});

Deno.test('global backstop blocks even when the per-IP bucket allows', async () => {
  const { result, calls } = await withFetchStub(
    (c: RecordedCall) => {
      if (isRateRpc(c)) {
        const global = JSON.parse(c.body!).p_bucket === 'verify_invite_global';
        return json([{ allowed: !global, retry_after_seconds: 120 }]);
      }
      return isInviteLookup(c) ? json(live) : json({}, 599);
    },
    () => quietly(() => handler(post({ inviteCode: 'ABC123' }))),
  );
  assertEquals(result.status, 429);
  const buckets = calls.filter(isRateRpc).map((c) => JSON.parse(c.body!).p_bucket);
  assertEquals(buckets, ['verify_invite', 'verify_invite_global']);
  assertEquals(calls.filter(isInviteLookup).length, 0);
});

// ------------------------------------------------------ uniform responses

Deno.test('unknown / inactive / expired / exhausted codes are indistinguishable', async () => {
  const cases = [
    null,
    { ...live, is_active: false },
    { ...live, expires_at: PAST },
    { ...live, uses_remaining: 0 },
    { ...live, uses_remaining: null, max_uses: 3, used_count: 3 },
  ];
  for (const invite of cases) {
    const { result, calls } = await withFetchStub(
      route({ invite }),
      () => quietly(() => handler(post({ inviteCode: 'ABC123' }))),
    );
    assertEquals(result.status, 200, JSON.stringify(invite));
    assertEquals(await result.json(), { valid: false, message: INVALID_INVITE_MESSAGE });
    // Read-only: no PATCH/UPDATE side effects from a public endpoint.
    assertEquals(calls.filter((c) => isInviteLookup(c) && c.body).length, 0);
  }
});

Deno.test('live code → valid', async () => {
  const { result } = await withFetchStub(
    route({ invite: live }),
    () => quietly(() => handler(post({ inviteCode: 'ABC123' }))),
  );
  assertEquals(await result.json(), { valid: true, message: 'Invite code is valid' });
});

Deno.test('isInviteRedeemable mirrors the redeem_invite_code predicate', () => {
  const now = new Date('2030-01-01T00:00:00Z');
  assert(isInviteRedeemable(live, now));
  assert(isInviteRedeemable({ ...live, expires_at: null, uses_remaining: null, max_uses: null }, now));
  assertFalse(isInviteRedeemable({ ...live, is_active: null }, now));
  assertFalse(isInviteRedeemable({ ...live, expires_at: '2030-01-01T00:00:00Z' }, now));
  assertFalse(isInviteRedeemable({ ...live, max_uses: 2, used_count: 2, uses_remaining: 5 }, now));
});
