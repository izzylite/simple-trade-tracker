/**
 * Drives the workspace's bar replay (`ws.replay`) for the Replay button, the right-click
 * row and the replay control strip, and reports a ReplayView for the controls to render.
 *
 * Picking a start bar follows the TradingView / vela.luxalgo.com flow: press Replay, then
 * click a bar on the chart (the bar under the crosshair). The replay starts paused there.
 * Vela types only: the workspace is handed in, so this stays testable without the chart.
 */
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

export interface ReplayHost {
  replay: ReplayApi;
  /** The active chart's surface: a click there picks the start bar. */
  pickSurface(): HTMLElement | null;
  /** Open time of the bar under the active chart's crosshair (epoch ms). */
  crossTime(): number | null;
}

export interface ReplayController extends ReplayHandle {
  play(): void;
  pause(): void;
  step(): void;
  setSpeed(intervalMs: number): void;
  /** Leave replay, or stop picking. */
  exit(): void;
  /** Stop everything and unsubscribe (the chart is closing). */
  destroy(): void;
}

function listen(replay: ReplayApi, emit: (e: ReplayEvent) => void): Array<() => void> {
  return [
    replay.on('replay:start', ({ cursorTime, remaining }) =>
      emit({ type: 'started', cursorTime, remaining })),
    replay.on('replay:step', ({ cursorTime, remaining }) =>
      emit({ type: 'step', cursorTime, remaining })),
    replay.on('replay:play', ({ intervalMs }) => emit({ type: 'play', intervalMs })),
    replay.on('replay:pause', () => emit({ type: 'pause' })),
    replay.on('replay:end', () => emit({ type: 'end' })),
  ];
}

/** Rewind to `time` (paused); the controls learn of it once the history is on screen. */
function startReplay(replay: ReplayApi, time: number, emit: (e: ReplayEvent) => void) {
  replay.start({ from: time }).then(
    () => {
      const s = replay.state;
      if (s.active) emit({ type: 'started', cursorTime: s.cursorTime, remaining: s.remaining });
    },
    (error: unknown) => {
      logger.error('Replay: start failed', error);
      emit({ type: 'cancel' });
    },
  );
}

/** Wait for a click on the chart and pick the bar under the crosshair; returns the cancel. */
function pickStartBar(host: ReplayHost, onPick: (time: number) => void): (() => void) | null {
  const surface = host.pickSurface();
  if (!surface) return null;
  const onClick = () => {
    const time = host.crossTime();
    if (time !== null) onPick(time);
  };
  surface.addEventListener('click', onClick, true);
  return () => surface.removeEventListener('click', onClick, true);
}

export function createReplayController(
  host: ReplayHost,
  onView: (view: ReplayView) => void,
): ReplayController {
  const { replay } = host;
  let view = REPLAY_OFF;
  const emit = (event: ReplayEvent) => {
    const next = reduceReplay(view, event);
    if (next === view) return;
    view = next;
    onView(view);
  };
  const offs = listen(replay, emit);
  let cancelPick: (() => void) | null = null;
  const stopPicking = () => {
    cancelPick?.();
    cancelPick = null;
  };
  const startAt = (time: number) => {
    stopPicking();
    startReplay(replay, time, emit);
  };
  const exit = () => {
    stopPicking();
    if (view.phase === 'on' || replay.state.active) replay.stop();
    emit({ type: 'cancel' });
  };
  const beginPick = () => {
    cancelPick = pickStartBar(host, startAt);
    if (cancelPick) emit({ type: 'pick' });
  };

  return {
    toggle: () => (toggleIntent(view.phase) === 'pick' ? beginPick() : exit()),
    startAt,
    play: () => void replay.play(view.intervalMs),
    pause: () => void replay.pause(),
    step: () => void replay.step(),
    setSpeed: (intervalMs) => {
      emit({ type: 'speed', intervalMs });
      if (view.playing) replay.play(intervalMs);
    },
    exit,
    destroy: () => {
      stopPicking();
      offs.forEach((off) => off());
      if (replay.state.active) replay.stop();
    },
  };
}
