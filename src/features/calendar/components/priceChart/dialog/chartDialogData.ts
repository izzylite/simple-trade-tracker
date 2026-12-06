/**
 * Which trades the chart dialog marks and how they are drawn. Pure.
 */
import { formatCurrency } from 'utils/formatters';
import type { Trade } from '../../../types/dualWrite';
import { resolveChartSymbol } from '../../../utils/priceChartSymbols';
import type { ChartInterval } from '../../../utils/priceChartWindow';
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
 * The trades' drawings, once the chart shows bars (`loaded`); the interval sizes an open
 * position. Levels (position or SL/TP rays) go to the focused trade, else a lone one.
 */
export function chartDialogDrawings(
  trades: Trade[],
  focusTradeId: string | null,
  loaded: boolean,
  interval: ChartInterval,
  colors: TradeDrawingColors
): DrawingSpec[] {
  if (!loaded || trades.length === 0) return NO_DRAWINGS;
  return buildTradeDrawings(trades, focusTradeId, colors, formatCurrency, interval);
}
