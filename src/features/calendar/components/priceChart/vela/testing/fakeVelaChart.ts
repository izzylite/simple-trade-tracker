/**
 * Test-only stand-in for a Vela chart's events and visible range (Jest cannot run Vela).
 * Never imported by app code.
 */
import type { Vela } from '@luxalgo/vela';

export function fakeVelaChart() {
  const handlers = new Map<string, Set<(payload: unknown) => void>>();
  const emit = (event: string, payload: unknown = {}) =>
    Array.from(handlers.get(event) ?? []).forEach((h) => h(payload));
  const on = jest.fn((event: string, handler: (payload: unknown) => void) => {
    const set = handlers.get(event) ?? new Set();
    set.add(handler);
    handlers.set(event, set);
    return () => set.delete(handler);
  });
  /** Epoch-ms visible range; null (no data) unless a test sets it. */
  const getVisibleRange = jest.fn((): { from: number; to: number } | null => null);
  const setMarket = jest.fn((_next: { bars?: number }) => Promise.resolve());
  const replay = { state: { active: false } };
  const chart = { on, getVisibleRange, setMarket, replay } as unknown as Vela;
  return { chart, emit, getVisibleRange, setMarket, replay };
}
