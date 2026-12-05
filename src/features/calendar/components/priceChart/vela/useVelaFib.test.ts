import { act, renderHook } from '@testing-library/react';
import type { Vela } from '@luxalgo/vela';
import { useVelaFib } from './useVelaFib';

/**
 * A stateful stand-in for the chart's drawings surface and events. Like Vela, `setTool`
 * raises `drawing:tool` only when the armed tool changes, and `removeMany` raises
 * `drawing:removed` per id, synchronously.
 */
function fakeChart(initialIds: string[] = []) {
  let tool: string | null = null;
  const store = new Set<string>(initialIds);
  const handlers = new Map<string, Set<(payload: unknown) => void>>();
  const emit = (event: string, payload: unknown = {}) =>
    Array.from(handlers.get(event) ?? []).forEach((h) => h(payload));
  const drawings = {
    setTool: jest.fn((type: string | null) => {
      const changed = type !== tool;
      tool = type;
      if (changed) emit('drawing:tool', { type });
    }),
    getTool: jest.fn(() => tool),
    setStayMode: jest.fn(),
    all: jest.fn(() => Array.from(store).map((id) => ({ id }))),
    removeMany: jest.fn((ids: string[]) => {
      ids.forEach((id) => store.delete(id));
      ids.forEach((id) => emit('drawing:removed', { id }));
    }),
    toJSON: jest.fn(),
  };
  const on = jest.fn((event: string, handler: (payload: unknown) => void) => {
    const set = handlers.get(event) ?? new Set();
    set.add(handler);
    handlers.set(event, set);
    return () => set.delete(handler);
  });
  /** The user places a drawing, the way Vela reports it. */
  const place = (id: string) => {
    store.add(id);
    emit('drawing:created', { id });
  };
  /** Vela disarms on its own: a one-shot tool placed, or Escape on its canvas. */
  const disarm = () => {
    tool = null;
    emit('drawing:tool', { type: null });
  };
  const listeners = () => Array.from(handlers.values()).reduce((n, s) => n + s.size, 0);
  const chart = { drawings, on } as unknown as Vela;
  return { chart, drawings, store, emit, place, disarm, listeners };
}

type Props = { chart: Vela | null; ids: ReadonlySet<string> };
const render = (initial: Props) =>
  renderHook(({ chart, ids }: Props) => useVelaFib(chart, ids), { initialProps: initial });

const TRADE_IDS: ReadonlySet<string> = new Set(['t1', 't2']);

describe('useVelaFib: arming', () => {
  it('turns stay mode off and starts disarmed', () => {
    const { chart, drawings } = fakeChart();
    const { result } = render({ chart, ids: TRADE_IDS });
    expect(drawings.setStayMode).toHaveBeenCalledWith(false);
    expect(result.current.active).toBe(false);
    expect(result.current.hasFib).toBe(false);
  });

  it('toggle arms the retracement tool, and toggling again disarms it', () => {
    const { chart, drawings } = fakeChart();
    const { result } = render({ chart, ids: TRADE_IDS });
    act(() => result.current.toggle());
    expect(drawings.setTool).toHaveBeenLastCalledWith('fibretracement');
    expect(result.current.active).toBe(true);
    act(() => result.current.toggle());
    expect(drawings.setTool).toHaveBeenLastCalledWith(null);
    expect(result.current.active).toBe(false);
  });

  it('follows the tool disarming itself after one placement', () => {
    const { chart, place, disarm } = fakeChart();
    const { result } = render({ chart, ids: TRADE_IDS });
    act(() => result.current.toggle());
    act(() => {
      place('fib-1');
      disarm();
    });
    expect(result.current.active).toBe(false);
    expect(result.current.hasFib).toBe(true);
  });

  it('is not active for another armed tool', () => {
    const { chart, emit } = fakeChart();
    const { result } = render({ chart, ids: TRADE_IDS });
    act(() => emit('drawing:tool', { type: 'trendline' }));
    expect(result.current.active).toBe(false);
  });

  it('a toggle from the render before Vela disarmed (Escape) never re-arms', () => {
    const { chart, drawings, disarm } = fakeChart();
    const { result } = render({ chart, ids: TRADE_IDS });
    act(() => result.current.toggle());
    const armedRender = result.current;
    // Vela cancels the placement on its canvas Escape, then the dialog's onClose runs with
    // the closures of the render in which Fib was still armed.
    act(() => disarm());
    act(() => armedRender.toggle());
    expect(drawings.setTool).toHaveBeenLastCalledWith(null);
    expect(drawings.getTool()).toBeNull();
    expect(result.current.active).toBe(false);
  });
});

describe('useVelaFib: hasFib', () => {
  it('ignores the trade drawings', () => {
    const { chart, place } = fakeChart(['t1', 't2']);
    const { result } = render({ chart, ids: TRADE_IDS });
    expect(result.current.hasFib).toBe(false);
    act(() => place('t3'));
    expect(result.current.hasFib).toBe(true);
  });

  it('follows removal, a replaced document, and undo/redo', () => {
    const { chart, store, emit, place } = fakeChart(['t1', 't2']);
    const { result } = render({ chart, ids: TRADE_IDS });
    act(() => place('fib-1'));
    store.delete('fib-1');
    act(() => emit('drawing:removed', { id: 'fib-1' }));
    expect(result.current.hasFib).toBe(false);
    store.add('fib-1');
    act(() => emit('drawing:history', { action: 'redo' }));
    expect(result.current.hasFib).toBe(true);
    store.delete('fib-1');
    act(() => emit('drawing:replaced', { cause: 'load' }));
    expect(result.current.hasFib).toBe(false);
  });

  it('uses the latest trade-drawing ids, never the ones from mount', () => {
    const { chart, store, emit, place } = fakeChart(['t1', 't2']);
    const { result, rerender } = render({ chart, ids: TRADE_IDS });
    // The trade drawings were re-placed under new ids (after the user's undo).
    store.clear();
    act(() => {
      place('t3');
      place('t4');
    });
    rerender({ chart, ids: new Set(['t3', 't4']) });
    expect(result.current.hasFib).toBe(false);
    act(() => emit('drawing:history', { action: 'undo' }));
    expect(result.current.hasFib).toBe(false);
    act(() => place('fib-1'));
    expect(result.current.hasFib).toBe(true);
  });
});

describe('useVelaFib: clear', () => {
  it('disarms and removes only the user drawings, never the trade drawings', () => {
    const { chart, drawings, store, place } = fakeChart(['t1', 't2']);
    const { result } = render({ chart, ids: TRADE_IDS });
    act(() => result.current.toggle());
    act(() => {
      place('fib-1');
      place('fib-2');
    });
    act(() => result.current.clear());
    expect(drawings.setTool).toHaveBeenLastCalledWith(null);
    expect(drawings.removeMany).toHaveBeenCalledTimes(1);
    expect(drawings.removeMany).toHaveBeenCalledWith(['fib-1', 'fib-2']);
    expect(Array.from(store)).toEqual(['t1', 't2']);
    expect(result.current.active).toBe(false);
    expect(result.current.hasFib).toBe(false);
  });

  it('reads the latest trade-drawing ids', () => {
    const { chart, drawings, store, place } = fakeChart(['t1', 't2']);
    const { result, rerender } = render({ chart, ids: TRADE_IDS });
    store.clear();
    act(() => {
      place('t3');
      place('fib-1');
    });
    rerender({ chart, ids: new Set(['t3']) });
    act(() => result.current.clear());
    expect(drawings.removeMany).toHaveBeenCalledWith(['fib-1']);
    expect(Array.from(store)).toEqual(['t3']);
  });

  it('removes nothing when there is no user drawing', () => {
    const { chart, drawings } = fakeChart(['t1', 't2']);
    const { result } = render({ chart, ids: TRADE_IDS });
    act(() => result.current.clear());
    expect(drawings.removeMany).not.toHaveBeenCalled();
  });

  it('never serialises the drawings', () => {
    const { chart, drawings, place } = fakeChart(['t1']);
    const { result } = render({ chart, ids: TRADE_IDS });
    act(() => place('fib-1'));
    act(() => result.current.clear());
    expect(drawings.toJSON).not.toHaveBeenCalled();
  });
});

describe('useVelaFib: chart lifecycle', () => {
  it('is inert without a chart', () => {
    const { result } = render({ chart: null, ids: TRADE_IDS });
    expect(result.current.active).toBe(false);
    expect(result.current.hasFib).toBe(false);
    expect(() => {
      act(() => result.current.toggle());
      act(() => result.current.clear());
    }).not.toThrow();
  });

  it('resets when the chart goes away and unsubscribes from it', () => {
    const first = fakeChart(['t1']);
    const { result, rerender, unmount } = render({ chart: first.chart, ids: TRADE_IDS });
    act(() => result.current.toggle());
    act(() => first.place('fib-1'));
    expect(first.listeners()).toBeGreaterThan(0);
    rerender({ chart: null, ids: TRADE_IDS });
    expect(result.current.active).toBe(false);
    expect(result.current.hasFib).toBe(false);
    expect(first.listeners()).toBe(0);
    const second = fakeChart();
    rerender({ chart: second.chart, ids: TRADE_IDS });
    expect(second.drawings.setStayMode).toHaveBeenCalledWith(false);
    unmount();
    expect(second.listeners()).toBe(0);
  });
});
