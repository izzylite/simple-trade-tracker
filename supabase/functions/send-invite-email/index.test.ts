// Run from supabase/functions:
//   DENO_NO_PACKAGE_JSON=1 deno test --no-check --no-lock --allow-env --allow-read \
//     send-invite-email/index.test.ts
import { assert, assertEquals, assertFalse } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import {
  json,
  loadServeHandler,
  quietly,
  type RecordedCall,
  withFetchStub,
} from '../_shared/__tests__/serveHarness.ts';
import {
  buildExpiryText,
  buildInviteEmailHtml,
  escapeHtml,
  inviteUnusableReason,
  isServiceRoleCaller,
  isValidEmail,
  isValidInviteCode,
} from './inviteEmail.ts';

const SERVICE_KEY = 'sb_secret_service_role_key';
Deno.env.set('SUPABASE_URL', 'https://example.supabase.co');
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', SERVICE_KEY);
Deno.env.set('RESEND_API_KEY', 're_test');
Deno.env.set('APP_URL', 'https://journotrades.com/');

const handler = await loadServeHandler(() => import('./index.ts'));

const FUTURE = '2099-01-01T00:00:00Z';
const activeInvite = {
  code: 'ABC123', is_active: true, expires_at: FUTURE, uses_remaining: 1, max_uses: 1,
};

const post = (body: unknown, auth?: string) =>
  new Request('https://x/send-invite-email', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: auth } : {}) },
    body: JSON.stringify(body),
  });

const isResend = (c: RecordedCall) => c.url.startsWith('https://api.resend.com');
const route = (inviteRows: unknown[]) => (c: RecordedCall) => {
  if (c.url.includes('/rest/v1/invite_links')) return json(inviteRows);
  if (isResend(c)) return json({ id: 'email-1' });
  return json({}, 599);
};

// ---------------------------------------------------------------- auth gate

Deno.test('rejects missing / non-service-role Authorization before any work', async () => {
  const body = { email: 'user@example.com', inviteCode: 'ABC123' };
  for (const auth of [undefined, 'Bearer some-user-jwt', `Basic ${SERVICE_KEY}`, 'Bearer ']) {
    const { result, calls } = await withFetchStub(
      route([activeInvite]),
      () => quietly(() => handler(post(body, auth))),
    );
    assertEquals(result.status, 401, String(auth));
    assertEquals(calls.length, 0, String(auth));
  }
});

Deno.test('isServiceRoleCaller: no configured key → always false', () => {
  const req = new Request('https://x', { headers: { Authorization: 'Bearer ' } });
  assertFalse(isServiceRoleCaller(req, ''));
  assertFalse(isServiceRoleCaller(req, undefined));
});

// --------------------------------------------------------------- validation

Deno.test('invalid email or invite code → 400, no DB lookup, no mail', async () => {
  const bad = [
    { email: 'not-an-email', inviteCode: 'ABC123' },
    { email: 'a@b', inviteCode: 'ABC123' },
    { email: 'x@evil.com>, y@z.com', inviteCode: 'ABC123' },
    { email: 'user@example.com', inviteCode: '<script>alert(1)</script>' },
    { email: 'user@example.com', inviteCode: 'a"><img src=x>' },
    { email: 'user@example.com' },
  ];
  for (const body of bad) {
    const { result, calls } = await withFetchStub(
      route([activeInvite]),
      () => quietly(() => handler(post(body, `Bearer ${SERVICE_KEY}`))),
    );
    assertEquals(result.status, 400, JSON.stringify(body));
    assertEquals(calls.length, 0, JSON.stringify(body));
  }
});

Deno.test('unknown / expired / exhausted / inactive invite → 400, no mail', async () => {
  const rows = [
    [],
    [{ ...activeInvite, expires_at: '2000-01-01T00:00:00Z' }],
    [{ ...activeInvite, uses_remaining: 0 }],
    [{ ...activeInvite, is_active: false }],
  ];
  for (const r of rows) {
    const { result, calls } = await withFetchStub(
      route(r),
      () => quietly(() => handler(post(
        { email: 'user@example.com', inviteCode: 'ABC123' },
        `Bearer ${SERVICE_KEY}`,
      ))),
    );
    assertEquals(result.status, 400, JSON.stringify(r));
    assertFalse(calls.some(isResend), JSON.stringify(r));
  }
});

Deno.test('valid service-role request for an active invite → sends one email', async () => {
  const { result, calls } = await withFetchStub(
    route([activeInvite]),
    () => quietly(() => handler(post(
      { email: 'user@example.com', inviteCode: 'ABC123' },
      `Bearer ${SERVICE_KEY}`,
    ))),
  );
  assertEquals(result.status, 200);
  const sent = calls.filter(isResend);
  assertEquals(sent.length, 1);
  const payload = JSON.parse(sent[0].body!);
  assertEquals(payload.to, ['user@example.com']);
  assert(payload.html.includes('href="https://journotrades.com/?invite=ABC123"'));
  assert(payload.html.includes('can be used once'));
});

// ---------------------------------------------------------------- escaping

Deno.test('escapeHtml escapes all HTML metacharacters', () => {
  assertEquals(escapeHtml(`<a href="x">'&'</a>`), '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
});

Deno.test('buildInviteEmailHtml escapes + URL-encodes every interpolated value', () => {
  const html = buildInviteEmailHtml({
    inviteCode: '"><script>alert(1)</script>&x=1',
    appUrl: 'https://app.example/"><img src=x onerror=alert(1)>',
    expiryText: '<b>never</b>',
  });
  assertFalse(html.includes('<script>'));
  assertFalse(html.includes('<img src=x'));
  assertFalse(html.includes('<b>never'));
  assert(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  // Link: code is URL-encoded, then the whole href attribute-escaped.
  assert(html.includes('?invite=%22%3E%3Cscript%3Ealert(1)%3C%2Fscript%3E%26x%3D1'));
});

Deno.test('isValidEmail / isValidInviteCode', () => {
  assert(isValidEmail('first.last+tag@sub.example.co'));
  for (const bad of ['', 'a@b', 'a b@c.com', 'a@b.c', 'a@b.com\r\nBcc: x@y.com', 42, null]) {
    assertFalse(isValidEmail(bad), String(bad));
  }
  assertFalse(isValidEmail(`${'a'.repeat(250)}@b.com`));
  assert(isValidInviteCode('Ab_1-2'));
  for (const bad of ['', 'a b', 'a<b', 'x'.repeat(65), 7]) {
    assertFalse(isValidInviteCode(bad), String(bad));
  }
});

Deno.test('inviteUnusableReason + buildExpiryText come from the DB row', () => {
  const now = new Date('2026-11-30T00:00:00Z');
  assertEquals(inviteUnusableReason(null, now), 'not_found');
  assertEquals(inviteUnusableReason({ ...activeInvite, is_active: null }, now), 'inactive');
  assertEquals(inviteUnusableReason({ ...activeInvite, expires_at: '2026-11-29T00:00:00Z' }, now), 'expired');
  assertEquals(inviteUnusableReason({ ...activeInvite, uses_remaining: 0 }, now), 'exhausted');
  assertEquals(inviteUnusableReason({ ...activeInvite, uses_remaining: null }, now), null);
  assertEquals(buildExpiryText({ max_uses: null, expires_at: null }), 'can be used unlimited times and never expires.');
  assertEquals(
    buildExpiryText({ max_uses: 5, expires_at: '2026-12-31T12:00:00Z' }),
    'can be used up to 5 times and expires on December 31, 2026.',
  );
});
