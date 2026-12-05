/**
 * Keeps a chart's trade drawings in step with their specs: each spec is placed with
 * `chart.drawings.add` and locked at once; a change of specs (by content) or of chart removes
 * the previous set first. Returns the ids it placed, so other drawing tools (Fib) can tell the
 * user's drawings from the trades'. Nothing is ever serialised or persisted.
 *
 * The trade drawings survive the user's edits: an undo/redo (`drawing:history`), an eraser or
 * delete (`drawing:removed`), an unlock (`drawing:edited`) or a replaced document
 * (`drawing:replaced`) that leaves an owned drawing missing or unlocked, or brings back one
 * placed earlier, re-places the current specs. The hook's own removes and adds are ignored.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Vela } from '@luxalgo/vela';
import type { DrawingSpec } from './tradeDrawings';

type AddInit = Parameters<Vela['drawings']['add']>[1];

const NONE: ReadonlySet<string> = new Set();

/** The `chart.on` events after which the trade drawings may have been undone or removed. */
const WATCHED_EVENTS = [
  'drawing:removed',
  'drawing:edited',
  'drawing:history',
  'drawing:replaced',
] as const;

/** Place and lock every spec; a type Vela will not place (add → null) is skipped. */
function addLocked(chart: Vela, specs: DrawingSpec[]): string[] {
  const ids: string[] = [];
  for (const { type, init } of specs) {
    const drawing = chart.drawings.add(type, init as AddInit);
    if (!drawing) continue;
    chart.drawings.lock(drawing.id);
    ids.push(drawing.id);
  }
  return ids;
}

/**
 * True when an owned drawing is gone or unlocked, or a drawing this hook placed earlier
 * (`minted`, not owned now) is back on the chart, e.g. after an undo.
 */
function needsResync(chart: Vela, owned: ReadonlySet<string>, minted: Set<string>): boolean {
  const present = new Map(chart.drawings.all().map((d) => [d.id, d]));
  for (const id of Array.from(owned)) {
    if (!present.get(id)?.locked) return true;
  }
  return Array.from(present.keys()).some((id) => minted.has(id) && !owned.has(id));
}

/**
 * Places the specs on one chart and keeps them there. `minted` holds every id ever placed on
 * this chart, so a stale trade drawing an undo brings back is removed, never doubled.
 */
function placeAndGuard(
  chart: Vela,
  specs: DrawingSpec[],
  minted: Set<string>,
  publish: (ids: ReadonlySet<string>) => void
) {
  let owned: ReadonlySet<string> = NONE;
  let syncing = false;
  const sync = () => {
    syncing = true;
    try {
      const stale = chart.drawings.all().filter((d) => minted.has(d.id)).map((d) => d.id);
      if (stale.length > 0) chart.drawings.removeMany(stale);
      const added = addLocked(chart, specs);
      added.forEach((id) => minted.add(id));
      owned = new Set(added);
    } finally {
      syncing = false;
    }
    publish(owned);
  };
  const onChange = () => {
    if (!syncing && needsResync(chart, owned, minted)) sync();
  };
  sync();
  const unsubscribe = WATCHED_EVENTS.map((event) => chart.on(event, onChange));
  return () => {
    unsubscribe.forEach((off) => off());
    return owned;
  };
}

export function useTradeDrawings(chart: Vela | null, specs: DrawingSpec[]): ReadonlySet<string> {
  // Keyed by content: a caller that rebuilds equal specs each render must not redraw.
  const key = JSON.stringify(specs);
  const [ids, setIds] = useState<ReadonlySet<string>>(NONE);
  const minted = useRef(new WeakMap<Vela, Set<string>>());
  // The chart as of the latest commit. Layout effects run before passive cleanups, so a
  // cleanup can tell that its chart was replaced (VelaChart destroys it before handing out
  // null or a new one) and must not be touched.
  const current = useRef<Vela | null>(chart);
  useLayoutEffect(() => {
    current.current = chart;
  }, [chart]);

  useEffect(() => {
    if (!chart) {
      setIds(NONE);
      return undefined;
    }
    const mintedHere = minted.current.get(chart) ?? new Set<string>();
    minted.current.set(chart, mintedHere);
    const stop = placeAndGuard(chart, JSON.parse(key) as DrawingSpec[], mintedHere, setIds);
    return () => {
      const owned = stop();
      if (current.current === chart && owned.size > 0) {
        chart.drawings.removeMany(Array.from(owned));
      }
    };
  }, [chart, key]);

  return ids;
}
