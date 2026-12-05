/**
 * How a PriceChart's visible range behaves as data arrives and as the user pans:
 * when to fit the view, how it holds still while older candles are prepended (paging back
 * through history), and a once-per-approach signal when the user nears the oldest bar.
 *
 * `useChart` (in PriceChart) owns the chart's lifecycle; the hooks here only read
 * `handles.current`, which is null before mount and after unmount.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type {
  IChartApi,
  ISeriesApi,
  ISeriesMarkersPluginApi,
  LogicalRange,
  Time,
  UTCTimestamp,
} from 'lightweight-charts';
import type { ChartCandle } from '../../services/candleService';

/** The user is "near the start" when this many bars (or fewer) remain left of the view. */
export const NEAR_START_BARS = 20;

/** What a caller needs to attach primitives (e.g. a Fib drawing) to the chart. */
export interface ChartApiHandles {
  chart: IChartApi;
  series: ISeriesApi<'Candlestick'>;
}

export interface ChartHandles extends ChartApiHandles {
  markers: ISeriesMarkersPluginApi<Time>;
  /** False once the chart is removed: its series and price lines are gone with it. */
  alive: boolean;
}

/**
 * A stable function that calls the newest `fn` (or nothing when it is undefined), so an
 * effect can call a prop callback without re-running whenever the callback's identity changes.
 */
export function useStableCallback<A extends unknown[]>(fn: ((...args: A) => void) | undefined) {
  const latest = useRef(fn);
  useEffect(() => {
    latest.current = fn;
  });
  return useCallback((...args: A) => latest.current?.(...args), []);
}

/** What the chart last drew: lets the next candle change tell a prepend from a reload. */
interface DrawnState {
  /** The chart instance it was drawn on: a re-created chart starts from scratch. */
  target: ChartHandles;
  fitKey: string | undefined;
  /** Time of the first (oldest) bar drawn, null when the chart was empty. */
  firstTime: number | null;
  /** True once `fitContent` has run for this `fitKey` on real candles. */
  fitted: boolean;
}

interface UpdatePlan {
  fit: boolean;
  /** Bars added before the previous first bar (0 unless this is a prepend). */
  prepended: number;
}

/** How many of the (ascending) `candles` precede `previousFirst`; 0 if that bar is gone. */
export function countPrepended(candles: ChartCandle[], previousFirst: number): number {
  const at = candles.findIndex((c) => c.time >= previousFirst);
  return at > 0 && candles[at].time === previousFirst ? at : 0;
}

/**
 * Decide what to do with the view for this candle change.
 * No `fitKey`: fit every time (the original behaviour). With one: fit only on the first
 * candles for that key, and hold the view still when older bars are prepended.
 */
export function planUpdate(
  drawn: DrawnState | null,
  candles: ChartCandle[],
  fitKey: string | undefined
): UpdatePlan {
  if (fitKey === undefined) return { fit: true, prepended: 0 };
  if (candles.length === 0) return { fit: false, prepended: 0 };
  const sameKey = drawn !== null && drawn.fitKey === fitKey;
  if (!sameKey || !drawn.fitted) return { fit: true, prepended: 0 };
  const prepended = drawn.firstTime === null ? 0 : countPrepended(candles, drawn.firstTime);
  return { fit: false, prepended };
}

function nextDrawn(
  target: ChartHandles,
  drawn: DrawnState | null,
  candles: ChartCandle[],
  fitKey: string | undefined,
  fit: boolean
): DrawnState {
  const keptFit = drawn !== null && drawn.fitKey === fitKey && drawn.fitted;
  // Emptied candles (a reload under the same key) un-fit, so the next data fits again.
  const fitted = candles.length > 0 && (fit || keptFit);
  return { target, fitKey, firstTime: candles[0]?.time ?? null, fitted };
}

/** Fires once per approach to the start; stays quiet until the view has moved away again. */
export function createNearStartGate() {
  let armed = true;
  return {
    /** Feed the visible range's `from`; true when the caller should signal. */
    shouldFire(from: number): boolean {
      if (from > NEAR_START_BARS) {
        armed = true;
        return false;
      }
      const fire = armed;
      armed = false;
      return fire;
    },
    rearm() {
      armed = true;
    },
  };
}

export interface NearStart {
  /** Feed a visible range's `from`: calls `onNearStart` when this starts a new approach. */
  check: (from: number) => void;
  /** Start a fresh approach (the view was just refitted or shifted by new data). */
  rearm: () => void;
}

/** The near-start signal. `check` and `rearm` are stable and call the latest callback. */
export function useNearStart(onNearStart: (() => void) | undefined): NearStart {
  const notify = useStableCallback(onNearStart);
  const [gate] = useState(createNearStartGate);
  return useMemo(
    () => ({
      check: (from: number) => {
        if (gate.shouldFire(from)) notify();
      },
      rearm: gate.rearm,
    }),
    [gate, notify]
  );
}

/** Subscribe `nearStart` to the visible range; returns the unsubscribe. */
export function watchRangeStart(chart: IChartApi, nearStart: NearStart): () => void {
  const scale = chart.timeScale();
  const handler = (range: LogicalRange | null) => {
    if (range) nearStart.check(range.from);
  };
  scale.subscribeVisibleLogicalRangeChange(handler);
  return () => scale.unsubscribeVisibleLogicalRangeChange(handler);
}

/** Draw `candles`, then fit the view or keep it where it was (see `planUpdate`). */
export function useCandleData(
  handles: RefObject<ChartHandles | null>,
  candles: ChartCandle[],
  fitKey: string | undefined,
  nearStart: NearStart
) {
  const drawn = useRef<DrawnState | null>(null);
  useEffect(() => {
    const h = handles.current;
    if (!h) return;
    const scale = h.chart.timeScale();
    const prior = drawn.current?.target === h ? drawn.current : null;
    const plan = planUpdate(prior, candles, fitKey);
    // The view must be read before the new bars go in: it is in the old bar indices.
    const before = plan.prepended > 0 ? scale.getVisibleLogicalRange() : null;
    h.series.setData(candles.map((c) => ({ ...c, time: c.time as UTCTimestamp })));
    if (plan.fit) {
      scale.fitContent();
      nearStart.rearm();
    } else if (before) {
      const from = before.from + plan.prepended;
      scale.setVisibleLogicalRange({ from, to: before.to + plan.prepended });
      nearStart.rearm();
      nearStart.check(from);
    }
    drawn.current = nextDrawn(h, prior, candles, fitKey, plan.fit);
  }, [handles, candles, fitKey, nearStart]);
}
