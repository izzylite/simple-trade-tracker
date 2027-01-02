import type { ChartCandle } from '../../../services/candleService';
import { chunkSpanMs, maxWindowMs, SERVER_MAX_BARS } from '../../../utils/chartHistory';
import { DAY_MS, INTERVAL_SECONDS, type ChartInterval } from '../../../utils/priceChartWindow';
import {
  clipCandles,
  DEPTH_CAP_MS,
  depthFloorMs,
  FIRST_LOAD_BARS,
  FIRST_LOAD_LEAD_BARS,
  FIRST_LOAD_MAX_BARS,
  firstLoadBars,
  firstLoadFloorMs,
  firstLoadReachMs,
  windowEndingAt,
} from './providerWindows';

const INTERVALS: ChartInterval[] = ['1min', '5min', '15min', '30min', '1h', '1day'];
const NOW = Date.UTC(2026, 11, 6, 12, 0);

const candle = (time: number): ChartCandle => ({ time, open: 1, high: 2, low: 0, close: 1 });

describe('DEPTH_CAP_MS', () => {
  it('holds the per-timeframe history depth', () => {
    expect(DEPTH_CAP_MS).toEqual({
      '1min': 31 * DAY_MS,
      '5min': 365 * DAY_MS,
      '15min': 2 * 365 * DAY_MS,
      '30min': 3 * 365 * DAY_MS,
      '1h': 5 * 365 * DAY_MS,
      '1day': 20 * 365 * DAY_MS,
    });
  });

  it('gives the floor as now minus the cap', () => {
    expect(depthFloorMs('1min', NOW)).toBe(NOW - 31 * DAY_MS);
  });
});

describe('firstLoadReachMs', () => {
  it('is FIRST_LOAD_MAX_BARS bars end to end: about 17 days at 5m', () => {
    expect(firstLoadReachMs('5min')).toBe(FIRST_LOAD_MAX_BARS * 5 * 60_000);
  });

  it('never passes the depth cap', () => {
    expect(firstLoadReachMs('1day')).toBe(Math.min(DEPTH_CAP_MS['1day'], FIRST_LOAD_MAX_BARS * DAY_MS));
  });
});

describe('windowEndingAt', () => {
  it.each(INTERVALS)('stays inside the server caps for %s', (interval) => {
    const w = windowEndingAt(NOW, interval, NOW - 4000 * DAY_MS, NOW);
    const span = w!.toMs - w!.fromMs;
    expect(w!.interval).toBe(interval);
    expect(w!.toMs).toBe(NOW);
    expect(w!.fromMs).toBeLessThan(NOW);
    expect(span).toBeLessThanOrEqual(maxWindowMs(interval));
    expect(Math.ceil(span / (INTERVAL_SECONDS[interval] * 1000))).toBeLessThanOrEqual(
      SERVER_MAX_BARS,
    );
  });

  it('sits on a fixed grid: any moment inside a window asks for that same window', () => {
    const span = chunkSpanMs('1h', SERVER_MAX_BARS);
    const older = windowEndingAt(NOW - 100 * DAY_MS, '1h', 0, NOW)!;
    expect(older.fromMs % span).toBe(0);
    expect(older.toMs - older.fromMs).toBe(span);
    expect(windowEndingAt(older.fromMs + 1, '1h', 0, NOW)).toEqual(older);
    expect(windowEndingAt(older.toMs, '1h', 0, NOW)).toEqual(older);
  });

  it('chains: the next older window ends where this one starts', () => {
    const w = windowEndingAt(NOW, '5min', 0, NOW)!;
    const next = windowEndingAt(w.fromMs, '5min', 0, NOW)!;
    expect(next.toMs).toBe(w.fromMs);
  });

  it('never starts before the lower bound nor ends after now', () => {
    const lower = NOW - 60 * 60_000;
    const w = windowEndingAt(NOW, '1min', lower, NOW)!;
    expect(w.fromMs).toBeGreaterThanOrEqual(lower);
    expect(w.toMs).toBe(NOW);
  });

  it('is null once the cursor reaches the lower bound', () => {
    expect(windowEndingAt(NOW, '1min', NOW, NOW)).toBeNull();
  });
});

describe('clipCandles', () => {
  const candles = [100, 200, 300, 400].map(candle);

  it('keeps candles inside [from, to] (ms bounds, second times)', () => {
    expect(clipCandles(candles, 200_000, 300_000, 10).map((c) => c.time)).toEqual([200, 300]);
  });

  it('keeps the newest `limit` candles', () => {
    expect(clipCandles(candles, undefined, 400_000, 2).map((c) => c.time)).toEqual([300, 400]);
  });
});

describe('firstLoadBars', () => {
  it('loads FIRST_LOAD_BARS for a chart that opens on recent candles', () => {
    expect(firstLoadBars('1h', undefined, NOW)).toBe(FIRST_LOAD_BARS);
  });

  it('keeps FIRST_LOAD_BARS when they already reach the framed window', () => {
    expect(firstLoadBars('1h', NOW - 30 * DAY_MS, NOW)).toBe(FIRST_LOAD_BARS);
  });

  it('loads back to an older framed window, with a lead-in before it', () => {
    const bars = firstLoadBars('1h', NOW - 150 * DAY_MS, NOW);
    expect(bars).toBe(150 * 24 + FIRST_LOAD_LEAD_BARS);
  });

  it('never asks for more than FIRST_LOAD_MAX_BARS', () => {
    expect(firstLoadBars('1h', NOW - 400 * DAY_MS, NOW)).toBe(FIRST_LOAD_MAX_BARS);
  });
});

describe('firstLoadFloorMs', () => {
  it('is now minus the first-load reach for a chart running to now', () => {
    expect(firstLoadFloorMs('1h', NOW)).toBe(NOW - firstLoadReachMs('1h'));
  });

  it('counts FIRST_LOAD_MAX_BARS back from an ended history', () => {
    const endMs = NOW - 100 * DAY_MS;
    expect(firstLoadFloorMs('1h', NOW, endMs)).toBe(endMs - FIRST_LOAD_MAX_BARS * 3_600_000);
  });

  it('never passes the depth cap counted from now', () => {
    expect(firstLoadFloorMs('1min', NOW, NOW - 30 * DAY_MS)).toBe(NOW - DEPTH_CAP_MS['1min']);
  });
});
