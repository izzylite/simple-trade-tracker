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
  tradeChartWindow,
  type ChartInterval,
  type ChartWindow,
} from '../../../utils/priceChartWindow';
import { pickFocusTimeframe } from '../vela/chartFocus';
import { firstLoadReachMs } from '../vela/providerWindows';

export interface ResolvedChartRequest {
  /** Null when the request has no chartable symbol (or the toolbar default is not known). */
  symbol: string | null;
  calendarId: string;
  focusTradeId: string | null;
  /** The trade's or day's window; null for the toolbar (it opens on the latest bars). */
  focus: ChartWindow | null;
}

/** What the chart opens on: its first candle size and, when focused, the range to frame. */
export interface InitialView {
  interval: ChartInterval;
  /** Epoch ms. */
  visibleRange?: { from: number; to: number };
}

/** The toolbar's candle size. */
const TOOLBAR_INTERVAL: ChartInterval = '1h';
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
    };
  }
  if (isDayRequest(req)) {
    return {
      symbol: mostTradedChartSymbol(req.trades.map((t) => t.tags ?? [])),
      calendarId: req.calendarId,
      focusTradeId: null,
      focus: dayChartWindow(req.date, nowMs),
    };
  }
  return {
    symbol: defaultSymbol,
    calendarId: req.calendarId,
    focusTradeId: null,
    focus: null,
  };
}

/**
 * The focus centred in at least MIN_FRAME_BARS bars of `interval`, ending no later than now
 * and starting no earlier than the chart's first load reaches (`firstLoadReachMs`). A range
 * cut short by either keeps its width by reaching the other way, so a focus older than that
 * (a daily trade decades back) frames the oldest bars loaded, never an inverted range.
 */
export function framedRange(
  focus: ChartWindow,
  interval: ChartInterval,
  nowMs: number
): { from: number; to: number } {
  const minSpan = MIN_FRAME_BARS * INTERVAL_SECONDS[interval] * 1000;
  const span = Math.max(focus.toMs - focus.fromMs, minSpan);
  const centre = (focus.fromMs + focus.toMs) / 2;
  // Never before the bars the first load brings: Vela frames only what it has.
  const floor = nowMs - firstLoadReachMs(interval);
  const to = Math.min(Math.max(centre + span / 2, floor + span), nowMs);
  return { from: Math.max(to - span, floor), to };
}

/**
 * - trade / day: the finest candle size whose depth reaches the focus and whose ~300 bars
 *   cover it (`pickFocusTimeframe`), framed on the focus
 * - toolbar: 1-hour candles on the latest bars (Vela's default view)
 */
export function initialView(resolved: ResolvedChartRequest, nowMs: number): InitialView {
  const { focus } = resolved;
  if (focus === null) return { interval: TOOLBAR_INTERVAL };
  const interval = pickFocusTimeframe(focus.fromMs, nowMs, focus.toMs);
  return { interval, visibleRange: framedRange(focus, interval, nowMs) };
}

/** The full trade objects a request carries: they mark the chart before the query lands. */
export function requestTrades(req: ChartRequest): Trade[] {
  if (isTradeRequest(req)) return [req.trade];
  return isDayRequest(req) ? req.trades : [];
}
