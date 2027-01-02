/**
 * Tells when the user zooms a chart: how many candles fit across it changed while the chart
 * kept its width. A pan keeps the count (give or take a partial candle at an edge), a resize
 * (full screen, window) changes the width, and a load (first load, timeframe switch, history
 * deepening) re-frames the chart by itself: none of them is a zoom. Reports once the zoom
 * settles, not per wheel step.
 */
import type { Vela } from '@luxalgo/vela';

/** A count change within this share of the candles is a pan's edge jitter, not a zoom. */
const ZOOM_TOLERANCE = 0.03;
/** Report this long after the last zoom step. */
export const ZOOM_SETTLE_MS = 800;

export interface ZoomTrackerOptions {
  /** The current timeframe's candle length (ms). */
  barMs(): number;
  /** The chart's width now (any stable measure of it). */
  widthOf(): number;
  /** The user zoomed to `bars` candles across. */
  onZoom(bars: number): void;
}

type Range = { from: number; to: number } | null;

/** Follow `chart`'s zooms; returns the stop, which reports a zoom still settling first. */
export function trackZoom(
  chart: Pick<Vela, 'on' | 'getVisibleRange'>,
  options: ZoomTrackerOptions,
): () => void {
  let base: { bars: number; width: number } | null = null;
  let loading = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: number | null = null;
  const report = () => {
    clearTimeout(timer);
    if (pending !== null) options.onZoom(pending);
    pending = null;
  };

  const barsOf = (range: Range) =>
    range ? Math.round((range.to - range.from) / options.barMs()) + 1 : null;
  const baseOn = (bars: number | null) => {
    base = bars === null ? null : { bars, width: options.widthOf() };
  };

  const offs = [
    chart.on('load:start', () => {
      loading = true;
    }),
    chart.on('load:end', () => {
      loading = false;
      baseOn(barsOf(chart.getVisibleRange()));
    }),
    chart.on('viewport:changed', (range) => {
      const bars = barsOf(range);
      if (loading || bars === null) return;
      if (!base || base.width !== options.widthOf()) {
        baseOn(bars);
        return;
      }
      if (Math.abs(bars - base.bars) <= Math.max(1, base.bars * ZOOM_TOLERANCE)) return;
      baseOn(bars);
      pending = bars;
      clearTimeout(timer);
      timer = setTimeout(report, ZOOM_SETTLE_MS);
    }),
  ];
  return () => {
    report();
    offs.forEach((off) => off());
  };
}

/**
 * Open `chart` at `bars` candles across, ending on its latest candle: once its first load has
 * ended (Vela then shows the latest candles), re-frame to that many. Anchored on the last
 * candle, never the clock: a market closed for a weekend or holiday would otherwise open on
 * an empty stretch after its last candle. Subscribe in the task that builds the chart (a
 * first load from the candle cache ends before any later subscriber). Returns the stop.
 */
export function frameLatestBars(
  chart: Pick<Vela, 'on' | 'getVisibleRange' | 'setVisibleRange'>,
  bars: number,
  barMs: number,
): () => void {
  const off = chart.on('load:end', () => {
    off();
    const shown = chart.getVisibleRange();
    if (shown) chart.setVisibleRange({ from: shown.to - (bars - 1) * barMs, to: shown.to });
  });
  return off;
}
