/**
 * ChartDialog: the one place charts live. Read-only: nothing chosen or drawn here is saved.
 *
 * Opened through `useChartDialog().openChart(request)` (ChartDialogContext), which mounts
 * a fresh dialog per request and lazy-loads this module, so lightweight-charts only ships
 * once a chart is opened. Desktop: ~90vw x 80vh with the chart filling it (an exception
 * to the 350 px rule: the dialog exists for a big chart). Phones: full screen.
 *
 * Escape while Fib mode is on only leaves Fib mode: useFibTool swallows that keypress
 * before the dialog sees it.
 */
import React from 'react';
import { Dialog } from '@mui/material';
import { useFullScreenDialog } from 'components/common/useFullScreenDialog';
import { dialogProps } from 'styles/dialogStyles';
import { useDialogTokens } from 'styles/dialogTokens';
import { Z_INDEX } from 'styles/zIndex';
import type { ChartDialogProps, ChartRequest } from '../../../contexts/ChartDialogContext';
import ChartDialogBody from './ChartDialogBody';
import ChartDialogHeader from './ChartDialogHeader';
import { isTradeRequest } from './chartDialogRequest';
import { useChartDialogState } from './useChartDialogState';

/**
 * Above every surface that can open a chart (calendar, TradeGalleryDialog at DIALOG_POPUP,
 * NoteViewerDialog at DIALOG_POPUP + 1, the Orion drawer) and below snackbars and tooltips.
 */
export const CHART_DIALOG_Z_INDEX = Z_INDEX.NESTED_DIALOG;

const DESKTOP_PAPER_SX = {
  width: '90vw',
  maxWidth: '90vw',
  height: '80vh',
  maxHeight: '80vh',
} as const;

const ChartDialogContent: React.FC<{
  request: ChartRequest;
  fullScreen: boolean;
  onClose(): void;
}> = ({ request, fullScreen, onClose }) => {
  const state = useChartDialogState(request);
  const { fib } = state;
  return (
    <>
      <ChartDialogHeader
        symbol={state.symbol}
        onSymbolChange={state.changeSymbol}
        interval={state.history.servedInterval ?? state.chartWindow.interval}
        onIntervalChange={state.changeInterval}
        fib={{
          active: fib.active,
          hasFib: fib.hasFib,
          ready: state.fibReady,
          onToggle: fib.toggle,
          onClear: fib.clear,
        }}
        fullScreen={fullScreen}
        onClose={onClose}
      />
      <ChartDialogBody
        state={state}
        isTradeRequest={isTradeRequest(request)}
        fullScreen={fullScreen}
      />
    </>
  );
};

const ChartDialog: React.FC<ChartDialogProps> = ({ request, open, onClose }) => {
  const { paperSx } = useDialogTokens();
  const { fullScreen, fullScreenPaperSx } = useFullScreenDialog();
  return (
    <Dialog
      open={open}
      onClose={onClose}
      fullScreen={fullScreen}
      maxWidth={false}
      sx={{ ...dialogProps.sx, zIndex: CHART_DIALOG_Z_INDEX }}
      slotProps={{
        paper: {
          'aria-label': 'Price chart',
          sx: {
            ...paperSx,
            ...DESKTOP_PAPER_SX,
            ...fullScreenPaperSx,
            display: 'flex',
            flexDirection: 'column',
          },
        },
      }}
    >
      <ChartDialogContent request={request} fullScreen={fullScreen} onClose={onClose} />
    </Dialog>
  );
};

export default ChartDialog;
