// Run with: deno test --allow-env supabase/functions/_shared/rateLimit.test.ts
import { assert, assertEquals, assertRejects } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import {
  checkRateLimit,
  clientIp,
  clientIpSubject,
  rateLimitedResponse,
} from './rateLimit.ts';
import { sha256Hex } from './crypto.ts';

const POLICY = { bucket: 'test_bucket', windowSeconds: 600, max: 10 };

const fakeClient = (data: unknown, error: { message: string } | null = null) => {
  const calls: Array<{ fn: string; args: Record<string, unknown> }> = [];
  return {
    calls,
    rpc(fn: string, args: Record<string, unknown>) {
      calls.push({ fn, args });
      return Promise.resolve({ data, error });
    },
  };
};

const req = (headers: Record<string, string>) => new Request('https://x/fn', { headers });

Deno.test('checkRateLimit: sends policy + subject to check_and_bump_rate_limit', async () => {
  const client = fakeClient([{ allowed: true, retry_after_seconds: 0 }]);
  const decision = await checkRateLimit(client, POLICY, 'user-1');
  assertEquals(decision, { allowed: true, retryAfterSeconds: 0 });
  assertEquals(client.calls, [{
    fn: 'check_and_bump_rate_limit',
    args: { p_bucket: 'test_bucket', p_subject: 'user-1', p_window_seconds: 600, p_max: 10 },
  }]);
});

Deno.test('checkRateLimit: blocked decision carries retry-after', async () => {
  const client = fakeClient([{ allowed: false, retry_after_seconds: 42 }]);
  assertEquals(await checkRateLimit(client, POLICY, 's'), { allowed: false, retryAfterSeconds: 42 });
});

Deno.test('checkRateLimit: RPC error or empty result throws (caller picks fail mode)', async () => {
  await assertRejects(() => checkRateLimit(fakeClient(null, { message: 'boom' }), POLICY, 's'));
  await assertRejects(() => checkRateLimit(fakeClient([]), POLICY, 's'));
  await assertRejects(() => checkRateLimit(fakeClient([{ nope: 1 }]), POLICY, 's'));
});

Deno.test('rateLimitedResponse: 429, Retry-After, JSON error + extra fields', async () => {
  const res = rateLimitedResponse(12.2, 'slow down', { valid: false });
  assertEquals(res.status, 429);
  assertEquals(res.headers.get('Retry-After'), '13');
  assertEquals(res.headers.get('Access-Control-Allow-Origin'), '*');
  assertEquals(await res.json(), {
    success: false, error: 'slow down', retryAfterSeconds: 13, valid: false,
  });
  assertEquals(rateLimitedResponse(0, 'x').headers.get('Retry-After'), '1');
});

Deno.test('clientIp: first x-forwarded-for entry, else cf-connecting-ip, else null', () => {
  assertEquals(clientIp(req({ 'x-forwarded-for': ' 1.2.3.4 , 10.0.0.1' })), '1.2.3.4');
  assertEquals(
    clientIp(req({ 'x-forwarded-for': '1.2.3.4', 'cf-connecting-ip': '9.9.9.9' })),
    '1.2.3.4',
  );
  assertEquals(clientIp(req({ 'cf-connecting-ip': '9.9.9.9' })), '9.9.9.9');
  assertEquals(clientIp(req({ 'x-forwarded-for': ' , ' , 'cf-connecting-ip': '9.9.9.9' })), '9.9.9.9');
  assertEquals(clientIp(req({})), null);
});

Deno.test('clientIpSubject: hashes the IP, never stores it raw', async () => {
  const subject = await clientIpSubject(req({ 'x-forwarded-for': '1.2.3.4' }));
  assertEquals(subject, `ip:${await sha256Hex('1.2.3.4')}`);
  assert(!subject.includes('1.2.3.4'));
  assertEquals(await clientIpSubject(req({})), 'ip:unknown');
});
