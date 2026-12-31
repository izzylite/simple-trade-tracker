// Run from supabase/functions:
//   DENO_NO_PACKAGE_JSON=1 deno test --no-check --no-lock --allow-env --allow-read \
//     --allow-net=registry.npmjs.org market-candles/request.test.ts
import { assert, assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { CHART_SYMBOLS, toProviderSymbol } from '../_shared/chartSymbols.ts';
import { LIVE_MAX_BARS,
  type ChartInterval,
  fallbackInterval,
  MAX_BARS,
  MAX_WINDOW_MS_BY_INTERVAL,
  parseCandleRequest,
  toChartCandles,
} from './request.ts';

// Copy of the frontend catalog (src/features/events/services/instrumentCatalog.ts).
// Every one of these must be chartable.
const FX_PAIRS = [
  'EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'USDCAD', 'NZDUSD', 'USDCHF',
  'EURJPY', 'EURGBP', 'EURAUD', 'EURCAD', 'EURCHF', 'EURNZD',
  'GBPJPY', 'GBPAUD', 'GBPCAD', 'GBPCHF', 'GBPNZD',
  'AUDJPY', 'CADJPY', 'CHFJPY', 'NZDJPY',
  'AUDCAD', 'AUDCHF', 'AUDNZD', 'CADCHF', 'NZDCAD', 'NZDCHF',
];
const NON_FX = {
  XAUUSD: 'XAUUSD=X',
  XAGUSD: 'XAGUSD=X',
  BTCUSD: 'BTC-USD',
  ETHUSD: 'ETH-USD',
  US30: '^DJI',
  NAS100: '^NDX',
  SPX500: '^GSPC',
  US2000: '^RUT',
  GER40: '^GDAXI',
  EU50: '^STOXX50E',
  UK100: '^FTSE',
  JP225: '^N225',
  AUS200: '^AXJO',
};
const CATALOG = [...FX_PAIRS, ...Object.keys(NON_FX)];

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const FROM = Date.UTC(2026, 10, 18, 8, 0, 0);

const body = (over: Record<string, unknown> = {}, spanMs = DAY) => ({
  symbol: 'EURUSD',
  interval: '5min',
  from: new Date(FROM).toISOString(),
  to: new Date(FROM + spanMs).toISOString(),
  ...over,
});

// ------------------------------------------------------------ chartSymbols

Deno.test('toProviderSymbol: spot metals, NDX and FX map as specified', () => {
  assertEquals(toProviderSymbol('XAUUSD'), 'XAUUSD=X');
  assertEquals(toProviderSymbol('NAS100'), '^NDX');
  assertEquals(toProviderSymbol('GBPNZD'), 'GBPNZD=X');
  assertEquals(toProviderSymbol('FOO'), null);
});

Deno.test('every frontend catalog symbol maps, with the exact provider symbol', () => {
  assertEquals(CATALOG.length, 41);
  for (const pair of FX_PAIRS) assertEquals(toProviderSymbol(pair), `${pair}=X`, pair);
  for (const [sym, expected] of Object.entries(NON_FX)) {
    assertEquals(toProviderSymbol(sym), expected, sym);
  }
});

Deno.test('CHART_SYMBOLS has exactly the catalog keys (no extras)', () => {
  assertEquals(Object.keys(CHART_SYMBOLS).sort(), [...CATALOG].sort());
});

Deno.test('toProviderSymbol: inherited Object keys are not symbols', () => {
  for (const key of ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'eurusd', '']) {
    assertEquals(toProviderSymbol(key), null, key);
  }
});

// ------------------------------------------------------------ parseCandleRequest

Deno.test('parseCandleRequest: accepts a 1-day 5-min window, resolves both symbols', () => {
  const r = parseCandleRequest(body());
  assert(r.ok);
  assertEquals(r.value, {
    symbol: 'EURUSD',
    providerSymbol: 'EURUSD=X',
    oandaInstrument: 'EUR_USD',
    live: false,
    interval: '5min',
    fromMs: FROM,
    toMs: FROM + DAY,
  });
});

Deno.test('parseCandleRequest: accepts every allowed interval', () => {
  const all: ChartInterval[] = ['1min', '5min', '15min', '30min', '1h', '1day'];
  for (const interval of all) {
    const r = parseCandleRequest(body({ interval }, 6 * HOUR));
    assert(r.ok, interval);
    assertEquals(r.value.interval, interval);
  }
});

Deno.test('parseCandleRequest: rejects non-object bodies', () => {
  for (const b of [null, undefined, 'x', 42, [], [body()]]) {
    assertEquals(parseCandleRequest(b).ok, false, JSON.stringify(b));
  }
});

Deno.test('parseCandleRequest: rejects unknown or non-string symbols', () => {
  for (const symbol of ['FOO', 'eurusd', '', 'constructor', 123, null, undefined]) {
    const r = parseCandleRequest(body({ symbol }));
    assertEquals(r.ok, false, String(symbol));
  }
});

Deno.test('parseCandleRequest: rejects intervals outside the allowed set', () => {
  for (const interval of ['4h', '2h', '1week', '1m', '', 5, null, undefined]) {
    assertEquals(parseCandleRequest(body({ interval })).ok, false, String(interval));
  }
});

Deno.test('parseCandleRequest: rejects to <= from', () => {
  const same = new Date(FROM).toISOString();
  assertEquals(parseCandleRequest(body({ from: same, to: same })).ok, false);
  const earlier = new Date(FROM - HOUR).toISOString();
  assertEquals(parseCandleRequest(body({ to: earlier })).ok, false);
});

Deno.test('parseCandleRequest: rejects malformed or zone-less timestamps', () => {
  const bad = ['', 'yesterday', '2026-11-18', '2026-11-18T08:00:00', 'not a date', 12345, null];
  for (const from of bad) {
    assertEquals(parseCandleRequest(body({ from })).ok, false, String(from));
  }
  assertEquals(parseCandleRequest(body({ to: '2026-13-45T00:00:00Z' })).ok, false);
});

Deno.test('parseCandleRequest: accepts offset timestamps and normalizes to UTC ms', () => {
  const r = parseCandleRequest(body({
    from: '2026-11-18T09:00:00+01:00',
    to: '2026-11-18T10:00:00+01:00',
    interval: '1min',
  }));
  assert(r.ok);
  assertEquals(r.value.fromMs, Date.UTC(2026, 10, 18, 8, 0, 0));
  assertEquals(r.value.toMs, Date.UTC(2026, 10, 18, 9, 0, 0));
});

Deno.test('parseCandleRequest: intraday window cap is 31 days inclusive', () => {
  // 1h is 744 bars over 31 days, so the window rule (not the bar rule) decides.
  assert(parseCandleRequest(body({ interval: '1h' }, 31 * DAY)).ok);
  const over = parseCandleRequest(body({ interval: '1h' }, 31 * DAY + 1));
  assert(!over.ok);
  assertEquals(over.error, 'Window too large (max 31 days)');
  const days32 = parseCandleRequest(body({ interval: '1h' }, 32 * DAY));
  assert(!days32.ok);
  assertEquals(days32.error, 'Window too large (max 31 days)');
});

Deno.test('MAX_WINDOW_MS_BY_INTERVAL: 31 days for every intraday interval', () => {
  for (const i of ['1min', '5min', '15min', '30min', '1h'] as const) {
    assertEquals(MAX_WINDOW_MS_BY_INTERVAL[i], 31 * DAY, i);
  }
});

Deno.test('parseCandleRequest: 1day window cap is 730 days inclusive', () => {
  const ok = parseCandleRequest(body({ interval: '1day' }, 700 * DAY));
  assert(ok.ok);
  assertEquals(ok.value.toMs - ok.value.fromMs, 700 * DAY);
  assert(parseCandleRequest(body({ interval: '1day' }, 730 * DAY)).ok);
  for (const span of [730 * DAY + 1, 731 * DAY]) {
    const over = parseCandleRequest(body({ interval: '1day' }, span));
    assert(!over.ok, String(span));
    assertEquals(over.error, 'Window too large (max 730 days)');
  }
  assertEquals(MAX_WINDOW_MS_BY_INTERVAL['1day'], 730 * DAY);
});

Deno.test('parseCandleRequest: 5-min over 8 days is > 2000 bars, rejected by the bar cap', () => {
  const r = parseCandleRequest(body({ interval: '5min' }, 8 * DAY));
  assert(!r.ok);
  assertEquals(
    r.error,
    `Too many bars (max ${MAX_BARS}); use a coarser interval or a shorter window`,
  );
});

Deno.test('parseCandleRequest: a long window is still bound by the 2000-bar cap', () => {
  // 31 days is inside the intraday window cap but 31 * 24 * 4 = 2976 15-min bars.
  const r = parseCandleRequest(body({ interval: '15min' }, 31 * DAY));
  assert(!r.ok);
  assert(r.error.startsWith('Too many bars'));
});

Deno.test('parseCandleRequest: bar cap is 2000 estimated bars, inclusive', () => {
  const at = parseCandleRequest(body({ interval: '5min' }, 2000 * 5 * MIN));
  assert(at.ok);
  const over = parseCandleRequest(body({ interval: '5min' }, 2000 * 5 * MIN + 1));
  assertEquals(over.ok, false);
  assertEquals(parseCandleRequest(body({ interval: '1min' }, 2 * DAY)).ok, false);
  assert(parseCandleRequest(body({ interval: '1h' }, 31 * DAY)).ok);
});

Deno.test('parseCandleRequest: from more than 5 min in the future is rejected', () => {
  const now = FROM - 10 * MIN; // FROM is 10 min ahead of "now"
  const r = parseCandleRequest(body(), now);
  assert(!r.ok);
  assertEquals(r.error, 'from must not be in the future');
  // Inclusive 5-min slack for client clock skew.
  assert(parseCandleRequest(body(), FROM - 5 * MIN).ok);
  assertEquals(parseCandleRequest(body(), FROM - 5 * MIN - 1).ok, false);
  // Default `now` is the real clock: a past window is fine.
  assert(parseCandleRequest(body()).ok);
});

Deno.test('parseCandleRequest: error messages never echo input', () => {
  const r = parseCandleRequest(body({ symbol: '<script>alert(1)</script>' }));
  assert(!r.ok);
  assert(!r.error.includes('<script>'));
});

// ------------------------------------------------------------ fallbackInterval

Deno.test('fallbackInterval: sub-hour intervals fall back to 1h, others have none', () => {
  for (const i of ['1min', '5min', '15min', '30min'] as const) {
    assertEquals(fallbackInterval(i), '1h', i);
  }
  assertEquals(fallbackInterval('1h'), null);
  assertEquals(fallbackInterval('1day'), null);
});

// ------------------------------------------------------------ toChartCandles

const candle = (datetime: string, close = 1.1) => ({
  datetime, open: 1, high: 2, low: 0.5, close, volume: 99,
});

Deno.test('toChartCandles: parses the provider datetime as UTC unix seconds', () => {
  assertEquals(toChartCandles([candle('2026-12-01 08:40:00')]), [
    { time: 1796114400, open: 1, high: 2, low: 0.5, close: 1.1 },
  ]);
});

Deno.test('toChartCandles: daily candles land on UTC midnight', () => {
  const [c] = toChartCandles([candle('2026-12-01')]);
  assertEquals(c.time, Date.UTC(2026, 11, 1) / 1000);
});

Deno.test('toChartCandles: sorts ascending and drops duplicate times (first wins)', () => {
  const out = toChartCandles([
    candle('2026-12-01 08:50:00', 3),
    candle('2026-12-01 08:40:00', 1),
    candle('2026-12-01 08:45:00', 2),
    candle('2026-12-01 08:40:00', 9),
  ]);
  assertEquals(out.map((c) => c.time), [1796114400, 1796114700, 1796115000]);
  assertEquals(out.map((c) => c.close), [1, 2, 3]);
});

Deno.test('toChartCandles: drops unparseable datetimes, strips extra fields, handles []', () => {
  assertEquals(toChartCandles([]), []);
  const out = toChartCandles([candle('garbage'), candle('2026-12-01 08:40:00')]);
  assertEquals(out.length, 1);
  assertEquals(Object.keys(out[0]).sort(), ['close', 'high', 'low', 'open', 'time']);
});

Deno.test('toChartCandles: drops bars with non-finite prices', () => {
  const out = toChartCandles([
    candle('2026-12-01 08:40:00', NaN),
    candle('2026-12-01 08:45:00', 2),
  ]);
  assertEquals(out.map((c) => c.time), [1796114700]);
});

// ------------------------------------------------------------ live polls

Deno.test('parseCandleRequest: live: true marks a live poll', () => {
  const r = parseCandleRequest(body({ live: true }, 15 * 60_000));
  assert(r.ok);
  assertEquals(r.value.live, true);
});

Deno.test('parseCandleRequest: live defaults to false', () => {
  const r = parseCandleRequest(body());
  assert(r.ok);
  assertEquals(r.value.live, false);
});

Deno.test('parseCandleRequest: a non-boolean live is rejected', () => {
  assertEquals(parseCandleRequest(body({ live: 'yes' })), {
    ok: false,
    error: 'live must be a boolean',
  });
});

Deno.test('parseCandleRequest: a live poll spans at most LIVE_MAX_BARS bars', () => {
  // A 5-min day is 288 bars: fine for a history window, too big for an uncached poll.
  const r = parseCandleRequest(body({ live: true }));
  assertEquals(r, { ok: false, error: `A live request spans at most ${LIVE_MAX_BARS} bars` });
});
