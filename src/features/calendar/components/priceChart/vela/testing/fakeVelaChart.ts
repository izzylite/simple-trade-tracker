/**
 * Test-only stand-in for a Vela chart's drawings surface and events (Jest cannot run Vela).
 * Like Vela, `setTool` raises `drawing:tool` only when the armed tool changes, and
 * `removeMany` raises `drawing:removed` per id, synchronously. Never imported by app code.
 */
import type { Vela } from '@luxalgo/vela';

export function fakeVelaChart(initialIds: string[] = []) {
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
  /** Epoch-ms visible range; null (no data) unless a test sets it. */
  const getVisibleRange = jest.fn((): { from: number; to: number } | null => null);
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
  const chart = { drawings, on, getVisibleRange } as unknown as Vela;
  return { chart, drawings, store, emit, place, disarm, listeners, getVisibleRange };
}
