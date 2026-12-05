/**
 * Keeps a chart's trade drawings in step with their specs: each spec is placed with
 * `chart.drawings.add` and locked at once; a change of specs (by content) or of chart removes
 * the previous set first. Returns the ids it placed, so other drawing tools (Fib) can tell the
 * user's drawings from the trades'. Nothing is ever serialised or persisted.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Vela } from '@luxalgo/vela';
import type { DrawingSpec } from './tradeDrawings';

type AddInit = Parameters<Vela['drawings']['add']>[1];

const NONE: ReadonlySet<string> = new Set();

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

export function useTradeDrawings(chart: Vela | null, specs: DrawingSpec[]): ReadonlySet<string> {
  // Keyed by content: a caller that rebuilds equal specs each render must not redraw.
  const key = JSON.stringify(specs);
  const [ids, setIds] = useState<ReadonlySet<string>>(NONE);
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
    const added = addLocked(chart, JSON.parse(key) as DrawingSpec[]);
    setIds(new Set(added));
    return () => {
      if (current.current === chart) chart.drawings.removeMany(added);
    };
  }, [chart, key]);

  return ids;
}
