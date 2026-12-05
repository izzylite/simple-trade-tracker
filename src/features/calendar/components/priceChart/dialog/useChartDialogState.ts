/**
 * Everything the chart dialog shows, for one request: the symbol and window (the
 * request's, until the user picks another symbol or candle size), the paged candle
 * history, the trades drawn on it, and the Fib tool.
 *
 * The dialog mounts once per request (the provider keys it), so "now" is read once.
 */
import { useEffect, useMemo, useState } from 'react';
import { useTheme } from '@mui/material/styles';
import type { Vela } from '@luxalgo/vela';
import { logger } from 'utils/logger';
import type { ChartRequest } from '../../../contexts/ChartDialogContext';
import { useCandleHistory, type CandleHistory } from '../../../hooks/useCandleHistory';
import { useChartTrades } from '../../../hooks/useChartTrades';
import { getTradeRepository } from '../../../services/calendarService';
import { centredWindow } from '../../../utils/chartHistory';
import { DEFAULT_CHART_SYMBOL, pickDefaultChartSymbol } from '../../../utils/defaultChartSymbol';
import { pricePrecision } from '../../../utils/priceChartSymbols';
import {
  currentMinuteMs,
  DAY_MS,
  type ChartInterval,
  type ChartWindow,
} from '../../../utils/priceChartWindow';
import { getPriceChartColors } from '../priceChartStyle';
import { useTradeDrawings } from '../vela/useTradeDrawings';
import { useVelaFib, type FibTool } from '../vela/useVelaFib';
import { chartDialogDrawings, chartDialogTrades, chartFitKey } from './chartDialogData';
import {
  isToolbarRequest,
  requestTrades,
  resolveChartRequest,
  windowCentreMs,
  type ResolvedChartRequest,
} from './chartDialogRequest';

/** How far back the toolbar looks for the calendar's most-traded symbol. */
const DEFAULT_SYMBOL_LOOKBACK_MS = 90 * DAY_MS;
/** Unused while there is no symbol (nothing is drawn); any valid value will do. */
const DEFAULT_PRECISION = 2;

export interface ChartDialogState {
  symbol: string | null;
  /** A toolbar request whose default symbol is still loading. */
  awaitingSymbol: boolean;
  /** The window (and interval) requested; `history.servedInterval` may differ. */
  chartWindow: ChartWindow;
  history: CandleHistory;
  tradesError: string | null;
  fitKey: string | null;
  precision: number;
  fib: FibTool;
  /** The chart exists, so Fib can be drawn. */
  fibReady: boolean;
  /** VelaChart's `onChartReady`: the chart once created, null once destroyed. */
  setApi(chart: Vela | null): void;
  changeSymbol(symbol: string): void;
  changeInterval(interval: ChartInterval): void;
  onNearStart(): void;
}

/** Toolbar requests: the calendar's most-traded symbol of the last 90 days, else EURUSD. */
function useToolbarDefaultSymbol(request: ChartRequest, nowMs: number): string | null {
  const calendarId = isToolbarRequest(request) ? request.calendarId : null;
  const [loaded, setLoaded] = useState<string | null>(null);
  useEffect(() => {
    if (calendarId === null) return;
    let live = true;
    getTradeRepository()
      .getRecentTradeTags(calendarId, new Date(nowMs - DEFAULT_SYMBOL_LOOKBACK_MS))
      .then(pickDefaultChartSymbol, (err) => {
        logger.warn('Chart default symbol: recent trades failed, using the fallback', err);
        return DEFAULT_CHART_SYMBOL;
      })
      .then((symbol) => {
        if (live) setLoaded(symbol);
      });
    return () => {
      live = false;
    };
  }, [calendarId, nowMs]);
  return loaded;
}

/** Centre of the visible time range in ms, or null without a chart or data. */
function visibleCentreMs(chart: Vela | null): number | null {
  const range = chart?.getVisibleRange(); // epoch ms
  return range ? (range.from + range.to) / 2 : null;
}

interface PickedView {
  symbol: string;
  window: ChartWindow;
}

/** The request's symbol and window until the user picks another symbol or candle size. */
function useChartView(resolved: ResolvedChartRequest, nowMs: number) {
  const [picked, setPicked] = useState<PickedView | null>(null);
  const symbol = picked?.symbol ?? resolved.symbol;
  const chartWindow = picked?.window ?? resolved.window;
  // Keep the focused trade in the middle; without one, the middle of what is on screen.
  const centreMs = (chart: Vela | null) =>
    resolved.focusTradeId !== null
      ? windowCentreMs(resolved.window)
      : visibleCentreMs(chart) ?? windowCentreMs(chartWindow);
  const select = (next: string, interval: ChartInterval, chart: Vela | null) =>
    setPicked({ symbol: next, window: centredWindow(centreMs(chart), interval, nowMs) });
  return { symbol, chartWindow, select };
}

/** Drawing specs for the request's and the queried trades over the loaded candles. */
function useDialogDrawings(
  request: ChartRequest,
  resolved: ResolvedChartRequest,
  symbol: string | null,
  history: CandleHistory,
  toMs: number
) {
  const theme = useTheme();
  const first = history.candles[0];
  const fromMs = first ? first.time * 1000 : null;
  const lean = useChartTrades(resolved.calendarId, symbol, fromMs, fromMs === null ? null : toMs);
  const seeds = useMemo(() => requestTrades(request), [request]);
  const trades = useMemo(() => chartDialogTrades(seeds, lean.trades, symbol), [
    seeds, lean.trades, symbol,
  ]);
  const { focusTradeId } = resolved;
  const { servedInterval } = history;
  const hasCandles = first !== undefined;
  const drawings = useMemo(() => {
    const { tone, entry } = getPriceChartColors(theme);
    const colors = { ...tone, neutral: entry };
    return chartDialogDrawings(trades, focusTradeId, hasCandles, servedInterval, colors);
  }, [trades, focusTradeId, hasCandles, servedInterval, theme]);
  return { drawings, tradesError: lean.error };
}

export function useChartDialogState(request: ChartRequest): ChartDialogState {
  const [nowMs] = useState(currentMinuteMs);
  const defaultSymbol = useToolbarDefaultSymbol(request, nowMs);
  const resolved = useMemo(
    () => resolveChartRequest(request, nowMs, defaultSymbol),
    [request, nowMs, defaultSymbol]
  );
  const view = useChartView(resolved, nowMs);
  const { symbol, chartWindow } = view;
  const precision = symbol === null ? DEFAULT_PRECISION : pricePrecision(symbol);
  const history = useCandleHistory(symbol, symbol === null ? null : chartWindow);
  const { drawings, tradesError } = useDialogDrawings(
    request, resolved, symbol, history, chartWindow.toMs
  );
  const [chart, setApi] = useState<Vela | null>(null);
  const tradeDrawingIds = useTradeDrawings(chart, drawings);
  const fib = useVelaFib(chart, tradeDrawingIds);

  const select = (next: string, interval: ChartInterval) => {
    // Disarms and removes the user's drawings: Fib anchors are one symbol's prices.
    fib.clear();
    view.select(next, interval, chart);
  };

  return {
    symbol,
    awaitingSymbol: isToolbarRequest(request) && defaultSymbol === null,
    chartWindow,
    history,
    tradesError,
    fitKey: symbol === null ? null : chartFitKey(symbol, chartWindow),
    precision,
    fib,
    fibReady: chart !== null,
    setApi,
    changeSymbol: (next) => select(next, chartWindow.interval),
    changeInterval: (interval) => symbol !== null && select(symbol, interval),
    onNearStart: () => {
      if (!history.loading && history.olderStop === 'none') history.loadOlder();
    },
  };
}
