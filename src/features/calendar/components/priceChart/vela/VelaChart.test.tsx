import React from 'react';
import { act, render, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { createAppTheme } from 'theme';
import { getPriceChartColors } from '../priceChartStyle';
import VelaChart, { type VelaChartProps } from './VelaChart';

// priceChartStyle still imports lightweight-charts (ESM, unparseable by CRA Jest) for
// PriceChart; only its enums are touched at import time. Drop this once that is trimmed.
jest.mock('lightweight-charts', () => ({
  ColorType: { Solid: 'solid' },
  LineStyle: { Solid: 0, Dashed: 2 },
}));

// Jest cannot run Vela (ESM + WebGL): a fake class records what VelaChart asks of it.
// CRA resets jest.fn mocks before each test, so the fakes are built per instance.
jest.mock('@luxalgo/vela', () => {
  const instances: unknown[] = [];
  class FakeVela {
    container: HTMLElement;
    options: Record<string, unknown>;
    handlers = new Map<string, (mockPayload: unknown) => void>();
    setMarket = jest.fn(() => Promise.resolve());
    setTheme = jest.fn();
    setLocale = jest.fn();
    resize = jest.fn();
    destroy = jest.fn();
    getVisibleRange = jest.fn(() => null as { from: number; to: number } | null);
    unsubscribe = jest.fn();
    renderer = { set: jest.fn() };
    on = jest.fn((event: string, handler: (mockPayload: unknown) => void) => {
      this.handlers.set(event, handler);
      return this.unsubscribe;
    });
    constructor(container: HTMLElement, options: Record<string, unknown>) {
      this.container = container;
      this.options = options;
      instances.push(this);
    }
    emit(event: string, payload: unknown) {
      this.handlers.get(event)?.(payload);
    }
  }
  return { Vela: FakeVela, createTheme: (input: unknown) => ({ input }), __instances: instances };
});

interface Fake {
  options: Record<string, unknown>;
  setMarket: jest.Mock;
  setTheme: jest.Mock;
  setLocale: jest.Mock;
  resize: jest.Mock;
  destroy: jest.Mock;
  getVisibleRange: jest.Mock;
  unsubscribe: jest.Mock;
  renderer: { set: jest.Mock };
  on: jest.Mock;
  emit: (event: string, payload: unknown) => void;
}

const instances: Fake[] = jest.requireMock('@luxalgo/vela').__instances;
const chart = (): Fake => instances[instances.length - 1];

const dark = createAppTheme('dark');
const light = createAppTheme('light');

const FIVE_MIN = 300;
const T0 = 1_700_000_000;
const bar = (time: number) => ({ time, open: 1, high: 2, low: 0.5, close: 1.5 });
const series = (from: number, count: number) =>
  Array.from({ length: count }, (_, i) => bar(from + i * FIVE_MIN));

const toMs = (list: ReturnType<typeof series>) =>
  list.map((c) => ({ ...c, time: c.time * 1000 }));

const candles = series(T0, 50);
const oldestMs = T0 * 1000;
const NEAR = oldestMs + 5 * FIVE_MIN * 1000;
const FAR = oldestMs + 30 * FIVE_MIN * 1000;

const defaults: VelaChartProps = { candles, interval: '5min', precision: 5, fitKey: 'a' };

const ui = (props: Partial<VelaChartProps> = {}, theme = dark) => (
  <ThemeProvider theme={theme}>
    <VelaChart {...defaults} {...props} />
  </ThemeProvider>
);


beforeEach(() => {
  instances.length = 0;
});

describe('VelaChart lifecycle', () => {
  it('creates one chart with the converted bars, timeframe and fixed options', () => {
    const onChartReady = jest.fn();
    const { rerender } = render(ui({ onChartReady }));
    rerender(ui({ onChartReady }));

    expect(instances).toHaveLength(1);
    const colors = getPriceChartColors(dark);
    expect(chart().options).toMatchObject({
      data: toMs(candles),
      timeframe: '5',
      live: false,
      volume: false,
      currentPriceLine: false,
      drawings: { toolbar: false },
      upColor: colors.upCandle,
      downColor: colors.downCandle,
      theme: { input: expect.objectContaining({ base: 'dark' }) },
    });
    expect(chart().setMarket).not.toHaveBeenCalled();
    expect(onChartReady).toHaveBeenCalledTimes(1);
    expect(onChartReady).toHaveBeenCalledWith(chart());
  });

  it('destroys the chart once on unmount and tells the caller', () => {
    const onChartReady = jest.fn();
    const { unmount } = render(ui({ onChartReady }));
    const created = chart();
    unmount();

    expect(created.destroy).toHaveBeenCalledTimes(1);
    expect(created.unsubscribe).toHaveBeenCalledTimes(1);
    expect(onChartReady).toHaveBeenLastCalledWith(null);
  });

  it('does nothing after destroy when a load settles late (dialog closed mid-load)', async () => {
    let settle: () => void = () => undefined;
    const { rerender, unmount } = render(ui({ candles: [], fitKey: 'a' }));
    const created = chart();
    created.setMarket.mockImplementation(() => new Promise<void>((r) => (settle = r)));
    rerender(ui({ candles, fitKey: 'a' }));
    expect(created.setMarket).toHaveBeenCalledTimes(1);

    unmount();
    const destroyedAt = created.destroy.mock.invocationCallOrder[0];
    await act(async () => settle());
    created.emit('viewport:changed', { from: NEAR, to: NEAR });

    expect(created.destroy).toHaveBeenCalledTimes(1);
    const calledAfter = [created.setMarket, created.getVisibleRange, created.renderer.set]
      .flatMap((fn) => fn.mock.invocationCallOrder)
      .filter((order) => order > destroyedAt);
    expect(calledAfter).toEqual([]);
  });
});

describe('VelaChart candles', () => {
  it('loads a new window (new fitKey) without a visible-range override', () => {
    const { rerender } = render(ui());
    const next = series(T0 + 100_000, 30);
    rerender(ui({ candles: next, fitKey: 'b', interval: '1h' }));

    expect(chart().setMarket).toHaveBeenCalledTimes(1);
    const arg = chart().setMarket.mock.calls[0][0];
    expect(arg).toEqual({ data: toMs(next), timeframe: '60' });
    expect(arg).not.toHaveProperty('visibleRange');
  });

  it('keeps the view on a prepend: passes the range the chart showed before', () => {
    const { rerender } = render(ui());
    const view = { from: FAR, to: FAR + 3_600_000 };
    chart().getVisibleRange.mockReturnValue(view);
    const older = [...series(T0 - 10 * FIVE_MIN, 10), ...candles];
    rerender(ui({ candles: older }));

    const [arg] = chart().setMarket.mock.calls[0];
    expect(arg.visibleRange).toEqual(view);
    expect(arg.data).toHaveLength(60);
    const readAt = chart().getVisibleRange.mock.invocationCallOrder[0];
    expect(readAt).toBeLessThan(chart().setMarket.mock.invocationCallOrder[0]);
  });

  it('does not push empty candles, and refits once candles return', () => {
    const { rerender } = render(ui());
    rerender(ui({ candles: [] }));
    expect(chart().setMarket).not.toHaveBeenCalled();

    rerender(ui({ candles: series(T0, 40) }));
    expect(chart().setMarket.mock.calls[0][0]).not.toHaveProperty('visibleRange');
  });
});

describe('VelaChart near-start signal', () => {
  it('fires once per approach to the oldest bar and re-arms when the view moves away', () => {
    const onNearStart = jest.fn();
    render(ui({ onNearStart }));
    const view = (from: number) => chart().emit('viewport:changed', { from, to: from + 1 });

    view(FAR);
    expect(onNearStart).not.toHaveBeenCalled();
    view(NEAR);
    view(NEAR - 1000);
    expect(onNearStart).toHaveBeenCalledTimes(1);
    view(FAR);
    view(NEAR);
    expect(onNearStart).toHaveBeenCalledTimes(2);
  });

  it('ignores the reload’s own viewport moves, then checks the settled view', async () => {
    const onNearStart = jest.fn();
    const { rerender } = render(ui({ onNearStart }));
    const older = [...series(T0 - 10 * FIVE_MIN, 10), ...candles];
    rerender(ui({ onNearStart, candles: older }));
    chart().emit('viewport:changed', { from: 0, to: 1 });
    expect(onNearStart).not.toHaveBeenCalled();

    chart().getVisibleRange.mockReturnValue({ from: NEAR - 10 * FIVE_MIN * 1000, to: FAR });
    await waitFor(() => expect(onNearStart).toHaveBeenCalledTimes(1));
  });
});

describe('VelaChart theme, precision and size', () => {
  it('re-skins on a theme change, keeping the neutral candle colours', () => {
    const { rerender } = render(ui());
    expect(chart().setTheme).not.toHaveBeenCalled();
    rerender(ui({}, light));

    const colors = getPriceChartColors(light);
    expect(chart().setTheme).toHaveBeenCalledWith({
      input: expect.objectContaining({ base: 'light' }),
    });
    expect(chart().renderer.set).toHaveBeenCalledWith({
      upColor: colors.upCandle,
      downColor: colors.downCandle,
    });
  });

  it('formats prices to the given precision and updates it in place', () => {
    const { rerender } = render(ui({ precision: 2 }));
    type Price = (value: number, ctx: { mode: string; fallback: () => string }) => string;
    const created = chart().options.formatters as { price: Price };
    const fallback = () => 'built-in';
    expect(created.price(1.23456, { mode: 'price', fallback })).toBe('1.23');
    expect(created.price(1.5, { mode: 'percent', fallback })).toBe('built-in');
    expect(chart().setLocale).not.toHaveBeenCalled();

    rerender(ui({ precision: 4 }));
    const { formatters } = chart().setLocale.mock.calls[0][0] as { formatters: { price: Price } };
    expect(formatters.price(1.23456, { mode: 'price', fallback })).toBe('1.2346');
  });

  it('resizes the chart when its container changes size', () => {
    let notify: () => void = () => undefined;
    const disconnect = jest.fn();
    const original = window.ResizeObserver;
    window.ResizeObserver = class {
      constructor(cb: () => void) {
        notify = cb;
      }
      observe() {}
      unobserve() {}
      disconnect = disconnect;
    } as unknown as typeof ResizeObserver;
    try {
      const { unmount } = render(ui());
      notify();
      expect(chart().resize).toHaveBeenCalledTimes(1);
      unmount();
      expect(disconnect).toHaveBeenCalled();
    } finally {
      window.ResizeObserver = original;
    }
  });
});
