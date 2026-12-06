/**
 * The Replay entry points Vela's open-source shell lacks (it ships replay as an API only):
 * a topbar "Replay" button, next to Indicators, and a "Replay from this bar" row in the
 * chart's right-click menu.
 *
 * Vela's action registry is global, so the actions are registered once per page and route
 * each press to the replay controller of the workspace that projected them (`ctx.host` is
 * that workspace's root). A workspace without an attached controller shows neither entry,
 * and a detached one (its dialog closed) is forgotten.
 */
import { registerWidgetAction, type WidgetContext } from '@luxalgo/vela/plugin';

/** What the actions drive (see replayController). */
export interface ReplayHandle {
  /** The topbar button: pick a start bar, cancel the pick, or end the replay. */
  toggle(): void;
  /** Start replaying from the bar that opens at `time` (epoch ms). */
  startAt(time: number): void;
}

export const REPLAY_ACTION_ID = 'journotrades.replay';
export const REPLAY_HERE_ACTION_ID = 'journotrades.replay-here';

const handles = new WeakMap<HTMLElement, ReplayHandle>();
let registered = false;

const handleOf = (ctx: WidgetContext) => handles.get(ctx.host);

/** Register both actions, once per page. */
export function ensureReplayActions(): void {
  if (registered) return;
  registered = true;
  registerWidgetAction({
    id: REPLAY_ACTION_ID,
    target: 'topbar',
    label: 'Replay',
    icon: 'replay',
    align: 'left',
    when: (ctx) => handleOf(ctx) !== undefined,
    run: (ctx) => handleOf(ctx)?.toggle(),
  });
  registerWidgetAction({
    id: REPLAY_HERE_ACTION_ID,
    target: 'context:body',
    label: 'Replay from this bar',
    icon: 'replay',
    when: (ctx) => handleOf(ctx) !== undefined && typeof ctx.pointer?.time === 'number',
    run: (ctx) => {
      const time = ctx.pointer?.time;
      if (typeof time === 'number') handleOf(ctx)?.startAt(time);
    },
  });
}

/** Route the actions of the workspace rooted at `root` to `handle`; returns the detach. */
export function attachReplayHandle(root: HTMLElement, handle: ReplayHandle): () => void {
  handles.set(root, handle);
  return () => {
    if (handles.get(root) === handle) handles.delete(root);
  };
}
