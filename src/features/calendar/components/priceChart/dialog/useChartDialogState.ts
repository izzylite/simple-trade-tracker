/**
 * Everything the chart dialog shows, for one request: the symbol and window (the
 * request's, until the user picks another symbol or candle size), the paged candle
 * history, the trades marked on it, and the Fib tool.
 *
 * The dialog mounts once per request (the provider keys it), so "now" is read once.
 */
import { useEffect, useMemo, useState } from 'react';
import { useTheme } from '@mui/material/styles';
import { logger } from 'utils/logger';
import type { ChartRequest } from '../../../contexts/ChartDialogContext';
import { useCandleHistory, type CandleHistory } from '../../../hooks/useCandleHistory';
import { useChartTrades } from '../../../hooks/useChartTrades';
import { getTradeRepository } from '../../../services/calendarService';
import { centredWindow } from '../../../utils/chartHistory';
import { DEFAULT_CHART_SYMBOL, pickDefaultChartSymbol } from '../../../utils/defaultChartSymbol';
import type { TradeOverlays } from '../../../utils/priceChartOverlays';
import { pricePrecision } from '../../../utils/priceChartSymbols';
import {
  currentMinuteMs,
  DAY_MS,
  type ChartInterval,
  type ChartWindow,
} from '../../../utils/priceChartWindow';
import { getFibColors } from '../fib/FibRetracementPrimitive';
import { useFibTool, type FibTool } from '../fib/useFibTool';
import type { ChartApiHandles } from '../usePriceChartRange';
import { chartDialogOverlays, chartDialogTrades, chartFitKey } from './chartDialogData';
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
  overlays: TradeOverlays;
  tradesError: string | null;
  fitKey: string | null;
  precision: number;
  fib: FibTool;
  /** The chart and its container exist, so Fib can be drawn. */
  fibReady: boolean;
  setApi(api: ChartApiHandles | null): void;
  setChartContainer(el: HTMLDivElement | null): void;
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
function visibleCentreMs(api: ChartApiHandles | null): number | null {
  const range = api?.chart.timeScale().getVisibleRange();
  if (!range || typeof range.from !== 'number' || typeof range.to !== 'number') return null;
  return ((range.from + range.to) / 2) * 1000;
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
  const centreMs = (api: ChartApiHandles | null) =>
    resolved.focusTradeId !== null
      ? windowCentreMs(resolved.window)
      : visibleCentreMs(api) ?? windowCentreMs(chartWindow);
  const select = (next: string, interval: ChartInterval, api: ChartApiHandles | null) =>
    setPicked({ symbol: next, window: centredWindow(centreMs(api), interval, nowMs) });
  return { symbol, chartWindow, select };
}

/** Markers for the request's and the queried trades over the loaded candles. */
function useDialogOverlays(
  request: ChartRequest,
  resolved: ResolvedChartRequest,
  symbol: string | null,
  history: CandleHistory,
  toMs: number
) {
  const first = history.candles[0];
  const fromMs = first ? first.time * 1000 : null;
  const lean = useChartTrades(resolved.calendarId, symbol, fromMs, fromMs === null ? null : toMs);
  const seeds = useMemo(() => requestTrades(request), [request]);
  const trades = useMemo(() => chartDialogTrades(seeds, lean.trades, symbol), [
    seeds, lean.trades, symbol,
  ]);
  const { focusTradeId } = resolved;
  const { candles, servedInterval } = history;
  const overlays = useMemo(
    () => chartDialogOverlays(trades, focusTradeId, candles, servedInterval),
    [trades, focusTradeId, candles, servedInterval]
  );
  return { overlays, tradesError: lean.error };
}

function useDialogFib(precision: number) {
  const theme = useTheme();
  const colors = useMemo(() => getFibColors(theme), [theme]);
  const [api, setApi] = useState<ChartApiHandles | null>(null);
  const [container, setChartContainer] = useState<HTMLDivElement | null>(null);
  const fib = useFibTool(api, { precision, colors, container });
  return { api, setApi, setChartContainer, fib, fibReady: api !== null && container !== null };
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
  const fibState = useDialogFib(precision);
  const history = useCandleHistory(symbol, symbol === null ? null : chartWindow);
  const { overlays, tradesError } = useDialogOverlays(
    request, resolved, symbol, history, chartWindow.toMs
  );

  const select = (next: string, interval: ChartInterval) => {
    fibState.fib.clear(); // its anchors are one symbol's prices at one candle size
    view.select(next, interval, fibState.api);
  };

  return {
    symbol,
    awaitingSymbol: isToolbarRequest(request) && defaultSymbol === null,
    chartWindow,
    history,
    overlays,
    tradesError,
    fitKey: symbol === null ? null : chartFitKey(symbol, chartWindow),
    precision,
    fib: fibState.fib,
    fibReady: fibState.fibReady,
    setApi: fibState.setApi,
    setChartContainer: fibState.setChartContainer,
    changeSymbol: (next) => select(next, chartWindow.interval),
    changeInterval: (interval) => symbol !== null && select(symbol, interval),
    onNearStart: () => {
      if (!history.loading && history.olderStop === 'none') history.loadOlder();
    },
  };
}
