/**
 * TradePriceChart: the price chart in the expanded trade detail view.
 *
 * Shows the trade's instrument (its first chartable `Asset:` tag) around the trade's
 * times, with entry/exit markers and entry/exit/SL/TP lines. Without a chartable tag,
 * candles, or times it says what is missing instead.
 *
 * Signed-out visitors (public shared calendar / note pages) see nothing: the candle
 * endpoint needs a user session.
 */
import React, { useMemo } from 'react';
import { Box, Typography } from '@mui/material';
import { CandlestickChart as ChartIcon } from '@mui/icons-material';
import InfoStrip from 'components/common/InfoStrip';
import { useAuthState } from 'contexts/AuthStateContext';
import Shimmer from 'components/Shimmer';
import { useIsMobile } from 'hooks/useResponsive';
import { EYEBROW_SX } from 'styles/designTokens';
import { formatCurrency } from 'utils/formatters';
import type { Trade } from '../../types/dualWrite';
import type { CandleResponse } from '../../services/candleService';
import { useCandles } from '../../hooks/useCandles';
import { resolveChartSymbol, pricePrecision } from '../../utils/priceChartSymbols';
import { tradeChartWindow, type ChartWindow } from '../../utils/priceChartWindow';
import {
  alignMarkersToCandles,
  buildTradeOverlays,
  type TradeOverlays,
} from '../../utils/priceChartOverlays';
import PriceChart from './PriceChart';

const NO_SYMBOL_HINT = 'Add an Asset tag (e.g. EURUSD) to see this trade on the chart';
const MARKET_CLOSED = 'No price data for this period: market closed';
const NO_TIMES_HINT = 'Add entry and exit times to mark where you got in and out';
const BROKER_CAVEAT = "Prices may differ slightly from your broker's feed";
const SOURCE_LABELS: Record<string, string> = { twelvedata: 'Twelve Data', yahoo: 'Yahoo Finance' };

const MOBILE_HEIGHT = 260;
const DESKTOP_HEIGHT = 320;
const MINUTE_MS = 60_000;

const toDate = (ms: number | null) => (ms === null ? null : new Date(ms));

/**
 * The trade's chart window, rebuilt only when its times, session or date change. "Now"
 * is read inside the memo (to the minute), so re-renders keep the same window and the
 * same candle cache key instead of refetching.
 */
function useTradeChartWindow(trade: Trade): ChartWindow {
  const entryMs = trade.entry_time?.getTime() ?? null;
  const exitMs = trade.exit_time?.getTime() ?? null;
  const dayMs = trade.trade_date.getTime();
  const { session } = trade;
  return useMemo(() => {
    const nowMs = Math.floor(Date.now() / MINUTE_MS) * MINUTE_MS;
    const timing = {
      entry_time: toDate(entryMs),
      exit_time: toDate(exitMs),
      session,
      trade_date: new Date(dayMs),
    };
    return tradeChartWindow(timing, nowMs);
  }, [entryMs, exitMs, dayMs, session]);
}

/** Overlays at the interval the server actually used, with markers on real candles. */
function chartOverlays(trade: Trade, data: CandleResponse): TradeOverlays {
  const { markers, priceLines } = buildTradeOverlays(trade, data.interval, formatCurrency);
  return { priceLines, markers: alignMarkersToCandles(markers, data.candles, data.interval) };
}

function captionText(data: CandleResponse, requested: ChartWindow): string {
  const source = `Source: ${SOURCE_LABELS[data.source] ?? data.source}`;
  const fallback = data.interval !== requested.interval && `Showing ${data.interval} candles`;
  return [fallback, source, BROKER_CAVEAT].filter(Boolean).join(' · ');
}

const ChartSection: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <Box sx={{ mt: 1.5 }}>
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, mb: 1 }}>
      <ChartIcon sx={{ fontSize: 16, color: 'text.secondary' }} />
      <Typography sx={EYEBROW_SX}>Price chart</Typography>
    </Box>
    {children}
  </Box>
);

const TradePriceChart: React.FC<{ trade: Trade }> = ({ trade }) => {
  const { user } = useAuthState();
  const height = useIsMobile() ? MOBILE_HEIGHT : DESKTOP_HEIGHT;
  const symbol = user ? resolveChartSymbol(trade.tags) : null;
  const chartWindow = useTradeChartWindow(trade);
  const { data, loading, error } = useCandles(symbol, symbol ? chartWindow : null);
  const overlays = useMemo(() => (data ? chartOverlays(trade, data) : null), [trade, data]);

  if (!user) return null;
  if (!symbol) return <ChartSection><InfoStrip>{NO_SYMBOL_HINT}</InfoStrip></ChartSection>;
  if (loading) return <ChartSection><Shimmer height={height} /></ChartSection>;
  if (error) return <ChartSection><InfoStrip tone="warning">{error}</InfoStrip></ChartSection>;
  if (!data || !overlays) return null;
  if (data.candles.length === 0) {
    return <ChartSection><InfoStrip>{MARKET_CLOSED}</InfoStrip></ChartSection>;
  }

  return (
    <ChartSection>
      <PriceChart
        candles={data.candles}
        markers={overlays.markers}
        priceLines={overlays.priceLines}
        precision={pricePrecision(symbol)}
        height={height}
      />
      <Typography variant="caption" sx={{ display: 'block', mt: 0.75, color: 'text.tertiary' }}>
        {captionText(data, chartWindow)}
      </Typography>
      {!trade.entry_time && !trade.exit_time && (
        <InfoStrip sx={{ mt: 1 }}>{NO_TIMES_HINT}</InfoStrip>
      )}
    </ChartSection>
  );
};

export default TradePriceChart;
