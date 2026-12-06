import type { ChartCandle } from 'features/calendar/services/candleService';
import {
  DAY_MS,
  HOUR_MS,
  INTERVAL_SECONDS,
  MINUTE_MS,
  type ChartInterval,
} from '../priceChartWindow';
import { SERVER_MAX_BARS, chunkSpanMs, maxWindowMs, mergeCandles } from '../chartHistory';

const ALL_INTERVALS: ChartInterval[] = ['1min', '5min', '15min', '30min', '1h', '1day'];

const candle = (time: number, close = 1): ChartCandle => ({
  time,
  open: close,
  high: close,
  low: close,
  close,
});

describe('maxWindowMs', () => {
  it('mirrors the server caps: 31 days intraday, 730 days daily', () => {
    (['1min', '5min', '15min', '30min', '1h'] as ChartInterval[]).forEach((i) => {
      expect(maxWindowMs(i)).toBe(31 * DAY_MS);
    });
    expect(maxWindowMs('1day')).toBe(730 * DAY_MS);
  });
});

describe('chunkSpanMs', () => {
  it('spans the requested bars of the interval', () => {
    expect(SERVER_MAX_BARS).toBe(2000);
    expect(chunkSpanMs('1min', 2000)).toBe(2000 * MINUTE_MS);
    expect(chunkSpanMs('5min', 300)).toBe(300 * 5 * MINUTE_MS);
  });

  it('clamps the bar count to the 2000-bar server cap', () => {
    expect(chunkSpanMs('1min', 5000)).toBe(2000 * MINUTE_MS);
  });

  it('clamps the span to the per-interval server cap', () => {
    expect(chunkSpanMs('1h', 2000)).toBe(maxWindowMs('1h'));
    expect(chunkSpanMs('1day', 2000)).toBe(maxWindowMs('1day'));
  });

  it('never spans less than an hour', () => {
    expect(chunkSpanMs('1min', 10)).toBe(HOUR_MS);
  });

  it('stays within both caps for every interval at the server cap', () => {
    ALL_INTERVALS.forEach((interval) => {
      const span = chunkSpanMs(interval, SERVER_MAX_BARS);
      expect(span).toBeLessThanOrEqual(maxWindowMs(interval));
      expect(span / (INTERVAL_SECONDS[interval] * 1000)).toBeLessThanOrEqual(2000);
    });
  });
});

describe('mergeCandles', () => {
  it('returns ascending candles with older ones first', () => {
    const merged = mergeCandles([candle(30), candle(10), candle(20)], [candle(60), candle(40)]);
    expect(merged.map((c) => c.time)).toEqual([10, 20, 30, 40, 60]);
  });

  it('dedupes by time and lets the current candle win', () => {
    const merged = mergeCandles([candle(10, 1), candle(20, 2)], [candle(20, 9), candle(30, 3)]);
    expect(merged.map((c) => c.time)).toEqual([10, 20, 30]);
    expect(merged.find((c) => c.time === 20)?.close).toBe(9);
  });

  it('handles empty sides and does not mutate its inputs', () => {
    const older = [candle(2), candle(1)];
    const current: ChartCandle[] = [];
    expect(mergeCandles([], [])).toEqual([]);
    expect(mergeCandles(older, current).map((c) => c.time)).toEqual([1, 2]);
    expect(older.map((c) => c.time)).toEqual([2, 1]);
  });
});
