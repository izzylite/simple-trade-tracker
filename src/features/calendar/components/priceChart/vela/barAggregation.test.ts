import {
  aggregateCandles,
  aggregateFor,
  AGGREGATES,
  bucketEndMs,
  firstWholeBucketMs,
  newYorkOffsetSeconds,
  SESSION_FOUR_HOURS,
} from './barAggregation';

const HOUR = 3600;
const DAY = 86_400;
const c = (time: number, open: number, high: number, low: number, close: number) => ({
  time,
  open,
  high,
  low,
  close,
});

describe('4h buckets (UTC grid: crypto)', () => {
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

describe('4h buckets (17:00 New York session grid: OANDA)', () => {
  const at = (y: number, m: number, d: number, h: number, min = 0) =>
    Date.UTC(y, m, d, h, min) / 1000;
  const bucket = SESSION_FOUR_HOURS.bucketOf;

  it('reads New York as EST in winter and EDT in summer', () => {
    expect(newYorkOffsetSeconds(at(2026, 11, 3, 12))).toBe(-5 * HOUR);
    expect(newYorkOffsetSeconds(at(2026, 6, 15, 12))).toBe(-4 * HOUR);
  });

  it('winter buckets start 22/02/06/10/14/18 UTC (17:00 EST + 4h steps)', () => {
    expect(bucket(at(2026, 11, 3, 22))).toBe(at(2026, 11, 3, 22));
    expect(bucket(at(2026, 11, 4, 1, 59))).toBe(at(2026, 11, 3, 22));
    expect(bucket(at(2026, 11, 4, 2))).toBe(at(2026, 11, 4, 2));
    expect(bucket(at(2026, 11, 4, 21, 59))).toBe(at(2026, 11, 4, 18));
  });

  it('summer buckets start 21/01/05/09/13/17 UTC (17:00 EDT + 4h steps)', () => {
    expect(bucket(at(2026, 6, 15, 21))).toBe(at(2026, 6, 15, 21));
    expect(bucket(at(2026, 6, 16, 0, 30))).toBe(at(2026, 6, 15, 21));
    expect(bucket(at(2026, 6, 16, 1))).toBe(at(2026, 6, 16, 1));
  });

  it('the Sunday open after a DST switch starts on the new offset', () => {
    // US DST began Sun 2026-03-08: Friday closes on EST, Sunday reopens at 21:00 UTC (EDT).
    expect(bucket(at(2026, 2, 6, 18, 30))).toBe(at(2026, 2, 6, 18));
    expect(bucket(at(2026, 2, 8, 21))).toBe(at(2026, 2, 8, 21));
    expect(bucket(at(2026, 2, 9, 0, 30))).toBe(at(2026, 2, 8, 21));
  });

  it('merges four 1h candles from 22:00 UTC into the winter session bar', () => {
    const t0 = at(2026, 11, 3, 22);
    const hourly = [0, 1, 2, 3, 4].map((i) => c(t0 + i * HOUR, 10 + i, 20 + i, 5 - i, 11 + i));
    expect(aggregateCandles(hourly, bucket)).toEqual([
      c(t0, 10, 23, 2, 14),
      c(t0 + 4 * HOUR, 14, 24, 1, 15),
    ]);
  });

  it('aggregateFor picks the session grid only for a session-anchored 4h', () => {
    expect(aggregateFor('240', true)).toBe(SESSION_FOUR_HOURS);
    expect(aggregateFor('240', false)).toBe(AGGREGATES['240']);
    expect(aggregateFor('W', true)).toBe(AGGREGATES.W);
    expect(aggregateFor('60', true)).toBeUndefined();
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
