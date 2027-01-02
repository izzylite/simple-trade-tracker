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
import {
  DAY_MS,
  INTERVAL_SECONDS,
  type ChartInterval,
  type ChartWindow,
} from '../../../utils/priceChartWindow';

/**
 * How far back from now one chart may fetch, per candle size: where scrolling left stops
 * (scrollBackfill). OANDA has years at every interval; these bound the shared candle cache
 * (~20 bytes per candle, rows unread for 90 days are purged) and one chart's request burst.
 * '240' and 'W' are built from 1h and daily candles, so they share those caps.
 */
export const DEPTH_CAP_MS: Record<ChartInterval, number> = {
  '1min': 31 * DAY_MS,
  '5min': 365 * DAY_MS,
  '15min': 2 * 365 * DAY_MS,
  '30min': 3 * 365 * DAY_MS,
  '1h': 5 * 365 * DAY_MS,
  '1day': 20 * 365 * DAY_MS,
};

/**
 * Vela's largest single load, and so the furthest back a chart's first load can reach: the
 * focus picks its candle size within it (chartFocus), and firstLoadBars never asks for more.
 */
export const FIRST_LOAD_MAX_BARS = 5000;

/**
 * Bars a chart loads first when it opens on recent candles, counted back from now. A Pine
 * script runs over every loaded bar, so this sets how long a chart's scripts take to draw
 * (the ICT sessions script: ~2 s for 2500 bars, ~4 s for 5000). Scrolling left deepens it
 * (scrollBackfill); nothing older is loaded before.
 */
export const FIRST_LOAD_BARS = 2500;

/** Bars loaded before a framed window's start, so indicators have history leading into it. */
export const FIRST_LOAD_LEAD_BARS = 500;

/**
 * How far back from now a chart's first load can surely reach: FIRST_LOAD_MAX_BARS bars of
 * `interval` end to end, within the depth cap. Markets close at weekends, so the real reach
 * is longer; a view framed inside this one always has its bars loaded (see firstLoadBars).
 */
export function firstLoadReachMs(interval: ChartInterval): number {
  return Math.min(DEPTH_CAP_MS[interval], FIRST_LOAD_MAX_BARS * INTERVAL_SECONDS[interval] * 1000);
}

/**
 * The oldest time a chart whose history ends at `endMs` (now, or a past trade's day) can
 * frame: FIRST_LOAD_MAX_BARS bars back from `endMs`, and never past the depth cap, which is
 * counted from now. With `endMs` = now it is `nowMs - firstLoadReachMs(interval)`. A merged
 * timeframe (4h, 1W, …) passes its own bar length as `barSeconds`; `interval` is its base.
 */
export function firstLoadFloorMs(
  interval: ChartInterval,
  nowMs: number,
  endMs: number = nowMs,
  barSeconds: number = INTERVAL_SECONDS[interval],
): number {
  const reachFloor = endMs - FIRST_LOAD_MAX_BARS * barSeconds * 1000;
  return Math.max(reachFloor, depthFloorMs(interval, nowMs));
}

/**
 * Bars a chart's first load asks for, counted back from where its history ends (`endMs`: now,
 * or a past trade's day): FIRST_LOAD_BARS, or enough more to reach `fromMs` (the start of
 * the window it opens framed on) plus FIRST_LOAD_LEAD_BARS, up to FIRST_LOAD_MAX_BARS.
 * Counted end to end in time, so weekends only make the reach longer. `barSeconds`: the bar
 * length, for a merged timeframe whose `interval` is its base.
 */
export function firstLoadBars(
  interval: ChartInterval,
  fromMs: number | undefined,
  endMs: number,
  barSeconds: number = INTERVAL_SECONDS[interval],
): number {
  if (fromMs === undefined) return FIRST_LOAD_BARS;
  const toReach = Math.ceil(Math.max(endMs - fromMs, 0) / (barSeconds * 1000));
  return Math.min(Math.max(toReach + FIRST_LOAD_LEAD_BARS, FIRST_LOAD_BARS), FIRST_LOAD_MAX_BARS);
}

/** The oldest time a chart of `interval` may fetch. */
export function depthFloorMs(interval: ChartInterval, nowMs: number): number {
  return nowMs - DEPTH_CAP_MS[interval];
}

/**
 * The server-sized window that holds `toMs` (a moment exactly on a boundary belongs to the
 * window before it), on a fixed grid of `chunkSpanMs` from the epoch, so the same stretch of
 * history is always asked for with the same window and the candle cache can answer it. It
 * starts no earlier than `lowerMs` and ends no later than `nowMs`; null once `toMs` has
 * reached `lowerMs` (nothing left to ask for). The next older window is the one ending at
 * this one's `fromMs`. Its candles may run past `toMs`: callers clip.
 */
export function windowEndingAt(
  toMs: number,
  interval: ChartInterval,
  lowerMs: number,
  nowMs: number,
): ChartWindow | null {
  if (toMs <= lowerMs) return null;
  const span = chunkSpanMs(interval, SERVER_MAX_BARS);
  const startMs = Math.floor((toMs - 1) / span) * span;
  return {
    fromMs: Math.max(startMs, lowerMs),
    toMs: Math.min(startMs + span, Math.max(nowMs, toMs)),
    interval,
  };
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
