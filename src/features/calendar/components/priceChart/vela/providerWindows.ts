/**
 * Request windows for the Vela market-candles provider. Pure: no Vela runtime and no I/O.
 *
 * Vela asks for "bars up to `to`, at most `limit`, not before `from`"; the server answers
 * one bounded window at a time. These helpers cut those windows inside the server caps
 * (see chartHistory's maxWindowMs/SERVER_MAX_BARS) and inside a per-timeframe depth cap
 * that bounds how far back one chart can pull history, and so how many credits it spends.
 */
import type { ChartCandle } from '../../../services/candleService';
import { chunkSpanMs, SERVER_MAX_BARS } from '../../../utils/chartHistory';
import { DAY_MS, type ChartInterval, type ChartWindow } from '../../../utils/priceChartWindow';

/** How far back from now one chart may fetch, per candle size. */
export const DEPTH_CAP_MS: Record<ChartInterval, number> = {
  '1min': 7 * DAY_MS,
  '5min': 31 * DAY_MS,
  '15min': 93 * DAY_MS,
  '30min': 186 * DAY_MS,
  '1h': 365 * DAY_MS,
  '1day': 3650 * DAY_MS,
};

/** The oldest time a chart of `interval` may fetch. */
export function depthFloorMs(interval: ChartInterval, nowMs: number): number {
  return nowMs - DEPTH_CAP_MS[interval];
}

/**
 * The widest window the server accepts that ends at `toMs` and starts no earlier than
 * `lowerMs`; null once `toMs` has reached `lowerMs` (nothing left to ask for).
 */
export function windowEndingAt(
  toMs: number,
  interval: ChartInterval,
  lowerMs: number,
): ChartWindow | null {
  if (toMs <= lowerMs) return null;
  const fromMs = Math.max(toMs - chunkSpanMs(interval, SERVER_MAX_BARS), lowerMs);
  return { fromMs, toMs, interval };
}

/**
 * Ascending candles inside `[fromMs, toMs]` (ms bounds; candle times are unix seconds),
 * keeping the newest `limit`.
 */
export function clipCandles(
  candles: ChartCandle[],
  fromMs: number | undefined,
  toMs: number,
  limit: number,
): ChartCandle[] {
  const inRange = candles.filter(
    (c) => c.time * 1000 <= toMs && (fromMs === undefined || c.time * 1000 >= fromMs),
  );
  return inRange.length > limit ? inRange.slice(inRange.length - limit) : inRange;
}
