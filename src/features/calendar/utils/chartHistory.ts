/**
 * Server request caps and the candle merge the chart's data provider builds on.
 *
 * Pure functions only. Candle `time` is unix seconds; spans are ms.
 */
import type { ChartCandle } from 'features/calendar/services/candleService';
import { DAY_MS, HOUR_MS, INTERVAL_SECONDS, type ChartInterval } from './priceChartWindow';

/** The server's per-request bar cap. */
export const SERVER_MAX_BARS = 2000;

/**
 * Per-request span cap. Mirrors MAX_WINDOW_MS_BY_INTERVAL in
 * supabase/functions/market-candles/request.ts (a Deno file, so it cannot be imported):
 * 31 days intraday, 730 days for daily bars.
 */
export function maxWindowMs(interval: ChartInterval): number {
  return interval === '1day' ? 730 * DAY_MS : 31 * DAY_MS;
}

/** `bars` of `interval` (≤ 2000), clamped to the server span cap and to at least one hour. */
export function chunkSpanMs(interval: ChartInterval, bars: number): number {
  const barsMs = Math.min(bars, SERVER_MAX_BARS) * INTERVAL_SECONDS[interval] * 1000;
  return Math.min(Math.max(barsMs, HOUR_MS), maxWindowMs(interval));
}

/** Ascending candles, one per `time`; where both sides have a time, `current` wins. */
export function mergeCandles(older: ChartCandle[], current: ChartCandle[]): ChartCandle[] {
  const byTime = new Map<number, ChartCandle>();
  [...older, ...current].forEach((c) => byTime.set(c.time, c));
  return Array.from(byTime.values()).sort((a, b) => a.time - b.time);
}
