/**
 * The chart dialog's body: the Vela workspace filling the space (or a cover while the
 * toolbar's default symbol loads, or a hint when there is nothing to chart), and a footer
 * with the price caveat and any trouble marking the trades.
 *
 * Vela owns history, the candle size and its own errors (an unavailable timeframe falls
 * back to 1h and says so in the chart), so the footer carries no paging notes.
 */
import React from 'react';
import { Box, Typography } from '@mui/material';
import InfoStrip from 'components/common/InfoStrip';
import Shimmer from 'components/Shimmer';
import { SAFE_AREA_BOTTOM } from 'components/common/useFullScreenDialog';
import { BROKER_CAVEAT, NO_SYMBOL_HINT } from '../chartCaptions';
import ChartWorkspace from '../vela/ChartWorkspace';
import type { EscapeGuard } from '../vela/workspaceEscape';
import type { ChartDialogState } from './useChartDialogState';

const PICK_SYMBOL_HINT = 'Pick a symbol to see its chart';

/** Over the chart area; opaque so nothing shows through. */
const Cover: React.FC<{ children: React.ReactNode; padded?: boolean }> = ({
  children,
  padded = true,
}) => (
  <Box
    sx={{
      position: 'absolute',
      inset: 0,
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      bgcolor: 'background.paper',
      p: padded ? 2 : 0,
    }}
  >
    {children}
  </Box>
);

interface ChartAreaProps {
  state: ChartDialogState;
  noSymbolHint: string;
  onEscapeGuard(guard: EscapeGuard | null): void;
}

const ChartArea: React.FC<ChartAreaProps> = ({ state, noSymbolHint, onEscapeGuard }) => {
  if (state.awaitingSymbol) return <Cover padded={false}><Shimmer /></Cover>;
  if (state.symbol === null) return <Cover><InfoStrip>{noSymbolHint}</InfoStrip></Cover>;
  return (
    <Box sx={{ position: 'absolute', inset: 0 }}>
      <ChartWorkspace
        symbol={state.symbol}
        interval={state.view.interval}
        visibleRange={state.view.visibleRange}
        onChartReady={state.setChart}
        onMarketChange={state.setMarket}
        onEscapeGuard={onEscapeGuard}
      />
    </Box>
  );
};

const Footer: React.FC<{ tradesError: string | null }> = ({ tradesError }) => (
  <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: 2, rowGap: 0.5 }}>
    <Typography variant="caption" sx={{ color: 'text.tertiary', flex: 1, minWidth: 0 }}>
      {BROKER_CAVEAT}
    </Typography>
    {tradesError && (
      <Typography variant="caption" role="status" sx={{ color: 'text.secondary' }}>
        {`Your trades could not be marked: ${tradesError}`}
      </Typography>
    )}
  </Box>
);

export interface ChartDialogBodyProps {
  state: ChartDialogState;
  /** A focused trade without a chartable tag gets the "add an Asset tag" hint. */
  isTradeRequest: boolean;
  fullScreen: boolean;
  onEscapeGuard(guard: EscapeGuard | null): void;
}

const ChartDialogBody: React.FC<ChartDialogBodyProps> = ({
  state,
  isTradeRequest,
  fullScreen,
  onEscapeGuard,
}) => (
  <Box
    sx={{
      flex: 1,
      minHeight: 0,
      display: 'flex',
      flexDirection: 'column',
      gap: 1,
      px: { xs: 1, sm: 1.5 },
      pt: { xs: 1, sm: 1.5 },
      pb: fullScreen ? SAFE_AREA_BOTTOM : 1.5,
    }}
  >
    <Box sx={{ position: 'relative', flex: 1, minHeight: 0 }}>
      <ChartArea
        state={state}
        noSymbolHint={isTradeRequest ? NO_SYMBOL_HINT : PICK_SYMBOL_HINT}
        onEscapeGuard={onEscapeGuard}
      />
    </Box>
    <Footer tradesError={state.tradesError} />
  </Box>
);

export default ChartDialogBody;
