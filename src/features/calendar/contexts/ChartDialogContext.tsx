/**
 * The app-wide chart dialog: any surface calls `useChartDialog().openChart(request)`.
 *
 * Mounted at app level (inside TradesProvider) because trades open from many places
 * (calendar, GlobalTradeViewer, Events, Notes, Orion cards) and every one of them must
 * reach the same dialog.
 *
 * Nothing here imports chart code: the dialog's content is passed in by the app, lazily
 * loaded, so Vela stays out of the main bundle and is fetched only when a chart is first
 * opened. The dialog itself opens on the click, showing its skeleton while that chunk
 * downloads. Signed-out viewers cannot fetch candles, so `openChart` does nothing for them
 * and no dialog renders.
 */
import React, { createContext, useCallback, useContext, useMemo, useState } from 'react';
import { useAuthState } from 'contexts/AuthStateContext';
import ChartDialog from '../components/priceChart/dialog/ChartDialog';
import type { EscapeGuard } from '../components/priceChart/vela/workspaceEscape';
import type { Trade } from '../types/dualWrite';

/** Focus one trade, show one day's trades, or (toolbar) browse the calendar's market. */
export type ChartRequest =
  | { trade: Trade }
  | { date: Date; trades: Trade[]; calendarId: string }
  | { calendarId: string };

/** What the dialog hands the chart it loads. */
export interface ChartDialogContentProps {
  request: ChartRequest;
  fullScreen: boolean;
  /** Who an Escape press belongs to (see workspaceEscape); null once the chart is gone. */
  onEscapeGuard(guard: EscapeGuard | null): void;
}

export interface ChartDialogProps {
  /** Renders the chart below the header; may be a React.lazy component. */
  content: React.ComponentType<ChartDialogContentProps>;
  request: ChartRequest;
  open: boolean;
  onClose(): void;
}

export interface ChartDialogApi {
  openChart(request: ChartRequest): void;
}

interface OpenState {
  request: ChartRequest;
  /** Bumped per open: each request mounts a fresh dialog with fresh state. */
  seq: number;
  open: boolean;
}

const ChartDialogContext = createContext<ChartDialogApi | null>(null);

export interface ChartDialogProviderProps {
  /** The dialog's content (the app passes a React.lazy component). */
  content: React.ComponentType<ChartDialogContentProps>;
  children: React.ReactNode;
}

export const ChartDialogProvider: React.FC<ChartDialogProviderProps> = ({
  content,
  children,
}) => {
  const { user } = useAuthState();
  const signedIn = user !== null;
  const userId = user?.id ?? null;
  const [state, setState] = useState<OpenState | null>(null);
  // A request belongs to the session it was made in: signing out (or in as anyone) drops it,
  // during render, so the next user never mounts the last one's dialog or queries.
  const [stateUserId, setStateUserId] = useState(userId);
  if (stateUserId !== userId) {
    setStateUserId(userId);
    setState(null);
  }

  const openChart = useCallback(
    (request: ChartRequest) => {
      if (!signedIn) return;
      setState((prev) => ({ request, seq: (prev?.seq ?? 0) + 1, open: true }));
    },
    [signedIn]
  );
  const close = useCallback(() => setState((prev) => prev && { ...prev, open: false }), []);
  const api = useMemo(() => ({ openChart }), [openChart]);

  return (
    <ChartDialogContext.Provider value={api}>
      {children}
      {signedIn && state && (
        <ChartDialog
          key={state.seq}
          content={content}
          request={state.request}
          open={state.open}
          onClose={close}
        />
      )}
    </ChartDialogContext.Provider>
  );
};

/** Open the chart dialog from anywhere under ChartDialogProvider. */
export function useChartDialog(): ChartDialogApi {
  const api = useContext(ChartDialogContext);
  if (!api) throw new Error('useChartDialog must be used inside ChartDialogProvider');
  return api;
}
