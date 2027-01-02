import React, { StrictMode } from 'react';
import { act, render, screen, waitForElementToBeRemoved } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { createAppTheme } from 'theme';
import { getPriceChartColors } from '../priceChartStyle';
import ChartWorkspace, { type ChartWorkspaceProps } from './ChartWorkspace';
import { FIRST_LOAD_BARS, FIRST_LOAD_LEAD_BARS, FIRST_LOAD_MAX_BARS } from './providerWindows';
import { PICK_LINE_COLOR } from './replayPickLook';
import { VELA_TIMEFRAMES } from './velaAdapter';

// Jest cannot run Vela (ESM subpath + WebGL): a fake workspace records what ChartWorkspace
// asks of it. Each fake chart records its own subscriptions so a rebind can be checked.
jest.mock(
  '@luxalgo/vela/workspace',
  () => {
    const instances: unknown[] = [];
    class FakeChart {
      // Several subscribers per event, as in Vela (the workspace and scrollBackfill both
      // follow `load:start`).
      handlers = new Map<string, Set<(mockPayload: unknown) => void>>();
      offs: jest.Mock[] = [];
      layout: { background?: string; textColor?: string } = {};
      renderer = {
        set: jest.fn(),
        applyConfig: jest.fn(),
        getConfig: () => ({ layout: this.layout }),
      };
      replay = { state: { active: false } };
      setMarket = jest.fn(() => Promise.resolve());
      getVisibleRange = jest.fn(() => null);
      on = jest.fn((event: string, handler: (mockPayload: unknown) => void) => {
        const set = this.handlers.get(event) ?? new Set();
        set.add(handler);
        this.handlers.set(event, set);
        const off = jest.fn(() => set.delete(handler));
        this.offs.push(off);
        return off;
      });
      emit(event: string, payload: unknown) {
        Array.from(this.handlers.get(event) ?? []).forEach((handler) => handler(payload));
      }
    }
    class FakeWorkspace {
      container: HTMLElement;
      options: Record<string, unknown>;
      root: HTMLElement;
      chart = new FakeChart();
      handlers = new Map<string, (mockPayload: unknown) => void>();
      setTheme = jest.fn();
      refreshActions = jest.fn();
      docked: HTMLElement[] = [];
      context = () => ({
        dockStrip: (el: HTMLElement) => {
          this.docked.push(el);
          this.root.appendChild(el);
          return () => {
            this.docked = this.docked.filter((d) => d !== el);
            el.remove();
          };
        },
      });
      replayHandlers = new Map<string, (mockPayload?: unknown) => void>();
      replay = {
        state: { active: false, cursorTime: null as number | null, remaining: 0 },
        on: (event: string, handler: (mockPayload?: unknown) => void) => {
          this.replayHandlers.set(event, handler);
          return () => this.replayHandlers.delete(event);
        },
        start: async ({ from }: { from: number }) => {
          Object.assign(this.replay.state, { active: true, cursorTime: from, remaining: 5 });
        },
        stop: jest.fn(() => {
          this.replay.state.active = false;
          this.replayHandlers.get('replay:end')?.({ reason: 'stopped' });
        }),
        step: () => true,
        play: () => undefined,
        pause: () => undefined,
      };
      plotClick: ((e: { time: number | null; paneKind: string | null }) => void) | null = null;
      active = {
        rehydrate: jest.fn(),
        dehydrate: jest.fn(() => ({ indicators: { manifest: [], natives: [] } })),
        chart: {
          renderer: {
            onClick: (cb: (e: { time: number | null; paneKind: string | null }) => void) => {
              this.plotClick = cb;
              return () => {
                this.plotClick = null;
              };
            },
          },
        },
      };
      destroy = jest.fn(() => this.root.remove());
      cells = jest.fn(() => [{ chart: this.chart }]);
      on = jest.fn((event: string, handler: (mockPayload: unknown) => void) => {
        this.handlers.set(event, handler);
        return jest.fn(() => this.handlers.delete(event));
      });
      constructor(container: HTMLElement, options: Record<string, unknown>) {
        this.container = container;
        this.options = options;
        this.root = container.ownerDocument.createElement('div');
        container.appendChild(this.root);
        instances.push(this);
      }
      emit(event: string, payload: unknown) {
        this.handlers.get(event)?.(payload);
      }
      clickPlot(time: number) {
        this.plotClick?.({ time, paneKind: 'price' });
      }
      swapChart() {
        this.chart = new FakeChart();
      }
    }
    return { VelaWorkspace: FakeWorkspace, __instances: instances, __FakeChart: FakeChart };
  },
  { virtual: true },
);

jest.mock('@luxalgo/vela', () => ({
  createTheme: (input: unknown) => ({ input }),
  resolveTheme: (t: { input: { base: string; colors: { background: string } } }) => ({
    background: t.input.colors.background,
    textColor: t.input.base === 'dark' ? '#b2b5be' : '#1e293b',
  }),
}));

// Vela's action registry: keep what was registered so a test can press the Replay button.
jest.mock(
  '@luxalgo/vela/plugin',
  () => {
    const actions: unknown[] = [];
    return { registerWidgetAction: (a: unknown) => actions.push(a), __actions: actions };
  },
  { virtual: true },
);

// CRA resets jest.fn implementations before each test: plain functions survive.
jest.mock('./chartMemory', () => {
  const calls: Array<{ options: unknown; detached: boolean }> = [];
  return {
    __calls: calls,
    rememberChart: (_ws: unknown, options: unknown) => {
      const call = { options, detached: false };
      calls.push(call);
      return () => {
        call.detached = true;
      };
    },
  };
});
const memoryCalls: Array<{ options: Record<string, unknown>; detached: boolean }> =
  jest.requireMock('./chartMemory').__calls;

jest.mock('./marketCandlesProvider', () => ({
  PROVIDER_NAME: 'journotrades',
  createMarketCandlesProvider: (endMs?: number) => ({ fake: 'provider', endMs }),
}));

interface FakeChart {
  handlers: Map<string, unknown>;
  offs: jest.Mock[];
  layout: { background?: string; textColor?: string };
  renderer: { set: jest.Mock; applyConfig: jest.Mock };
  emit: (event: string, payload: unknown) => void;
}

interface FakeWorkspace {
  container: HTMLElement;
  root: HTMLElement;
  options: Record<string, unknown>;
  chart: FakeChart;
  setTheme: jest.Mock;
  refreshActions: jest.Mock;
  docked: HTMLElement[];
  replay: { state: { active: boolean }; stop: jest.Mock };
  active: { rehydrate: jest.Mock };
  clickPlot: (time: number) => void;
  destroy: jest.Mock;
  handlers: Map<string, unknown>;
  emit: (event: string, payload: unknown) => void;
  swapChart: () => void;
}

// The signed-in account (Pine scripts are saved per user).
jest.mock('contexts/SupabaseAuthContext', () => ({ useAuth: () => ({ user: { id: 'user-1' } }) }));

// Vela's icon registry (the Pine button's icon).
jest.mock(
  '@luxalgo/vela/ui',
  () => ({ registerIcon: jest.fn(), svg16: (body: string) => `<svg>${body}</svg>` }),
  { virtual: true },
);

const instances: FakeWorkspace[] = jest.requireMock('@luxalgo/vela/workspace').__instances;
const workspace = (): FakeWorkspace => instances[instances.length - 1];

const dark = createAppTheme('dark');
const light = createAppTheme('light');

const defaults: ChartWorkspaceProps = { symbol: 'EURUSD', interval: '1h' };

const ui = (props: Partial<ChartWorkspaceProps> = {}, theme = dark) => (
  <ThemeProvider theme={theme}>
    <ChartWorkspace {...defaults} {...props} />
  </ThemeProvider>
);

beforeEach(() => {
  instances.length = 0;
});

describe('ChartWorkspace', () => {
  it('mounts one single-chart workspace with the chart options', () => {
    const range = { from: 1_000, to: 2_000 };
    render(ui({ symbol: 'GBPUSD', interval: '15min', visibleRange: range }));

    expect(instances).toHaveLength(1);
    const o = workspace().options;
    expect(o).toMatchObject({
      layout: false,
      symbol: 'GBPUSD',
      timeframe: '15',
      visibleRange: range,
      timeframes: [...VELA_TIMEFRAMES],
      live: true,
      currentPriceLine: true,
      autofocus: false,
      symbolMenuFromKey: false,
      persist: false,
    });
    expect(o.storage).toBeUndefined();
    expect(o.theme).toEqual({ input: expect.objectContaining({ base: 'dark' }) });
    const colors = getPriceChartColors(dark);
    expect(o.upColor).toBe(colors.upCandle);
    expect(o.downColor).toBe(colors.downCandle);
  });

  it('loads FIRST_LOAD_BARS candles first for a chart on recent candles', () => {
    render(ui());
    expect(workspace().options.bars).toBe(FIRST_LOAD_BARS);
  });

  it('loads further back, within the maximum, to reach an old framed trade', () => {
    const from = Date.now() - 250 * 24 * 3_600_000;
    render(ui({ interval: '1h', visibleRange: { from, to: from + 3_600_000 } }));
    expect(workspace().options.bars).toBe(FIRST_LOAD_MAX_BARS);
  });

  it('ends history where asked: the provider serves nothing later, nothing is live', () => {
    const endMs = Date.UTC(2026, 5, 1);
    render(ui({ endMs }));
    const o = workspace().options;
    const providers = o.providers as Record<string, () => unknown>;
    expect([o.live, providers.journotrades()]).toEqual([false, { fake: 'provider', endMs }]);
  });

  it('counts the first load back from where history ends', () => {
    const endMs = Date.UTC(2026, 5, 1);
    const from = endMs - 180 * 24 * 3_600_000;
    render(ui({ interval: '1h', visibleRange: { from, to: from + 3_600_000 }, endMs }));
    expect(workspace().options.bars).toBe(180 * 24 + FIRST_LOAD_LEAD_BARS);
  });

  it('fits the price axis to the candles, not to indicator levels', () => {
    render(ui());
    expect(workspace().chart.renderer.applyConfig).toHaveBeenCalledWith({
      priceScale: { priceOnly: true },
    });
  });

  it('registers the market-candles provider as a factory', () => {
    render(ui());
    const providers = workspace().options.providers as Record<string, () => unknown>;
    expect(Object.keys(providers)).toEqual(['journotrades']);
    expect(providers.journotrades()).toEqual({ fake: 'provider' });
  });

  it('leaves out the alerts bell and keeps the rest of the topbar', () => {
    render(ui());
    const topbar = workspace().options.topbar as { left?: string[]; right: string[] };
    expect(topbar.left).toBeUndefined();
    expect(topbar.right).toEqual(['actions', 'panels', 'screenshot', 'fullscreen']);
  });

  it('omits visibleRange when none is given', () => {
    render(ui());
    expect('visibleRange' in workspace().options).toBe(false);
  });

  it('reports the chart once ready and null after unmount, destroying the workspace', () => {
    const onChartReady = jest.fn();
    const { unmount } = render(ui({ onChartReady }));
    const ws = workspace();
    expect(onChartReady).toHaveBeenLastCalledWith(ws.chart);

    unmount();
    expect(ws.destroy).toHaveBeenCalledTimes(1);
    expect(onChartReady).toHaveBeenLastCalledWith(null);
    expect(ws.chart.offs.every((off) => off.mock.calls.length === 1)).toBe(true);
  });

  it('keeps exactly one live workspace under StrictMode and leaves no DOM behind', () => {
    const onChartReady = jest.fn();
    const { container, unmount } = render(<StrictMode>{ui({ onChartReady })}</StrictMode>);

    // StrictMode mounts, cleans up and mounts again: the first workspace must be gone.
    expect(instances).toHaveLength(2);
    const live = instances.filter((ws) => ws.destroy.mock.calls.length === 0);
    expect(live).toHaveLength(1);
    expect(live[0]).toBe(workspace());
    expect(instances[0].container).toBe(workspace().container);
    expect(instances[0].root.isConnected).toBe(false);
    expect(workspace().root.isConnected).toBe(true);
    expect(onChartReady).toHaveBeenLastCalledWith(workspace().chart);

    unmount();
    expect(instances.every((ws) => ws.destroy.mock.calls.length === 1)).toBe(true);
    expect(container.innerHTML).toBe('');
  });

  it('reports market changes with the app interval', () => {
    const onMarketChange = jest.fn();
    render(ui({ onMarketChange }));
    const prev = { symbol: 'EURUSD', timeframe: '60' };

    act(() => workspace().chart.emit('market:changed', { symbol: 'XAUUSD', timeframe: '5', prev }));
    expect(onMarketChange).toHaveBeenLastCalledWith({ symbol: 'XAUUSD', interval: '5min' });

    act(() => workspace().chart.emit('market:changed', { symbol: 'gbpusd', timeframe: 'D', prev }));
    expect(onMarketChange).toHaveBeenLastCalledWith({ symbol: 'GBPUSD', interval: '1day' });
  });

  it('strips a provider prefix from the symbol', () => {
    const onMarketChange = jest.fn();
    render(ui({ onMarketChange }));
    const payload = { symbol: 'journotrades:USDJPY', timeframe: '60', prev: defaults };
    act(() => workspace().chart.emit('market:changed', payload));
    expect(onMarketChange).toHaveBeenLastCalledWith({ symbol: 'USDJPY', interval: '1h' });
  });

  it('reports a switch as its load starts, before the bars land (not the first load)', () => {
    const onMarketChange = jest.fn();
    render(ui({ onMarketChange }));
    const chart = workspace().chart;
    act(() => chart.emit('load:start', { symbol: 'EURUSD', timeframe: '60', firstLoad: true }));
    expect(onMarketChange).not.toHaveBeenCalled();
    act(() => chart.emit('load:start', { symbol: 'GBPUSD', timeframe: '15', firstLoad: false }));
    expect(onMarketChange).toHaveBeenLastCalledWith({ symbol: 'GBPUSD', interval: '15min' });
  });

  it('shows the history card while scrolling back loads older candles', async () => {
    render(ui());
    const chart = workspace().chart;
    const oldest = Date.UTC(2026, 10, 1);
    const loaded = { oldestTime: oldest, barsLoaded: 5000 };
    act(() => chart.emit('history:complete', { reason: 'depth', ...loaded }));
    expect(screen.queryByText('Loading older candles…')).toBeNull();
    act(() => chart.emit('viewport:changed', { from: oldest, to: oldest + 86_400_000 }));
    expect(screen.getByText('Loading older candles…')).toBeInTheDocument();
    act(() => chart.emit('history:complete', { reason: 'depth', ...loaded }));
    await waitForElementToBeRemoved(() => screen.queryByText('Loading older candles…'));
  });

  it('covers the workspace with the loading skeleton until the first load ends', async () => {
    render(ui());
    expect(screen.getByRole('status', { name: 'Loading chart' })).toBeInTheDocument();
    act(() => workspace().chart.emit('load:end', { symbol: 'EURUSD', timeframe: '60', bars: 0 }));
    await waitForElementToBeRemoved(() => screen.queryByRole('status', { name: 'Loading chart' }));
  });

  it('lifts the skeleton for a first load that ended before React subscribed (cached candles)', async () => {
    // The load ends while the chart is being handed over, before any effect of the next render.
    const onChartReady = (chart: unknown) => {
      if (chart) (chart as FakeChart).emit('load:end', { symbol: 'EURUSD', timeframe: '60', bars: 500 });
    };
    render(ui({ onChartReady: onChartReady as ChartWorkspaceProps['onChartReady'] }));
    await waitForElementToBeRemoved(() => screen.queryByRole('status', { name: 'Loading chart' }));
  });

  it('does not bring the skeleton back for later loads', async () => {
    render(ui());
    const chart = workspace().chart;
    act(() => chart.emit('load:end', { symbol: 'EURUSD', timeframe: '60', bars: 500 }));
    await waitForElementToBeRemoved(() => screen.queryByRole('status', { name: 'Loading chart' }));
    act(() => chart.emit('load:start', { symbol: 'GBPUSD', timeframe: '60', firstLoad: false }));
    expect(screen.queryByRole('status', { name: 'Loading chart' })).toBeNull();
  });

  it('gives each chart a Pine engine and lists saved Pine scripts in the picker', async () => {
    window.localStorage.setItem(
      'journotrades:pine-scripts:v2:user-1',
      JSON.stringify([
        { id: 'a', name: 'EMA ribbon', source: 'indicator("EMA ribbon")', updatedAt: 1 },
      ]),
    );
    render(ui());
    const { engines, indicators } = workspace().options as {
      engines: { pine: () => { language: string } };
      indicators: () => Promise<{ name: string; enabled: boolean }[]>;
    };
    expect(engines.pine().language).toBe('pine');
    await expect(indicators()).resolves.toEqual([
      expect.objectContaining({ name: 'EMA ribbon', enabled: false }),
    ]);
    window.localStorage.clear();
  });

  it("keeps the chart's settings and drawings in the account, per symbol by default", () => {
    render(ui({ symbol: 'GBPUSD' }));
    expect(memoryCalls[memoryCalls.length - 1].options).toMatchObject({
      userId: 'user-1',
      symbol: 'GBPUSD',
      scope: { kind: 'symbol' },
    });
  });

  it("keeps a trade chart's drawings with the trade", () => {
    render(ui({ drawingsScope: { kind: 'trade', tradeId: 't-1' } }));
    expect(memoryCalls[memoryCalls.length - 1].options).toMatchObject({
      scope: { kind: 'trade', tradeId: 't-1' },
    });
  });

  it('saves once more and stops when the chart closes', () => {
    const { unmount } = render(ui());
    const call = memoryCalls[memoryCalls.length - 1];
    unmount();
    expect(call.detached).toBe(true);
  });

  it('opens the Pine panel from the topbar Pine button', () => {
    render(ui());
    const actions: { id: string; run: (ctx: unknown) => void }[] =
      jest.requireMock('@luxalgo/vela/plugin').__actions;
    const pine = actions.find((a) => a.id === 'journotrades.pine')!;
    act(() => pine.run({ host: workspace().root }));
    expect(screen.getByLabelText('Pine script source')).toBeInTheDocument();
  });

  it('ignores a market change to a timeframe the app does not serve', () => {
    const onMarketChange = jest.fn();
    render(ui({ onMarketChange }));
    const payload = { symbol: 'EURUSD', timeframe: '120', prev: defaults };
    act(() => workspace().chart.emit('market:changed', payload));
    expect(onMarketChange).not.toHaveBeenCalled();
  });

  it('reports a merged timeframe as the interval it is built from', () => {
    const onMarketChange = jest.fn();
    render(ui({ onMarketChange }));
    act(() => workspace().chart.emit('market:changed', { symbol: 'EURUSD', timeframe: '240' }));
    expect(onMarketChange).toHaveBeenLastCalledWith({ symbol: 'EURUSD', interval: '1h' });
    act(() => workspace().chart.emit('market:changed', { symbol: 'EURUSD', timeframe: 'W' }));
    expect(onMarketChange).toHaveBeenLastCalledWith({ symbol: 'EURUSD', interval: '1day' });
  });

  it('follows a new chart when a cell is created or activated', () => {
    const onChartReady = jest.fn();
    const onMarketChange = jest.fn();
    render(ui({ onChartReady, onMarketChange }));
    const ws = workspace();
    const first = ws.chart;

    ws.swapChart();
    act(() => ws.emit('cell:created', { id: 'c1' }));
    expect(onChartReady).toHaveBeenLastCalledWith(ws.chart);
    expect(first.offs.every((off) => off.mock.calls.length === 1)).toBe(true);

    const payload = { symbol: 'EURUSD', timeframe: '30', prev: defaults };
    act(() => ws.chart.emit('market:changed', payload));
    expect(onMarketChange).toHaveBeenLastCalledWith({ symbol: 'EURUSD', interval: '30min' });

    const calls = onChartReady.mock.calls.length;
    act(() => ws.emit('cell:active', { id: 'c1', prev: null }));
    expect(onChartReady).toHaveBeenCalledTimes(calls);
  });

  it('re-skins the workspace and candles on a theme switch, without remounting', () => {
    const { rerender } = render(ui({}, dark));
    const ws = workspace();
    rerender(ui({}, light));

    expect(instances).toHaveLength(1);
    expect(ws.setTheme).toHaveBeenCalledWith({ input: expect.objectContaining({ base: 'light' }) });
    const colors = getPriceChartColors(light);
    expect(ws.chart.renderer.set).toHaveBeenCalledWith({
      upColor: colors.upCandle,
      downColor: colors.downCandle,
    });
  });

  it('keeps the background the user chose through an app light/dark switch', () => {
    const { rerender } = render(ui({}, dark));
    const ws = workspace();
    ws.chart.layout = { background: '#f5e6cc', textColor: '#b2b5be' };
    rerender(ui({}, light));
    expect(ws.chart.renderer.applyConfig).toHaveBeenLastCalledWith({
      layout: { background: '#f5e6cc' },
    });
  });

  it('does not remount when the seed props change', () => {
    const { rerender } = render(ui());
    rerender(ui({ symbol: 'XAUUSD', interval: '5min' }));
    expect(instances).toHaveLength(1);
  });

  it('calls the newest callbacks without remounting', () => {
    const first = jest.fn();
    const second = jest.fn();
    const { rerender } = render(ui({ onMarketChange: first }));
    rerender(ui({ onMarketChange: second }));
    const payload = { symbol: 'EURUSD', timeframe: '1', prev: defaults };
    act(() => workspace().chart.emit('market:changed', payload));
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledWith({ symbol: 'EURUSD', interval: '1min' });
    expect(instances).toHaveLength(1);
  });

  describe('replay', () => {
    const actions: Array<{ id: string; run: (ctx: unknown) => void }> =
      jest.requireMock('@luxalgo/vela/plugin').__actions;
    const press = (id: string, ctx: Record<string, unknown> = {}) =>
      act(() => actions.find((a) => a.id === id)!.run({ host: workspace().root, ...ctx }));

    it('offers Replay on the workspace once it is up', () => {
      render(ui());
      expect(actions.map((a) => a.id)).toEqual(
        expect.arrayContaining(['journotrades.replay', 'journotrades.replay-here']),
      );
      expect(workspace().refreshActions).toHaveBeenCalled();
    });

    it('Replay docks the strip, a click on a bar starts it, exit removes the strip', async () => {
      render(ui());
      expect(workspace().docked).toHaveLength(0);

      press('journotrades.replay');
      expect(workspace().docked).toHaveLength(1);
      expect(screen.getByText(/click a bar on the chart/i)).toBeInTheDocument();

      await act(async () => workspace().clickPlot(7_000));
      expect(screen.getByRole('button', { name: 'Play' })).toBeInTheDocument();
      expect(screen.getByText(/5 bars left/)).toBeInTheDocument();

      act(() => screen.getByRole('button', { name: /exit replay/i }).click());
      expect(workspace().replay.stop).toHaveBeenCalled();
      expect(workspace().docked).toHaveLength(0);
    });

    it('while picking a start bar: blue line, greyed bars after it, scissors cursor', async () => {
      render(ui());
      press('journotrades.replay');
      expect(workspace().root).toHaveAttribute('data-jt-replay-pick');
      expect(workspace().chart.renderer.set).toHaveBeenLastCalledWith({
        crosshairOverride: expect.objectContaining({
          color: PICK_LINE_COLOR,
          horizontal: false,
          shadeRight: expect.objectContaining({ color: dark.palette.background.paper }),
        }),
      });
    });

    it("greys the bars after the pick with the chart's own background, not the app's", () => {
      render(ui());
      workspace().chart.layout = { background: '#ffffff' };
      press('journotrades.replay');
      expect(workspace().chart.renderer.set).toHaveBeenLastCalledWith({
        crosshairOverride: expect.objectContaining({
          shadeRight: expect.objectContaining({ color: '#ffffff' }),
        }),
      });
    });

    it("drops the pick look once a bar is picked, back to Vela's own crosshair", async () => {
      render(ui());
      press('journotrades.replay');
      await act(async () => workspace().clickPlot(7_000));
      expect(workspace().root).not.toHaveAttribute('data-jt-replay-pick');
      expect(workspace().chart.renderer.set).toHaveBeenLastCalledWith({ crosshairOverride: null });
    });

    it('stops a running replay when the chart closes', async () => {
      const { unmount } = render(ui());
      const ws = workspace();
      await act(async () => press('journotrades.replay-here', { pointer: { time: 9_000 } }));
      expect(ws.replay.state.active).toBe(true);

      unmount();
      expect(ws.replay.stop).toHaveBeenCalled();
      expect(ws.destroy).toHaveBeenCalled();
    });

    it('hands over an Escape guard that cancels picking a start bar', () => {
      const onEscapeGuard = jest.fn();
      const { unmount } = render(ui({ onEscapeGuard }));
      const guard = onEscapeGuard.mock.calls.at(-1)[0];
      expect(guard).not.toBeNull();

      press('journotrades.replay');
      expect(workspace().docked).toHaveLength(1);
      const escape = new KeyboardEvent('keydown', { key: 'Escape' });
      let claim: string | undefined;
      act(() => {
        claim = guard.claim(escape);
      });
      expect(claim).toBe('consumed');
      expect(workspace().docked).toHaveLength(0);

      unmount();
      expect(onEscapeGuard).toHaveBeenLastCalledWith(null);
    });

    it('a closed chart no longer answers the Replay action', () => {
      const { unmount } = render(ui());
      const ws = workspace();
      unmount();
      press('journotrades.replay', { host: ws.root });
      expect(ws.docked).toHaveLength(0);
    });
  });
});
