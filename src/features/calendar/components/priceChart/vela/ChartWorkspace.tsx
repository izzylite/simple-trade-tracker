/**
 * ChartWorkspace: Vela's full single-chart app (`VelaWorkspace`, `layout: false`) over the
 * market-candles provider — topbar (symbol search, compare, timeframes, chart style,
 * indicators, Replay, undo/redo, panels, screenshot, full screen), the drawing toolbar, and
 * the bottom bar's range chips, clock and time zone. Replay is ours (see workspaceReplay):
 * the open-source shell has the replay API but no button for it.
 *
 * The chart's settings and indicator list, and its drawings (per symbol, and per day or trade
 * for those charts: `drawingsScope`), are kept in the user's account (chartMemory); Vela's
 * own `persist` stays off, since it would also bring back the last market. The chart is live
 * (the provider polls the newest bars) unless its history ends in the past (`endMs`: a past
 * trade's or day's chart, where no later candle is loaded), and marks the latest price with a
 * dashed line and axis label. The topbar is Vela's default minus the alerts bell (nothing
 * delivers script alerts); the layout picker is already gone with `layout: false`. Until
 * the first load ends, a skeleton of the workspace covers it (ChartSkeleton).
 *
 * `symbol`, `interval`, `visibleRange`, `endMs` and `drawingsScope` only seed the chart: the workspace is created
 * once per mount and the user drives it from there (remount with a `key` to start over).
 * The chart and every market switch are reported back; the theme follows the app's. A
 * replay stops when the component unmounts (the dialog closes). The host learns who an
 * Escape press belongs to through `onEscapeGuard` (workspaceEscape).
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Box, Fade } from '@mui/material';
import { useTheme, type Theme } from '@mui/material/styles';
import { useAuth } from 'contexts/SupabaseAuthContext';
import type { Vela } from '@luxalgo/vela';
import { VelaWorkspace, type VelaWorkspaceOptions } from '@luxalgo/vela/workspace';
import type { ChartInterval } from '../../../utils/priceChartWindow';
import { getPriceChartColors } from '../priceChartStyle';
import { createMarketCandlesProvider, PROVIDER_NAME } from './marketCandlesProvider';
import type { ReplayController } from './replayController';
import { showPickLook } from './replayPickLook';
import { REPLAY_OFF, type ReplayView } from './replayState';
import { useStableCallback } from './useStableCallback';
import {
  fromVelaTimeframe,
  timeframeSeconds,
  toVelaTimeframe,
  VELA_TIMEFRAMES,
} from './velaAdapter';
import { firstLoadBars } from './providerWindows';
import { followScrollBackfill } from './scrollBackfill';
import ChartSkeleton from './ChartSkeleton';
import HistoryLoadingCard from './HistoryLoadingCard';
import { rememberChart } from './chartMemory';
import type { DrawingsScope } from './chartMemoryDoc';
import { isTradeDrawing } from './useTradeDrawings';
import { frameLatestBars } from './zoomTracker';
import { attachPineOpener, ensurePineAction } from './pine/pineAction';
import PineScriptsDialog from './pine/PineScriptsDialog';
import { createPineSession, type PineSession } from './pine/workspacePine';
import { refreshPineManifest, runPineOnWorkspace } from './pine/workspacePineRun';
import { ensureVelaLayerStyles } from './velaLayers';
import { customLayoutColors, velaTheme, type LayoutColors } from './velaTheme';
import { createEscapeGuard, type EscapeGuard, type WorkspaceEscapeGuard } from './workspaceEscape';
import { attachReplay, prepareReplay, ReplayStrip } from './workspaceReplay';

/** The market the chart shows, in the app's terms. */
export interface ChartMarket {
  symbol: string;
  interval: ChartInterval;
}

export interface ChartWorkspaceProps {
  /** Initial symbol (a chartable ticker). */
  symbol: string;
  /** Initial candle size. */
  interval: ChartInterval;
  /** Initial Vela timeframe, when not `interval`'s own (a merged one: '240', 'W', …). */
  timeframe?: string;
  /** Initial window to frame (epoch ms); the first load reaches back to it (firstLoadBars). */
  visibleRange?: { from: number; to: number };
  /** Without `visibleRange`: open this many candles across, ending on the latest one. */
  latestBars?: number;
  /**
   * Where the chart's history ends (epoch ms): no candle after it is fetched or shown, in any
   * market the chart switches to, and the chart is not live. Absent: up to now, live.
   */
  endMs?: number;
  /** Which saved drawings the chart keeps: per symbol (default), or a day's or a trade's. */
  drawingsScope?: DrawingsScope;
  /** The chart once the workspace is up (again if it changes), and null when destroyed. */
  onChartReady?: (chart: Vela | null) => void;
  /** Every market switch made inside the chart: as it starts, and again once painted. */
  onMarketChange?: (market: ChartMarket) => void;
  /** Who an Escape press belongs to (see workspaceEscape); null once destroyed. */
  onEscapeGuard?: (guard: EscapeGuard | null) => void;
}

/** Vela's default right cluster without 'alerts' (nothing delivers script alerts here). */
const TOPBAR_RIGHT = ['actions', 'panels', 'screenshot', 'fullscreen'];

type Seed = Pick<
  ChartWorkspaceProps,
  'symbol' | 'interval' | 'timeframe' | 'visibleRange' | 'latestBars' | 'endMs' | 'drawingsScope'
> & {
  theme: Theme;
};

interface Session {
  ws: VelaWorkspace;
  replay: ReplayController;
  escape: WorkspaceEscapeGuard;
  chart: Vela | null;
  /** Unsubscribes the current chart's listeners. */
  offChart: () => void;
  theme: Theme;
  /** Pine for this workspace; null signed out. */
  pine: PineSession | null;
}

/** A chart's background and text colors, from its renderer config. */
const layoutOf = (chart: Vela): LayoutColors | undefined =>
  (chart.renderer.getConfig() as { layout?: LayoutColors } | null)?.layout;

/** The main chart's drawings: kept per symbol. */
const SYMBOL_DRAWINGS: DrawingsScope = { kind: 'symbol' };

/** The autoscale keeps to the candles; indicators no longer widen it. */
const CANDLES_ONLY_SCALE = { priceScale: { priceOnly: true } };

function candleColorOptions(theme: Theme) {
  const colors = getPriceChartColors(theme);
  return { upColor: colors.upCandle, downColor: colors.downCandle };
}

/** The Vela timeframe the seed opens on. */
const seedTimeframe = ({ interval, timeframe }: Seed) => timeframe ?? toVelaTimeframe(interval);

function workspaceOptions(seed: Seed): VelaWorkspaceOptions {
  const { symbol, interval, visibleRange, endMs, theme } = seed;
  const timeframe = seedTimeframe(seed);
  return {
    layout: false,
    symbol,
    timeframe,
    // Vela loads a fixed depth and never fetches more on its own; scrollBackfill deepens it.
    // Kept short (Pine scripts run over every bar), longer only to reach an older framed trade.
    bars: firstLoadBars(
      interval,
      visibleRange?.from,
      endMs ?? Date.now(),
      timeframeSeconds(timeframe) ?? undefined,
    ),
    ...(visibleRange && { visibleRange }),
    providers: { [PROVIDER_NAME]: () => createMarketCandlesProvider(endMs) },
    timeframes: [...VELA_TIMEFRAMES],
    // Live: the provider's subscribe polls the newest bars every few seconds (livePoller).
    // A chart whose history ends in the past has nothing to poll.
    live: endMs === undefined,
    volume: false,
    // The dashed line and axis label at the latest price.
    currentPriceLine: true,
    theme: velaTheme(theme),
    ...candleColorOptions(theme),
    autofocus: false,
    symbolMenuFromKey: false,
    persist: false,
    topbar: { right: TOPBAR_RIGHT },
  };
}

/** A Vela market in app terms; null for a timeframe the server does not serve. */
export function toChartMarket(symbol: string, timeframe: string): ChartMarket | null {
  const interval = fromVelaTimeframe(timeframe);
  if (!interval) return null;
  const ticker = symbol.slice(symbol.lastIndexOf(':') + 1).trim().toUpperCase();
  return { symbol: ticker, interval };
}

/** Listen to the workspace's current chart, if it is not the one already followed. */
function followChart(
  s: Session,
  notifyReady: (chart: Vela | null) => void,
  notifyMarket: (market: ChartMarket) => void,
  notifyBackfilling: (loading: boolean) => void,
  notifyLoaded: () => void,
) {
  const chart = s.ws.chart;
  if (chart === s.chart) return;
  s.offChart();
  s.chart = chart;
  // The price axis fits the candles, as TradingView's "Scale price chart only": an
  // indicator's far-off levels (last year's high, a monthly low) draw where they fall
  // instead of squashing the candles into a strip. The chart's settings can turn it off.
  chart.renderer.applyConfig(CANDLES_ONLY_SCALE);
  const report = (symbol: string, timeframe: string) => {
    const market = toChartMarket(symbol, timeframe);
    if (market) notifyMarket(market);
  };
  // A switch is reported as it starts (the old series is blanked then), so nothing drawn for
  // the previous market lingers on the new one; `market:changed` confirms it once painted
  // (and corrects a switch that a later one superseded).
  const offs = [
    chart.on('load:start', ({ symbol, timeframe, firstLoad }) => {
      if (!firstLoad) report(symbol, timeframe);
    }),
    chart.on('market:changed', ({ symbol, timeframe }) => report(symbol, timeframe)),
    s.escape.follow(chart),
    followScrollBackfill(chart, notifyBackfilling),
    // Subscribed here, in the same task that built the workspace: a first load answered from
    // the candle cache ends before any React effect could subscribe, and a missed `load:end`
    // left the skeleton over a loaded chart.
    chart.on('load:end', notifyLoaded),
  ];
  s.offChart = () => offs.forEach((off) => off());
  notifyReady(chart);
}

interface Notify {
  ready: (chart: Vela | null) => void;
  market: (market: ChartMarket) => void;
  /** Scrolling back is fetching older candles (the history card shows). */
  backfilling: (loading: boolean) => void;
  /** A load ended, however it ended (the first one lifts the skeleton). */
  loaded: () => void;
  /** The topbar Pine button was pressed. */
  openPine: () => void;
  replayView: (view: ReplayView) => void;
  escapeGuard: (guard: EscapeGuard | null) => void;
}

/** The workspace's bar replay and Escape guard, wired to each other. */
function attachHelpers(ws: VelaWorkspace, notify: Notify) {
  let phase: ReplayView['phase'] = 'off';
  const replay = attachReplay(ws, (view) => {
    phase = view.phase;
    notify.replayView(view);
  });
  const escape = createEscapeGuard({
    ws,
    replayPicking: () => phase === 'picking',
    exitReplayPick: replay.exit,
  });
  return { replay, escape };
}

function useWorkspaceSession(
  container: React.RefObject<HTMLDivElement | null>,
  seed: React.RefObject<Seed>,
  notify: Notify,
  userId: string | null,
) {
  const session = useRef<Session | null>(null);
  const [live, setLive] = useState<Session | null>(null);
  const { ready, market, backfilling, loaded, openPine, replayView, escapeGuard } = notify;
  useEffect(() => {
    const el = container.current;
    if (!el) return;
    prepareReplay();
    ensurePineAction();
    ensureVelaLayerStyles(el.ownerDocument);
    // Pine needs an account: saved scripts are per user. Rebuilt when the account changes.
    const pine = userId ? createPineSession(userId) : null;
    const ws = new VelaWorkspace(el, {
      ...workspaceOptions(seed.current),
      ...(pine && { engines: pine.engines, indicators: pine.indicators }),
    });
    // The saved zoom on the latest candles, once they are in (subscribed in this task: see
    // frameLatestBars).
    const { latestBars } = seed.current;
    const barMs = (timeframeSeconds(seedTimeframe(seed.current)) ?? 3600) * 1000;
    const stopFraming = latestBars && !seed.current.visibleRange
      ? frameLatestBars(ws.active.chart, latestBars, barMs)
      : () => {};
    // Settings, indicators and drawings come back from the account. The remembered Pine
    // scripts compile as soon as they are known, while the candles load.
    const { symbol, drawingsScope = SYMBOL_DRAWINGS } = seed.current;
    const forgetChart = userId
      ? rememberChart(ws, {
        userId,
        scope: drawingsScope,
        symbol,
        timeframe: seedTimeframe(seed.current),
        isAppDrawing: (id) => isTradeDrawing(ws.active.chart, id),
        onScriptNames: (names) => pine?.precompile(names),
      })
      : () => {};
    // Opening the Pine panel means a script is coming: boot the worker meanwhile.
    const detachPine = pine
      ? attachPineOpener(ws.root, () => {
        pine.prewarm(true);
        openPine();
      })
      : () => {};
    const { replay, escape } = attachHelpers(ws, {
      ready, market, backfilling, loaded, openPine, replayView, escapeGuard,
    });
    const s: Session = {
      ws, replay, escape, chart: null, offChart: () => {}, theme: seed.current.theme, pine,
    };
    session.current = s;
    setLive(s);
    const follow = () => followChart(s, ready, market, backfilling, loaded);
    const offs = [ws.on('cell:created', follow), ws.on('cell:active', follow)];
    follow();
    escapeGuard(escape);
    return () => {
      session.current = null;
      setLive(null);
      offs.forEach((off) => off());
      s.offChart();
      ready(null);
      escapeGuard(null);
      escape.destroy();
      replay.destroy();
      replayView(REPLAY_OFF);
      detachPine();
      forgetChart();
      stopFraming();
      ws.destroy();
      pine?.terminate();
    };
  }, [container, seed, userId, ready, market, backfilling, loaded, openPine, replayView, escapeGuard]);
  return { session, live };
}

/** Over Vela's own DOM (its rails and loader) until the first bars land. */
const SKELETON_Z = 20;
const SKELETON_FADE_MS = 150;

const ChartWorkspace: React.FC<ChartWorkspaceProps> = ({
  symbol,
  interval,
  timeframe,
  visibleRange,
  latestBars,
  endMs,
  drawingsScope,
  onChartReady,
  onMarketChange,
  onEscapeGuard,
}) => {
  const theme = useTheme();
  const container = useRef<HTMLDivElement>(null);
  const seed = useRef<Seed>({
    symbol, interval, timeframe, visibleRange, latestBars, endMs, drawingsScope, theme,
  });
  seed.current = {
    symbol, interval, timeframe, visibleRange, latestBars, endMs, drawingsScope, theme,
  };
  const notifyReady = useStableCallback(onChartReady);
  const notifyMarket = useStableCallback(onMarketChange);
  const notifyEscapeGuard = useStableCallback(onEscapeGuard);
  const [replayView, setReplayView] = useState<ReplayView>(REPLAY_OFF);
  const [backfilling, setBackfilling] = useState(false);
  const [pineOpen, setPineOpen] = useState(false);
  const [chart, setChart] = useState<Vela | null>(null);
  const ready = useCallback(
    (next: Vela | null) => {
      setChart(next);
      notifyReady(next);
    },
    [notifyReady],
  );
  const openPine = useCallback(() => setPineOpen(true), []);
  // True once the chart's first load has ended (Vela emits `load:end` however it ended, so a
  // failed load lifts the skeleton too and Vela's own message shows).
  const [painted, setPainted] = useState(false);
  const loaded = useCallback(() => setPainted(true), []);
  const notify = useMemo(
    () => ({
      ready,
      market: notifyMarket,
      backfilling: setBackfilling,
      loaded,
      openPine,
      replayView: setReplayView,
      escapeGuard: notifyEscapeGuard,
    }),
    [ready, notifyMarket, loaded, openPine, notifyEscapeGuard],
  );
  const userId = useAuth().user?.id ?? null;
  const { session, live } = useWorkspaceSession(container, seed, notify, userId);
  // Once the candles are up, boot the Pine worker for someone with saved scripts.
  useEffect(() => {
    if (painted) live?.pine?.prewarm();
  }, [painted, live]);
  const ws = chart ? live?.ws ?? null : null;
  const runPine = useMemo(
    () => (ws ? (source: string) => runPineOnWorkspace(ws, source) : null),
    [ws],
  );
  const refreshPicker = useCallback(() => {
    if (ws && userId) refreshPineManifest(ws, userId);
  }, [ws, userId]);
  const picking = replayView.phase === 'picking';
  const themeBackground = theme.palette.background.paper;
  useEffect(() => {
    if (!picking || !live || !chart) return undefined;
    // Veil with the plot's own background (the user may have chosen one unlike the app's).
    const background = layoutOf(chart)?.background ?? themeBackground;
    return showPickLook(live.ws.root, chart.renderer, background);
  }, [picking, live, chart, themeBackground]);

  useEffect(() => {
    const s = session.current;
    if (!s || s.theme === theme) return;
    // The app switched light/dark: the chart follows, except for colors the user chose
    // (setTheme resets them, so they are read first and put back).
    const cells = s.ws.cells();
    const chosen = cells.map((cell) => customLayoutColors(layoutOf(cell.chart), s.theme));
    s.theme = theme;
    s.ws.setTheme(velaTheme(theme));
    const colors = candleColorOptions(theme);
    cells.forEach((cell, i) => {
      cell.chart.renderer.set(colors);
      if (Object.keys(chosen[i]).length > 0) cell.chart.renderer.applyConfig({ layout: chosen[i] });
    });
  }, [session, theme]);

  return (
    <>
      <Box sx={{ position: 'relative', width: '100%', height: '100%', minWidth: 0, minHeight: 0 }}>
        <Box ref={container} sx={{ width: '100%', height: '100%', minWidth: 0, minHeight: 0 }} />
        <HistoryLoadingCard visible={backfilling} />
        <Fade in={!painted} appear={false} timeout={{ exit: SKELETON_FADE_MS }} unmountOnExit>
          <Box sx={{ position: 'absolute', inset: 0, zIndex: SKELETON_Z }}>
            <ChartSkeleton />
          </Box>
        </Fade>
      </Box>
      <ReplayStrip ws={live?.ws ?? null} controller={live?.replay ?? null} view={replayView} />
      {userId && (
        <PineScriptsDialog
          open={pineOpen}
          onClose={() => setPineOpen(false)}
          runScript={runPine}
          userId={userId}
          onLibraryChange={refreshPicker}
        />
      )}
    </>
  );
};

export default ChartWorkspace;
