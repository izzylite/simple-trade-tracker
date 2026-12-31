/**
 * ChartDialog: the one place charts live. Vela's full single-chart app (ChartWorkspace) for
 * previewing and analysing past trades. Read-only: nothing chosen or drawn here is saved.
 *
 * Opened through `useChartDialog().openChart(request)` (ChartDialogContext), which mounts
 * a fresh dialog per request and lazy-loads this module, so Vela only ships once a chart
 * is opened. Desktop: ~90vw x 80vh with the chart filling it (an exception to the 350 px
 * rule: the dialog exists for a big chart). Phones: full screen.
 *
 * Escape belongs to the chart first (workspaceEscape): picking a replay start bar, an armed
 * drawing tool or mode, or a selection is cancelled and the press stops there; an open Vela
 * menu, popover or dialog, or full screen, gets the press and the dialog stays open. The
 * dialog takes the key in the capture phase, ahead of Vela's canvas and of its own
 * Escape-to-close, and judges it there: by the time `onClose` runs, Vela has already acted.
 * A further Escape closes.
 */
import React, { useRef } from 'react';
import { Dialog } from '@mui/material';
import { useFullScreenDialog } from 'components/common/useFullScreenDialog';
import { dialogProps } from 'styles/dialogStyles';
import { useDialogTokens } from 'styles/dialogTokens';
import { Z_INDEX } from 'styles/zIndex';
import type { ChartDialogProps, ChartRequest } from '../../../contexts/ChartDialogContext';
import type { EscapeGuard } from '../vela/workspaceEscape';
import ChartDialogBody from './ChartDialogBody';
import ChartDialogHeader, { CHART_DIALOG_TITLE } from './ChartDialogHeader';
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
  onEscapeGuard(guard: EscapeGuard | null): void;
}> = ({ request, fullScreen, onClose, onEscapeGuard }) => {
  const state = useChartDialogState(request);
  return (
    <>
      <ChartDialogHeader fullScreen={fullScreen} onClose={onClose} />
      <ChartDialogBody
        state={state}
        isTradeRequest={isTradeRequest(request)}
        fullScreen={fullScreen}
        onEscapeGuard={onEscapeGuard}
      />
    </>
  );
};

/** The Escape rule: the capture handler, and an `onClose` that skips presses Vela used. */
function useEscapeRule(onClose: () => void) {
  const guard = useRef<EscapeGuard | null>(null);
  // The last keydown Vela kept; MUI's Escape-to-close for that same event is ignored.
  const keptByVela = useRef<Event | null>(null);
  const onKeyDownCapture = (e: React.KeyboardEvent) => {
    const claim = guard.current?.claim(e.nativeEvent) ?? 'free';
    if (claim === 'consumed') e.stopPropagation();
    else if (claim === 'vela') keptByVela.current = e.nativeEvent;
  };
  const handleClose = (event: unknown, reason?: string) => {
    const native = (event as React.SyntheticEvent | undefined)?.nativeEvent;
    if (reason === 'escapeKeyDown' && native !== undefined && native === keptByVela.current) {
      return;
    }
    onClose();
  };
  const onEscapeGuard = (next: EscapeGuard | null) => {
    guard.current = next;
  };
  return { onKeyDownCapture, handleClose, onEscapeGuard };
}

const ChartDialog: React.FC<ChartDialogProps> = ({ request, open, onClose }) => {
  const { paperSx } = useDialogTokens();
  const { fullScreen, fullScreenPaperSx } = useFullScreenDialog();
  const escape = useEscapeRule(onClose);
  return (
    <Dialog
      open={open}
      onClose={escape.handleClose}
      onKeyDownCapture={escape.onKeyDownCapture}
      // Vela mounts its own dialogs (indicator settings, symbol search) on <body>, outside
      // this one: an enforced focus trap would pull focus back and block typing in them.
      disableEnforceFocus
      fullScreen={fullScreen}
      maxWidth={false}
      sx={{ ...dialogProps.sx, zIndex: CHART_DIALOG_Z_INDEX }}
      slotProps={{
        paper: {
          'aria-label': CHART_DIALOG_TITLE,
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
      <ChartDialogContent
        request={request}
        fullScreen={fullScreen}
        onClose={onClose}
        onEscapeGuard={escape.onEscapeGuard}
      />
    </Dialog>
  );
};

export default ChartDialog;
