import {
  assertEquals,
  assertRejects,
} from 'https://deno.land/std@0.224.0/assert/mod.ts';
import {
  chargeToken,
  initializePayment,
  verifyByReference,
} from './flutterwaveClient.ts';

Deno.env.set('FLUTTERWAVE_SECRET_KEY', 'FLWSECK_TEST-fake');

interface Captured {
  url: string;
  method: string;
  body: Record<string, unknown> | null;
  authorization: string | null;
}

/** Fake fetch that records the request and replays a canned response. */
function stubFetch(response: unknown, captured: Captured[] = []): typeof fetch {
  return ((url: string, init?: RequestInit) => {
    captured.push({
      url: String(url),
      method: init?.method ?? 'GET',
      body: init?.body ? JSON.parse(String(init.body)) : null,
      authorization: new Headers(init?.headers).get('Authorization'),
    });
    return Promise.resolve(
      new Response(JSON.stringify(response), { status: 200 }),
    );
  }) as unknown as typeof fetch;
}

const META = {
  user_id: 'u-1',
  tier: 'pro',
  cycle: 'monthly',
  kind: 'initial' as const,
};

Deno.test('initializePayment sends major units, not cents', async () => {
  const captured: Captured[] = [];
  const result = await initializePayment({
    email: 'a@b.com',
    amountCents: 2900,
    currency: 'USD',
    reference: 'ini-u-1-123',
    redirectUrl: 'https://app.test/account/billing',
    meta: META,
    fetchFn: stubFetch(
      { status: 'success', message: 'ok', data: { link: 'https://pay.test/x' } },
      captured,
    ),
  });

  assertEquals(result.paymentLink, 'https://pay.test/x');
  assertEquals(result.reference, 'ini-u-1-123');
  // The whole point: 2900 cents must go out as 29, never 2900.
  assertEquals(captured[0].body?.amount, 29);
  assertEquals(captured[0].body?.tx_ref, 'ini-u-1-123');
  assertEquals(captured[0].body?.currency, 'USD');
  assertEquals(captured[0].body?.payment_options, 'card');
  assertEquals(captured[0].authorization, 'Bearer FLWSECK_TEST-fake');
});

Deno.test('initializePayment throws on a non-success envelope', async () => {
  await assertRejects(
    () =>
      initializePayment({
        email: 'a@b.com',
        amountCents: 1900,
        currency: 'USD',
        reference: 'r1',
        redirectUrl: 'https://app.test/x',
        meta: META,
        fetchFn: stubFetch({ status: 'error', message: 'Invalid currency' }),
      }),
    Error,
    'Invalid currency',
  );
});

Deno.test('chargeToken maps a successful charge and normalises to cents', async () => {
  const captured: Captured[] = [];
  const result = await chargeToken({
    token: 'flw-t1nf-abc',
    email: 'a@b.com',
    amountCents: 1900,
    currency: 'USD',
    reference: 'rnw-u-1-2026-09-01-a0',
    fetchFn: stubFetch({
      status: 'success',
      message: 'Charge successful',
      data: {
        id: 771,
        tx_ref: 'rnw-u-1-2026-09-01-a0',
        status: 'successful',
        amount: 19,
        currency: 'USD',
        processor_response: 'Approved',
        card: { token: 'flw-t1nf-abc', last_4digits: '4081', type: 'VISA' },
        customer: { email: 'a@b.com' },
      },
    }, captured),
  });

  assertEquals(result.success, true);
  assertEquals(result.authRequired, false);
  assertEquals(result.transactionId, 771);
  assertEquals(result.cardToken, 'flw-t1nf-abc');
  assertEquals(result.customerEmail, 'a@b.com');
  // Gateway reported 19; callers compare against cents.
  assertEquals(result.amountCents, 1900);
  assertEquals(captured[0].body?.amount, 19);
  assertEquals(captured[0].url.endsWith('/tokenized-charges'), true);
});

Deno.test('chargeToken sends every documented required field', async () => {
  // Required per the v3 tokenized-charge spec: token, currency, country, amount,
  // email, ip, narration, tx_ref. `ip` is absent from the prose docs and was
  // missed on the first pass — omitting it risks a rejected charge.
  const captured: Captured[] = [];
  await chargeToken({
    token: 'tok',
    email: 'a@b.com',
    amountCents: 1900,
    currency: 'USD',
    reference: 'r1',
    fetchFn: stubFetch({ status: 'success', message: 'ok', data: { status: 'successful', amount: 19 } }, captured),
  });
  // redirect_url: E2E-verified required (gateway rejects its absence) and must
  // be a public https URL — localhost is refused with "valid redirect url".
  for (const field of ['token', 'currency', 'country', 'amount', 'email', 'ip', 'narration', 'tx_ref', 'redirect_url']) {
    assertEquals(
      captured[0].body?.[field] !== undefined,
      true,
      `missing required field: ${field}`,
    );
  }
});

Deno.test('tokenized redirect_url falls back to production when APP_BASE_URL is not public https', async () => {
  const captured: Captured[] = [];
  Deno.env.set('APP_BASE_URL', 'http://localhost:3000');
  try {
    await chargeToken({
      token: 'tok', email: 'a@b.com', amountCents: 1900, currency: 'USD',
      reference: 'r1',
      fetchFn: stubFetch({ status: 'success', message: 'ok', data: { status: 'successful', amount: 19 } }, captured),
    });
  } finally {
    Deno.env.delete('APP_BASE_URL');
  }
  assertEquals(captured[0].body?.redirect_url, 'https://journotrades.com/account/billing');
});

Deno.test('chargeToken prefers a supplied cardholder IP over the MIT placeholder', async () => {
  const captured: Captured[] = [];
  await chargeToken({
    token: 'tok',
    email: 'a@b.com',
    amountCents: 1900,
    currency: 'USD',
    reference: 'r1',
    ip: '203.0.113.7',
    fetchFn: stubFetch({ status: 'success', message: 'ok', data: { status: 'successful', amount: 19 } }, captured),
  });
  assertEquals(captured[0].body?.ip, '203.0.113.7');
});

Deno.test('chargeToken never leaks the card token into cardDetails', async () => {
  // cardDetails lands in a column the user can SELECT via RLS.
  const result = await chargeToken({
    token: 'flw-t1nf-abc',
    email: 'a@b.com',
    amountCents: 1900,
    currency: 'USD',
    reference: 'r1',
    fetchFn: stubFetch({
      status: 'success',
      message: 'ok',
      data: {
        status: 'successful',
        amount: 19,
        card: {
          token: 'flw-t1nf-SECRET',
          last_4digits: '4081',
          expiry: '09/32',
        },
      },
    }),
  });

  assertEquals(result.cardDetails?.last_4digits, '4081');
  assertEquals(result.cardDetails?.expiry, '09/32');
  assertEquals('token' in (result.cardDetails ?? {}), false);
  assertEquals(
    JSON.stringify(result.cardDetails).includes('SECRET'),
    false,
  );
});

Deno.test('chargeToken flags a 3DS demand as authRequired, not a decline', async () => {
  const result = await chargeToken({
    token: 't',
    email: 'a@b.com',
    amountCents: 1900,
    currency: 'USD',
    reference: 'r1',
    fetchFn: stubFetch({
      status: 'success',
      message: 'Charge authorization required',
      data: {
        status: 'pending',
        auth_model: 'VBVSECURECODE',
        amount: 19,
        meta: { authorization: { redirect: 'https://3ds.test/challenge' } },
      },
    }),
  });

  assertEquals(result.success, false);
  assertEquals(result.authRequired, true);
});

Deno.test('a successful charge is never flagged authRequired despite auth_model', async () => {
  // v3 returns auth_model:"noauth" on ordinary successes.
  const result = await chargeToken({
    token: 't',
    email: 'a@b.com',
    amountCents: 1900,
    currency: 'USD',
    reference: 'r1',
    fetchFn: stubFetch({
      status: 'success',
      message: 'Charge successful',
      data: {
        status: 'successful',
        amount: 19,
        auth_model: 'noauth',
        processor_response: 'APPROVED',
      },
    }),
  });
  assertEquals(result.success, true);
  assertEquals(result.authRequired, false);
});

Deno.test('a failed charge carrying auth_model:noauth is a decline, not a 3DS demand', async () => {
  // Regression guard: keying off the mere PRESENCE of auth_model mislabels an
  // ordinary decline as "card needs re-authorising", which tells the user to
  // replace a perfectly good card and hides the real reason.
  const result = await chargeToken({
    token: 't',
    email: 'a@b.com',
    amountCents: 1900,
    currency: 'USD',
    reference: 'r1',
    fetchFn: stubFetch({
      status: 'success',
      message: 'Charge attempted',
      data: {
        status: 'failed',
        amount: 19,
        auth_model: 'NOAUTH',
        processor_response: 'Insufficient funds',
      },
    }),
  });
  assertEquals(result.success, false);
  assertEquals(result.authRequired, false);
  assertEquals(result.gatewayResponse, 'Insufficient funds');
});

Deno.test('a real auth model IS flagged authRequired', async () => {
  for (const model of ['PIN', 'OTP', 'VBVSECURECODE', 'AVS_VBVSECURECODE', 'REDIRECT']) {
    const result = await chargeToken({
      token: 't',
      email: 'a@b.com',
      amountCents: 1900,
      currency: 'USD',
      reference: 'r1',
      fetchFn: stubFetch({
        status: 'success',
        message: 'Authorization required',
        data: { status: 'failed', amount: 19, auth_model: model },
      }),
    });
    assertEquals(result.authRequired, true, `${model} should require auth`);
  }
});

Deno.test('chargeToken treats a real decline as a decline', async () => {
  const result = await chargeToken({
    token: 't',
    email: 'a@b.com',
    amountCents: 1900,
    currency: 'USD',
    reference: 'r1',
    fetchFn: stubFetch({
      status: 'error',
      message: 'Insufficient funds',
      data: { status: 'failed', processor_response: 'Insufficient funds' },
    }),
  });

  assertEquals(result.success, false);
  assertEquals(result.authRequired, false);
  assertEquals(result.gatewayResponse, 'Insufficient funds');
});

Deno.test('verifyByReference queries by tx_ref and url-encodes it', async () => {
  const captured: Captured[] = [];
  const result = await verifyByReference(
    'rnw-u/1-a0',
    stubFetch({
      status: 'success',
      message: 'ok',
      data: {
        id: 42,
        tx_ref: 'rnw-u/1-a0',
        status: 'successful',
        amount: 276,
        currency: 'USD',
      },
    }, captured),
  );

  assertEquals(result?.success, true);
  assertEquals(result?.amountCents, 27600);
  assertEquals(captured[0].method, 'GET');
  assertEquals(captured[0].url.includes('verify_by_reference'), true);
  assertEquals(captured[0].url.includes('rnw-u%2F1-a0'), true);
});

Deno.test('verifyByReference surfaces the transaction meta (webhook body has none)', async () => {
  // E2E finding 2026-08-03: charge.completed webhook deliveries carry NO meta;
  // the only way to map a charge to a user/tier is the verified transaction.
  // If this mapping breaks, every activation silently no-ops with
  // "No metadata" — exactly the bug this test pins.
  const result = await verifyByReference(
    'r1',
    stubFetch({
      status: 'success',
      message: 'ok',
      data: {
        id: 7,
        tx_ref: 'r1',
        status: 'successful',
        amount: 19,
        currency: 'USD',
        meta: { user_id: 'u-1', tier: 'lite', cycle: 'monthly', kind: 'initial' },
      },
    }),
  );
  assertEquals(result?.meta?.user_id, 'u-1');
  assertEquals(result?.meta?.kind, 'initial');
});

Deno.test('verifyByReference returns null for an unknown reference', async () => {
  // Distinguishes "never charged" from "charged and failed" — crash recovery
  // must not treat an unknown reference as a failed charge.
  const result = await verifyByReference(
    'nope',
    stubFetch({ status: 'error', message: 'No transaction found' }),
  );
  assertEquals(result, null);
});

Deno.test('verifyByReference reports a failed-but-known charge', async () => {
  const result = await verifyByReference(
    'r1',
    stubFetch({
      status: 'success',
      message: 'ok',
      data: { id: 9, tx_ref: 'r1', status: 'failed', amount: 19 },
    }),
  );
  assertEquals(result?.success, false);
  assertEquals(result?.transactionId, 9);
});

Deno.test('non-JSON gateway responses throw rather than silently fail', async () => {
  const badFetch = (() =>
    Promise.resolve(new Response('<html>502</html>', { status: 502 }))
  ) as unknown as typeof fetch;

  await assertRejects(
    () => verifyByReference('r1', badFetch),
    Error,
    'non-JSON',
  );
});
