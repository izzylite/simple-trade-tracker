/**
 * The time span of the chart's current market that the trade markers must cover: the range on
 * screen (`viewport:changed`, `getVisibleRange`) plus one screen of margin on each side, in
 * whole UTC days and never past now. It follows the screen, not the history Vela has loaded,
 * so a 10-year chart never asks for 10 years of trades unless the user looks at them.
 *
 * The span holds while the screen stays inside it (panning within the margin and zooming in a
 * little change nothing), and is re-centred once the screen leaves it or shrinks well below
 * it. Its `centerMs` (the screen's centre) is where the trade drawings are counted from (see
 * `nearestTrades`).
 *
 * Starts over on each market (`marketKey`): from the range on screen then, which is none
 * while a switch is loading (the chart is blanked), then from `load:end`'s painted range.
 * Null until the chart shows something.
 */
import { useEffect, useState } from 'react';
import type { Vela } from '@luxalgo/vela';
import { DAY_MS } from '../../../utils/priceChartWindow';

export interface ChartSpan {
  /** Epoch ms. */
  from: number;
  to: number;
  /** The centre of the screen the span was framed on (≤ now), where trades are counted from. */
  centerMs: number;
}

/** A span wider than this many times a fresh one for the same screen is re-centred. */
const MAX_SPAN_RATIO = 2;

function freshSpan(from: number, to: number, nowMs: number): ChartSpan {
  const margin = Math.max(to - from, 0);
  const end = Math.min(Math.ceil((to + margin) / DAY_MS) * DAY_MS, nowMs);
  const start = Math.min(Math.floor((from - margin) / DAY_MS) * DAY_MS, end);
  // Not the span's own middle: a screen ending at now clips only the span's right side.
  return { from: start, to: end, centerMs: (from + Math.min(to, nowMs)) / 2 };
}

/**
 * The span for the screen [from, to]: `prev` itself while it still covers the screen and is
 * not far wider than needed, otherwise the screen plus one screen each side (days, ≤ now).
 */
export function frameSpan(
  prev: ChartSpan | null,
  from: number,
  to: number,
  nowMs: number
): ChartSpan | null {
  if (!Number.isFinite(from) || !Number.isFinite(to)) return prev;
  const next = freshSpan(from, to, nowMs);
  if (!prev) return next;
  const covers = prev.from <= from && prev.to >= Math.min(to, nowMs);
  const tight = prev.to - prev.from <= MAX_SPAN_RATIO * (next.to - next.from);
  if (covers && tight) return prev;
  const same = prev.from === next.from && prev.to === next.to && prev.centerMs === next.centerMs;
  return same ? prev : next;
}

export function useChartSpan(chart: Vela | null, marketKey: string, nowMs: number) {
  const [span, setSpan] = useState<ChartSpan | null>(null);
  useEffect(() => {
    if (!chart) {
      setSpan(null);
      return undefined;
    }
    const frame = (from: number, to: number) =>
      setSpan((prev) => frameSpan(prev, from, to, nowMs));
    const frameShown = () => {
      const shown = chart.getVisibleRange();
      if (shown) frame(shown.from, shown.to);
    };
    // A new market blanks the chart (no range): nothing is drawn until its bars land.
    setSpan(null);
    frameShown();
    const offs = [
      chart.on('viewport:changed', ({ from, to }) => frame(from, to)),
      chart.on('load:end', ({ bars }) => {
        if (bars > 0) frameShown();
      }),
    ];
    return () => offs.forEach((off) => off());
  }, [chart, marketKey, nowMs]);
  return span;
}
