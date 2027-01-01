/**
 * Timeframes the server does not serve, built by merging the candles of one it does:
 * 4 hours from 1h candles; 1 week, 1 month and 1 year from daily candles (ISO weeks from
 * Monday 00:00 UTC, calendar months and years in UTC; the server labels each daily bar with
 * its trading day). Pure: no Vela runtime and no I/O.
 *
 * 4h buckets follow OANDA's session (the chart feed for every symbol, crypto included):
 * 4h from the 17:00 New York session open, so 22/02/06/10/14/18 UTC in winter and
 * 21/01/05/09/13/17 UTC in summer. The DST switch (Sunday 02:00 New York) falls while the
 * market is shut, so no tradable bucket straddles it. Verified 2026-12-30: merging 1h bars
 * on this grid reproduced every OANDA 4h bar as charted on TradingView (~1250 per symbol).
 */
import type { ChartCandle } from '../../../services/candleService';
import { INTERVAL_SECONDS, type ChartInterval } from '../../../utils/priceChartWindow';

export interface Aggregate {
  /** The served interval whose candles are merged (its depth cap and server caps apply). */
  base: ChartInterval;
  /** Unix seconds of the bucket that holds `seconds`. */
  bucketOf: (seconds: number) => number;
  /** Unix seconds of the bucket after the one starting at `start` (months vary in length). */
  nextBucket: (start: number) => number;
  /** Base candles per bucket at most: a bar budget in this timeframe times this. */
  factor: number;
}

const DAY_SECONDS = 86_400;
const FOUR_HOURS = 4 * 3600;
const WEEK_SECONDS = 7 * DAY_SECONDS;
/** 1970-01-01 was a Thursday: the first Monday 00:00 UTC is 4 days later. */
const FIRST_MONDAY = 4 * DAY_SECONDS;

function make(base: ChartInterval, spanSeconds: number, offset = 0): Aggregate {
  return {
    base,
    factor: spanSeconds / INTERVAL_SECONDS[base],
    bucketOf: (s) => Math.floor((s - offset) / spanSeconds) * spanSeconds + offset,
    nextBucket: (start) => start + spanSeconds,
  };
}

/** Days in the longest month: a bar budget in months or years times this many daily candles. */
const LONGEST_MONTH_DAYS = 31;

/** Calendar buckets of `months` months in UTC (1: months, 12: years), from daily candles. */
function calendarMonths(months: number): Aggregate {
  const startOf = (year: number, month: number) => Date.UTC(year, month, 1) / 1000;
  return {
    base: '1day',
    factor: months * LONGEST_MONTH_DAYS,
    bucketOf: (s) => {
      const d = new Date(s * 1000);
      return startOf(d.getUTCFullYear(), Math.floor(d.getUTCMonth() / months) * months);
    },
    nextBucket: (start) => {
      const d = new Date(start * 1000);
      return startOf(d.getUTCFullYear(), d.getUTCMonth() + months);
    },
  };
}

const NEW_YORK = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  hourCycle: 'h23',
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: 'numeric',
  second: 'numeric',
});
const HOUR_SECONDS = 3600;
/** Offsets by UTC hour: New York's offset only ever changes on a whole UTC hour. */
const offsetByHour = new Map<number, number>();
const MAX_CACHED_HOURS = 100_000;

/** New York's UTC offset in seconds (−18000 EST, −14400 EDT) at unix second `s`. */
export function newYorkOffsetSeconds(s: number): number {
  const hour = Math.floor(s / HOUR_SECONDS);
  const cached = offsetByHour.get(hour);
  if (cached !== undefined) return cached;
  const parts = NEW_YORK.formatToParts(new Date(hour * HOUR_SECONDS * 1000));
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((p) => p.type === type)?.value);
  const wallSeconds =
    Date.UTC(part('year'), part('month') - 1, part('day'), part('hour'), part('minute'),
      part('second')) / 1000;
  const offset = wallSeconds - hour * HOUR_SECONDS;
  if (offsetByHour.size >= MAX_CACHED_HOURS) offsetByHour.clear();
  offsetByHour.set(hour, offset);
  return offset;
}

/** New York wall-clock time of the session open (17:00), in seconds into the day. */
const SESSION_OPEN_SECONDS = 17 * HOUR_SECONDS;

/** Start (unix s) of the 4h session bucket holding `s`, counted from 17:00 New York. */
function newYorkSessionBucket(s: number): number {
  const offset = newYorkOffsetSeconds(s);
  const wall = s + offset;
  const fromOpen = Math.floor((wall - SESSION_OPEN_SECONDS) / FOUR_HOURS) * FOUR_HOURS;
  return fromOpen + SESSION_OPEN_SECONDS - offset;
}

/** 4h on OANDA's 17:00 New York session grid. */
export const SESSION_FOUR_HOURS: Aggregate = {
  base: '1h',
  factor: 4,
  bucketOf: newYorkSessionBucket,
  nextBucket: (start) => start + FOUR_HOURS,
};

/** By Vela timeframe: 4h on the session grid, weeks from Monday 00:00 UTC, UTC months/years. */
export const AGGREGATES: Readonly<Record<string, Aggregate>> = {
  '240': SESSION_FOUR_HOURS,
  W: make('1day', WEEK_SECONDS, FIRST_MONDAY),
  M: calendarMonths(1),
  '12M': calendarMonths(12),
};

/** The last millisecond of the bucket that holds `ms`. */
export function bucketEndMs(agg: Aggregate, ms: number): number {
  return agg.nextBucket(agg.bucketOf(Math.floor(ms / 1000))) * 1000 - 1;
}

/** The start of the first whole bucket at or after `ms` (epoch ms in and out). */
export function firstWholeBucketMs(agg: Aggregate, ms: number): number {
  const start = agg.bucketOf(Math.floor(ms / 1000));
  return start * 1000 < ms ? agg.nextBucket(start) * 1000 : start * 1000;
}

/**
 * Ascending candles merged per bucket: the bucket's start time, first open, highest high,
 * lowest low and last close. Input must be ascending.
 */
export function aggregateCandles(
  candles: ChartCandle[],
  bucketOf: (seconds: number) => number,
): ChartCandle[] {
  const out: ChartCandle[] = [];
  for (const candle of candles) {
    const time = bucketOf(candle.time);
    const last = out[out.length - 1];
    if (last && last.time === time) {
      last.high = Math.max(last.high, candle.high);
      last.low = Math.min(last.low, candle.low);
      last.close = candle.close;
    } else {
      const { open, high, low, close } = candle;
      out.push({ time, open, high, low, close });
    }
  }
  return out;
}
