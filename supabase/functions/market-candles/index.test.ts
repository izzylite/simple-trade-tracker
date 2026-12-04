// Run from supabase/functions:
//   DENO_NO_PACKAGE_JSON=1 deno test --no-check --no-lock --allow-env --allow-read \
//     --allow-net=registry.npmjs.org market-candles/index.test.ts
import { assert, assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import {
  json,
  loadServeHandler,
  quietly,
  type RecordedCall,
  withFetchStub,
} from '../_shared/__tests__/serveHarness.ts';

Deno.env.set('SUPABASE_URL', 'https://example.supabase.co');
Deno.env.set('SUPABASE_ANON_KEY', 'sb_publishable_anon_key');
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'sb_secret_service_role_key');
Deno.env.set('TWELVE_DATA_API_KEY', 'test-twelve-key');

const handler = await loadServeHandler(() => import('./index.ts'));
const { USER_RATE_LIMIT, GLOBAL_RATE_LIMIT } = await import('./index.ts');

const FROM = Date.UTC(2026, 10, 18, 8, 0, 0); // a past day: never "today"
const HOUR = 3_600_000;

const post = (body: unknown, headers: Record<string, string> = { Authorization: 'Bearer t' }) =>
  new Request('https://x/market-candles', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

const valid = (over: Record<string, unknown> = {}) => ({
  symbol: 'XAUUSD',
  interval: '5min',
  from: new Date(FROM).toISOString(),
  to: new Date(FROM + 4 * HOUR).toISOString(),
  ...over,
});

const isAuth = (c: RecordedCall) => c.url.includes('/auth/v1/user');
const isRateRpc = (c: RecordedCall) => c.url.includes('/rpc/check_and_bump_rate_limit');
const isCache = (c: RecordedCall) => c.url.includes('/rest/v1/candle_cache');
const isTwelve = (c: RecordedCall) => c.url.startsWith('https://api.twelvedata.com/');
const isYahoo = (c: RecordedCall) => c.url.includes('finance.yahoo.com');
const bucketOf = (c: RecordedCall) => JSON.parse(c.body!).p_bucket as string;
const twelveInterval = (c: RecordedCall) => new URL(c.url).searchParams.get('interval');

const USER = { id: 'user-1', aud: 'authenticated', role: 'authenticated', email: 'a@b.co' };
const TWELVE_ROWS = [ // Twelve returns newest first
  { datetime: '2026-11-18 08:10:00', open: '2301.5', high: '2302', low: '2301', close: '2301.8' },
  { datetime: '2026-11-18 08:05:00', open: '2300.5', high: '2301.6', low: '2300', close: '2301.5' },
  { datetime: '2026-11-18 08:00:00', open: '2300', high: '2300.9', low: '2299.5', close: '2300.5' },
];
const TWELVE_NO_DATA = { code: 400, status: 'error', message: 'No data is available' };
const TWELVE_FAIL = { code: 429, status: 'error', message: 'secret-provider-detail' };

interface Routes {
  user?: unknown; // undefined → valid user; null → auth rejects the token
  rate?: (c: RecordedCall) => Response;
  twelve?: (c: RecordedCall) => Response;
  yahoo?: (c: RecordedCall) => Response;
}

function route(r: Routes) {
  return (c: RecordedCall): Response => {
    if (isAuth(c)) {
      return r.user === null ? json({ message: 'invalid JWT' }, 401) : json(r.user ?? USER);
    }
    if (isRateRpc(c)) {
      return r.rate ? r.rate(c) : json([{ allowed: true, retry_after_seconds: 0 }]);
    }
    if (isCache(c)) {
      return c.body === null ? json([]) : new Response(null, { status: 201 });
    }
    if (isTwelve(c)) return r.twelve ? r.twelve(c) : json({ values: TWELVE_ROWS, status: 'ok' });
    if (isYahoo(c)) return r.yahoo ? r.yahoo(c) : json({ chart: { error: { code: 'x' } } }, 404);
    return json({}, 599);
  };
}

const run = (req: Request, r: Routes = {}) =>
  withFetchStub(route(r), () => quietly(() => handler(req)));

// ------------------------------------------------------------ happy path

Deno.test('200: returns candles in unix seconds, requested interval, source', async () => {
  const { result, calls } = await run(post(valid()));
  assertEquals(result.status, 200);
  assertEquals(await result.json(), {
    candles: [
      { time: 1794988800, open: 2300, high: 2300.9, low: 2299.5, close: 2300.5 },
      { time: 1794989100, open: 2300.5, high: 2301.6, low: 2300, close: 2301.5 },
      { time: 1794989400, open: 2301.5, high: 2302, low: 2301, close: 2301.8 },
    ],
    interval: '5min',
    source: 'twelvedata',
  });
  const td = calls.filter(isTwelve);
  assertEquals(td.length, 1);
  const q = new URL(td[0].url).searchParams;
  assertEquals(q.get('symbol'), 'XAU/USD'); // spot gold, not GC=F futures
  assertEquals(q.get('timezone'), 'UTC');
  assertEquals(q.get('interval'), '5min');
});

Deno.test('index symbols resolve through Yahoo (^NDX, not ^IXIC)', async () => {
  const { result, calls } = await run(post(valid({ symbol: 'NAS100' })), {
    yahoo: () => json({
      chart: {
        result: [{
          timestamp: [FROM / 1000],
          indicators: { quote: [{ open: [1], high: [2], low: [0.5], close: [1.5] }] },
        }],
      },
    }),
  });
  assertEquals(result.status, 200);
  const body = await result.json();
  assertEquals(body.source, 'yahoo');
  assertEquals(body.candles, [{ time: FROM / 1000, open: 1, high: 2, low: 0.5, close: 1.5 }]);
  assert(calls.filter(isYahoo)[0].url.includes(encodeURIComponent('^NDX')));
});

Deno.test('opts into the 60s shared cache for today (read + partial write)', async () => {
  const now = Date.now();
  const iso = (ms: number) => new Date(ms).toISOString();
  const { result, calls } = await run(post(valid({ from: iso(now - 2 * HOUR), to: iso(now) })));
  assertEquals(result.status, 200);
  const today = iso(now).slice(0, 10);
  const readsToday = (c: RecordedCall) =>
    isCache(c) && c.body === null && c.url.includes(`cache_date=eq.${today}`);
  assert(calls.some(readsToday));
  const write = calls.find((c) => isCache(c) && c.body !== null)!;
  const rows = JSON.parse(write.body!);
  assertEquals(rows.filter((r: { is_partial: boolean }) => r.is_partial).length, 1);
});

// ------------------------------------------------------------ market closed

Deno.test('market closed: [] is a 200 with empty candles and NO interval fallback', async () => {
  const { result, calls } = await run(post(valid()), { twelve: () => json(TWELVE_NO_DATA) });
  assertEquals(result.status, 200);
  assertEquals(await result.json(), { candles: [], interval: '5min', source: 'twelvedata' });
  assertEquals(calls.filter(isTwelve).map(twelveInterval), ['5min']);
  assertEquals(calls.filter(isYahoo).length, 0);
});

// ------------------------------------------------------------ interval fallback

Deno.test('provider null on 5min retries once at 1h and reports the interval used', async () => {
  const { result, calls } = await run(post(valid()), {
    twelve: (c) => twelveInterval(c) === '1h'
      ? json({ values: TWELVE_ROWS, status: 'ok' })
      : json(TWELVE_FAIL),
  });
  assertEquals(result.status, 200);
  const body = await result.json();
  assertEquals(body.interval, '1h');
  assertEquals(body.candles.length, 3);
  // 5min: Twelve (fail) then Yahoo (fail); then 1h: Twelve (ok). Exactly one retry.
  assertEquals(calls.filter(isTwelve).map(twelveInterval), ['5min', '1h']);
  assertEquals(calls.filter(isYahoo).length, 1);
});

Deno.test('provider null at every interval → 502 with only the generic body', async () => {
  const { result, calls } = await run(post(valid()), { twelve: () => json(TWELVE_FAIL) });
  assertEquals(result.status, 502);
  assertEquals(await result.json(), { error: 'Price data unavailable' });
  assertEquals(calls.filter(isTwelve).map(twelveInterval), ['5min', '1h']);
});

Deno.test('1h and 1day have no fallback: one attempt, then 502', async () => {
  for (const interval of ['1h', '1day']) {
    const { result, calls } = await run(post(valid({ interval })), {
      twelve: () => json(TWELVE_FAIL),
    });
    assertEquals(result.status, 502, interval);
    assertEquals(calls.filter(isTwelve).length, 1, interval);
  }
});

Deno.test('502 never leaks raw provider detail', async () => {
  const { result } = await run(post(valid()), { twelve: () => json(TWELVE_FAIL) });
  assert(!(await result.text()).includes('secret-provider-detail'));
});

// ------------------------------------------------------------ auth + validation

Deno.test('401 without an Authorization header, and no outbound calls', async () => {
  const { result, calls } = await run(post(valid(), {}));
  assertEquals(result.status, 401);
  assertEquals(calls.length, 0);
});

Deno.test('401 when the token does not resolve to a user', async () => {
  const { result, calls } = await run(post(valid()), { user: null });
  assertEquals(result.status, 401);
  assertEquals(calls.filter(isRateRpc).length, 0);
  assertEquals(calls.filter(isTwelve).length, 0);
});

Deno.test('400 on invalid bodies, before any rate-limit count or provider call', async () => {
  const iso = (ms: number) => new Date(ms).toISOString();
  const bad = [
    '{not json',
    valid({ symbol: 'FOO' }),
    valid({ interval: '4h' }),
    valid({ to: iso(FROM) }),
    valid({ to: iso(FROM + 8 * 24 * HOUR) }), // 5-min over 8 days: > 2000 bars
  ];
  for (const b of bad) {
    const { result, calls } = await run(post(b));
    assertEquals(result.status, 400, JSON.stringify(b));
    assertEquals(calls.filter(isRateRpc).length, 0);
    assertEquals(calls.filter(isTwelve).length, 0);
  }
});

Deno.test('405 on non-POST and CORS preflight is answered without auth', async () => {
  const get = await run(new Request('https://x/market-candles', { method: 'GET' }));
  assertEquals(get.result.status, 405);
  const opt = await run(new Request('https://x/market-candles', { method: 'OPTIONS' }));
  assertEquals(opt.result.status, 200);
  assertEquals(opt.calls.length, 0);
});

// ------------------------------------------------------------ rate limiting

Deno.test('rate limits: per-user (60/60s) then global (1200/60s, subject all)', async () => {
  const { calls } = await run(post(valid()));
  const rpc = calls.filter(isRateRpc).map((c) => JSON.parse(c.body!));
  assertEquals(rpc, [
    { p_bucket: USER_RATE_LIMIT.bucket, p_subject: 'user-1', p_window_seconds: 60, p_max: 60 },
    { p_bucket: GLOBAL_RATE_LIMIT.bucket, p_subject: 'all', p_window_seconds: 60, p_max: 1200 },
  ]);
  assertEquals(USER_RATE_LIMIT.bucket, 'market-candles:user');
  assertEquals(GLOBAL_RATE_LIMIT.bucket, 'market-candles:all');
});

Deno.test('over the user limit → 429 + Retry-After; no global count or provider call', async () => {
  const { result, calls } = await run(post(valid()), {
    rate: () => json([{ allowed: false, retry_after_seconds: 17 }]),
  });
  assertEquals(result.status, 429);
  assertEquals(result.headers.get('Retry-After'), '17');
  assertEquals(calls.filter(isRateRpc).length, 1);
  assertEquals(calls.filter(isTwelve).length, 0);
});

Deno.test('global backstop blocks even when the per-user bucket allows', async () => {
  const { result, calls } = await run(post(valid()), {
    rate: (c) => json([{
      allowed: bucketOf(c) !== GLOBAL_RATE_LIMIT.bucket,
      retry_after_seconds: 9,
    }]),
  });
  assertEquals(result.status, 429);
  assertEquals(calls.filter(isRateRpc).map(bucketOf), [
    USER_RATE_LIMIT.bucket,
    GLOBAL_RATE_LIMIT.bucket,
  ]);
  assertEquals(calls.filter(isTwelve).length, 0);
});

Deno.test('limiter RPC failure fails OPEN: the request is still served', async () => {
  const { result } = await run(post(valid()), {
    rate: () => json({ message: 'db down' }, 500),
  });
  assertEquals(result.status, 200);
});
