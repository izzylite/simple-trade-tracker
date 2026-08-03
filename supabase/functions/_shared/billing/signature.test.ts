import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { hmacSha256Hex, verifyFlutterwaveWebhook } from './signature.ts';

const SECRET = 'test-secret-hash';

function headers(init: Record<string, string>): Headers {
  return new Headers(init);
}

Deno.test('accepts a valid flutterwave-signature HMAC', async () => {
  const body = '{"event":"charge.completed"}';
  const sig = await hmacSha256Hex(SECRET, body);
  const result = await verifyFlutterwaveWebhook(
    body,
    headers({ 'flutterwave-signature': sig }),
    SECRET,
  );
  assertEquals(result, { valid: true, method: 'hmac' });
});

Deno.test('accepts an uppercase HMAC digest', async () => {
  const body = '{"event":"charge.completed"}';
  const sig = (await hmacSha256Hex(SECRET, body)).toUpperCase();
  const result = await verifyFlutterwaveWebhook(
    body,
    headers({ 'flutterwave-signature': sig }),
    SECRET,
  );
  assertEquals(result.valid, true);
});

Deno.test('rejects an HMAC computed over a different body', async () => {
  const sig = await hmacSha256Hex(SECRET, '{"amount":1}');
  const result = await verifyFlutterwaveWebhook(
    '{"amount":9999}',
    headers({ 'flutterwave-signature': sig }),
    SECRET,
  );
  assertEquals(result, { valid: false, method: 'hmac' });
});

Deno.test('rejects an HMAC keyed with the wrong secret', async () => {
  const body = '{"event":"charge.completed"}';
  const sig = await hmacSha256Hex('other-secret', body);
  const result = await verifyFlutterwaveWebhook(
    body,
    headers({ 'flutterwave-signature': sig }),
    SECRET,
  );
  assertEquals(result.valid, false);
});

Deno.test('falls back to verif-hash when no HMAC header is present', async () => {
  const result = await verifyFlutterwaveWebhook(
    '{"event":"charge.completed"}',
    headers({ 'verif-hash': SECRET }),
    SECRET,
  );
  assertEquals(result, { valid: true, method: 'hash' });
});

Deno.test('rejects a wrong verif-hash', async () => {
  const result = await verifyFlutterwaveWebhook(
    '{"event":"charge.completed"}',
    headers({ 'verif-hash': 'not-the-secret' }),
    SECRET,
  );
  assertEquals(result, { valid: false, method: 'hash' });
});

Deno.test('prefers HMAC over verif-hash when both arrive', async () => {
  // Without this preference, a caller who knew the secret hash could downgrade
  // the check to the weaker scheme just by sending both headers.
  const body = '{"amount":9999}';
  const result = await verifyFlutterwaveWebhook(
    body,
    headers({
      'verif-hash': SECRET,
      'flutterwave-signature': await hmacSha256Hex(SECRET, '{"amount":1}'),
    }),
    SECRET,
  );
  assertEquals(result, { valid: false, method: 'hmac' });
});

Deno.test('rejects a request carrying neither header', async () => {
  const result = await verifyFlutterwaveWebhook('{}', headers({}), SECRET);
  assertEquals(result, { valid: false, method: null });
});
