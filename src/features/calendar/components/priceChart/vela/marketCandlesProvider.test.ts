import { isDataUnavailableError } from '@luxalgo/vela';
import type { ChartCandle, CandleResponse } from '../../../services/candleService';
import { loadCandlesCached } from '../../../services/candleCache';
import { maxWindowMs, SERVER_MAX_BARS } from '../../../utils/chartHistory';
import {
  DAY_MS,
  INTERVAL_SECONDS,
  type ChartInterval,
  type ChartWindow,
} from '../../../utils/priceChartWindow';
import { createMarketCandlesProvider, liveWindow } from './marketCandlesProvider';
import { aggregateOf } from './velaAdapter';
import { POLL_MS } from './livePoller';
import { fetchCandles } from '../../../services/candleService';
import { DEPTH_CAP_MS } from './providerWindows';

jest.mock('@luxalgo/vela', () => {
  // Mirrors Vela's DataUnavailableError / isDataUnavailableError (name + fields).
  class DataUnavailableError extends Error {
    constructor(mockDetails: Record<string, string>) {
      super(`${mockDetails.symbol} is not served at ${mockDetails.timeframe}`);
      Object.assign(this, mockDetails, { name: 'DataUnavailableError' });
    }
  }
  const isDataUnavailableError = (e: unknown) => {
    const o = e as { name?: unknown; reason?: unknown; message?: unknown } | null;
    return (
      !!o && o.name === 'DataUnavailableError' && typeof o.reason === 'string' &&
      typeof o.message === 'string'
    );
  };
  return { DataUnavailableError, isDataUnavailableError };
});

jest.mock('../../../services/candleCache', () => ({ loadCandlesCached: jest.fn() }));
jest.mock('../../../services/candleService', () => ({ fetchCandles: jest.fn() }));
const mockFetch = fetchCandles as jest.MockedFunction<typeof fetchCandles>;

const mockLoad = loadCandlesCached as jest.MockedFunction<typeof loadCandlesCached>;

/** Sunday 2026-12-06 12:00 UTC: the market is closed since Friday 22:00 UTC. */
const SUNDAY_NOON = Date.UTC(2026, 11, 6, 12, 0);
const FRIDAY_CLOSE = Date.UTC(2026, 11, 4, 22, 0);

const isWeekend = (ms: number) => [0, 6].includes(new Date(ms).getUTCDay());

/** A fake market-candles server: one candle per interval step in [from, to] (both
 *  inclusive, like the server), none on Saturday/Sunday UTC or after Friday's close. */
function fakeServer(opts: { served?: ChartInterval; closedBefore?: number } = {}) {
  return async (_symbol: string, w: ChartWindow): Promise<CandleResponse> => {
    const stepMs = INTERVAL_SECONDS[w.interval] * 1000;
    const candles: ChartCandle[] = [];
    for (let t = Math.ceil(w.fromMs / stepMs) * stepMs; t <= w.toMs; t += stepMs) {
      const closed = isWeekend(t) || (t >= FRIDAY_CLOSE && t < Date.UTC(2026, 11, 7));
      if (closed || t < (opts.closedBefore ?? -Infinity)) continue;
      candles.push({ time: t / 1000, open: 1, high: 2, low: 0, close: 1.5 });
    }
    return { candles, interval: opts.served ?? w.interval, source: 'fake' };
  };
}

const ALL_TIMEFRAMES = ['1', '5', '15', '30', '60', '240', 'D', 'W', 'M', '12M'];
const HOUR_MS = 3_600_000;

const windows = () => mockLoad.mock.calls.map(([, w]) => w);

beforeEach(() => {
  mockLoad.mockReset();
  jest.spyOn(Date, 'now').mockReturnValue(SUNDAY_NOON);
});

afterEach(() => jest.restoreAllMocks());

describe('getBars over closed-market gaps', () => {
  it('a 1m request ending on a Sunday returns Friday bars, not an empty answer', async () => {
    mockLoad.mockImplementation(fakeServer());
    const bars = await createMarketCandlesProvider().getBars('EURUSD', '1', { limit: 500 });

    expect(bars).toHaveLength(500);
    expect(bars[bars.length - 1].time).toBe(FRIDAY_CLOSE - 60_000);
    bars.forEach((b) => expect(new Date(b.time).getUTCDay()).toBe(5));
  });

  it('answers empty only when nothing exists back to the depth cap', async () => {
    mockLoad.mockResolvedValue({ candles: [], interval: '1min', source: 'fake' });
    const bars = await createMarketCandlesProvider().getBars('EURUSD', '1', { limit: 500 });

    expect(bars).toEqual([]);
    expect(Math.min(...windows().map((w) => w.fromMs))).toBe(SUNDAY_NOON - DEPTH_CAP_MS['1min']);
  });
});

describe('getBars windows repeat (candle cache keys)', () => {
  it('asks for the same windows again within a minute', async () => {
    mockLoad.mockImplementation(fakeServer());
    await createMarketCandlesProvider().getBars('EURUSD', '1', { limit: 5000 });
    const first = windows();
    mockLoad.mockClear();
    jest.spyOn(Date, 'now').mockReturnValue(SUNDAY_NOON + 30_000);
    await createMarketCandlesProvider().getBars('EURUSD', '1', { limit: 5000 });
    expect(windows()).toEqual(first);
  });

  it('a backfill asks for the grid window it already fetched, not a shifted one', async () => {
    mockLoad.mockImplementation(fakeServer());
    await createMarketCandlesProvider().getBars('EURUSD', '60', { limit: 3000 });
    const fetched = windows();
    mockLoad.mockClear();
    const to = fetched[1].fromMs + 5 * DAY_MS;
    await createMarketCandlesProvider().getBars('EURUSD', '60', { to, limit: 10 });
    expect(windows()[0]).toEqual(fetched[1]);
  });
});

describe('getBars credit bounds', () => {
  it('limit 50 000 on 1m stays within the 1m depth cap, 2000 bars per request', async () => {
    mockLoad.mockImplementation(fakeServer());
    const bars = await createMarketCandlesProvider().getBars('EURUSD', '1', { limit: 50_000 });

    const floor = SUNDAY_NOON - DEPTH_CAP_MS['1min'];
    const capBars = DEPTH_CAP_MS['1min'] / 60_000;
    expect(mockLoad.mock.calls.length).toBeLessThanOrEqual(Math.ceil(capBars / SERVER_MAX_BARS));
    expect(bars.length).toBeGreaterThan(0);
    bars.forEach((b) => expect(b.time).toBeGreaterThanOrEqual(floor));
    windows().forEach((w) => expect(w.fromMs).toBeGreaterThanOrEqual(floor));
  });

  it.each([
    ['1', '1min'],
    ['5', '5min'],
    ['15', '15min'],
    ['30', '30min'],
    ['60', '1h'],
    ['D', '1day'],
  ] as const)('every %s window respects the server caps', async (tf, interval) => {
    mockLoad.mockImplementation(fakeServer());
    await createMarketCandlesProvider().getBars('EURUSD', tf, { limit: 1_000_000 });

    expect(mockLoad).toHaveBeenCalled();
    windows().forEach((w) => {
      const span = w.toMs - w.fromMs;
      expect(w.interval).toBe(interval);
      expect(span).toBeGreaterThan(0);
      expect(span).toBeLessThanOrEqual(maxWindowMs(interval));
      expect(Math.ceil(span / (INTERVAL_SECONDS[interval] * 1000))).toBeLessThanOrEqual(
        SERVER_MAX_BARS,
      );
      expect(w.toMs).toBeLessThanOrEqual(SUNDAY_NOON);
    });
  });

  it('asks nothing for a range entirely older than the depth cap', async () => {
    const to = SUNDAY_NOON - DEPTH_CAP_MS['1min'] - DAY_MS;
    const bars = await createMarketCandlesProvider().getBars('EURUSD', '1', { to, limit: 100 });

    expect(bars).toEqual([]);
    expect(mockLoad).not.toHaveBeenCalled();
  });

  it('clamps a future `to` to now', async () => {
    mockLoad.mockImplementation(fakeServer());
    await createMarketCandlesProvider().getBars('EURUSD', '60', {
      to: SUNDAY_NOON + DAY_MS,
      limit: 10,
    });

    windows().forEach((w) => expect(w.toMs).toBeLessThanOrEqual(SUNDAY_NOON));
  });
});

describe('getBars range shaping', () => {
  it('clips to [from, to] and never asks before `from`', async () => {
    mockLoad.mockImplementation(fakeServer());
    const from = Date.UTC(2026, 11, 3, 10, 0);
    const to = Date.UTC(2026, 11, 3, 12, 0);
    const bars = await createMarketCandlesProvider().getBars('EURUSD', '5', {
      from,
      to,
      limit: 10_000,
    });

    expect(bars[0].time).toBe(from);
    expect(bars[bars.length - 1].time).toBe(to);
    expect(bars).toHaveLength(25);
    windows().forEach((w) => expect(w.fromMs).toBeGreaterThanOrEqual(from));
  });

  it('returns sorted bars with no duplicate across window seams', async () => {
    mockLoad.mockImplementation(fakeServer());
    const bars = await createMarketCandlesProvider().getBars('EURUSD', '1', { limit: 5000 });

    expect(mockLoad.mock.calls.length).toBeGreaterThan(2);
    const times = bars.map((b) => b.time);
    expect(new Set(times).size).toBe(times.length);
    expect([...times].sort((a, b) => a - b)).toEqual(times);
  });

  it('answers a backfill `{ to, limit }` with bars at or before `to`', async () => {
    mockLoad.mockImplementation(fakeServer());
    const to = Date.UTC(2026, 11, 3, 12, 0);
    const bars = await createMarketCandlesProvider().getBars('EURUSD', '60', { to, limit: 51 });

    expect(bars).toHaveLength(51);
    expect(bars[bars.length - 1].time).toBe(to);
  });

  it('answers a tail refresh with an overlapping `from` in one request', async () => {
    mockLoad.mockImplementation(fakeServer());
    const from = FRIDAY_CLOSE - 3 * 3_600_000;
    const bars = await createMarketCandlesProvider().getBars('EURUSD', '60', { from, limit: 50 });

    expect(mockLoad).toHaveBeenCalledTimes(1);
    expect(bars.map((b) => b.time)[0]).toBe(from);
    expect(bars).toHaveLength(3);
  });

  it('converts candle seconds to Vela epoch milliseconds', async () => {
    mockLoad.mockResolvedValue({
      candles: [{ time: 1_765_000_000, open: 1, high: 2, low: 0, close: 1.5 }],
      interval: '1day',
      source: 'fake',
    });
    const bars = await createMarketCandlesProvider().getBars('EURUSD', '1D', { limit: 1 });

    expect(bars).toEqual([{ time: 1_765_000_000_000, open: 1, high: 2, low: 0, close: 1.5 }]);
  });
});

describe('merged timeframes (range chips 6M, 5Y, ALL)', () => {
  it('serves 240 for FX from 1h candles on the 17:00 New York session grid', async () => {
    mockLoad.mockImplementation(fakeServer());
    const bars = await createMarketCandlesProvider().getBars('EURUSD', '240', { limit: 30 });

    expect(bars).toHaveLength(30);
    windows().forEach((w) => expect(w.interval).toBe('1h'));
    // December is EST: buckets at 22/02/06/10/14/18 UTC, as TradingView's OANDA 4h bars.
    bars.forEach((b) => expect(b.time % (4 * HOUR_MS)).toBe(2 * HOUR_MS));
    expect(bars[bars.length - 1].time).toBe(Date.UTC(2026, 11, 4, 18));
    expect(bars[0]).toMatchObject({ open: 1, high: 2, low: 0, close: 1.5 });
  });

  it('serves 240 for crypto on the same session grid (OANDA keeps forex hours)', async () => {
    mockLoad.mockImplementation(fakeServer());
    const bars = await createMarketCandlesProvider().getBars('BTCUSD', '240', { limit: 30 });

    bars.forEach((b) => expect(b.time % (4 * HOUR_MS)).toBe(2 * HOUR_MS));
  });

  it('a 6M chip request (1150 bars at 240) is served, not refused', async () => {
    mockLoad.mockImplementation(fakeServer());
    const bars = await createMarketCandlesProvider().getBars('EURUSD', '240', { limit: 1150 });

    expect(bars.length).toBeGreaterThan(1000);
    windows().forEach((w) => {
      expect(w.toMs - w.fromMs).toBeLessThanOrEqual(maxWindowMs('1h'));
      expect(w.fromMs).toBeGreaterThanOrEqual(SUNDAY_NOON - 365 * DAY_MS);
    });
  });

  it('240 stops at the 1h depth cap, on the first whole 4h bar', async () => {
    const now = Date.UTC(2026, 11, 3, 13, 30);
    jest.spyOn(Date, 'now').mockReturnValue(now);
    mockLoad.mockImplementation(fakeServer());
    const bars = await createMarketCandlesProvider().getBars('EURUSD', '240', {
      limit: 1_000_000,
    });

    // The floor (2021-12-04 13:30, the 5-year 1h cap) is a Saturday: no bucket is cut, and
    // history starts at the first whole bucket with candles, the Sunday 17:00 New York open
    // (22:00 UTC on the EST session grid).
    const floor = now - DEPTH_CAP_MS['1h'];
    windows().forEach((w) => expect(w.fromMs).toBeGreaterThanOrEqual(floor));
    expect(bars[0].time).toBe(Date.UTC(2021, 11, 5, 22));
  });

  it('W stops at the daily depth cap on a whole week, never a partial one', async () => {
    mockLoad.mockImplementation(fakeServer());
    const bars = await createMarketCandlesProvider().getBars('EURUSD', 'W', {
      limit: 1_000_000,
    });

    const floor = SUNDAY_NOON - DEPTH_CAP_MS['1day'];
    expect(bars[0].time).toBeGreaterThanOrEqual(floor);
    expect(bars[0].time - floor).toBeLessThan(7 * DAY_MS);
    expect(new Date(bars[0].time).getUTCDay()).toBe(1);
    expect(bars[0].time % DAY_MS).toBe(0);
  });

  it('a 240 backfill reads the whole bucket at `to`', async () => {
    mockLoad.mockImplementation(fakeServer());
    const to = Date.UTC(2026, 11, 3, 6); // a session-grid bucket start (EST)
    const bars = await createMarketCandlesProvider().getBars('EURUSD', '240', { to, limit: 3 });

    expect(bars.map((b) => b.time)).toEqual([to - 8 * HOUR_MS, to - 4 * HOUR_MS, to]);
    expect(windows()[0].toMs).toBeGreaterThanOrEqual(to + 4 * HOUR_MS - 1);
    expect(bars[2]).toMatchObject({ open: 1, high: 2, low: 0, close: 1.5 });
  });

  it('drops a W bucket cut by a walk that stopped short (429 on the next window)', async () => {
    const server = fakeServer();
    mockLoad
      .mockImplementationOnce(server)
      .mockRejectedValueOnce(new Error('429 Too Many Requests'));
    const bars = await createMarketCandlesProvider().getBars('EURUSD', 'W', { limit: 300 });

    expect(mockLoad).toHaveBeenCalledTimes(2);
    expect(bars.length).toBeGreaterThan(0);
    // The oldest week starts inside what was fetched: no week is missing its first days.
    expect(bars[0].time).toBeGreaterThanOrEqual(windows()[0].fromMs);
  });

  it('serves W from daily candles in weeks starting Monday 00:00 UTC', async () => {
    mockLoad.mockImplementation(fakeServer());
    const bars = await createMarketCandlesProvider().getBars('EURUSD', 'W', { limit: 300 });

    windows().forEach((w) => {
      expect(w.interval).toBe('1day');
      expect(w.fromMs).toBeGreaterThanOrEqual(SUNDAY_NOON - 3650 * DAY_MS);
      expect(w.toMs - w.fromMs).toBeLessThanOrEqual(maxWindowMs('1day'));
    });
    expect(bars).toHaveLength(300);
    bars.forEach((b) => {
      expect(new Date(b.time).getUTCDay()).toBe(1);
      expect(b.time % DAY_MS).toBe(0);
    });
    expect(bars[bars.length - 1].time).toBe(Date.UTC(2026, 10, 30));
  });
});

describe('getBars monthly and yearly (Pine requests)', () => {
  it('serves M from daily candles in calendar months (UTC)', async () => {
    mockLoad.mockImplementation(fakeServer());
    const bars = await createMarketCandlesProvider().getBars('EURUSD', 'M', { limit: 24 });

    windows().forEach((w) => expect(w.interval).toBe('1day'));
    expect(bars).toHaveLength(24);
    bars.forEach((b) => {
      const d = new Date(b.time);
      expect([d.getUTCDate(), d.getUTCHours()]).toEqual([1, 0]);
    });
    expect(bars[bars.length - 1].time).toBe(Date.UTC(2026, 11, 1));
  });

  it('serves 12M from daily candles in calendar years (UTC)', async () => {
    mockLoad.mockImplementation(fakeServer());
    const bars = await createMarketCandlesProvider().getBars('EURUSD', '12M', { limit: 3 });

    expect(bars.map((b) => b.time)).toEqual([
      Date.UTC(2024, 0, 1),
      Date.UTC(2025, 0, 1),
      Date.UTC(2026, 0, 1),
    ]);
  });
});

describe('getBars refusals and failures', () => {
  it('a sub-hour request served as 1h is DataUnavailableError with finest 60', async () => {
    mockLoad.mockImplementation(fakeServer({ served: '1h' }));
    const error = await createMarketCandlesProvider()
      .getBars('EURUSD', '5', { limit: 100 })
      .catch((e: unknown) => e);

    expect(isDataUnavailableError(error)).toBe(true);
    expect(error).toMatchObject({ reason: 'timeframe', finest: '60', default: '60' });
  });

  it('an unknown timeframe is DataUnavailableError without a request', async () => {
    const error = await createMarketCandlesProvider()
      .getBars('EURUSD', '120', { limit: 100 })
      .catch((e: unknown) => e);

    expect(isDataUnavailableError(error)).toBe(true);
    expect(error).toMatchObject({ reason: 'timeframe', finest: '1', default: '60' });
    expect(mockLoad).not.toHaveBeenCalled();
  });

  it('rethrows a rate-limit error when nothing was loaded', async () => {
    mockLoad.mockRejectedValue(new Error('Rate limit exceeded'));
    const error = await createMarketCandlesProvider()
      .getBars('EURUSD', '1', { limit: 100 })
      .catch((e: unknown) => e);

    expect(error).toEqual(new Error('Rate limit exceeded'));
    expect(isDataUnavailableError(error)).toBe(false);
  });

  it('keeps the bars already loaded when a later window fails', async () => {
    const server = fakeServer();
    mockLoad
      .mockImplementationOnce(async () => ({ candles: [], interval: '1min', source: 'f' }))
      .mockImplementationOnce(server)
      .mockRejectedValue(new Error('network down'));
    const bars = await createMarketCandlesProvider().getBars('EURUSD', '1', { limit: 5000 });

    expect(bars.length).toBeGreaterThan(0);
    expect(bars.length).toBeLessThan(5000);
  });

  it('a later window served as 1h keeps the bars already loaded', async () => {
    const server = fakeServer();
    mockLoad
      .mockImplementationOnce(server)
      .mockImplementationOnce(fakeServer({ served: '1h' }));
    const to = Date.UTC(2026, 11, 3, 12, 0);
    const bars = await createMarketCandlesProvider().getBars('EURUSD', '5', {
      to,
      limit: 5000,
    });

    expect(mockLoad).toHaveBeenCalledTimes(2);
    expect(bars.length).toBeGreaterThan(0);
    expect(bars[bars.length - 1].time).toBe(to);
    const firstWindow = mockLoad.mock.calls[0][1];
    bars.forEach((b) => expect(b.time).toBeGreaterThanOrEqual(firstWindow.fromMs));
  });

  it('refuses a symbol outside the chartable set without a request', async () => {
    const error = await createMarketCandlesProvider()
      .getBars('NOPE', '60', { limit: 10 })
      .catch((e: unknown) => e);

    expect(isDataUnavailableError(error)).toBe(true);
    expect(error).toMatchObject({ reason: 'symbol', symbol: 'NOPE' });
    expect(mockLoad).not.toHaveBeenCalled();
  });
});

describe('symbol metadata', () => {
  it('lists every chartable symbol', async () => {
    const symbols = await createMarketCandlesProvider().listSymbols!();
    expect(symbols).toEqual(
      expect.arrayContaining([
        { ticker: 'EURUSD', type: 'forex' },
        { ticker: 'XAUUSD', type: 'commodity' },
      ]),
    );
  });

  it('describes a symbol: UTC, server timeframes, no volume, tick size', async () => {
    const info = await createMarketCandlesProvider().getSymbolInfo!('usdjpy');
    expect(info).toEqual({
      ticker: 'USDJPY',
      tickerid: 'journotrades:USDJPY',
      prefix: 'journotrades',
      type: 'forex',
      timezone: 'Etc/UTC',
      timeframes: { finest: '1', default: '60', list: ALL_TIMEFRAMES },
      volume: false,
      mintick: 0.001,
      pricescale: 1000,
    });
  });

  it('has no info for an unknown symbol', async () => {
    expect(await createMarketCandlesProvider().getSymbolInfo!('NOPE')).toBeUndefined();
  });

  it('reports a live stream (polled by subscribe)', () => {
    const provider = createMarketCandlesProvider();
    expect(typeof provider.subscribe).toBe('function');
    expect(provider.info!()).toMatchObject({
      supportedTimeframes: ALL_TIMEFRAMES,
      capabilities: { enumerate: true, stream: true, symbolInfo: true },
    });
  });
});

describe('live updates (subscribe)', () => {
  const NOW = Date.UTC(2026, 11, 3, 13, 30); // Thu, EST: 4h buckets at 10:00, 14:00 UTC
  const flush = () => new Promise((r) => jest.requireActual('timers').setImmediate(r));

  it('a live poll asks for the forming bar and the one before it', () => {
    expect(liveWindow('1h', undefined, NOW)).toEqual({
      interval: '1h',
      fromMs: NOW - 2 * HOUR_MS,
      toMs: NOW,
    });
  });

  it('a merged timeframe asks for whole current and previous buckets', () => {
    const w = liveWindow('1h', aggregateOf('240'), NOW);
    expect([w.fromMs, w.toMs]).toEqual([Date.UTC(2026, 11, 3, 6), NOW]);
  });

  it('a monthly poll reads from the start of the previous month', () => {
    const w = liveWindow('1day', aggregateOf('M'), NOW);
    expect([w.fromMs, w.toMs]).toEqual([Date.UTC(2026, 10, 1), NOW]);
  });

  describe('polling', () => {
    beforeEach(() => {
      jest.useFakeTimers();
      jest.setSystemTime(NOW);
    });
    afterEach(() => jest.useRealTimers());

    const candle = (ms: number, close: number) => ({
      time: ms / 1000, open: 1, high: 2, low: 0.5, close,
    });

    it('polls with live: true and hands Vela the newest bars', async () => {
      mockFetch.mockResolvedValue({
        candles: [
          candle(NOW - 2 * HOUR_MS, 1),
          candle(NOW - HOUR_MS, 2),
          candle(NOW - 1800_000, 3),
        ],
        interval: '1h',
        source: 'oanda',
      });
      const onBar = jest.fn();
      const stop = createMarketCandlesProvider().subscribe!('EURUSD', '60', onBar);
      jest.advanceTimersByTime(POLL_MS);
      await flush();
      stop();
      expect(mockFetch.mock.calls[0][2]).toEqual({ live: true });
      expect(onBar.mock.calls.map(([b]) => b.close)).toEqual([2, 3]);
    });

    it('ignores a poll answered at a fallback interval', async () => {
      mockFetch.mockResolvedValue({ candles: [candle(NOW, 1)], interval: '1h', source: 'x' });
      const onBar = jest.fn();
      const stop = createMarketCandlesProvider().subscribe!('EURUSD', '5', onBar);
      jest.advanceTimersByTime(POLL_MS);
      await flush();
      stop();
      expect(onBar).not.toHaveBeenCalled();
    });

    it('does not poll a symbol it cannot chart', () => {
      const stop = createMarketCandlesProvider().subscribe!('DOGE', '60', jest.fn());
      jest.advanceTimersByTime(POLL_MS * 2);
      stop();
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });
});

describe('ended history (a past trade\'s or day\'s chart)', () => {
  /** Thursday 2026-12-03 18:00 UTC. */
  const END = Date.UTC(2026, 11, 3, 18, 0);

  it('serves no candle after the end, and asks the server for none', async () => {
    mockLoad.mockImplementation(fakeServer());
    const bars = await createMarketCandlesProvider(END).getBars('EURUSD', '60', { limit: 200 });
    expect(bars.length).toBe(200);
    expect(bars[bars.length - 1].time).toBe(END);
    expect(windows().every((w) => w.toMs <= END)).toBe(true);
  });

  it('ends a merged timeframe with the bucket the end falls in', async () => {
    mockLoad.mockImplementation(fakeServer());
    const bars = await createMarketCandlesProvider(END).getBars('EURUSD', 'D', { limit: 5 });
    expect(bars[bars.length - 1].time).toBe(Date.UTC(2026, 11, 3));
    expect(windows().every((w) => w.toMs <= END)).toBe(true);
  });

  it('clips a later range a caller asks for (Pine request.security, scroll)', async () => {
    mockLoad.mockImplementation(fakeServer());
    const bars = await createMarketCandlesProvider(END).getBars('EURUSD', '60', {
      from: END - 5 * HOUR_MS,
      to: SUNDAY_NOON,
    });
    expect(bars.map((b) => b.time)).toEqual([0, 1, 2, 3, 4, 5].map((h) => END - (5 - h) * HOUR_MS));
  });

  it('has no live stream', () => {
    const provider = createMarketCandlesProvider(END);
    expect(provider.subscribe).toBeUndefined();
    expect(provider.info!().capabilities).toMatchObject({ stream: false });
  });
});
