import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { hmacSha512Hex, verifyPaystackSignature } from './signature.ts';

Deno.test('verify accepts a correctly signed body', async () => {
  const secret = 'sk_test_dummy';
  const body = '{"event":"charge.success","data":{"reference":"r1"}}';
  const sig = await hmacSha512Hex(secret, body);
  assertEquals(await verifyPaystackSignature(body, sig, secret), true);
});

Deno.test('verify accepts uppercase-hex header', async () => {
  const secret = 'sk_test_dummy';
  const body = '{"a":1}';
  const sig = (await hmacSha512Hex(secret, body)).toUpperCase();
  assertEquals(await verifyPaystackSignature(body, sig, secret), true);
});

Deno.test('verify rejects a tampered body', async () => {
  const secret = 'sk_test_dummy';
  const sig = await hmacSha512Hex(secret, '{"a":1}');
  assertEquals(await verifyPaystackSignature('{"a":2}', sig, secret), false);
});

Deno.test('verify rejects a missing header', async () => {
  assertEquals(await verifyPaystackSignature('{"a":1}', null, 'sk'), false);
});
