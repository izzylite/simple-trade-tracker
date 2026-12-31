/**
 * The poll loop behind the chart's live updates (marketCandlesProvider.subscribe): fetch the
 * newest bars every POLL_MS and hand each to Vela, which updates the forming bar or appends a
 * new one (and heals a gap itself after a long pause).
 *
 * One fetch at a time: the next poll is scheduled when the current one settles, so a slow
 * network never stacks requests. While the tab is hidden it skips the fetch (no requests for
 * a chart nobody sees); Vela heals the gap when the tab is shown again. A failed poll is
 * skipped and retried on the next tick.
 */
import type { OHLCV } from '@luxalgo/vela';

/** How often a live chart asks for its newest bars. */
export const POLL_MS = 5000;

export interface LivePollerOptions {
  /** The newest bars, ascending (the forming bar last). */
  fetchLatest: () => Promise<OHLCV[]>;
  onBar: (bar: OHLCV) => void;
  /** True while the page is in the background; injectable for tests. */
  isHidden?: () => boolean;
  intervalMs?: number;
}

const documentHidden = () => typeof document !== 'undefined' && document.hidden;

/** Start polling; returns the stop. */
export function startLivePoller({
  fetchLatest,
  onBar,
  isHidden = documentHidden,
  intervalMs = POLL_MS,
}: LivePollerOptions): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const tick = async () => {
    if (stopped) return;
    if (!isHidden()) {
      try {
        const bars = await fetchLatest();
        if (!stopped) for (const bar of bars) onBar(bar);
      } catch {
        // A failed poll is skipped; the next tick tries again.
      }
    }
    if (!stopped) timer = setTimeout(() => void tick(), intervalMs);
  };

  timer = setTimeout(() => void tick(), intervalMs);
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
