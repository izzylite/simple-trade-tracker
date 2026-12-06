/**
 * Window, merge and paging rules for the chart dialog's scroll-back history.
 *
 * Pure functions only: the paged-history hook owns the fetching and state, these decide
 * which window to ask for and when to stop. Candle `time` is unix seconds; windows are ms.
 */
import type { ChartCandle } from 'features/calendar/services/candleService';
import {
  DAY_MS,
  HOUR_MS,
  INTERVAL_SECONDS,
  TARGET_BARS,
  type ChartInterval,
  type ChartWindow,
} from './priceChartWindow';

/** Bars in the initial window and in each pan-back chunk. */
export const HISTORY_CHUNK_BARS = TARGET_BARS;

/** The server's per-request bar cap; also the probe size after an empty chunk. */
export const SERVER_MAX_BARS = 2000;

/** Empty chunks in a row (market closed) before paging gives up. */
const MAX_EMPTY_CHUNKS = 3;
/** Calendar days of emptiness before paging gives up, whatever the chunk size. */
const MAX_EMPTY_SPAN_MS = 14 * DAY_MS;

/**
 * Per-request span cap. Mirrors MAX_WINDOW_MS_BY_INTERVAL in
 * supabase/functions/market-candles/request.ts (a Deno file, so it cannot be imported):
 * 31 days intraday, 730 days for daily bars.
 */
export function maxWindowMs(interval: ChartInterval): number {
  return interval === '1day' ? 730 * DAY_MS : 31 * DAY_MS;
}

/** `bars` of `interval` (≤ 2000), clamped to the server span cap and to at least one hour. */
export function chunkSpanMs(interval: ChartInterval, bars: number = HISTORY_CHUNK_BARS): number {
  const barsMs = Math.min(bars, SERVER_MAX_BARS) * INTERVAL_SECONDS[interval] * 1000;
  return Math.min(Math.max(barsMs, HOUR_MS), maxWindowMs(interval));
}

/** 300 bars ending at `endMs`, or at now if `endMs` is in the future. */
export function anchoredWindow(endMs: number, interval: ChartInterval, nowMs: number): ChartWindow {
  const toMs = Math.min(endMs, nowMs);
  return { fromMs: toMs - chunkSpanMs(interval), toMs, interval };
}

/** 300 bars centred on `centreMs`, shifted left when the right half would pass now. */
export function centredWindow(
  centreMs: number,
  interval: ChartInterval,
  nowMs: number,
): ChartWindow {
  const spanMs = chunkSpanMs(interval);
  const toMs = Math.min(centreMs + spanMs / 2, nowMs);
  return { fromMs: toMs - spanMs, toMs, interval };
}

/**
 * The `bars` (default 300) before the oldest bar loaded (`oldestBarSec`, unix seconds),
 * clamped to the server caps. After an empty chunk the caller probes with
 * SERVER_MAX_BARS so a closed market is crossed in fewer requests. The window ends AT
 * that bar and the server treats `to` as inclusive, so the response can repeat the
 * oldest bar: callers drop candles with `time >= oldestBarSec`.
 */
export function previousChunkWindow(
  oldestBarSec: number,
  interval: ChartInterval,
  bars: number = HISTORY_CHUNK_BARS,
): ChartWindow {
  const toMs = oldestBarSec * 1000;
  return { fromMs: toMs - chunkSpanMs(interval, bars), toMs, interval };
}

/** Ascending candles, one per `time`; where both sides have a time, `current` wins. */
export function mergeCandles(older: ChartCandle[], current: ChartCandle[]): ChartCandle[] {
  const byTime = new Map<number, ChartCandle>();
  [...older, ...current].forEach((c) => byTime.set(c.time, c));
  return Array.from(byTime.values()).sort((a, b) => a.time - b.time);
}

export type PagingStop = 'none' | 'exhausted' | 'interval-limit';

/** Consecutive empty pan-back chunks and the calendar time they covered. */
export interface EmptyRun {
  chunks: number;
  spanMs: number;
}

/** Extend the run by an empty chunk; any candles end it. */
export function nextEmptyRun(run: EmptyRun, chunk: ChartWindow, candles: ChartCandle[]): EmptyRun {
  if (candles.length > 0) return { chunks: 0, spanMs: 0 };
  return { chunks: run.chunks + 1, spanMs: run.spanMs + (chunk.toMs - chunk.fromMs) };
}

/**
 * Whether to stop paging back. A served interval that differs from the requested one
 * (the server fell back to 1h) must never be merged, so it wins; otherwise stop once
 * the empty run is long enough that older data is not coming (a weekend alone is not).
 */
export function pagingStop(
  requested: ChartInterval,
  served: ChartInterval,
  run: EmptyRun,
): PagingStop {
  if (served !== requested) return 'interval-limit';
  const exhausted = run.chunks >= MAX_EMPTY_CHUNKS || run.spanMs >= MAX_EMPTY_SPAN_MS;
  return exhausted ? 'exhausted' : 'none';
}
