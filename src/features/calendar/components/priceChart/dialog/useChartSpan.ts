/**
 * The time span of the chart's current market that the trade markers must cover: what Vela
 * has loaded (`history:complete`'s oldest bar to now) joined with every visible range
 * (`viewport:changed`). It only grows, in whole UTC days, and never past now, so panning
 * produces a handful of state changes and the trades query fetches only new edges.
 *
 * Starts over on each market (`marketKey`) from the range on screen then (the market switch
 * is reported once its bars are painted). Null until the chart shows something.
 */
import { useEffect, useState } from 'react';
import type { Vela } from '@luxalgo/vela';
import { DAY_MS } from '../../../utils/priceChartWindow';

export interface ChartSpan {
  /** Epoch ms. */
  from: number;
  to: number;
}

/** `prev` widened to cover [from, to] (days, capped at now); `prev` itself when it already does. */
export function growSpan(
  prev: ChartSpan | null,
  from: number,
  to: number,
  nowMs: number
): ChartSpan | null {
  if (!Number.isFinite(from) || !Number.isFinite(to)) return prev;
  const end = Math.min(Math.ceil(to / DAY_MS) * DAY_MS, nowMs);
  const start = Math.min(Math.floor(from / DAY_MS) * DAY_MS, end);
  if (prev && prev.from <= start && prev.to >= end) return prev;
  if (!prev) return { from: start, to: end };
  return { from: Math.min(prev.from, start), to: Math.max(prev.to, end) };
}

export function useChartSpan(chart: Vela | null, marketKey: string, nowMs: number) {
  const [span, setSpan] = useState<ChartSpan | null>(null);
  useEffect(() => {
    if (!chart) {
      setSpan(null);
      return undefined;
    }
    const grow = (from: number, to: number) => setSpan((prev) => growSpan(prev, from, to, nowMs));
    const shown = chart.getVisibleRange();
    setSpan(shown ? growSpan(null, shown.from, shown.to, nowMs) : null);
    const offs = [
      chart.on('viewport:changed', ({ from, to }) => grow(from, to)),
      chart.on('history:complete', ({ oldestTime, barsLoaded }) => {
        if (barsLoaded > 0) grow(oldestTime, nowMs);
      }),
    ];
    return () => offs.forEach((off) => off());
  }, [chart, marketKey, nowMs]);
  return span;
}
