/**
 * Older history on scroll. Vela loads a fixed depth (`market.bars`) and never fetches more by
 * itself; only the range chips deepen it. This follows one chart and, when the visible range's
 * left edge comes within half a screen of the oldest loaded bar, raises the depth by
 * STEP_BARS. A `setMarket({ bars })` that changes only the depth takes Vela's depth-only path
 * (extendDepth, @luxalgo/vela 0.11.1): the loaded bars and the view stay put and older bars
 * are backfilled in front of them.
 *
 * It stops for good (until the market changes) when the source has nothing older: Vela
 * reports `'genesis'` once the provider answers empty, which it does at the timeframe's depth
 * cap (providerWindows DEPTH_CAP_MS). After a failed load (`'aborted'`) it waits for the next
 * scroll instead of retrying at once. It never deepens during a replay: a depth change ends it.
 *
 * `onLoading(true)` fires when a deepening starts and `onLoading(false)` when it lands, fails,
 * the market switches, or the chart is unfollowed (the workspace shows a loading card meanwhile).
 */
import type { Vela } from '@luxalgo/vela';

/** Bars added per deepening: one more of Vela's largest single loads. */
export const STEP_BARS = 5000;
/** Load more when the left edge is within this share of the visible width of the oldest bar. */
const EDGE_FRACTION = 0.5;

interface Loaded {
  /** Epoch ms of the oldest loaded bar. */
  oldestTime: number;
  barsLoaded: number;
}

interface Range {
  from: number;
  to: number;
}

/** Follow `chart`, deepening its history as the user scrolls left. Returns the unfollow. */
export function followScrollBackfill(
  chart: Vela,
  onLoading: (loading: boolean) => void = () => {},
): () => void {
  // null while a load is in flight (or before the first one lands): nothing to compare to.
  let loaded: Loaded | null = null;
  let exhausted = false;
  let loading = false;
  const setLoading = (next: boolean) => {
    if (next === loading) return;
    loading = next;
    onLoading(next);
  };

  const maybeDeepen = ({ from, to }: Range) => {
    if (!loaded || exhausted || chart.replay.state.active) return;
    if (from > loaded.oldestTime + (to - from) * EDGE_FRACTION) return;
    const bars = loaded.barsLoaded + STEP_BARS;
    loaded = null;
    setLoading(true);
    void chart.setMarket({ bars });
  };

  const offs = [
    chart.on('history:complete', ({ reason, oldestTime, barsLoaded }) => {
      setLoading(false);
      exhausted = reason === 'genesis';
      loaded = barsLoaded > 0 ? { oldestTime, barsLoaded } : null;
      // The user may still be at the edge (they kept scrolling while it loaded); a failed
      // load waits for the next scroll so a dead source is not hammered.
      const range = reason === 'depth' ? chart.getVisibleRange() : null;
      if (range) maybeDeepen(range);
    }),
    chart.on('load:start', () => {
      setLoading(false);
      loaded = null;
      exhausted = false;
    }),
    chart.on('viewport:changed', maybeDeepen),
  ];
  return () => {
    offs.forEach((off) => off());
    setLoading(false);
  };
}
