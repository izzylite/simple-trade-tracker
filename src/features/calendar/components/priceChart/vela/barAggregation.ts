/**
 * Timeframes the server does not serve, built by merging the candles of one it does:
 * 4 hours from 1h candles and 1 week from daily candles (ISO weeks, Monday 00:00 UTC; the
 * server labels each daily bar with its trading day). Pure: no Vela runtime and no I/O.
 *
 * 4h buckets follow the chart feed's session, as TradingView draws them:
 *  - OANDA (FX, metals, indices): 4h from the 17:00 New York session open, so 22/02/06/10/
 *    14/18 UTC in winter and 21/01/05/09/13/17 UTC in summer. The DST switch (Sunday 02:00
 *    New York) falls while the market is shut, so no tradable bucket straddles it.
 *  - Coinbase (crypto, 24x7): 00/04/08/12/16/20 UTC.
 * Verified 2026-12-30 against TradingView's own 4h bars: merging its 1h bars on these
 * grids reproduced every 4h bar (~1250 per symbol, EURUSD / NAS100 / BTCUSD).
 */
import type { ChartCandle } from '../../../services/candleService';
import { INTERVAL_SECONDS, type ChartInterval } from '../../../utils/priceChartWindow';

export interface Aggregate {
  /** The served interval whose candles are merged (its depth cap and server caps apply). */
  base: ChartInterval;
  /** Unix seconds of the bucket that holds `seconds`. */
  bucketOf: (seconds: number) => number;
  /** Bucket length in seconds. */
  spanSeconds: number;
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
    spanSeconds,
    factor: spanSeconds / INTERVAL_SECONDS[base],
    bucketOf: (s) => Math.floor((s - offset) / spanSeconds) * spanSeconds + offset,
  };
}

/** By Vela timeframe, on UTC grids (the 4h one is crypto's; see aggregateFor). */
export const AGGREGATES: Readonly<Record<string, Aggregate>> = {
  '240': make('1h', FOUR_HOURS),
  W: make('1day', WEEK_SECONDS, FIRST_MONDAY),
};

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
  spanSeconds: FOUR_HOURS,
  factor: 4,
  bucketOf: newYorkSessionBucket,
};

/**
 * How a merged timeframe is built for a feed: `sessionAnchored` (OANDA) puts 4h on the
 * New York session grid, otherwise (crypto) on UTC. Undefined for a served timeframe.
 */
export function aggregateFor(timeframe: string, sessionAnchored: boolean): Aggregate | undefined {
  if (!Object.prototype.hasOwnProperty.call(AGGREGATES, timeframe)) return undefined;
  return timeframe === '240' && sessionAnchored ? SESSION_FOUR_HOURS : AGGREGATES[timeframe];
}

/** The last millisecond of the bucket that holds `ms`. */
export function bucketEndMs(agg: Aggregate, ms: number): number {
  return (agg.bucketOf(Math.floor(ms / 1000)) + agg.spanSeconds) * 1000 - 1;
}

/** The start of the first whole bucket at or after `ms` (epoch ms in and out). */
export function firstWholeBucketMs(agg: Aggregate, ms: number): number {
  const startMs = agg.bucketOf(Math.floor(ms / 1000)) * 1000;
  return startMs < ms ? startMs + agg.spanSeconds * 1000 : startMs;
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
