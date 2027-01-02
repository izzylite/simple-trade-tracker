/**
 * The chart dialog's body: the Vela workspace filling the space (its loading skeleton while
 * the toolbar's default symbol loads, or a hint when there is nothing to chart), laid out by
 * ChartDialogFrame, whose footer reports any trouble marking the trades.
 *
 * Vela owns history, the candle size and its own errors (an unavailable timeframe falls
 * back to 1h and says so in the chart), so the footer carries no paging notes.
 */
import React from 'react';
import { Box } from '@mui/material';
import InfoStrip from 'components/common/InfoStrip';
import { NO_SYMBOL_HINT } from '../chartCaptions';
import ChartSkeleton from '../vela/ChartSkeleton';
import ChartWorkspace from '../vela/ChartWorkspace';
import type { EscapeGuard } from '../vela/workspaceEscape';
import ChartDialogFrame from './ChartDialogFrame';
import type { ChartDialogState } from './useChartDialogState';

const PICK_SYMBOL_HINT = 'Pick a symbol to see its chart';

/** Over the chart area; opaque so nothing shows through. */
const Cover: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <Box
    sx={{
      position: 'absolute',
      inset: 0,
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      bgcolor: 'background.paper',
      p: 2,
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
  if (state.awaiting) return <ChartSkeleton />;
  if (state.symbol === null) return <Cover><InfoStrip>{noSymbolHint}</InfoStrip></Cover>;
  return (
    <Box sx={{ position: 'absolute', inset: 0 }}>
      <ChartWorkspace
        symbol={state.symbol}
        interval={state.view.interval}
        timeframe={state.view.timeframe}
        visibleRange={state.view.visibleRange}
        latestBars={state.view.latestBars}
        endMs={state.view.endMs}
        drawingsScope={state.drawingsScope}
        onChartReady={state.setChart}
        onMarketChange={state.setMarket}
        onEscapeGuard={onEscapeGuard}
      />
    </Box>
  );
};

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
  <ChartDialogFrame fullScreen={fullScreen} tradesError={state.tradesError}>
    <ChartArea
      state={state}
      noSymbolHint={isTradeRequest ? NO_SYMBOL_HINT : PICK_SYMBOL_HINT}
      onEscapeGuard={onEscapeGuard}
    />
  </ChartDialogFrame>
);

export default ChartDialogBody;
