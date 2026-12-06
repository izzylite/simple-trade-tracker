import { act, renderHook } from '@testing-library/react';
import type { Vela } from '@luxalgo/vela';
import type { DrawingSpec } from './tradeDrawings';
import { useTradeDrawings } from './useTradeDrawings';

/**
 * A stateful stand-in for the chart's drawings and events. Like Vela, `add` mints ids
 * (null for a rejected type), `lock` raises `drawing:edited` and `removeMany` raises
 * `drawing:removed` per id, synchronously.
 */
function fakeChart() {
  let seq = 0;
  const store = new Map<string, { id: string; locked: boolean }>();
  const handlers = new Map<string, Set<(payload: unknown) => void>>();
  const emit = (event: string, payload: unknown = {}) =>
    Array.from(handlers.get(event) ?? []).forEach((h) => h(payload));
  const drawings = {
    add: jest.fn((type: string) => {
      if (type === 'unsupported') return null;
      const id = `dw-${(seq += 1)}`;
      store.set(id, { id, locked: false });
      emit('drawing:created', { id });
      return { id };
    }),
    lock: jest.fn((id: string) => {
      store.set(id, { id, locked: true });
      emit('drawing:edited', { id });
    }),
    remove: jest.fn(),
    removeMany: jest.fn((ids: string[]) => {
      ids.forEach((id) => store.delete(id));
      ids.forEach((id) => emit('drawing:removed', { id }));
    }),
    all: jest.fn(() => Array.from(store.values()).map((d) => ({ ...d }))),
    toJSON: jest.fn(),
  };
  const on = jest.fn((event: string, handler: (payload: unknown) => void) => {
    const set = handlers.get(event) ?? new Set();
    set.add(handler);
    handlers.set(event, set);
    return () => set.delete(handler);
  });
  const listeners = () => Array.from(handlers.values()).reduce((n, s) => n + s.size, 0);
  const chart = { drawings, on } as unknown as Vela;
  return { chart, drawings, store, emit, listeners };
}

const point = { time: 1_700_000_000_000, price: 100 };
const SPECS_A: DrawingSpec[] = [
  { type: 'arrowmarkup', init: { anchors: [point] } },
  { type: 'hray', init: { anchors: [point] } },
];
const SPECS_B: DrawingSpec[] = [{ type: 'trendline', init: { anchors: [point, point] } }];

type Props = { chart: Vela | null; specs: DrawingSpec[] };
const render = (initial: Props) =>
  renderHook(({ chart, specs }: Props) => useTradeDrawings(chart, specs), {
    initialProps: initial,
  });

describe('useTradeDrawings', () => {
  it('adds each spec, locks it, and returns the ids it owns', () => {
    const { chart, drawings } = fakeChart();
    const { result } = render({ chart, specs: SPECS_A });
    expect(drawings.add).toHaveBeenCalledWith('arrowmarkup', SPECS_A[0].init);
    expect(drawings.add).toHaveBeenCalledWith('hray', SPECS_A[1].init);
    expect(drawings.lock.mock.calls).toEqual([['dw-1'], ['dw-2']]);
    expect(Array.from(result.current)).toEqual(['dw-1', 'dw-2']);
  });

  it('returns an empty set and touches nothing without a chart', () => {
    const { result } = render({ chart: null, specs: SPECS_A });
    expect(result.current.size).toBe(0);
  });

  it('replaces its drawings when the specs change', () => {
    const { chart, drawings } = fakeChart();
    const { result, rerender } = render({ chart, specs: SPECS_A });
    rerender({ chart, specs: SPECS_B });
    expect(drawings.removeMany).toHaveBeenCalledTimes(1);
    expect(drawings.removeMany).toHaveBeenCalledWith(['dw-1', 'dw-2']);
    expect(drawings.add).toHaveBeenLastCalledWith('trendline', SPECS_B[0].init);
    expect(Array.from(result.current)).toEqual(['dw-3']);
  });

  it('only adds and removes the specs that changed (a sliding span touches its edges)', () => {
    const { chart, drawings } = fakeChart();
    const { result, rerender } = render({ chart, specs: SPECS_A });
    rerender({ chart, specs: [SPECS_A[1], ...SPECS_B] });
    expect(drawings.removeMany).toHaveBeenCalledTimes(1);
    expect(drawings.removeMany).toHaveBeenCalledWith(['dw-1']);
    expect(drawings.add).toHaveBeenCalledTimes(3);
    expect(drawings.add).toHaveBeenLastCalledWith('trendline', SPECS_B[0].init);
    expect(Array.from(result.current)).toEqual(['dw-2', 'dw-3']);
  });

  it('draws equal-looking specs of different trades (or repeated ones) separately', () => {
    const { chart, drawings } = fakeChart();
    const twin = (tradeId: string) => ({ ...SPECS_B[0], tradeId });
    const { result } = render({ chart, specs: [twin('t1'), twin('t2'), twin('t2')] });
    expect(drawings.add).toHaveBeenCalledTimes(3);
    expect(drawings.add).toHaveBeenCalledWith('trendline', SPECS_B[0].init);
    expect(result.current.size).toBe(3);
  });

  it('keeps its drawings when re-rendered with equal specs in a new array', () => {
    const { chart, drawings } = fakeChart();
    const { result, rerender } = render({ chart, specs: SPECS_A });
    rerender({ chart, specs: SPECS_A.map((s) => ({ ...s })) });
    expect(drawings.removeMany).not.toHaveBeenCalled();
    expect(drawings.add).toHaveBeenCalledTimes(2);
    expect(Array.from(result.current)).toEqual(['dw-1', 'dw-2']);
  });

  it('skips a drawing Vela does not place (add returns null)', () => {
    const { chart, drawings } = fakeChart();
    const specs = [{ type: 'unsupported', init: {} }, ...SPECS_B];
    const { result } = render({ chart, specs });
    expect(drawings.lock.mock.calls).toEqual([['dw-1']]);
    expect(Array.from(result.current)).toEqual(['dw-1']);
  });

  it('draws on the new chart and leaves the old (destroyed) one alone', () => {
    const first = fakeChart();
    const second = fakeChart();
    const { result, rerender } = render({ chart: first.chart, specs: SPECS_A });
    rerender({ chart: null, specs: SPECS_A });
    expect(result.current.size).toBe(0);
    rerender({ chart: second.chart, specs: SPECS_A });
    expect(first.drawings.removeMany).not.toHaveBeenCalled();
    expect(second.drawings.add).toHaveBeenCalledTimes(2);
    expect(Array.from(result.current)).toEqual(['dw-1', 'dw-2']);
  });

  it('removes its drawings on unmount while the chart is alive', () => {
    const { chart, drawings } = fakeChart();
    const { unmount } = render({ chart, specs: SPECS_A });
    unmount();
    expect(drawings.removeMany).toHaveBeenCalledWith(['dw-1', 'dw-2']);
  });

  it('removes nothing on unmount after the chart went away', () => {
    const { chart, drawings } = fakeChart();
    const { rerender, unmount } = render({ chart, specs: SPECS_A });
    rerender({ chart: null, specs: SPECS_A });
    unmount();
    expect(drawings.removeMany).not.toHaveBeenCalled();
  });

  it('never serialises the drawings', () => {
    const { chart, drawings } = fakeChart();
    const { rerender, unmount } = render({ chart, specs: SPECS_A });
    rerender({ chart, specs: SPECS_B });
    unmount();
    expect(drawings.toJSON).not.toHaveBeenCalled();
  });
});

describe('useTradeDrawings: surviving the user edits', () => {
  /** A user drawing (their Fib) the hook does not own. */
  const addUserDrawing = (store: Map<string, { id: string; locked: boolean }>) =>
    store.set('fib-1', { id: 'fib-1', locked: false });

  it('re-adds the specs once when an undo drops an owned drawing', () => {
    const { chart, drawings, store, emit } = fakeChart();
    const { result } = render({ chart, specs: SPECS_A });
    store.delete('dw-1');
    act(() => emit('drawing:history', { action: 'undo' }));
    expect(drawings.removeMany).toHaveBeenCalledTimes(1);
    expect(drawings.removeMany).toHaveBeenCalledWith(['dw-2']);
    expect(drawings.add).toHaveBeenCalledTimes(4);
    expect(drawings.lock).toHaveBeenLastCalledWith('dw-4');
    expect(Array.from(result.current)).toEqual(['dw-3', 'dw-4']);
    expect(Array.from(store.keys())).toEqual(['dw-3', 'dw-4']);
  });

  it('re-adds the specs when the eraser or Delete removes an owned drawing', () => {
    const { chart, drawings, store, emit } = fakeChart();
    render({ chart, specs: SPECS_A });
    store.delete('dw-2');
    act(() => emit('drawing:removed', { id: 'dw-2' }));
    expect(drawings.add).toHaveBeenCalledTimes(4);
    expect(Array.from(store.keys())).toEqual(['dw-3', 'dw-4']);
  });

  it('relocks by re-adding when an undo leaves an owned drawing unlocked', () => {
    const { chart, drawings, store, emit } = fakeChart();
    render({ chart, specs: SPECS_A });
    store.set('dw-2', { id: 'dw-2', locked: false });
    act(() => emit('drawing:history', { action: 'undo' }));
    expect(drawings.add).toHaveBeenCalledTimes(4);
    expect(Array.from(store.values()).every((d) => d.locked)).toBe(true);
  });

  it('removes stale trade drawings an undo brings back instead of doubling them', () => {
    const { chart, drawings, store, emit } = fakeChart();
    const { result, rerender } = render({ chart, specs: SPECS_A });
    rerender({ chart, specs: SPECS_B });
    store.set('dw-1', { id: 'dw-1', locked: true });
    store.set('dw-2', { id: 'dw-2', locked: true });
    act(() => emit('drawing:history', { action: 'undo' }));
    expect(drawings.removeMany).toHaveBeenLastCalledWith(['dw-3', 'dw-1', 'dw-2']);
    expect(Array.from(store.keys())).toEqual(['dw-4']);
    expect(Array.from(result.current)).toEqual(['dw-4']);
  });

  it('does nothing when the event is about a drawing it does not own', () => {
    const { chart, drawings, store, emit } = fakeChart();
    const { result } = render({ chart, specs: SPECS_A });
    addUserDrawing(store);
    store.delete('fib-1');
    act(() => emit('drawing:removed', { id: 'fib-1' }));
    act(() => emit('drawing:history', { action: 'undo' }));
    expect(drawings.add).toHaveBeenCalledTimes(2);
    expect(drawings.removeMany).not.toHaveBeenCalled();
    expect(Array.from(result.current)).toEqual(['dw-1', 'dw-2']);
  });

  it('unsubscribes on unmount and when the chart goes away', () => {
    const first = fakeChart();
    const { rerender, unmount } = render({ chart: first.chart, specs: SPECS_A });
    expect(first.listeners()).toBe(4);
    rerender({ chart: null, specs: SPECS_A });
    expect(first.listeners()).toBe(0);
    const second = fakeChart();
    rerender({ chart: second.chart, specs: SPECS_A });
    unmount();
    expect(second.listeners()).toBe(0);
  });
});
