/**
 * Which trades the chart dialog marks and which price lines it draws. Pure.
 */
import { formatCurrency } from 'utils/formatters';
import type { Trade } from '../../../types/dualWrite';
import { resolveChartSymbol } from '../../../utils/priceChartSymbols';
import {
  buildChartOverlays,
  buildTradeOverlays,
  type TradeOverlays,
} from '../../../utils/priceChartOverlays';
import type { ChartInterval, ChartWindow } from '../../../utils/priceChartWindow';

const NO_OVERLAYS: TradeOverlays = { markers: [], priceLines: [] };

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
 * Every trade's markers, each on its candle. Entry/exit/SL/TP lines for the focused trade
 * when it is on the chart, else only when exactly one trade is (several would clutter it).
 */
export function chartDialogOverlays(
  trades: Trade[],
  focusTradeId: string | null,
  candles: ReadonlyArray<{ time: number }>,
  interval: ChartInterval | null
): TradeOverlays {
  if (interval === null || candles.length === 0) return NO_OVERLAYS;
  const overlays = buildChartOverlays(trades, candles, interval, formatCurrency);
  const focus = focusTradeId === null ? undefined : trades.find((t) => t.id === focusTradeId);
  if (!focus) return overlays;
  return { ...overlays, priceLines: buildTradeOverlays(focus, formatCurrency).priceLines };
}

/** One key per initial window: the chart fits once per key and holds still on prepends. */
export const chartFitKey = (symbol: string, w: ChartWindow): string =>
  `${symbol}|${w.interval}|${w.fromMs}|${w.toMs}`;
