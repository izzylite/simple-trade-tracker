/**
 * What a chart request opens on: symbol, calendar, focused trade and initial window.
 * Pure: "now" and the toolbar's default symbol are passed in.
 */
import type { ChartRequest } from '../../../contexts/ChartDialogContext';
import type { Trade } from '../../../types/dualWrite';
import { anchoredWindow } from '../../../utils/chartHistory';
import { mostTradedChartSymbol } from '../../../utils/defaultChartSymbol';
import { resolveChartSymbol } from '../../../utils/priceChartSymbols';
import {
  dayChartWindow,
  tradeChartWindow,
  type ChartWindow,
} from '../../../utils/priceChartWindow';

export interface ResolvedChartRequest {
  /** Null when the request has no chartable symbol (or the toolbar default is not known). */
  symbol: string | null;
  calendarId: string;
  focusTradeId: string | null;
  window: ChartWindow;
}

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
 * - `{calendarId}`: `defaultSymbol`, 300 one-hour bars ending now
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
      window: tradeChartWindow(trade, nowMs),
    };
  }
  if (isDayRequest(req)) {
    return {
      symbol: mostTradedChartSymbol(req.trades.map((t) => t.tags ?? [])),
      calendarId: req.calendarId,
      focusTradeId: null,
      window: dayChartWindow(req.date, nowMs),
    };
  }
  return {
    symbol: defaultSymbol,
    calendarId: req.calendarId,
    focusTradeId: null,
    window: anchoredWindow(nowMs, '1h', nowMs),
  };
}

/** The full trade objects a request carries: they mark the chart before the query lands. */
export function requestTrades(req: ChartRequest): Trade[] {
  if (isTradeRequest(req)) return [req.trade];
  return isDayRequest(req) ? req.trades : [];
}

/** Middle of a window, in ms. */
export const windowCentreMs = (w: ChartWindow): number => (w.fromMs + w.toMs) / 2;
