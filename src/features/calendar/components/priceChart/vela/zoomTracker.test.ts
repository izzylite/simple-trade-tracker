import { frameLatestBars, trackZoom, ZOOM_SETTLE_MS } from './zoomTracker';

const H = 3_600_000;

function fakeChart(visible: { from: number; to: number } | null) {
  const handlers = new Map<string, Array<(p: unknown) => void>>();
  const chart = {
    visible,
    framed: [] as Array<{ from: number; to: number }>,
    on: (event: string, h: (p: unknown) => void) => {
      handlers.set(event, [...(handlers.get(event) ?? []), h]);
      return () => handlers.set(event, (handlers.get(event) ?? []).filter((x) => x !== h));
    },
    getVisibleRange: () => chart.visible,
    setVisibleRange: (r: { from: number; to: number }) => {
      chart.framed.push(r);
      return chart;
    },
    emit: (event: string, payload: unknown = {}) => (handlers.get(event) ?? []).forEach((h) => h(payload)),
  };
  return chart;
}
type Chart = Parameters<typeof frameLatestBars>[0];

describe('frameLatestBars', () => {
  it('frames the candles across ending on the latest one shown, not the clock', () => {
    const chart = fakeChart({ from: 0, to: 500 * H });
    frameLatestBars(chart as unknown as Chart, 100, H);
    chart.emit('load:end');
    expect(chart.framed).toEqual([{ from: 401 * H, to: 500 * H }]);
  });

  it('frames once: later loads keep the user\'s view', () => {
    const chart = fakeChart({ from: 0, to: 500 * H });
    frameLatestBars(chart as unknown as Chart, 100, H);
    chart.emit('load:end');
    chart.emit('load:end');
    expect(chart.framed).toHaveLength(1);
  });
});

describe('trackZoom', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('reports a zoom once it settles', () => {
    const chart = fakeChart({ from: 0, to: 199 * H });
    const onZoom = jest.fn();
    trackZoom(chart as unknown as Chart, { barMs: () => H, widthOf: () => 900, onZoom });
    chart.emit('load:end');
    chart.emit('viewport:changed', { from: 0, to: 149 * H });
    chart.emit('viewport:changed', { from: 0, to: 99 * H });
    jest.advanceTimersByTime(ZOOM_SETTLE_MS);
    expect(onZoom.mock.calls).toEqual([[100]]);
  });

  it('ignores re-framing during a load (timeframe switch, history deepening)', () => {
    const chart = fakeChart({ from: 0, to: 199 * H });
    const onZoom = jest.fn();
    trackZoom(chart as unknown as Chart, { barMs: () => H, widthOf: () => 900, onZoom });
    chart.emit('load:end');
    chart.emit('load:start');
    chart.emit('viewport:changed', { from: 0, to: 49 * H });
    jest.advanceTimersByTime(ZOOM_SETTLE_MS);
    expect(onZoom).not.toHaveBeenCalled();
  });
});
