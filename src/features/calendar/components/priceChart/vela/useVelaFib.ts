/**
 * The Fib tool through Vela's own retracement tool (`fibretracement`): Vela draws it, with its
 * levels, labels and handles. One placement per arming: stay mode is turned off, so the tool
 * disarms itself after each Fib (`drawing:tool` → null), and `active` mirrors the armed tool
 * from every source (this hook, Vela's one-shot disarm, its Escape on the focused canvas).
 *
 * The user's drawings are every drawing on the chart that is not a trade drawing: `hasFib`
 * and `clear` read the trade-drawing ids as of the latest render, since `useTradeDrawings`
 * re-places those under new ids after an undo or a delete. Nothing is serialised.
 *
 * `toggle` acts on the `active` of the render it came from, so a stale `toggle` from an armed
 * render only ever disarms (`setTool(null)`, a no-op when already disarmed): it never re-arms.
 *
 * Escape (for the dialog): Vela's canvas keydown cancels an in-progress placement and disarms
 * (`active` turns false before the Dialog's own Escape handling runs), and never stops the
 * event, so `onClose(escapeKeyDown)` cannot tell an armed press. Take Escape first, in the
 * capture phase, before the canvas sees it:
 *   onKeyDownCapture={(e) => { if (e.key === 'Escape' && fib.active) {
 *     fib.toggle(); e.stopPropagation(); } }}
 * `setTool(null)` also cancels an in-progress placement, so that press only disarms.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Vela } from '@luxalgo/vela';

export interface FibTool {
  active: boolean;
  hasFib: boolean;
  /** Arm the Fib tool, or disarm it (leaving mid-draw cancels the draw). */
  toggle(): void;
  /** Remove the user's drawings (never the trades') and disarm. */
  clear(): void;
}

/** Vela's tool key for the Fibonacci retracement. */
const FIB_TOOL = 'fibretracement';

/** The `chart.on` events after which the set of drawings may have changed. */
const DRAWING_SET_EVENTS = [
  'drawing:created',
  'drawing:removed',
  'drawing:replaced',
  // An undo/redo stands in for created/removed: they do not fire for what it brings back.
  'drawing:history',
] as const;

function userDrawingIds(chart: Vela, tradeIds: ReadonlySet<string>): string[] {
  return chart.drawings
    .all()
    .map((d) => d.id)
    .filter((id) => !tradeIds.has(id));
}

/** Mirror the armed tool and the user's drawings of one chart; returns the unsubscribe. */
function followChart(
  chart: Vela,
  tradeIds: { readonly current: ReadonlySet<string> },
  setActive: (on: boolean) => void,
  setHasFib: (has: boolean) => void
): () => void {
  const recount = () => setHasFib(userDrawingIds(chart, tradeIds.current).length > 0);
  chart.drawings.setStayMode(false);
  setActive(chart.drawings.getTool() === FIB_TOOL);
  recount();
  const offs = [
    chart.on('drawing:tool', ({ type }) => setActive(type === FIB_TOOL)),
    ...DRAWING_SET_EVENTS.map((event) => chart.on(event, recount)),
  ];
  return () => offs.forEach((off) => off());
}

export function useVelaFib(chart: Vela | null, tradeDrawingIds: ReadonlySet<string>): FibTool {
  const [active, setActive] = useState(false);
  const [hasFib, setHasFib] = useState(false);
  const tradeIds = useRef(tradeDrawingIds);

  // A layout effect: the trade drawings are re-placed (raising `drawing:created`) before
  // their new ids arrive, so the count is redone with them before the frame is painted.
  useLayoutEffect(() => {
    tradeIds.current = tradeDrawingIds;
    if (chart) setHasFib(userDrawingIds(chart, tradeDrawingIds).length > 0);
  }, [chart, tradeDrawingIds]);

  useEffect(() => {
    if (!chart) {
      setActive(false);
      setHasFib(false);
      return undefined;
    }
    return followChart(chart, tradeIds, setActive, setHasFib);
  }, [chart]);

  const toggle = useCallback(() => {
    chart?.drawings.setTool(active ? null : FIB_TOOL);
  }, [chart, active]);

  const clear = useCallback(() => {
    if (!chart) return;
    chart.drawings.setTool(null);
    const ids = userDrawingIds(chart, tradeIds.current);
    if (ids.length > 0) chart.drawings.removeMany(ids);
  }, [chart]);

  return { active, hasFib, toggle, clear };
}
