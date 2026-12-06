import { aggregateCandles, AGGREGATES, bucketEndMs, firstWholeBucketMs } from './barAggregation';

const HOUR = 3600;
const DAY = 86_400;
const c = (time: number, open: number, high: number, low: number, close: number) => ({
  time,
  open,
  high,
  low,
  close,
});

describe('4h buckets', () => {
  const four = AGGREGATES['240'];

  it('align to UTC 00/04/08/12/16/20', () => {
    const base = Date.UTC(2026, 11, 3) / 1000;
    expect(four.bucketOf(base)).toBe(base);
    expect(four.bucketOf(base + 3 * HOUR)).toBe(base);
    expect(four.bucketOf(base + 4 * HOUR)).toBe(base + 4 * HOUR);
    expect(four.bucketOf(base + 23 * HOUR)).toBe(base + 20 * HOUR);
  });

  it('read from 1h candles, four per bar', () => {
    expect(four.base).toBe('1h');
    expect(four.factor).toBe(4);
  });
});

describe('weekly buckets', () => {
  const week = AGGREGATES.W;

  it('start on Monday 00:00 UTC (ISO weeks)', () => {
    const monday = Date.UTC(2026, 10, 30) / 1000; // Mon 30 Nov 2026
    expect(new Date(monday * 1000).getUTCDay()).toBe(1);
    expect(week.bucketOf(monday)).toBe(monday);
    expect(week.bucketOf(monday + 4 * DAY + 22 * HOUR)).toBe(monday);
    expect(week.bucketOf(monday + 6 * DAY + 23 * HOUR)).toBe(monday);
    expect(week.bucketOf(monday + 7 * DAY)).toBe(monday + 7 * DAY);
    expect(week.bucketOf(monday - 1)).toBe(monday - 7 * DAY);
  });

  it('read from daily candles', () => {
    expect(week.base).toBe('1day');
    expect(week.factor).toBe(7);
  });
});

describe('aggregateCandles', () => {
  it('first open, highest high, lowest low, last close per bucket', () => {
    const t0 = Date.UTC(2026, 11, 3) / 1000;
    const candles = [
      c(t0, 1.0, 1.2, 0.9, 1.1),
      c(t0 + HOUR, 1.1, 1.5, 1.0, 1.4),
      c(t0 + 2 * HOUR, 1.4, 1.45, 0.8, 1.3),
      c(t0 + 3 * HOUR, 1.3, 1.35, 1.25, 1.33),
      c(t0 + 4 * HOUR, 2.0, 2.1, 1.9, 2.05),
    ];
    expect(aggregateCandles(candles, AGGREGATES['240'].bucketOf)).toEqual([
      c(t0, 1.0, 1.5, 0.8, 1.33),
      c(t0 + 4 * HOUR, 2.0, 2.1, 1.9, 2.05),
    ]);
  });

  it('a bucket with missing candles still opens at the bucket start', () => {
    const t0 = Date.UTC(2026, 11, 3) / 1000;
    const out = aggregateCandles([c(t0 + 2 * HOUR, 1, 2, 0, 1.5)], AGGREGATES['240'].bucketOf);
    expect(out).toEqual([c(t0, 1, 2, 0, 1.5)]);
  });

  it('is empty for no candles', () => {
    expect(aggregateCandles([], AGGREGATES.W.bucketOf)).toEqual([]);
  });
});

describe('bucketEndMs', () => {
  it('is the last millisecond of the bucket holding the time', () => {
    const t0 = Date.UTC(2026, 11, 3);
    expect(bucketEndMs(AGGREGATES['240'], t0 + 1000)).toBe(t0 + 4 * HOUR * 1000 - 1);
  });
});

describe('firstWholeBucketMs', () => {
  const MS_HOUR = HOUR * 1000;

  it('keeps a time already on a bucket start', () => {
    const start = Date.UTC(2026, 11, 3, 8);
    expect(firstWholeBucketMs(AGGREGATES['240'], start)).toBe(start);
  });

  it('moves a mid-bucket time up to the next 4h bucket', () => {
    const at = Date.UTC(2026, 11, 3, 9, 30);
    expect(firstWholeBucketMs(AGGREGATES['240'], at)).toBe(Date.UTC(2026, 11, 3, 12));
    expect(firstWholeBucketMs(AGGREGATES['240'], Date.UTC(2026, 11, 3, 8) + 1)).toBe(
      Date.UTC(2026, 11, 3, 8) + 4 * MS_HOUR,
    );
  });

  it('moves a mid-week time up to the next Monday 00:00 UTC', () => {
    const sundayNoon = Date.UTC(2026, 11, 6, 12);
    expect(firstWholeBucketMs(AGGREGATES.W, sundayNoon)).toBe(Date.UTC(2026, 11, 7));
    expect(firstWholeBucketMs(AGGREGATES.W, Date.UTC(2026, 11, 7))).toBe(Date.UTC(2026, 11, 7));
  });
});
