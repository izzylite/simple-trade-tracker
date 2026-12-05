/**
 * The hand-drawn Fib tool: one FibRetracementPrimitive per chart, plus Fib mode.
 *
 * While Fib mode is on the chart's own drag-scroll and scale gestures are off and the
 * container has `touch-action: none`, so a drag (mouse or touch) draws instead of panning:
 * pointerdown sets A, pointermove moves B live, pointerup fixes B and leaves Fib mode.
 * Escape cancels an in-progress draw and leaves Fib mode; it is swallowed so an enclosing
 * dialog does not close. One Fib at a time: a new drag replaces the placed one, and a
 * cancelled drag brings the placed one back. Nothing is persisted.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { MismatchDirection, type ChartOptions, type DeepPartial } from 'lightweight-charts';
import type { ChartApiHandles } from '../usePriceChartRange';
import { FibRetracementPrimitive, type FibAnchor, type FibColors } from './FibRetracementPrimitive';

export interface FibToolOptions {
  precision: number;
  /** Memoise: a new object re-applies the colours. */
  colors: FibColors;
  /** The element the chart was created in; pointer coordinates are relative to it. */
  container: HTMLElement | null;
}

export interface FibTool {
  active: boolean;
  hasFib: boolean;
  /** Enter or leave Fib mode (leaving mid-draw cancels the draw). */
  toggle(): void;
  /** Remove the Fib and leave Fib mode. */
  clear(): void;
}

interface PlacedFib {
  a: FibAnchor;
  b: FibAnchor;
}

/**
 * PriceChart removes its chart right after reporting `null`, so teardown can reach a
 * chart that is already gone; there is nothing left to restore on it then.
 */
function onLiveChart(fn: () => void): void {
  try {
    fn();
  } catch {
    // The chart was removed: its options and primitives went with it.
  }
}

/** Unix-second time of the bar at x, clamped to the first/last bar past either end. */
function timeAt({ chart, series }: ChartApiHandles, x: number): number | null {
  const timeScale = chart.timeScale();
  const time = timeScale.coordinateToTime(x);
  if (typeof time === 'number') return time;
  const logical = timeScale.coordinateToLogical(x);
  if (logical === null) return null;
  const index = Math.round(logical);
  const bar =
    series.dataByIndex(index, MismatchDirection.NearestLeft) ??
    series.dataByIndex(index, MismatchDirection.NearestRight);
  return typeof bar?.time === 'number' ? bar.time : null;
}

function anchorAt(api: ChartApiHandles, container: HTMLElement, e: MouseEvent): FibAnchor | null {
  const rect = container.getBoundingClientRect();
  const price = api.series.coordinateToPrice(e.clientY - rect.top);
  const time = timeAt(api, e.clientX - rect.left);
  return price === null || time === null ? null : { time, price };
}

/** Turn off chart drag-scroll/scale and page touch-scrolling; returns the undo. */
function suspendChartGestures(api: ChartApiHandles, container: HTMLElement): () => void {
  const options = api.chart.options();
  // A deep copy: applying `false` below merges into the live option objects.
  const saved: DeepPartial<ChartOptions> = JSON.parse(
    JSON.stringify({ handleScroll: options.handleScroll, handleScale: options.handleScale })
  );
  const touchAction = container.style.touchAction;
  api.chart.applyOptions({ handleScroll: false, handleScale: false });
  container.style.touchAction = 'none';
  return () => {
    container.style.touchAction = touchAction;
    onLiveChart(() => api.chart.applyOptions(saved));
  };
}

interface DrawSessionDeps {
  api: ChartApiHandles;
  container: HTMLElement;
  primitive: FibRetracementPrimitive;
  placed: { current: PlacedFib | null };
  onPlaced(): void;
  onEscape(): void;
}

interface Draft {
  pointerId: number;
  a: FibAnchor;
}

/** Pointer + Escape listeners for one Fib-mode session; returns the teardown. */
function startDrawSession(deps: DrawSessionDeps): () => void {
  const { api, container, primitive, placed } = deps;
  let draft: Draft | null = null;
  const isDraft = (e: PointerEvent) => draft !== null && e.pointerId === draft.pointerId;
  const cancelDraft = () => {
    if (!draft) return;
    draft = null;
    primitive.setAnchors(placed.current?.a ?? null, placed.current?.b ?? null);
  };

  const onDown = (e: PointerEvent) => {
    if (draft || e.button > 0) return;
    const a = anchorAt(api, container, e);
    if (!a) return;
    e.preventDefault();
    draft = { pointerId: e.pointerId, a };
    capturePointer(container, e.pointerId);
    primitive.setAnchors(a, null);
  };
  const onMove = (e: PointerEvent) => {
    if (!draft || !isDraft(e)) return;
    const b = anchorAt(api, container, e);
    if (b) primitive.setAnchors(draft.a, b);
  };
  const onUp = (e: PointerEvent) => {
    if (!draft || !isDraft(e)) return;
    const { a } = draft;
    const b = anchorAt(api, container, e);
    // A tap (no price change) would stack every level on one line: treat it as no draw.
    if (!b || b.price === a.price) return cancelDraft();
    draft = null;
    placed.current = { a, b };
    primitive.setAnchors(a, b);
    deps.onPlaced();
  };
  const onCancel = (e: PointerEvent) => {
    if (isDraft(e)) cancelDraft();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return;
    e.stopPropagation();
    cancelDraft();
    deps.onEscape();
  };

  return listen(container, { onDown, onMove, onUp, onCancel, onKey }, cancelDraft);
}

function capturePointer(container: HTMLElement, pointerId: number): void {
  // Keeps the drag alive outside the chart; jsdom and old browsers lack it.
  container.setPointerCapture?.(pointerId);
}

interface SessionHandlers {
  onDown(e: PointerEvent): void;
  onMove(e: PointerEvent): void;
  onUp(e: PointerEvent): void;
  onCancel(e: PointerEvent): void;
  onKey(e: KeyboardEvent): void;
}

function listen(container: HTMLElement, h: SessionHandlers, cancelDraft: () => void) {
  container.addEventListener('pointerdown', h.onDown);
  container.addEventListener('pointermove', h.onMove);
  container.addEventListener('pointerup', h.onUp);
  container.addEventListener('pointercancel', h.onCancel);
  // Capture on window runs before React's handlers, so a dialog never sees this Escape.
  window.addEventListener('keydown', h.onKey, true);
  return () => {
    container.removeEventListener('pointerdown', h.onDown);
    container.removeEventListener('pointermove', h.onMove);
    container.removeEventListener('pointerup', h.onUp);
    container.removeEventListener('pointercancel', h.onCancel);
    window.removeEventListener('keydown', h.onKey, true);
    cancelDraft();
  };
}

/** One primitive per chart; a new chart (or none) drops the old primitive and its Fib. */
function useFibPrimitive(api: ChartApiHandles | null, precision: number, colors: FibColors) {
  const [primitive, setPrimitive] = useState<FibRetracementPrimitive | null>(null);
  useEffect(() => {
    if (!api) return;
    const created = new FibRetracementPrimitive();
    api.series.attachPrimitive(created);
    setPrimitive(created);
    return () => {
      setPrimitive(null);
      onLiveChart(() => api.series.detachPrimitive(created));
    };
  }, [api]);
  useEffect(() => primitive?.setColors(colors), [primitive, colors]);
  useEffect(() => primitive?.setPrecision(precision), [primitive, precision]);
  return primitive;
}

export function useFibTool(api: ChartApiHandles | null, opts: FibToolOptions): FibTool {
  const { container } = opts;
  const primitive = useFibPrimitive(api, opts.precision, opts.colors);
  const [active, setActive] = useState(false);
  const [hasFib, setHasFib] = useState(false);
  const placed = useRef<PlacedFib | null>(null);

  // The placed Fib belongs to the primitive it was drawn on.
  useEffect(() => {
    placed.current = null;
    setHasFib(false);
  }, [primitive]);

  useEffect(() => {
    if (!active || !api || !container || !primitive) return;
    const restoreGestures = suspendChartGestures(api, container);
    const stopSession = startDrawSession({
      api,
      container,
      primitive,
      placed,
      onPlaced: () => {
        setHasFib(true);
        setActive(false);
      },
      onEscape: () => setActive(false),
    });
    return () => {
      stopSession();
      restoreGestures();
    };
  }, [active, api, container, primitive]);

  const toggle = useCallback(() => setActive((on) => !on), []);
  const clear = useCallback(() => {
    placed.current = null;
    primitive?.setAnchors(null, null);
    setHasFib(false);
    setActive(false);
  }, [primitive]);

  return { active, hasFib, toggle, clear };
}
