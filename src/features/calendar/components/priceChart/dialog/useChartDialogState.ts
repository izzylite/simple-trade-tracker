/**
 * Everything the chart dialog needs for one request: what the workspace opens on (symbol,
 * candle size, framed range), and the trades marked on whatever market the user then picks
 * inside it.
 *
 * The workspace owns the market from the moment it opens: its symbol search, timeframe menu
 * and range chips switch it, and each switch comes back through `onMarketChange`. The trades
 * follow: one query per symbol over the span on screen (plus a screen each side), drawn
 * locked with the current candle size, at most `MAX_DRAWN_TRADES` of them. A symbol without
 * trades shows none.
 *
 * The dialog mounts once per request (the provider keys it), so "now" is read once.
 */
import { useEffect, useMemo, useState } from 'react';
import { useTheme } from '@mui/material/styles';
import type { Vela } from '@luxalgo/vela';
import { logger } from 'utils/logger';
import type { ChartRequest } from '../../../contexts/ChartDialogContext';
import { useChartTrades } from '../../../hooks/useChartTrades';
import { getTradeRepository } from '../../../services/calendarService';
import { DEFAULT_CHART_SYMBOL, pickDefaultChartSymbol } from '../../../utils/defaultChartSymbol';
import { currentMinuteMs, DAY_MS } from '../../../utils/priceChartWindow';
import { getPriceChartColors } from '../priceChartStyle';
import type { ChartMarket } from '../vela/ChartWorkspace';
import type { DrawingsScope } from '../vela/chartMemoryDoc';
import { useTradeDrawings } from '../vela/useTradeDrawings';
import { chartDialogDrawings, chartDialogTrades } from './chartDialogData';
import {
  drawingsScopeOf,
  initialView,
  isToolbarRequest,
  requestTrades,
  resolveChartRequest,
  type InitialView,
  type ResolvedChartRequest,
} from './chartDialogRequest';
import { useChartSpan } from './useChartSpan';

/** How far back the toolbar looks for the calendar's most-traded symbol. */
const DEFAULT_SYMBOL_LOOKBACK_MS = 90 * DAY_MS;

export interface ChartDialogState {
  /** The symbol the chart opens on; null when the request has none to chart. */
  symbol: string | null;
  /** A toolbar request whose default symbol is still loading. */
  awaitingSymbol: boolean;
  /** The chart's first candle size and framed range. */
  view: InitialView;
  /** Which saved drawings the chart keeps. */
  drawingsScope: DrawingsScope;
  tradesError: string | null;
  /** ChartWorkspace's `onChartReady`: the chart once created, null once destroyed. */
  setChart(chart: Vela | null): void;
  /** ChartWorkspace's `onMarketChange`. */
  setMarket(market: ChartMarket): void;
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

/** The trades on `market` over the chart's span, as locked drawing specs. */
function useMarketDrawings(
  request: ChartRequest,
  resolved: ResolvedChartRequest,
  market: ChartMarket | null,
  chart: Vela | null,
  nowMs: number
) {
  const theme = useTheme();
  const symbol = market?.symbol ?? null;
  const span = useChartSpan(chart, `${symbol}|${market?.interval}`, nowMs);
  const lean = useChartTrades(resolved.calendarId, symbol, span?.from ?? null, span?.to ?? null);
  const seeds = useMemo(() => requestTrades(request), [request]);
  const trades = useMemo(() => chartDialogTrades(seeds, lean.trades, symbol), [
    seeds, lean.trades, symbol,
  ]);
  const { focusTradeId } = resolved;
  const interval = market?.interval ?? null;
  const drawings = useMemo(() => {
    if (interval === null) return [];
    const { tone, entry } = getPriceChartColors(theme);
    const colors = { ...tone, neutral: entry };
    return chartDialogDrawings(trades, focusTradeId, span, interval, colors);
  }, [trades, focusTradeId, span, interval, theme]);
  return { drawings, tradesError: lean.error };
}

export function useChartDialogState(request: ChartRequest): ChartDialogState {
  const [nowMs] = useState(currentMinuteMs);
  const defaultSymbol = useToolbarDefaultSymbol(request, nowMs);
  const resolved = useMemo(
    () => resolveChartRequest(request, nowMs, defaultSymbol),
    [request, nowMs, defaultSymbol]
  );
  const view = useMemo(() => initialView(resolved, nowMs), [resolved, nowMs]);
  const [chart, setChart] = useState<Vela | null>(null);
  // The market the user switched to inside the chart; until then, the one it opened on.
  const [picked, setMarket] = useState<ChartMarket | null>(null);
  const opened = useMemo(
    () => (resolved.symbol === null ? null : { symbol: resolved.symbol, interval: view.interval }),
    [resolved.symbol, view.interval]
  );
  const market = picked ?? opened;
  const { drawings, tradesError } = useMarketDrawings(request, resolved, market, chart, nowMs);
  useTradeDrawings(chart, drawings);
  const drawingsScope = useMemo(() => drawingsScopeOf(request), [request]);

  return {
    symbol: resolved.symbol,
    awaitingSymbol: isToolbarRequest(request) && defaultSymbol === null,
    view,
    drawingsScope,
    tradesError,
    setChart,
    setMarket,
  };
}
