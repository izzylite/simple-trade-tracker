/**
 * Who an Escape press belongs to while the chart dialog is open: the workspace, or the
 * dialog (which then closes). Mirrors the shell's own rule (`VelaWorkspace.escapeIsSpent`,
 * `@luxalgo/vela@0.11.1`): an Escape that closes a menu, leaves full screen, clears a
 * selection or cancels a drawing tool is spent on that alone.
 *
 * Two kinds of claim:
 * - `'consumed'`: this guard did the work (stopped picking a replay start bar, disarmed a
 *   tool or mode, cleared a drawing selection); the caller stops the event there, so a
 *   focus anywhere in the dialog works, not just on the chart.
 * - `'vela'`: the workspace's own handlers use it (an open menu, popover, dialog or drawer,
 *   a text field, full screen); the caller lets it through but must not close.
 *
 * What is open is judged as the key goes down: a window capture-phase listener, which runs
 * ahead of Vela's document-level handlers, snapshots it, because Vela's popovers and its full
 * screen act on Escape at the document, ahead of the dialog's handlers.
 */
import type { Vela } from '@luxalgo/vela';
import type { VelaWorkspace } from '@luxalgo/vela/workspace';

export type EscapeClaim = 'free' | 'consumed' | 'vela';

export interface EscapeGuard {
  /** Claim an Escape keydown (any other key is `'free'`); acts on `'consumed'`. */
  claim(event: KeyboardEvent): EscapeClaim;
}

export interface EscapeGuardHost {
  ws: Pick<VelaWorkspace, 'root' | 'chart' | 'fullscreen'>;
  /** The replay is waiting for a start bar to be picked. */
  replayPicking(): boolean;
  /** Stop picking a start bar. */
  exitReplayPick(): void;
}

export interface WorkspaceEscapeGuard extends EscapeGuard {
  /** Track a chart's drawing selection; returns the unsubscribe. */
  follow(chart: Vela): () => void;
  destroy(): void;
}

/**
 * The surface events every Vela menu, popover, dialog, drawer and side panel dispatches
 * (`@luxalgo/vela-ui/surface-events`; workspace.md "Following menus and panels"). Spelled
 * out here: importing them would load Vela's UI kit at module scope.
 */
export const SURFACE_OPEN_EVENT = 'vela:surface-open';
export const SURFACE_CLOSE_EVENT = 'vela:surface-close';

/** Focus inside one of these (in the shell) means a Vela surface holds the key. */
const HOLDER_SELECTOR = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';

function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);
}

/** Open surfaces in the shell, side panels left out (Escape does not close them). */
function trackSurfaces(root: HTMLElement) {
  const open = new Set<Element>();
  const onSurface = (ev: Event) => {
    const el = ev.target;
    const kind = (ev as CustomEvent<{ kind?: string }>).detail?.kind;
    if (!(el instanceof Element) || kind === 'panel') return;
    if (ev.type === SURFACE_OPEN_EVENT) open.add(el);
    else open.delete(el);
  };
  root.addEventListener(SURFACE_OPEN_EVENT, onSurface);
  root.addEventListener(SURFACE_CLOSE_EVENT, onSurface);
  return {
    any: () => {
      Array.from(open).forEach((el) => !el.isConnected && open.delete(el));
      return open.size > 0;
    },
    stop: () => {
      root.removeEventListener(SURFACE_OPEN_EVENT, onSurface);
      root.removeEventListener(SURFACE_CLOSE_EVENT, onSurface);
      open.clear();
    },
  };
}

/** Disarm a tool or mode, or clear a selection, on the chart; true when it did any. */
function cancelDrawingState(chart: Vela, selected: number): boolean {
  const { drawings } = chart;
  const tool = drawings.getTool();
  const mode = drawings.getMode();
  if (tool === null && mode === null && selected === 0) return false;
  if (selected > 0) drawings.select(null);
  if (tool !== null) drawings.setTool(null);
  if (mode !== null) drawings.setMode(null);
  return true;
}

export function createEscapeGuard(host: EscapeGuardHost): WorkspaceEscapeGuard {
  const { ws } = host;
  const root = ws.root;
  const surfaces = trackSurfaces(root);
  const selections = new WeakMap<Vela, number>();
  const velaHolds = (ev: KeyboardEvent): boolean => {
    // Vela's `openDialogs > 0` check is covered: its dialogs announce a 'dialog' surface and
    // focus inside one matches role=dialog below.
    if (ws.fullscreen || isEditable(ev.target) || surfaces.any()) return true;
    const holder = ev.target instanceof Element ? ev.target.closest(HOLDER_SELECTOR) : null;
    return holder !== null && holder !== root && root.contains(holder);
  };
  // The verdict as the key went down, before any of Vela's handlers ran.
  let snapshot: { event: KeyboardEvent; vela: boolean } | null = null;
  const view = root.ownerDocument.defaultView;
  const onWindowKey = (ev: KeyboardEvent) => {
    if (ev.key === 'Escape') snapshot = { event: ev, vela: velaHolds(ev) };
  };
  view?.addEventListener('keydown', onWindowKey, true);

  const judge = (ev: KeyboardEvent): EscapeClaim => {
    if (host.replayPicking()) {
      host.exitReplayPick();
      return 'consumed';
    }
    const vela = snapshot?.event === ev ? snapshot.vela : velaHolds(ev);
    if (vela || ev.defaultPrevented) return 'vela';
    const chart = ws.chart;
    return cancelDrawingState(chart, selections.get(chart) ?? 0) ? 'consumed' : 'free';
  };
  // What the press that started a held Escape was spent on: its auto-repeats are too, so
  // holding the key never closes the dialog right after cancelling something.
  let held: EscapeClaim = 'free';

  return {
    claim: (ev) => {
      if (ev.key !== 'Escape') return 'free';
      if (ev.repeat && held !== 'free') return held;
      held = judge(ev);
      return held;
    },
    follow: (chart) =>
      chart.on('drawing:selected', ({ ids }) => selections.set(chart, ids.length)),
    destroy: () => {
      view?.removeEventListener('keydown', onWindowKey, true);
      surfaces.stop();
      snapshot = null;
    },
  };
}
