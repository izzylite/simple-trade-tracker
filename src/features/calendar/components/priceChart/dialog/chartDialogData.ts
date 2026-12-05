/**
 * Which trades the chart dialog marks and how they are drawn. Pure.
 */
import { formatCurrency } from 'utils/formatters';
import type { Trade } from '../../../types/dualWrite';
import { resolveChartSymbol } from '../../../utils/priceChartSymbols';
import type { ChartInterval, ChartWindow } from '../../../utils/priceChartWindow';
import {
  buildTradeDrawings,
  type DrawingSpec,
  type TradeDrawingColors,
} from '../vela/tradeDrawings';

const NO_DRAWINGS: DrawingSpec[] = [];

/**
 * The trades to mark on `symbol`: the lean query's rows, with the request's own full trade
 * objects (on that symbol) laid over them by id, so a focused trade is marked even before
 * the query returns.
 */
export function chartDialogTrades(seeds: Trade[], lean: Trade[], symbol: string | null): Trade[] {
  if (symbol === null) return [];
  const byId = new Map(lean.map((t) => [t.id, t]));
  seeds.filter((t) => resolveChartSymbol(t.tags) === symbol).forEach((t) => byId.set(t.id, t));
  return Array.from(byId.values());
}

/**
 * The trades' drawings, once candles are on the chart (the served interval sizes an open
 * position). Levels (position or SL/TP rays) go to the focused trade, else a lone one.
 */
export function chartDialogDrawings(
  trades: Trade[],
  focusTradeId: string | null,
  hasCandles: boolean,
  interval: ChartInterval | null,
  colors: TradeDrawingColors
): DrawingSpec[] {
  if (interval === null || !hasCandles) return NO_DRAWINGS;
  return buildTradeDrawings(trades, focusTradeId, colors, formatCurrency, interval);
}

/** One key per initial window: the chart fits once per key and holds still on prepends. */
export const chartFitKey = (symbol: string, w: ChartWindow): string =>
  `${symbol}|${w.interval}|${w.fromMs}|${w.toMs}`;
