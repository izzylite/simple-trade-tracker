/**
 * Keeps a chart's trade drawings in step with their specs: each spec is placed with
 * `chart.drawings.add` and locked at once. Specs are keyed by trade and content, so a change
 * of specs only removes the drawings whose spec went away and adds the new ones: a span that
 * grows or slides touches its edges, not every trade. A change of chart starts over. Returns
 * the ids it placed, so callers can tell the user's drawings from the trades'; anything that
 * saves a chart's drawings asks `isTradeDrawing` (synchronous, so a save right after a
 * placement already knows it) and leaves them out.
 *
 * The trade drawings survive the user's edits: an undo/redo (`drawing:history`), an eraser or
 * delete (`drawing:removed`), an unlock (`drawing:edited`) or a replaced document
 * (`drawing:replaced`) that leaves an owned drawing missing or unlocked, or brings back one
 * placed earlier, re-places the current specs. The hook's own removes and adds are ignored.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Vela } from '@luxalgo/vela';
import type { DrawingSpec } from './tradeDrawings';

type AddInit = Parameters<Vela['drawings']['add']>[1];

const NONE: ReadonlySet<string> = new Set();

/** Every trade drawing id ever placed, per chart (an undo can bring a stale one back). */
const MINTED = new WeakMap<Vela, Set<string>>();

/** True for a drawing this hook placed on `chart` (a trade marker, not the user's). */
export function isTradeDrawing(chart: Vela, id: string): boolean {
  return MINTED.get(chart)?.has(id) ?? false;
}

/** The `chart.on` events after which the trade drawings may have been undone or removed. */
const WATCHED_EVENTS = [
  'drawing:removed',
  'drawing:edited',
  'drawing:history',
  'drawing:replaced',
] as const;

/**
 * The specs by key: trade id + content, with a running count so two equal specs both draw.
 * Rebuilt only when the specs array changes, never per render.
 */
function keySpecs(specs: DrawingSpec[]): Map<string, DrawingSpec> {
  const keyed = new Map<string, DrawingSpec>();
  for (const spec of specs) {
    const base = JSON.stringify(spec);
    let n = 0;
    while (keyed.has(`${base}#${n}`)) n += 1;
    keyed.set(`${base}#${n}`, spec);
  }
  return keyed;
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

/** Place and lock one spec; null for a type Vela will not place (add → null). */
function addLocked(chart: Vela, { type, init }: DrawingSpec): string | null {
  const drawing = chart.drawings.add(type, init as AddInit);
  if (!drawing) return null;
  chart.drawings.lock(drawing.id);
  return drawing.id;
}

interface Guard {
  /** Draw `next`: remove what left it, add what is new. */
  update(next: Map<string, DrawingSpec>): void;
  /** Stop listening; returns the ids still owned. */
  stop(): string[];
}

/**
 * Owns the trade drawings on one chart and keeps them there. `minted` holds every id ever
 * placed on this chart, so a stale trade drawing an undo brings back is removed, never doubled.
 */
function guardChart(
  chart: Vela,
  minted: Set<string>,
  publish: (ids: ReadonlySet<string>) => void
): Guard {
  let wanted = new Map<string, DrawingSpec>();
  let owned = new Map<string, string>(); // key -> drawing id
  let syncing = false;
  const ownedIds = () => new Set(owned.values());
  const place = (key: string, spec: DrawingSpec) => {
    const id = addLocked(chart, spec);
    if (id === null) return;
    minted.add(id);
    owned.set(key, id);
  };
  const run = (work: () => void) => {
    syncing = true;
    try {
      work();
    } finally {
      syncing = false;
    }
    publish(ownedIds());
  };
  const resync = () => run(() => {
    const stale = chart.drawings.all().filter((d) => minted.has(d.id)).map((d) => d.id);
    if (stale.length > 0) chart.drawings.removeMany(stale);
    owned = new Map();
    wanted.forEach((spec, key) => place(key, spec));
  });
  const onChange = () => {
    if (!syncing && needsResync(chart, ownedIds(), minted)) resync();
  };
  const unsubscribe = WATCHED_EVENTS.map((event) => chart.on(event, onChange));
  return {
    update: (next) => run(() => {
      const gone = Array.from(owned).filter(([key]) => !next.has(key));
      if (gone.length > 0) chart.drawings.removeMany(gone.map(([, id]) => id));
      gone.forEach(([key]) => owned.delete(key));
      wanted = next;
      next.forEach((spec, key) => {
        if (!owned.has(key)) place(key, spec);
      });
    }),
    stop: () => {
      unsubscribe.forEach((off) => off());
      return Array.from(owned.values());
    },
  };
}

/** Same ids, so publishing would only re-render. */
function sameIds(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a.size === b.size && Array.from(a).every((id) => b.has(id));
}

export function useTradeDrawings(chart: Vela | null, specs: DrawingSpec[]): ReadonlySet<string> {
  const keyed = useMemo(() => keySpecs(specs), [specs]);
  const [ids, setIds] = useState<ReadonlySet<string>>(NONE);
  const guard = useRef<Guard | null>(null);
  // The chart as of the latest commit. Layout effects run before passive cleanups, so a
  // cleanup can tell that its chart was replaced (the workspace destroys it before handing
  // out null or a new one) and must not be touched.
  const current = useRef<Vela | null>(chart);
  useLayoutEffect(() => {
    current.current = chart;
  }, [chart]);

  useEffect(() => {
    if (!chart) {
      setIds(NONE);
      return undefined;
    }
    const mintedHere = MINTED.get(chart) ?? new Set<string>();
    MINTED.set(chart, mintedHere);
    const publish = (next: ReadonlySet<string>) =>
      setIds((prev) => (sameIds(prev, next) ? prev : next));
    const g = guardChart(chart, mintedHere, publish);
    guard.current = g;
    return () => {
      if (guard.current === g) guard.current = null;
      const owned = g.stop();
      if (current.current === chart && owned.length > 0) chart.drawings.removeMany(owned);
    };
  }, [chart]);

  // Declared after the chart effect, so a new chart's guard exists when this runs.
  useEffect(() => {
    guard.current?.update(keyed);
  }, [chart, keyed]);

  return ids;
}
