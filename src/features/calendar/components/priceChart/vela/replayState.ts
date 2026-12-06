/**
 * Bar replay as the controls see it: off, waiting for the user to pick a start bar, or
 * replaying (playing or paused). Pure: the controller feeds it Vela's replay events.
 */

export type ReplayPhase = 'off' | 'picking' | 'on';

export interface ReplayView {
  phase: ReplayPhase;
  playing: boolean;
  /** Time between two revealed bars while playing. */
  intervalMs: number;
  /** Open time of the newest bar on screen (epoch ms); null when not replaying. */
  cursorTime: number | null;
  /** Bars still hidden. */
  remaining: number;
}

export type ReplayEvent =
  | { type: 'pick' }
  | { type: 'cancel' }
  | { type: 'started'; cursorTime: number | null; remaining: number }
  | { type: 'step'; cursorTime: number; remaining: number }
  | { type: 'play'; intervalMs: number }
  | { type: 'pause' }
  | { type: 'speed'; intervalMs: number }
  | { type: 'end' };

/** Playback speeds, slowest first (Vela's default pace is one bar a second). */
export const REPLAY_SPEEDS: ReadonlyArray<{ label: string; intervalMs: number }> = [
  { label: '0.5x', intervalMs: 2000 },
  { label: '1x', intervalMs: 1000 },
  { label: '2x', intervalMs: 500 },
  { label: '4x', intervalMs: 250 },
  { label: '10x', intervalMs: 100 },
];

export const REPLAY_OFF: ReplayView = {
  phase: 'off',
  playing: false,
  intervalMs: 1000,
  cursorTime: null,
  remaining: 0,
};

/** What the Replay button does from a phase. */
export function toggleIntent(phase: ReplayPhase): 'pick' | 'cancel' | 'stop' {
  if (phase === 'off') return 'pick';
  return phase === 'picking' ? 'cancel' : 'stop';
}

export function reduceReplay(view: ReplayView, event: ReplayEvent): ReplayView {
  switch (event.type) {
    case 'pick':
      return view.phase === 'off' ? { ...view, phase: 'picking' } : view;
    case 'cancel':
      return view.phase === 'picking' ? { ...view, phase: 'off' } : view;
    case 'started': {
      const { cursorTime, remaining } = event;
      return { ...view, phase: 'on', playing: false, cursorTime, remaining };
    }
    case 'step':
      return { ...view, phase: 'on', cursorTime: event.cursorTime, remaining: event.remaining };
    case 'play':
      return { ...view, playing: true, intervalMs: event.intervalMs };
    case 'pause':
      return { ...view, playing: false };
    case 'speed':
      return { ...view, intervalMs: event.intervalMs };
    case 'end':
      return { ...REPLAY_OFF, intervalMs: view.intervalMs };
  }
}
