// Run with: deno test --allow-env supabase/functions/_shared/dispatcherAuth.test.ts
import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { requireDispatcherSecret } from './dispatcherAuth.ts';

const req = (secret?: string) =>
  new Request('https://x/run-orion-task', {
    method: 'POST',
    headers: secret !== undefined ? { 'x-orion-dispatcher-secret': secret } : {},
    body: '{"taskId":"t1"}',
  });

function quiet<T>(fn: () => T): T {
  const warn = console.warn;
  const error = console.error;
  console.warn = console.error = () => {};
  try {
    return fn();
  } finally {
    console.warn = warn;
    console.error = error;
  }
}

Deno.test('matching dispatcher secret → allowed (null)', () => {
  Deno.env.set('ORION_DISPATCHER_SECRET', 'dispatch-secret');
  assertEquals(requireDispatcherSecret(req('dispatch-secret')), null);
});

Deno.test('missing or wrong dispatcher secret → 401', () => {
  Deno.env.set('ORION_DISPATCHER_SECRET', 'dispatch-secret');
  quiet(() => {
    assertEquals(requireDispatcherSecret(req())?.status, 401);
    assertEquals(requireDispatcherSecret(req('nope'))?.status, 401);
    assertEquals(requireDispatcherSecret(req('dispatch-secreT'))?.status, 401);
    assertEquals(requireDispatcherSecret(req(''))?.status, 401);
  });
});

Deno.test('secret not configured → 500 (fail closed), even with a header', () => {
  Deno.env.delete('ORION_DISPATCHER_SECRET');
  quiet(() => {
    assertEquals(requireDispatcherSecret(req('anything'))?.status, 500);
    assertEquals(requireDispatcherSecret(req(''))?.status, 500);
  });
});

Deno.test('auth check does not consume the request body', async () => {
  Deno.env.set('ORION_DISPATCHER_SECRET', 'dispatch-secret');
  const r = req('nope');
  quiet(() => requireDispatcherSecret(r));
  assertEquals(r.bodyUsed, false);
});
