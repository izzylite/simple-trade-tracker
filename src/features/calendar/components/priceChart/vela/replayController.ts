/**
 * Drives the workspace's bar replay (`ws.replay`) for the Replay button, the right-click
 * row and the replay control strip, and reports a ReplayView for the controls to render.
 *
 * Picking a start bar follows the TradingView / vela.luxalgo.com flow: press Replay, then
 * click (or tap) a bar on the chart's plot. The replay starts paused there.
 * Vela types only: the workspace is handed in, so this stays testable without the chart.
 */
import type { ClickEvent } from '@luxalgo/vela';
import type { WorkspaceReplay } from '@luxalgo/vela/workspace';
import { logger } from 'utils/logger';
import type { ReplayHandle } from './replayAction';
import {
  reduceReplay,
  REPLAY_OFF,
  toggleIntent,
  type ReplayEvent,
  type ReplayView,
} from './replayState';

type ReplayApi = Pick<
  WorkspaceReplay,
  'start' | 'step' | 'play' | 'pause' | 'stop' | 'on' | 'state'
>;

export type PlotClick = Pick<ClickEvent, 'time' | 'paneKind'>;

export interface ReplayHost {
  replay: ReplayApi;
  /**
   * Subscribe to clicks and taps on the active chart's plot (Vela's `chart.onClick`: never
   * the legend, axes, a drawing or the end of a pan); null when there is no chart.
   */
  onPlotClick(cb: (e: PlotClick) => void): (() => void) | null;
}

export interface ReplayController extends ReplayHandle {
  play(): void;
  pause(): void;
  step(): void;
  setSpeed(intervalMs: number): void;
  /** Leave replay, or stop picking (a start still loading is abandoned). */
  exit(): void;
  /** Stop everything and unsubscribe (the chart is closing). */
  destroy(): void;
}

/** The start bar a plot click picks: the bar under the click itself; null off the bars. */
export function pickedBarTime(e: PlotClick): number | null {
  return e.paneKind === null ? null : e.time;
}

/**
 * Which `ws.replay.start` the user still wants. A start resolves only once the rewound
 * history is on screen, so the user can cancel (and pick again) in between: an abandoned
 * start's `replay:start` event is ignored and the replay it entered stopped once it settles.
 */
interface StartTracker {
  begin(from: number): number;
  /** Settle start `id`; true when it is still the wanted one (it stays wanted). */
  settle(id: number): boolean;
  abandon(): void;
  /** Abandon for good: the chart is closing, so nothing is to be stopped later either. */
  close(): void;
  /**
   * A `replay:start` event now comes from one of these starts, which is settling: ignore it.
   * Its settle reports the wanted one from the replay's state, and drops an abandoned one,
   * even when a newer (wanted) start is loading meanwhile.
   */
  stale(): boolean;
  /** A start is still loading. */
  pending(): boolean;
  /** Settled abandoned start: stop the replay it entered (none wanted since, not closed). */
  shouldStop(): boolean;
  /** The bar the wanted start asked for, once it has settled; null otherwise. */
  settledWantedFrom(): number | null;
}

function startTracker(): StartTracker {
  let seq = 0;
  let wanted = 0;
  let wantedFrom = 0;
  let wantedSettled = false;
  const inFlight = new Set<number>();
  let closed = false;
  return {
    begin: (from) => {
      wanted = ++seq;
      wantedFrom = from;
      wantedSettled = false;
      inFlight.add(wanted);
      return wanted;
    },
    settle: (id) => {
      inFlight.delete(id);
      if (wanted === id) wantedSettled = true;
      return wanted === id;
    },
    abandon: () => {
      wanted = 0;
    },
    close: () => {
      wanted = 0;
      closed = true;
    },
    stale: () => inFlight.size > 0,
    pending: () => inFlight.size > 0,
    shouldStop: () => wanted === 0 && !closed,
    settledWantedFrom: () => (wanted !== 0 && wantedSettled ? wantedFrom : null),
  };
}

function listen(
  replay: ReplayApi,
  emit: (e: ReplayEvent) => void,
  starts: StartTracker,
): Array<() => void> {
  return [
    replay.on('replay:start', ({ cursorTime, remaining }) => {
      if (!starts.stale()) emit({ type: 'started', cursorTime, remaining });
    }),
    replay.on('replay:step', ({ cursorTime, remaining }) =>
      emit({ type: 'step', cursorTime, remaining })),
    replay.on('replay:play', ({ intervalMs }) => emit({ type: 'play', intervalMs })),
    replay.on('replay:pause', () => emit({ type: 'pause' })),
    replay.on('replay:end', () => emit({ type: 'end' })),
  ];
}

interface StartContext {
  replay: ReplayApi;
  starts: StartTracker;
  emit: (e: ReplayEvent) => void;
  /** The cursor the controls show. */
  shownCursor: () => number | null;
}

/**
 * An abandoned start settled: stop the replay it entered when none is wanted, or, when the
 * wanted start already settled before it, seek back to the wanted bar (the abandoned one
 * cut the chart at its own bar after the controls had moved on).
 */
function settleAbandoned(ctx: StartContext) {
  const { replay, starts } = ctx;
  const s = replay.state;
  if (!s.active) return;
  if (starts.shouldStop()) {
    replay.stop();
    return;
  }
  const from = starts.settledWantedFrom();
  if (from !== null && s.cursorTime !== ctx.shownCursor()) startReplay(ctx, from);
}

/** Rewind to `time` (paused); the controls learn of it once the history is on screen. */
function startReplay(ctx: StartContext, time: number) {
  const { replay, starts, emit } = ctx;
  const id = starts.begin(time);
  replay.start({ from: time }).then(
    () => {
      const s = replay.state;
      if (!starts.settle(id)) settleAbandoned(ctx);
      else if (s.active) {
        emit({ type: 'started', cursorTime: s.cursorTime, remaining: s.remaining });
      }
    },
    (error: unknown) => {
      logger.error('Replay: start failed', error);
      if (starts.settle(id)) emit({ type: 'cancel' });
    },
  );
}

/** Wait for a click on the chart's plot and pick the bar under it; returns the cancel. */
function pickStartBar(host: ReplayHost, onPick: (time: number) => void): (() => void) | null {
  return host.onPlotClick((e) => {
    const time = pickedBarTime(e);
    if (time !== null) onPick(time);
  });
}

/** The current ReplayView, reported to `onView` whenever an event changes it. */
function replayViews(onView: (view: ReplayView) => void) {
  let current = REPLAY_OFF;
  const emit = (event: ReplayEvent) => {
    const next = reduceReplay(current, event);
    if (next === current) return;
    current = next;
    onView(current);
  };
  return { emit, view: () => current };
}

export function createReplayController(
  host: ReplayHost,
  onView: (view: ReplayView) => void,
): ReplayController {
  const { replay } = host;
  const { emit, view } = replayViews(onView);
  const starts = startTracker();
  const offs = listen(replay, emit, starts);
  const ctx: StartContext = { replay, starts, emit, shownCursor: () => view().cursorTime };
  let cancelPick: (() => void) | null = null;
  const stopPicking = () => {
    cancelPick?.();
    cancelPick = null;
  };
  const startAt = (time: number) => {
    stopPicking();
    startReplay(ctx, time);
  };
  const exit = () => {
    stopPicking();
    // A start still loading is not `active` yet: stopping abandons its load in Vela too.
    const loading = starts.pending();
    starts.abandon();
    if (view().phase === 'on' || replay.state.active || loading) replay.stop();
    emit({ type: 'cancel' });
  };
  const beginPick = () => {
    cancelPick = pickStartBar(host, startAt);
    if (cancelPick) emit({ type: 'pick' });
  };

  return {
    toggle: () => (toggleIntent(view().phase) === 'pick' ? beginPick() : exit()),
    startAt,
    play: () => void replay.play(view().intervalMs),
    pause: () => void replay.pause(),
    step: () => void replay.step(),
    setSpeed: (intervalMs) => {
      emit({ type: 'speed', intervalMs });
      if (view().playing) replay.play(intervalMs);
    },
    exit,
    destroy: () => {
      stopPicking();
      starts.close();
      offs.forEach((off) => off());
      if (replay.state.active) replay.stop();
    },
  };
}
