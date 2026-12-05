/**
 * The app-wide chart dialog: any surface calls `useChartDialog().openChart(request)`.
 *
 * Mounted at app level (inside TradesProvider) because trades open from many places
 * (calendar, GlobalTradeViewer, Events, Notes, Orion cards) and every one of them must
 * reach the same dialog.
 *
 * This file imports no chart code: the dialog component is passed in by the app, lazily
 * loaded, so lightweight-charts stays out of the main bundle and is fetched only when a
 * chart is first opened. Signed-out viewers cannot fetch candles, so `openChart` does
 * nothing for them and no dialog renders.
 */
import React, { createContext, Suspense, useCallback, useContext, useMemo, useState } from 'react';
import { useAuthState } from 'contexts/AuthStateContext';
import type { Trade } from '../types/dualWrite';

/** Focus one trade, show one day's trades, or (toolbar) browse the calendar's market. */
export type ChartRequest =
  | { trade: Trade }
  | { date: Date; trades: Trade[]; calendarId: string }
  | { calendarId: string };

export interface ChartDialogProps {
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
  /** The dialog to render (the app passes a React.lazy component). */
  dialog: React.ComponentType<ChartDialogProps>;
  children: React.ReactNode;
}

export const ChartDialogProvider: React.FC<ChartDialogProviderProps> = ({
  dialog: Dialog,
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
        <Suspense fallback={null}>
          <Dialog key={state.seq} request={state.request} open={state.open} onClose={close} />
        </Suspense>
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
