import type { ChartCandle } from '../../../services/candleService';
import { maxWindowMs, SERVER_MAX_BARS } from '../../../utils/chartHistory';
import { DAY_MS, INTERVAL_SECONDS, type ChartInterval } from '../../../utils/priceChartWindow';
import { clipCandles, DEPTH_CAP_MS, depthFloorMs, windowEndingAt } from './providerWindows';

const INTERVALS: ChartInterval[] = ['1min', '5min', '15min', '30min', '1h', '1day'];
const NOW = Date.UTC(2026, 11, 6, 12, 0);

const candle = (time: number): ChartCandle => ({ time, open: 1, high: 2, low: 0, close: 1 });

describe('DEPTH_CAP_MS', () => {
  it('holds the per-timeframe history depth', () => {
    expect(DEPTH_CAP_MS).toEqual({
      '1min': 7 * DAY_MS,
      '5min': 31 * DAY_MS,
      '15min': 93 * DAY_MS,
      '30min': 186 * DAY_MS,
      '1h': 365 * DAY_MS,
      '1day': 3650 * DAY_MS,
    });
  });

  it('gives the floor as now minus the cap', () => {
    expect(depthFloorMs('1min', NOW)).toBe(NOW - 7 * DAY_MS);
  });
});

describe('windowEndingAt', () => {
  it.each(INTERVALS)('stays inside the server caps for %s', (interval) => {
    const w = windowEndingAt(NOW, interval, NOW - 4000 * DAY_MS);
    const span = w!.toMs - w!.fromMs;
    expect(w!.interval).toBe(interval);
    expect(w!.toMs).toBe(NOW);
    expect(span).toBeLessThanOrEqual(maxWindowMs(interval));
    expect(Math.ceil(span / (INTERVAL_SECONDS[interval] * 1000))).toBeLessThanOrEqual(
      SERVER_MAX_BARS,
    );
  });

  it('never starts before the lower bound', () => {
    const lower = NOW - 60 * 60_000;
    expect(windowEndingAt(NOW, '1min', lower)).toEqual({
      fromMs: lower,
      toMs: NOW,
      interval: '1min',
    });
  });

  it('is null once the cursor reaches the lower bound', () => {
    expect(windowEndingAt(NOW, '1min', NOW)).toBeNull();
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
