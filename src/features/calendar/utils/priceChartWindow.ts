/**
 * Which time window and candle interval a trade's chart shows.
 *
 * Every window returned here satisfies the market-candles request caps: `to > from`,
 * at most 30 days (the server allows 31), and at most 300 bars (the server allows 2000).
 */
import type { Trade } from 'features/calendar/types/dualWrite';
import { getSessionTimeRange, type TradingSession } from 'utils/sessionTimeUtils';

/** Same union as `ChartInterval` in supabase/functions/market-candles/request.ts. */
export type ChartInterval = '1min' | '5min' | '15min' | '30min' | '1h' | '1day';

export const INTERVAL_SECONDS: Record<ChartInterval, number> = {
  '1min': 60,
  '5min': 5 * 60,
  '15min': 15 * 60,
  '30min': 30 * 60,
  '1h': 60 * 60,
  '1day': 24 * 60 * 60,
};

/** Interval names for people, e.g. "Showing 1-hour candles". */
export const CHART_INTERVAL_LABELS: Record<ChartInterval, string> = {
  '1min': '1-minute',
  '5min': '5-minute',
  '15min': '15-minute',
  '30min': '30-minute',
  '1h': '1-hour',
  '1day': 'daily',
};

/** Finest first: chooseInterval takes the first one that fits the bar budget. */
const INTERVALS_FINE_TO_COARSE: ChartInterval[] = ['1min', '5min', '15min', '30min', '1h', '1day'];

export interface ChartWindow {
  fromMs: number;
  toMs: number;
  interval: ChartInterval;
}

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

/** Bars a chart window aims for: the trade chart and each chart-dialog history chunk. */
export const TARGET_BARS = 300;
const MIN_PAD_MS = 30 * MINUTE_MS;
const MAX_PAD_MS = DAY_MS;
/** Under the server's 31-day cap. */
const MAX_SPAN_MS = 30 * DAY_MS;
/** A shorter window can come back empty when the server falls back to 1h candles. */
const MIN_SPAN_MS = HOUR_MS;

type TimeRange = Pick<ChartWindow, 'fromMs' | 'toMs'>;

/** The trade fields that decide its chart window. */
export type TradeTiming = Pick<Trade, 'entry_time' | 'exit_time' | 'session' | 'trade_date'>;

/** Smallest interval whose bar count for `spanMs` fits `maxBars`; '1day' if none does. */
export function chooseInterval(spanMs: number, maxBars: number = TARGET_BARS): ChartInterval {
  const fits = (i: ChartInterval) => Math.ceil(spanMs / (INTERVAL_SECONDS[i] * 1000)) <= maxBars;
  return INTERVALS_FINE_TO_COARSE.find(fits) ?? '1day';
}

/** Unix seconds of the bar that contains `ms` (floored to the interval, UTC-aligned). */
export function snapToBar(ms: number, interval: ChartInterval): number {
  const stepSeconds = INTERVAL_SECONDS[interval];
  return Math.floor(ms / (stepSeconds * 1000)) * stepSeconds;
}

/** The trade, padded by half its length (30 min to 1 day); no exit assumes a 1 h trade. */
function entryExitRange(entryMs: number, exitMs: number | null): TimeRange {
  const endMs = exitMs ?? entryMs + HOUR_MS;
  const padMs = Math.min(Math.max((endMs - entryMs) * 0.5, MIN_PAD_MS), MAX_PAD_MS);
  return { fromMs: entryMs - padMs, toMs: endMs + padMs };
}

function sessionRange(session: string, tradeDate: Date): TimeRange {
  const range = getSessionTimeRange(session as TradingSession, tradeDate);
  return { fromMs: range.start.getTime() - HOUR_MS, toMs: range.end.getTime() + HOUR_MS };
}

/** Local midnight to the next local midnight (23 to 25 h across a DST change). */
function localDayRange(day: Date): TimeRange {
  const [y, m, d] = [day.getFullYear(), day.getMonth(), day.getDate()];
  return { fromMs: new Date(y, m, d).getTime(), toMs: new Date(y, m, d + 1).getTime() };
}

/**
 * Make a range requestable: end no later than now, span 1 h to 30 days. A range that
 * is empty after clamping (a future date) becomes the hour before now.
 */
function toChartWindow(range: TimeRange, nowMs: number): ChartWindow {
  const toMs = Math.min(range.toMs, nowMs);
  const fromMs = Math.min(Math.max(range.fromMs, toMs - MAX_SPAN_MS), toMs - MIN_SPAN_MS);
  return { fromMs, toMs, interval: chooseInterval(toMs - fromMs) };
}

function tradeRange(trade: TradeTiming): TimeRange {
  if (trade.entry_time) {
    return entryExitRange(trade.entry_time.getTime(), trade.exit_time?.getTime() ?? null);
  }
  if (trade.session) return sessionRange(trade.session, trade.trade_date);
  return localDayRange(trade.trade_date);
}

/** The window around a trade: its times, else its session, else its local day. */
export function tradeChartWindow(trade: TradeTiming, nowMs: number): ChartWindow {
  return toChartWindow(tradeRange(trade), nowMs);
}

/**
 * The clock floored to the minute. A window built from it only changes once a minute, so
 * a chart that rebuilds its window on a re-render keeps the same candle cache key.
 */
export function currentMinuteMs(): number {
  return Math.floor(Date.now() / MINUTE_MS) * MINUTE_MS;
}

/** A whole local day, with the end clamped to now. */
export function dayChartWindow(day: Date, nowMs: number): ChartWindow {
  return toChartWindow(localDayRange(day), nowMs);
}
