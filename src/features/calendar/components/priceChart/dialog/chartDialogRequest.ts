/**
 * What a chart request opens on: symbol, calendar, focused trade, and the chart's first
 * candle size and framed range. Pure: "now" and the toolbar's default symbol are passed in.
 */
import type { ChartRequest } from '../../../contexts/ChartDialogContext';
import type { Trade } from '../../../types/dualWrite';
import { mostTradedChartSymbol } from '../../../utils/defaultChartSymbol';
import { resolveChartSymbol } from '../../../utils/priceChartSymbols';
import {
  dayChartWindow,
  INTERVAL_SECONDS,
  localDayEndMs,
  tradeChartWindow,
  type ChartInterval,
  type ChartWindow,
} from '../../../utils/priceChartWindow';
import { pickFocusTimeframe } from '../vela/chartFocus';
import { fromVelaTimeframe, timeframeSeconds, toVelaTimeframe } from '../vela/velaAdapter';
import { NO_VIEW_PREFS, type DrawingsScope, type ViewPrefs } from '../vela/chartMemoryDoc';
import { firstLoadFloorMs } from '../vela/providerWindows';

export interface ResolvedChartRequest {
  /** Null when the request has no chartable symbol (or the toolbar default is not known). */
  symbol: string | null;
  calendarId: string;
  focusTradeId: string | null;
  /** The trade's or day's window; null for the toolbar (it opens on the latest bars). */
  focus: ChartWindow | null;
  /**
   * Where the chart's history ends (epoch ms): the end of the trade's or day's local day, so
   * a past trade is reviewed without what came after it. Null when that is still to come
   * (today) and for the toolbar: the chart runs to now, live.
   */
  endMs: number | null;
}

/** What the chart opens on: its first candle size and, when focused, the range to frame. */
export interface InitialView {
  interval: ChartInterval;
  /** Epoch ms. */
  visibleRange?: { from: number; to: number };
  /** Where the chart's history ends (epoch ms); absent: now, live. */
  endMs?: number;
  /** The Vela timeframe it opens on ('240' for 4h, etc.); `interval` is its base. */
  timeframe: string;
}

/** The toolbar's candle size without a saved preference. */
const TOOLBAR_INTERVAL: ChartInterval = '1h';
/** A preferred timeframe frames a trade or day only within this many of its bars. */
export const MAX_PREFERRED_FRAME_BARS = 2000;
/** Room kept before a focus, as the automatic pick keeps (chartFocus). */
const FOCUS_MARGIN_MS = 24 * 60 * 60 * 1000;
/** The fewest bars a focused view frames, so a short trade on coarse candles has context. */
export const MIN_FRAME_BARS = 60;

export const isTradeRequest = (req: ChartRequest): req is { trade: Trade } => 'trade' in req;

export const isDayRequest = (
  req: ChartRequest
): req is { date: Date; trades: Trade[]; calendarId: string } => 'date' in req;

/** A toolbar request: no trade or day, so it needs the calendar's default symbol. */
export const isToolbarRequest = (req: ChartRequest): req is { calendarId: string } =>
  !isTradeRequest(req) && !isDayRequest(req);

/**
 * - `{trade}`: its first chartable Asset tag, its own calendar, the window around it
 * - `{date, trades}`: the day's most-traded chartable symbol, the day's window
 * - `{calendarId}`: `defaultSymbol`, no focus
 *
 * A trade's chart ends with the local day it closed in (its exit, else entry, else date),
 * so a trade held past midnight still shows its exit; a day's chart ends with that day.
 */
export function resolveChartRequest(
  req: ChartRequest,
  nowMs: number,
  defaultSymbol: string | null
): ResolvedChartRequest {
  if (isTradeRequest(req)) {
    const { trade } = req;
    return {
      symbol: resolveChartSymbol(trade.tags),
      calendarId: trade.calendar_id,
      focusTradeId: trade.id,
      focus: tradeChartWindow(trade, nowMs),
      endMs: pastOrNull(localDayEndMs(trade.exit_time ?? trade.entry_time ?? trade.trade_date), nowMs),
    };
  }
  if (isDayRequest(req)) {
    return {
      symbol: mostTradedChartSymbol(req.trades.map((t) => t.tags ?? [])),
      calendarId: req.calendarId,
      focusTradeId: null,
      focus: dayChartWindow(req.date, nowMs),
      endMs: pastOrNull(localDayEndMs(req.date), nowMs),
    };
  }
  return {
    symbol: defaultSymbol,
    calendarId: req.calendarId,
    focusTradeId: null,
    focus: null,
    endMs: null,
  };
}

/** `endMs` when it has passed; null when it is still to come (the chart then runs live). */
const pastOrNull = (endMs: number, nowMs: number): number | null => (endMs < nowMs ? endMs : null);

/**
 * The focus centred in at least MIN_FRAME_BARS bars of `interval`, ending no later than the
 * chart's history (`endMs`, default now) and starting no earlier than its first load reaches
 * (`firstLoadFloorMs`). A range
 * cut short by either keeps its width by reaching the other way, so a focus older than that
 * (a daily trade decades back) frames the oldest bars loaded, never an inverted range.
 */
export function framedRange(
  focus: ChartWindow,
  interval: ChartInterval,
  nowMs: number,
  endMs: number = nowMs,
  barSeconds: number = INTERVAL_SECONDS[interval],
  frameBars: number = MIN_FRAME_BARS
): { from: number; to: number } {
  const minSpan = frameBars * barSeconds * 1000;
  const span = Math.max(focus.toMs - focus.fromMs, minSpan);
  const centre = (focus.fromMs + focus.toMs) / 2;
  // Never before the bars the first load brings: Vela frames only what it has.
  const floor = firstLoadFloorMs(interval, nowMs, endMs, barSeconds);
  const to = Math.min(Math.max(centre + span / 2, floor + span), endMs);
  return { from: Math.max(to - span, floor), to };
}

/** `timeframe` with its base interval and bar length; null when the chart does not offer it. */
function candlesOf(timeframe: string | null) {
  if (timeframe === null) return null;
  const interval = fromVelaTimeframe(timeframe);
  const seconds = timeframeSeconds(timeframe);
  return interval && seconds ? { timeframe, interval, seconds } : null;
}

/** True when `candles` reach the focus with a day to spare and frame it within the bar budget. */
function framesFocus(
  candles: NonNullable<ReturnType<typeof candlesOf>>,
  focus: ChartWindow,
  nowMs: number,
  endMs: number
): boolean {
  const bars = (focus.toMs - focus.fromMs) / (candles.seconds * 1000);
  const floor = firstLoadFloorMs(candles.interval, nowMs, endMs, candles.seconds);
  return bars <= MAX_PREFERRED_FRAME_BARS && floor <= focus.fromMs - FOCUS_MARGIN_MS;
}

/** The latest `bars` candles of `seconds` each, ending at `endMs`: the toolbar's saved zoom. */
const latestBars = (bars: number, seconds: number, endMs: number) => ({
  from: endMs - bars * seconds * 1000,
  to: endMs,
});

/**
 * The user's saved view (`prefs`): the preferred timeframe (a Vela timeframe) when it serves,
 * else:
 * - trade / day: the finest candle size whose depth reaches the focus and whose ~300 bars
 *   cover it (`pickFocusTimeframe`); a preference is kept when it reaches the focus and frames
 *   it in at most MAX_PREFERRED_FRAME_BARS bars. Framed on the focus, history ending at `endMs`.
 * - toolbar: 1-hour candles on the latest bars (Vela's default view)
 * and the saved zoom (`visibleBars` candles across): the toolbar's latest bars, or a focus
 * framed that wide (wider when the focus does not fit).
 */
export function initialView(
  resolved: ResolvedChartRequest,
  nowMs: number,
  prefs: ViewPrefs = NO_VIEW_PREFS
): InitialView {
  const { focus, endMs } = resolved;
  const wanted = candlesOf(prefs.timeframe);
  const bars = prefs.visibleBars;
  if (focus === null) {
    const candles = wanted ?? candlesOf(toVelaTimeframe(TOOLBAR_INTERVAL))!;
    const view = { interval: candles.interval, timeframe: candles.timeframe };
    return bars === null ? view : { ...view, visibleRange: latestBars(bars, candles.seconds, nowMs) };
  }
  const historyEndMs = endMs ?? nowMs;
  const kept = wanted && framesFocus(wanted, focus, nowMs, historyEndMs) ? wanted : null;
  const interval = kept?.interval ?? pickFocusTimeframe(focus.fromMs, nowMs, focus.toMs, historyEndMs);
  const timeframe = kept?.timeframe ?? toVelaTimeframe(interval);
  const visibleRange = framedRange(
    focus,
    interval,
    nowMs,
    historyEndMs,
    kept?.seconds,
    bars ?? MIN_FRAME_BARS
  );
  return endMs === null
    ? { interval, timeframe, visibleRange }
    : { interval, timeframe, visibleRange, endMs };
}

const pad2 = (n: number) => String(n).padStart(2, '0');

/** `day` as its local calendar date, `YYYY-MM-DD`. */
export const localDateKey = (day: Date) =>
  `${day.getFullYear()}-${pad2(day.getMonth() + 1)}-${pad2(day.getDate())}`;

/** Which saved drawings the chart keeps: the trade's, the day's, or (toolbar) per symbol. */
export function drawingsScopeOf(req: ChartRequest): DrawingsScope {
  if (isTradeRequest(req)) return { kind: 'trade', tradeId: req.trade.id };
  if (isDayRequest(req)) return { kind: 'day', day: localDateKey(req.date) };
  return { kind: 'symbol' };
}

/** The full trade objects a request carries: they mark the chart before the query lands. */
export function requestTrades(req: ChartRequest): Trade[] {
  if (isTradeRequest(req)) return [req.trade];
  return isDayRequest(req) ? req.trades : [];
}
