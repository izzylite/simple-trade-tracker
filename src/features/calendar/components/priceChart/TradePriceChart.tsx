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
import { EYEBROW_SX } from 'styles/designTokens';
import { formatCurrency } from 'utils/formatters';
import type { Trade } from '../../types/dualWrite';
import { useCandles } from '../../hooks/useCandles';
import { resolveChartSymbol } from '../../utils/priceChartSymbols';
import { currentMinuteMs, tradeChartWindow, type ChartWindow } from '../../utils/priceChartWindow';
import { buildChartOverlays } from '../../utils/priceChartOverlays';
import CandleChartBody from './CandleChartBody';

const NO_SYMBOL_HINT = 'Add an Asset tag (e.g. EURUSD) to see this trade on the chart';
const NO_TIMES_HINT = 'Add entry and exit times to mark where you got in and out';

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
    const timing = {
      entry_time: toDate(entryMs),
      exit_time: toDate(exitMs),
      session,
      trade_date: new Date(dayMs),
    };
    return tradeChartWindow(timing, currentMinuteMs());
  }, [entryMs, exitMs, dayMs, session]);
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
  const symbol = user ? resolveChartSymbol(trade.tags) : null;
  const chartWindow = useTradeChartWindow(trade);
  const result = useCandles(symbol, symbol ? chartWindow : null);
  const { data } = result;
  const overlays = useMemo(
    () => (data ? buildChartOverlays([trade], data.candles, data.interval, formatCurrency) : null),
    [trade, data]
  );

  if (!user) return null;
  if (!symbol) return <ChartSection><InfoStrip>{NO_SYMBOL_HINT}</InfoStrip></ChartSection>;

  const hasTimes = trade.entry_time || trade.exit_time;
  return (
    <ChartSection>
      <CandleChartBody
        symbol={symbol}
        requestedInterval={chartWindow.interval}
        result={result}
        overlays={overlays}
        footer={!hasTimes && <InfoStrip sx={{ mt: 1 }}>{NO_TIMES_HINT}</InfoStrip>}
      />
    </ChartSection>
  );
};

export default TradePriceChart;
