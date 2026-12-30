// Run from supabase/functions:
//   DENO_NO_PACKAGE_JSON=1 deno test --no-check --no-lock --allow-env --allow-read \
//     --allow-net=registry.npmjs.org market-candles/index.test.ts
import { assert, assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { encodeFrame } from '../_shared/tradingview.ts';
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
const { USER_RATE_LIMIT, tradingViewDeps, oandaDeps } = await import('./index.ts');
// TradingView is off unless a test turns it on (withTradingView): the tests
// below this line pin the Twelve → Yahoo fallback chain.
const TV_OFF = () => Promise.reject(new Error('tradingview disabled in tests'));
tradingViewDeps.connect = TV_OFF;
const {
  GLOBAL_RATE_LIMIT,
  OANDA_GLOBAL_RATE_LIMIT,
  OANDA_USER_FETCH_RATE_LIMIT,
  TV_GLOBAL_RATE_LIMIT,
  TV_USER_FETCH_RATE_LIMIT,
  USER_FETCH_RATE_LIMIT,
} = await import('./providerBudget.ts');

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
// One complete cached UTC day covering the test window (no provider call needed).
const CACHED_DAY = [{
  cache_date: '2026-11-18',
  source: 'twelvedata',
  candles: [
    { datetime: '2026-11-18 08:00:00', open: 1, high: 2, low: 0.5, close: 1.5 },
    { datetime: '2026-11-18 09:00:00', open: 1.5, high: 2.5, low: 1, close: 2 },
  ],
}];
const TWELVE_NO_DATA = { code: 400, status: 'error', message: 'No data is available' };
const TWELVE_FAIL = { code: 429, status: 'error', message: 'secret-provider-detail' };

interface Routes {
  user?: unknown; // undefined → valid user; null → auth rejects the token
  rate?: (c: RecordedCall) => Response;
  cacheRows?: unknown[]; // rows returned for candle_cache reads (default: none cached)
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
      if (c.body === null) return json(r.cacheRows ?? []); // SELECT
      // Upsert (JSON array body) vs accessed_at bump (JSON object body).
      return new Response(null, { status: c.body.startsWith('[') ? 201 : 204 });
    }
    if (isTwelve(c)) return r.twelve ? r.twelve(c) : json({ values: TWELVE_ROWS, status: 'ok' });
    if (isYahoo(c)) return r.yahoo ? r.yahoo(c) : json({ chart: { error: { code: 'x' } } }, 404);
    return json({}, 599);
  };
}

// The handler fires a few un-awaited calls (e.g. the cache's accessed_at bump), so
// yield one macrotask before the stub is removed to keep them off the real network.
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const run = (req: Request, r: Routes = {}) =>
  withFetchStub(route(r), () => quietly(async () => {
    const res = await handler(req);
    await settle();
    return res;
  }));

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
    valid({ from: iso(Date.now() + HOUR), to: iso(Date.now() + 2 * HOUR) }), // future from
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

// The Twelve-chain buckets only: on an in-reach retry (1h) the primary sources are tried
// first and count their own buckets, which the OANDA / TradingView tests pin.
const PRIMARY_BUCKETS = [
  TV_USER_FETCH_RATE_LIMIT.bucket,
  TV_GLOBAL_RATE_LIMIT.bucket,
  OANDA_USER_FETCH_RATE_LIMIT.bucket,
  OANDA_GLOBAL_RATE_LIMIT.bucket,
];
const buckets = (calls: RecordedCall[]) =>
  calls.filter(isRateRpc).map(bucketOf).filter((b) => !PRIMARY_BUCKETS.includes(b));
const globalExhausted = (c: RecordedCall) =>
  json([{ allowed: bucketOf(c) !== GLOBAL_RATE_LIMIT.bucket, retry_after_seconds: 9 }]);

const FETCH_BUCKETS = [USER_FETCH_RATE_LIMIT.bucket, GLOBAL_RATE_LIMIT.bucket];

Deno.test('rate limits: per-user, then per-user provider + global for the fetch', async () => {
  const { calls } = await run(post(valid()));
  const rpc = calls.filter(isRateRpc).map((c) => JSON.parse(c.body!));
  assertEquals(rpc, [
    { p_bucket: USER_RATE_LIMIT.bucket, p_subject: 'user-1', p_window_seconds: 60, p_max: 60 },
    { p_bucket: 'market-candles:user-fetch', p_subject: 'user-1', p_window_seconds: 60, p_max: 10 },
    { p_bucket: GLOBAL_RATE_LIMIT.bucket, p_subject: 'all', p_window_seconds: 60, p_max: 1200 },
  ]);
  assertEquals(USER_RATE_LIMIT.bucket, 'market-candles:user');
  assertEquals(GLOBAL_RATE_LIMIT.bucket, 'market-candles:all');
});

Deno.test('global budget max comes from MARKET_CANDLES_PROVIDER_BUDGET_PER_MIN', async () => {
  Deno.env.set('MARKET_CANDLES_PROVIDER_BUDGET_PER_MIN', '50');
  try {
    const { calls } = await run(post(valid()));
    const global = calls.filter((c) => isRateRpc(c) && bucketOf(c) === GLOBAL_RATE_LIMIT.bucket);
    assertEquals(global.map((c) => JSON.parse(c.body!).p_max), [50]);
  } finally {
    Deno.env.delete('MARKET_CANDLES_PROVIDER_BUDGET_PER_MIN');
  }
});

const userFetchExhausted = (c: RecordedCall) =>
  json([{ allowed: bucketOf(c) !== USER_FETCH_RATE_LIMIT.bucket, retry_after_seconds: 7 }]);

Deno.test('miss + per-user provider bucket spent → 429; no global count, no fetch', async () => {
  const { result, calls } = await run(post(valid()), { rate: userFetchExhausted });
  assertEquals(result.status, 429);
  assertEquals(result.headers.get('Retry-After'), '7');
  assertEquals(buckets(calls), [USER_RATE_LIMIT.bucket, USER_FETCH_RATE_LIMIT.bucket]);
  assertEquals(calls.filter(isTwelve).length + calls.filter(isYahoo).length, 0);
});

Deno.test('cache hit is unaffected by a spent per-user provider bucket', async () => {
  const { result, calls } = await run(post(valid()), {
    cacheRows: CACHED_DAY,
    rate: userFetchExhausted,
  });
  assertEquals(result.status, 200);
  assertEquals((await result.json()).candles.length, 2);
  assertEquals(buckets(calls), [USER_RATE_LIMIT.bucket]);
});

Deno.test('cache hit: counts the per-user bucket only; global is never touched', async () => {
  const { result, calls } = await run(post(valid()), { cacheRows: CACHED_DAY });
  assertEquals(result.status, 200);
  const body = await result.json();
  assertEquals(body.candles.map((c: { close: number }) => c.close), [1.5, 2]);
  assertEquals(body.source, 'twelvedata');
  assertEquals(buckets(calls), [USER_RATE_LIMIT.bucket]);
  assertEquals(calls.filter(isTwelve).length + calls.filter(isYahoo).length, 0);
});

Deno.test('cache hit is served even when the global bucket is exhausted', async () => {
  const { result, calls } = await run(post(valid()), {
    cacheRows: CACHED_DAY,
    rate: globalExhausted,
  });
  assertEquals(result.status, 200);
  assertEquals((await result.json()).candles.length, 2);
  assertEquals(buckets(calls), [USER_RATE_LIMIT.bucket]);
});

Deno.test('cache miss + global exhausted → 429 + Retry-After, no provider call', async () => {
  const { result, calls } = await run(post(valid()), { rate: globalExhausted });
  assertEquals(result.status, 429);
  assertEquals(result.headers.get('Retry-After'), '9');
  assertEquals((await result.json()).success, false);
  assertEquals(buckets(calls), [USER_RATE_LIMIT.bucket, ...FETCH_BUCKETS]);
  assertEquals(calls.filter(isTwelve).length + calls.filter(isYahoo).length, 0);
});

Deno.test('the 1h fallback fetch is counted too, and a spent budget there is a 429', async () => {
  let globalCalls = 0;
  const { result, calls } = await run(post(valid()), {
    twelve: () => json(TWELVE_FAIL),
    rate: (c) => {
      const isGlobal = bucketOf(c) === GLOBAL_RATE_LIMIT.bucket;
      return json([{ allowed: !isGlobal || ++globalCalls < 2, retry_after_seconds: 5 }]);
    },
  });
  assertEquals(result.status, 429);
  assertEquals(buckets(calls), [
    USER_RATE_LIMIT.bucket,
    ...FETCH_BUCKETS, // 5min attempt (fails at the provider)
    ...FETCH_BUCKETS, // 1h attempt (vetoed at the global bucket)
  ]);
  assertEquals(calls.filter(isTwelve).map(twelveInterval), ['5min']);
});

Deno.test('fallback within budget: both fetches count against the provider buckets', async () => {
  const { result, calls } = await run(post(valid()), {
    twelve: (c) => twelveInterval(c) === '1h'
      ? json({ values: TWELVE_ROWS, status: 'ok' })
      : json(TWELVE_FAIL),
  });
  assertEquals(result.status, 200);
  assertEquals(buckets(calls), [USER_RATE_LIMIT.bucket, ...FETCH_BUCKETS, ...FETCH_BUCKETS]);
});

Deno.test('over the user limit → 429 + Retry-After; no budget count or fetch', async () => {
  const { result, calls } = await run(post(valid()), {
    rate: () => json([{ allowed: false, retry_after_seconds: 17 }]),
  });
  assertEquals(result.status, 429);
  assertEquals(result.headers.get('Retry-After'), '17');
  assertEquals(calls.filter(isRateRpc).length, 1);
  assertEquals(calls.filter(isTwelve).length, 0);
});

Deno.test('user bucket exhausted blocks even a would-be cache hit', async () => {
  const { result, calls } = await run(post(valid()), {
    cacheRows: CACHED_DAY,
    rate: () => json([{ allowed: false, retry_after_seconds: 3 }]),
  });
  assertEquals(result.status, 429);
  assertEquals(calls.filter(isCache).length, 0);
});

Deno.test('limiter RPC failure fails OPEN on both buckets: request still served', async () => {
  const { result } = await run(post(valid()), {
    rate: () => json({ message: 'db down' }, 500),
  });
  assertEquals(result.status, 200);
});

Deno.test('global limiter RPC failure alone fails open; user bucket still enforced', async () => {
  const { result, calls } = await run(post(valid()), {
    rate: (c) => bucketOf(c) === GLOBAL_RATE_LIMIT.bucket
      ? json({ message: 'db down' }, 500)
      : json([{ allowed: true, retry_after_seconds: 0 }]),
  });
  assertEquals(result.status, 200);
  assertEquals(buckets(calls), [USER_RATE_LIMIT.bucket, ...FETCH_BUCKETS]);
});

// ------------------------------------------------------------ TradingView (primary)

const FIVE_MIN = 300_000;
/** 5-min bars for the whole test day and the day before (the cache asks for full days). */
const TV_BARS = Array.from({ length: 576 }, (_, i) => {
  const t = (Date.UTC(2026, 10, 17) + i * FIVE_MIN) / 1000;
  return [t, 2400, 2401, 2399, 2400.5, 7];
});

function tvServer(bars: number[][]) {
  const sent: string[] = [];
  const connect = () =>
    Promise.resolve({
      send: (text: string) => {
        sent.push(text);
        return Promise.resolve();
      },
      async *messages() {
        const series = { sds_1: { s: bars.map((v, i) => ({ i, v })) } };
        yield encodeFrame('timescale_update', ['cs', series]);
        yield encodeFrame('series_completed', ['cs', 'sds_1', 's1']);
      },
      close: () => {},
    });
  return { connect, sent };
}

async function withTradingView<T>(bars: number[][], fn: (sent: string[]) => Promise<T>) {
  const server = tvServer(bars);
  tradingViewDeps.connect = server.connect;
  // The test day is weeks old; put the clock inside 5-min anonymous reach.
  tradingViewDeps.nowMs = () => FROM + 2 * 24 * HOUR;
  try {
    return await fn(server.sent);
  } finally {
    tradingViewDeps.connect = TV_OFF;
    delete tradingViewDeps.nowMs;
  }
}

const upsertRows = (calls: RecordedCall[]) =>
  calls.filter((c) => isCache(c) && c.body?.startsWith('[')).flatMap((c) => JSON.parse(c.body!));

Deno.test('tradingview answers first: source tradingview, no Twelve or Yahoo call', async () => {
  await withTradingView(TV_BARS, async () => {
    const { result, calls } = await run(post(valid()));
    const body = await result.json();
    assertEquals([result.status, body.source, body.candles.length], [200, 'tradingview', 49]);
    assertEquals(calls.filter((c) => isTwelve(c) || isYahoo(c)).length, 0);
  });
});

Deno.test('tradingview is asked for the OANDA symbol', async () => {
  await withTradingView(TV_BARS, async (sent) => {
    await run(post(valid()));
    assert(sent.some((f) => f.includes('resolve_symbol') && f.includes('OANDA:XAUUSD')));
  });
});

Deno.test('tradingview rows are cached under their own symbol key and source', async () => {
  await withTradingView(TV_BARS, async () => {
    const { calls } = await run(post(valid()));
    const rows = upsertRows(calls);
    assertEquals(rows.map((r) => [r.symbol, r.source]), [['OANDA:XAUUSD', 'tradingview']]);
  });
});

Deno.test('a tradingview fetch counts the TV buckets, never Twelve Data\'s', async () => {
  await withTradingView(TV_BARS, async () => {
    const { calls } = await run(post(valid()));
    assertEquals(calls.filter(isRateRpc).map(bucketOf), [
      USER_RATE_LIMIT.bucket,
      TV_USER_FETCH_RATE_LIMIT.bucket,
      TV_GLOBAL_RATE_LIMIT.bucket,
    ]);
  });
});

Deno.test('spent TradingView budget: no socket, Twelve Data serves (200, not 429)', async () => {
  await withTradingView(TV_BARS, async (sent) => {
    const rate = (c: RecordedCall) =>
      bucketOf(c) === TV_USER_FETCH_RATE_LIMIT.bucket
        ? json([{ allowed: false, retry_after_seconds: 30 }])
        : json([{ allowed: true, retry_after_seconds: 0 }]);
    const { result } = await run(post(valid()), { rate });
    const body = await result.json();
    assertEquals([result.status, body.source, sent.length], [200, 'twelvedata', 0]);
  });
});

Deno.test('a window beyond TradingView reach spends no TV budget', async () => {
  const { calls } = await run(post(valid())); // real clock: the test day is beyond 5-min reach
  const primary = calls.filter(isRateRpc).map(bucketOf).filter((b) => PRIMARY_BUCKETS.includes(b));
  assertEquals(primary, []);
});

Deno.test('tradingview with no history for the window falls back to Twelve Data', async () => {
  await withTradingView([], async () => {
    const { result, calls } = await run(post(valid()));
    assertEquals([(await result.json()).source, calls.filter(isTwelve).length], ['twelvedata', 1]);
  });
});

// ------------------------------------------------------------ OANDA (first source)

/** OANDA mid candles for the test day and the day before, 5-min apart. */
const OANDA_CANDLES = Array.from({ length: 576 }, (_, i) => {
  const t = (Date.UTC(2026, 10, 17) + i * FIVE_MIN) / 1000;
  const mid = { o: '2410', h: '2411', l: '2409', c: '2410.5' };
  return { complete: true, time: `${t}.000000000`, mid };
});

/** OANDA on (token set) with `api` answering its HTTP calls; TradingView stays off. */
async function withOanda<T>(api: (url: URL) => Response, fn: (urls: URL[]) => Promise<T>) {
  const urls: URL[] = [];
  Deno.env.set('OANDA_API_TOKEN', 'test-oanda-token');
  oandaDeps.fetch = ((input: string | URL) => {
    const url = new URL(String(input));
    urls.push(url);
    return Promise.resolve(api(url));
  }) as typeof fetch;
  oandaDeps.nowMs = () => FROM + 2 * 24 * HOUR;
  try {
    return await fn(urls);
  } finally {
    Deno.env.delete('OANDA_API_TOKEN');
    delete oandaDeps.fetch;
    delete oandaDeps.nowMs;
  }
}

const oandaOk = () => json({ candles: OANDA_CANDLES });

Deno.test('oanda answers first: source oanda, asked for XAU_USD, no other provider', async () => {
  await withOanda(oandaOk, async (urls) => {
    const { result, calls } = await run(post(valid()));
    const body = await result.json();
    assertEquals([result.status, body.source, body.candles.length], [200, 'oanda', 49]);
    assert(urls[0].pathname.endsWith('/v3/instruments/XAU_USD/candles'));
    assertEquals(calls.filter((c) => isTwelve(c) || isYahoo(c)).length, 0);
  });
});

Deno.test('oanda rows are cached under their own key and source', async () => {
  await withOanda(oandaOk, async () => {
    const { calls } = await run(post(valid()));
    const rows = upsertRows(calls);
    assertEquals(rows.map((r) => [r.symbol, r.source]), [['OANDA-V20:XAU_USD', 'oanda']]);
  });
});

Deno.test('an oanda fetch counts the OANDA buckets only', async () => {
  await withOanda(oandaOk, async () => {
    const { calls } = await run(post(valid()));
    assertEquals(calls.filter(isRateRpc).map(bucketOf), [
      USER_RATE_LIMIT.bucket,
      OANDA_USER_FETCH_RATE_LIMIT.bucket,
      OANDA_GLOBAL_RATE_LIMIT.bucket,
    ]);
  });
});

Deno.test('oanda failing falls through to TradingView, then Twelve Data', async () => {
  await withOanda(() => json({ errorMessage: 'down' }, 503), async () => {
    await withTradingView(TV_BARS, async () => {
      const { result } = await run(post(valid()));
      assertEquals((await result.json()).source, 'tradingview');
    });
  });
});

Deno.test('spent OANDA budget skips OANDA (no request), the next source serves', async () => {
  await withOanda(oandaOk, async (urls) => {
    const rate = (c: RecordedCall) =>
      bucketOf(c) === OANDA_USER_FETCH_RATE_LIMIT.bucket
        ? json([{ allowed: false, retry_after_seconds: 30 }])
        : json([{ allowed: true, retry_after_seconds: 0 }]);
    const { result } = await run(post(valid()), { rate });
    const body = await result.json();
    assertEquals([result.status, body.source, urls.length], [200, 'twelvedata', 0]);
  });
});

Deno.test('crypto never asks OANDA', async () => {
  await withOanda(oandaOk, async (urls) => {
    await run(post(valid({ symbol: 'BTCUSD' })));
    assertEquals(urls.length, 0);
  });
});

