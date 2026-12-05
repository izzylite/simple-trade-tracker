import type { ChartCandle } from 'features/calendar/services/candleService';
import {
  DAY_MS,
  HOUR_MS,
  INTERVAL_SECONDS,
  MINUTE_MS,
  TARGET_BARS,
  type ChartInterval,
  type ChartWindow,
} from '../priceChartWindow';
import {
  HISTORY_CHUNK_BARS,
  SERVER_MAX_BARS,
  anchoredWindow,
  centredWindow,
  maxWindowMs,
  mergeCandles,
  nextEmptyRun,
  pagingStop,
  previousChunkWindow,
  type EmptyRun,
} from '../chartHistory';

const NOW = Date.parse('2026-12-04T15:00:00Z');
const NO_RUN: EmptyRun = { chunks: 0, spanMs: 0 };
const ALL_INTERVALS: ChartInterval[] = ['1min', '5min', '15min', '30min', '1h', '1day'];

const candle = (time: number, close = 1): ChartCandle => ({
  time,
  open: close,
  high: close,
  low: close,
  close,
});

const span = (w: ChartWindow) => w.toMs - w.fromMs;
const chunkWindow = (spanMs: number, interval: ChartInterval = '5min'): ChartWindow => ({
  fromMs: NOW - spanMs,
  toMs: NOW,
  interval,
});

describe('HISTORY_CHUNK_BARS', () => {
  it('is the shared 300-bar chart target', () => {
    expect(HISTORY_CHUNK_BARS).toBe(TARGET_BARS);
    expect(TARGET_BARS).toBe(300);
  });
});

describe('maxWindowMs', () => {
  it('mirrors the server caps: 31 days intraday, 730 days daily', () => {
    (['1min', '5min', '15min', '30min', '1h'] as ChartInterval[]).forEach((i) => {
      expect(maxWindowMs(i)).toBe(31 * DAY_MS);
    });
    expect(maxWindowMs('1day')).toBe(730 * DAY_MS);
  });
});

describe('anchoredWindow', () => {
  it('spans 300 bars of the interval ending at the anchor', () => {
    const endMs = NOW - DAY_MS;
    const w = anchoredWindow(endMs, '1min', NOW);
    expect(w).toEqual({ fromMs: endMs - 300 * MINUTE_MS, toMs: endMs, interval: '1min' });
    expect(span(anchoredWindow(NOW, '1day', NOW))).toBe(300 * DAY_MS);
  });

  it('never ends after now', () => {
    const w = anchoredWindow(NOW + 5 * DAY_MS, '5min', NOW);
    expect(w.toMs).toBe(NOW);
    expect(w.fromMs).toBeLessThan(w.toMs);
  });

  it('stays within the server span cap and 2000-bar cap for every interval', () => {
    ALL_INTERVALS.forEach((interval) => {
      const w = anchoredWindow(NOW, interval, NOW);
      expect(span(w)).toBeLessThanOrEqual(maxWindowMs(interval));
      expect(span(w) / (INTERVAL_SECONDS[interval] * 1000)).toBeLessThanOrEqual(2000);
      expect(span(w)).toBeGreaterThanOrEqual(HOUR_MS);
      expect(w.interval).toBe(interval);
    });
  });
});

describe('centredWindow', () => {
  it('centres 300 bars on the centre time', () => {
    const centre = NOW - 3 * DAY_MS;
    const w = centredWindow(centre, '5min', NOW);
    expect(span(w)).toBe(HISTORY_CHUNK_BARS * 5 * MINUTE_MS);
    expect((w.fromMs + w.toMs) / 2).toBe(centre);
    expect(w.interval).toBe('5min');
  });

  it('shifts left, keeping 300 bars, when the right half would pass now', () => {
    const w = centredWindow(NOW - MINUTE_MS, '1h', NOW);
    expect(w.toMs).toBe(NOW);
    expect(span(w)).toBe(HISTORY_CHUNK_BARS * HOUR_MS);
  });

  it('never ends after now, even for a future centre', () => {
    const w = centredWindow(NOW + 10 * DAY_MS, '1day', NOW);
    expect(w.toMs).toBe(NOW);
    expect(span(w)).toBe(300 * DAY_MS);
  });
});

describe('previousChunkWindow', () => {
  it('ends exactly at the oldest bar', () => {
    const oldestSec = Date.parse('2026-12-01T09:30:00Z') / 1000;
    const w = previousChunkWindow(oldestSec, '15min');
    expect(w.toMs).toBe(oldestSec * 1000);
    expect(span(w)).toBe(300 * 15 * MINUTE_MS);
    expect(w.interval).toBe('15min');
  });

  it('steps back 300 days on daily candles, inside the 730-day cap', () => {
    const w = previousChunkWindow(NOW / 1000, '1day');
    expect(span(w)).toBe(300 * DAY_MS);
    expect(span(w)).toBeLessThanOrEqual(maxWindowMs('1day'));
  });
});

describe('previousChunkWindow with a bar count (empty-chunk probes)', () => {
  it('spans the requested bars, ending at the oldest bar', () => {
    const w = previousChunkWindow(NOW / 1000, '1min', SERVER_MAX_BARS);
    expect(SERVER_MAX_BARS).toBe(2000);
    expect(w.toMs).toBe(NOW);
    expect(span(w)).toBe(2000 * MINUTE_MS);
  });

  it('clamps the bar count to the 2000-bar server cap', () => {
    expect(span(previousChunkWindow(NOW / 1000, '1min', 5000))).toBe(2000 * MINUTE_MS);
  });

  it('clamps the span to the per-interval server cap', () => {
    expect(span(previousChunkWindow(NOW / 1000, '1h', 2000))).toBe(maxWindowMs('1h'));
    expect(span(previousChunkWindow(NOW / 1000, '1day', 2000))).toBe(maxWindowMs('1day'));
  });

  it('stays within both caps for every interval at the probe size', () => {
    ALL_INTERVALS.forEach((interval) => {
      const w = previousChunkWindow(NOW / 1000, interval, SERVER_MAX_BARS);
      expect(span(w)).toBeLessThanOrEqual(maxWindowMs(interval));
      expect(span(w) / (INTERVAL_SECONDS[interval] * 1000)).toBeLessThanOrEqual(2000);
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

describe('nextEmptyRun', () => {
  it('counts an empty chunk and adds its span', () => {
    const run = nextEmptyRun({ chunks: 1, spanMs: DAY_MS }, chunkWindow(25 * HOUR_MS), []);
    expect(run).toEqual({ chunks: 2, spanMs: DAY_MS + 25 * HOUR_MS });
  });

  it('resets when the chunk has candles', () => {
    const run = nextEmptyRun({ chunks: 2, spanMs: 3 * DAY_MS }, chunkWindow(HOUR_MS), [candle(1)]);
    expect(run).toEqual(NO_RUN);
  });
});

describe('pagingStop', () => {
  it("is 'interval-limit' when the server served a different interval", () => {
    expect(pagingStop('5min', '1h', NO_RUN)).toBe('interval-limit');
  });

  it("is 'interval-limit' even when the empty run is also exhausted", () => {
    expect(pagingStop('5min', '1h', { chunks: 3, spanMs: 30 * DAY_MS })).toBe('interval-limit');
  });

  it("is 'exhausted' after 3 empty chunks", () => {
    expect(pagingStop('5min', '5min', { chunks: 3, spanMs: 3 * HOUR_MS })).toBe('exhausted');
    expect(pagingStop('5min', '5min', { chunks: 2, spanMs: 3 * HOUR_MS })).toBe('none');
  });

  it("is 'exhausted' after a single empty run of 14 days or more", () => {
    const daily = nextEmptyRun(NO_RUN, chunkWindow(300 * DAY_MS, '1day'), []);
    expect(pagingStop('1day', '1day', daily)).toBe('exhausted');
    expect(pagingStop('1h', '1h', { chunks: 1, spanMs: 14 * DAY_MS })).toBe('exhausted');
    expect(pagingStop('1h', '1h', { chunks: 1, spanMs: 14 * DAY_MS - 1 })).toBe('none');
  });

  it("is 'none' after a weekend-sized empty chunk at 5 minutes", () => {
    const weekend = nextEmptyRun(NO_RUN, previousChunkWindow(NOW / 1000, '5min'), []);
    expect(weekend.chunks).toBe(1);
    expect(pagingStop('5min', '5min', weekend)).toBe('none');
  });

  it("is 'none' before any empty chunk", () => {
    expect(pagingStop('1min', '1min', NO_RUN)).toBe('none');
  });
});
