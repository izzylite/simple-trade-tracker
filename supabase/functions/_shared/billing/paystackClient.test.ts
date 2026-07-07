import {
  assertEquals,
  assertRejects,
} from 'https://deno.land/std@0.224.0/assert/mod.ts';
import {
  chargeAuthorization,
  initializeTransaction,
} from './paystackClient.ts';

function fakeFetch(body: unknown, status = 200): typeof fetch {
  return (() =>
    Promise.resolve(
      new Response(JSON.stringify(body), { status }),
    )) as typeof fetch;
}

const META = {
  user_id: 'u1',
  tier: 'lite',
  cycle: 'monthly',
  kind: 'initial' as const,
};

Deno.test('initializeTransaction returns access code on success', async () => {
  Deno.env.set('PAYSTACK_SECRET_KEY', 'sk_test_dummy');
  const result = await initializeTransaction({
    email: 'a@b.c',
    amountCents: 1900,
    currency: 'USD',
    metadata: META,
    fetchFn: fakeFetch({
      status: true,
      message: 'Authorization URL created',
      data: {
        authorization_url: 'https://checkout.paystack.com/x',
        access_code: 'ac_1',
        reference: 'ref_1',
      },
    }),
  });
  assertEquals(result.access_code, 'ac_1');
  assertEquals(result.reference, 'ref_1');
});

Deno.test('initializeTransaction throws on gateway failure', async () => {
  Deno.env.set('PAYSTACK_SECRET_KEY', 'sk_test_dummy');
  await assertRejects(() =>
    initializeTransaction({
      email: 'a@b.c',
      amountCents: 1900,
      currency: 'USD',
      metadata: META,
      fetchFn: fakeFetch({ status: false, message: 'Invalid key' }, 401),
    })
  );
});

Deno.test('chargeAuthorization maps a declined charge to success=false', async () => {
  Deno.env.set('PAYSTACK_SECRET_KEY', 'sk_test_dummy');
  const result = await chargeAuthorization({
    authorizationCode: 'AUTH_x',
    email: 'a@b.c',
    amountCents: 1900,
    currency: 'USD',
    reference: 'rnw_u1_2026-08-07_a0',
    metadata: { ...META, kind: 'renewal' },
    fetchFn: fakeFetch({
      status: true,
      message: 'Charge attempted',
      data: {
        status: 'failed',
        reference: 'rnw_u1_2026-08-07_a0',
        gateway_response: 'Insufficient Funds',
        id: 42,
      },
    }),
  });
  assertEquals(result.success, false);
  assertEquals(result.gatewayResponse, 'Insufficient Funds');
  assertEquals(result.paystackId, 42);
});

Deno.test('chargeAuthorization maps a successful charge', async () => {
  Deno.env.set('PAYSTACK_SECRET_KEY', 'sk_test_dummy');
  const result = await chargeAuthorization({
    authorizationCode: 'AUTH_x',
    email: 'a@b.c',
    amountCents: 2900,
    currency: 'USD',
    reference: 'rnw_u1_2026-08-07_a0',
    metadata: { ...META, kind: 'renewal' },
    fetchFn: fakeFetch({
      status: true,
      message: 'Charge attempted',
      data: {
        status: 'success',
        reference: 'rnw_u1_2026-08-07_a0',
        gateway_response: 'Approved',
        id: 43,
        authorization: { authorization_code: 'AUTH_x', reusable: true },
      },
    }),
  });
  assertEquals(result.success, true);
  assertEquals(result.authorization?.reusable, true);
});
