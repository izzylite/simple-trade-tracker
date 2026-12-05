/**
 * The chart dialog's body: the chart filling the space, a cover for the loading / error /
 * market-closed states, and a footer with the source caption and the pan-back notes.
 *
 * The chart stays mounted while a new symbol or candle size loads (the cover hides it),
 * so the Fib tool keeps its chart and the view refits once the new candles land.
 */
import React from 'react';
import { Box, Button, Typography } from '@mui/material';
import InfoStrip from 'components/common/InfoStrip';
import Shimmer from 'components/Shimmer';
import { SAFE_AREA_BOTTOM } from 'components/common/useFullScreenDialog';
import { MARKET_CLOSED, NO_SYMBOL_HINT, chartCaption } from '../chartCaptions';
import PriceChart from '../PriceChart';
import type { ChartDialogState } from './useChartDialogState';

const PICK_SYMBOL_HINT = 'Pick a symbol to see its chart';
const NO_OLDER_DATA = 'No older data';
const INTERVAL_LIMIT_NOTE = 'Older history is only available on 1-hour candles';
const LOADING_OLDER = 'Loading older candles…';

/** Over the chart area; opaque so a stale or empty chart never shows through. */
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

const StateCover: React.FC<{ history: ChartDialogState['history'] }> = ({ history }) => {
  if (history.loading) return <Cover padded={false}><Shimmer /></Cover>;
  if (history.error) return <Cover><InfoStrip tone="warning">{history.error}</InfoStrip></Cover>;
  if (history.candles.length === 0) return <Cover><InfoStrip>{MARKET_CLOSED}</InfoStrip></Cover>;
  return null;
};

const ChartArea: React.FC<{ state: ChartDialogState; noSymbolHint: string }> = ({
  state,
  noSymbolHint,
}) => {
  const { history, overlays } = state;
  if (state.awaitingSymbol) return <Cover padded={false}><Shimmer /></Cover>;
  if (state.symbol === null) return <Cover><InfoStrip>{noSymbolHint}</InfoStrip></Cover>;
  return (
    <>
      {/* No padding: Fib reads pointer positions relative to this box's corner. */}
      <Box ref={state.setChartContainer} sx={{ position: 'absolute', inset: 0 }}>
        <PriceChart
          candles={history.candles}
          markers={overlays.markers}
          priceLines={overlays.priceLines}
          precision={state.precision}
          height="100%"
          interval={history.servedInterval ?? state.chartWindow.interval}
          fitKey={state.fitKey ?? undefined}
          onNearStart={state.onNearStart}
          onChartReady={state.setApi}
        />
      </Box>
      <StateCover history={history} />
    </>
  );
};

const Note: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <Typography variant="caption" role="status" sx={{ color: 'text.secondary' }}>
    {children}
  </Typography>
);

/** A note with one action beside it (e.g. "Retry", "Switch to 1h"). */
const NoteWithAction: React.FC<{
  note: React.ReactNode;
  actionLabel: string;
  onAction(): void;
}> = ({ note, actionLabel, onAction }) => (
  <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
    <Note>{note}</Note>
    <Button
      size="small"
      onClick={() => onAction()}
      sx={{ minHeight: { xs: 44, sm: 28 }, textTransform: 'none', fontWeight: 600 }}
    >
      {actionLabel}
    </Button>
  </Box>
);

/** Where paging back stands: loading, paused on an error, or stopped (and why). */
const PagingNote: React.FC<{ state: ChartDialogState }> = ({ state }) => {
  const { history } = state;
  if (history.loadingOlder) return <Note>{LOADING_OLDER}</Note>;
  if (history.olderError) {
    return (
      <NoteWithAction note={history.olderError} actionLabel="Retry" onAction={history.loadOlder} />
    );
  }
  if (history.olderStop === 'exhausted') return <Note>{NO_OLDER_DATA}</Note>;
  if (history.olderStop !== 'interval-limit') return null;
  return (
    <NoteWithAction
      note={INTERVAL_LIMIT_NOTE}
      actionLabel="Switch to 1h"
      onAction={() => state.changeInterval('1h')}
    />
  );
};

const Footer: React.FC<{ state: ChartDialogState }> = ({ state }) => {
  const { source, servedInterval } = state.history;
  return (
    <Box
      sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: 2, rowGap: 0.5 }}
    >
      {source !== null && servedInterval !== null && (
        <Typography variant="caption" sx={{ color: 'text.tertiary', flex: 1, minWidth: 0 }}>
          {chartCaption(source, servedInterval, state.chartWindow.interval)}
        </Typography>
      )}
      <PagingNote state={state} />
      {state.tradesError && <Note>{`Your trades could not be marked: ${state.tradesError}`}</Note>}
    </Box>
  );
};

export interface ChartDialogBodyProps {
  state: ChartDialogState;
  /** A focused trade without a chartable tag gets the "add an Asset tag" hint. */
  isTradeRequest: boolean;
  fullScreen: boolean;
}

const ChartDialogBody: React.FC<ChartDialogBodyProps> = ({ state, isTradeRequest, fullScreen }) => (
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
      <ChartArea state={state} noSymbolHint={isTradeRequest ? NO_SYMBOL_HINT : PICK_SYMBOL_HINT} />
    </Box>
    <Footer state={state} />
  </Box>
);

export default ChartDialogBody;
