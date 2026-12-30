/**
 * Timeframes the server does not serve, built by merging the candles of one it does:
 * 4 hours from 1h candles (buckets at 00/04/08/12/16/20 UTC) and 1 week from daily
 * candles (ISO weeks, Monday 00:00 UTC). Pure: no Vela runtime and no I/O.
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

/** By Vela timeframe. */
export const AGGREGATES: Readonly<Record<string, Aggregate>> = {
  '240': make('1h', FOUR_HOURS),
  W: make('1day', WEEK_SECONDS, FIRST_MONDAY),
};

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
