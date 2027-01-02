import type { VelaWorkspace } from '@luxalgo/vela/workspace';
import type { ChartStateKey } from 'services/repositories/ChartStateRepository';
import {
  forgetChartMemory,
  loadViewPrefs,
  rememberChart,
  type ChartStateStore,
} from './chartMemory';
import { EMPTY_DRAWINGS, legacyIndicatorKey } from './chartMemoryDoc';

jest.mock('config/supabase', () => ({ supabase: {} }));

const U = 'user-1';
const rowKey = ({ scope, key }: ChartStateKey) => `${scope}|${key}`;
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

interface Cell {
  id: string;
  symbol: string;
  timeframe: string;
  rendererConfig?: unknown;
  drawings?: unknown;
  indicators?: unknown;
}
interface State {
  version: 1;
  layout: string;
  favorites?: string[];
  charts: Cell[];
}

const doc = (...ids: string[]) => ({ version: 1, drawings: ids.map((id) => ({ id, type: 'hline' })) });

function fakeStore(rows: Record<string, unknown> = {}, failing: string[] = []) {
  const saves: Array<[string, unknown]> = [];
  const loads: string[] = [];
  const store: ChartStateStore = {
    load: async (key) => {
      loads.push(rowKey(key));
      if (failing.includes(rowKey(key))) throw new Error('offline');
      return rows[rowKey(key)] ?? null;
    },
    save: async (_user, key, state) => {
      saves.push([rowKey(key), state]);
    },
  };
  return { store, saves, loads };
}

function fakeWorkspace(cell: Partial<Cell> = {}) {
  const wsHandlers = new Map<string, () => void>();
  const chartHandlers = new Map<string, Array<(p: unknown) => void>>();
  const fromJSON: unknown[] = [];
  const ws = {
    state: {
      version: 1,
      layout: '1',
      charts: [{ id: 'c1', symbol: 'journotrades:EURUSD', timeframe: '60', drawings: EMPTY_DRAWINGS, ...cell }],
    } as State,
    applied: [] as State[],
    fromJSON,
    active: {
      chart: {
        drawings: { fromJSON: (d: unknown) => fromJSON.push(d) },
        on: (event: string, h: (p: unknown) => void) => {
          chartHandlers.set(event, [...(chartHandlers.get(event) ?? []), h]);
          return () => chartHandlers.set(event, (chartHandlers.get(event) ?? []).filter((x) => x !== h));
        },
        getVisibleRange: () => ws.visible,
      },
    },
    getState: () => ws.state,
    applyState: (next: State) => {
      ws.applied.push(next);
      ws.state = next;
    },
    on: (event: string, h: () => void) => {
      wsHandlers.set(event, h);
      return () => wsHandlers.delete(event);
    },
    changed: () => wsHandlers.get('state:changed')?.(),
    chartEvent: (event: string, payload: unknown) =>
      (chartHandlers.get(event) ?? []).forEach((h) => h(payload)),
    visible: null as { from: number; to: number } | null,
  };
  return ws;
}

type Fake = ReturnType<typeof fakeWorkspace>;

function remember(ws: Fake, store: ChartStateStore, extra: Record<string, unknown> = {}) {
  return rememberChart(ws as unknown as VelaWorkspace, {
    userId: U,
    scope: { kind: 'symbol' },
    symbol: 'EURUSD',
    timeframe: '60',
    widthOf: () => 1000,
    isAppDrawing: (id) => id.startsWith('trade-'),
    store,
    legacyStorage: window.localStorage,
    ...extra,
  });
}

const prefsRow = (rendererConfig: unknown, manifest: string[] = []) => ({
  workspace: { favorites: ['hline'] },
  chart: { rendererConfig, indicators: { manifest, natives: [] } },
});

beforeEach(() => {
  forgetChartMemory();
  window.localStorage.clear();
});

describe('rememberChart: restore', () => {
  it('puts the saved settings and the symbol\'s drawings back, keeping the market', async () => {
    const { store } = fakeStore({ 'prefs|': prefsRow({ bg: 'white' }), 'symbol|EURUSD': doc('d1') });
    const ws = fakeWorkspace();
    remember(ws, store);
    await flush();
    expect(ws.state).toMatchObject({
      favorites: ['hline'],
      charts: [{ symbol: 'journotrades:EURUSD', rendererConfig: { bg: 'white' }, drawings: doc('d1') }],
    });
  });

  it("reads a trade chart's drawings by trade and symbol", async () => {
    const { store, loads } = fakeStore();
    remember(fakeWorkspace(), store, { scope: { kind: 'trade', tradeId: 't-9' } });
    await flush();
    expect(loads).toContain('trade|t-9|EURUSD');
  });

  it('hands over the Pine scripts of the saved indicator list', async () => {
    const { store } = fakeStore({ 'prefs|': prefsRow({}, ['ICT Liquidity']) });
    const onScriptNames = jest.fn();
    remember(fakeWorkspace(), store, { onScriptNames });
    await flush();
    expect(onScriptNames).toHaveBeenCalledWith(['ICT Liquidity']);
  });

  it('moves the indicator list this browser kept into the account, once', async () => {
    const ledger = { manifest: ['EMA'], natives: [] };
    window.localStorage.setItem(legacyIndicatorKey(U), JSON.stringify(ledger));
    const { store, saves } = fakeStore();
    const ws = fakeWorkspace();
    remember(ws, store);
    await flush();
    const saved = saves.find(([key]) => key === 'prefs|')?.[1] as { chart: { indicators: unknown } };
    expect([saved.chart.indicators, window.localStorage.getItem(legacyIndicatorKey(U))]).toEqual([
      ledger,
      null,
    ]);
  });
});

describe('rememberChart: save', () => {
  it('saves a changed setting once the saved state is read', async () => {
    const { store, saves } = fakeStore();
    const ws = fakeWorkspace();
    remember(ws, store);
    await flush();
    ws.state = { ...ws.state, charts: [{ ...ws.state.charts[0], rendererConfig: { bg: 'white' } }] };
    ws.changed();
    expect(saves.map(([key]) => key)).toEqual(['prefs|']);
  });

  it('never saves before the saved state is read (it would overwrite it)', () => {
    const { store, saves } = fakeStore();
    const ws = fakeWorkspace({ rendererConfig: { bg: 'default' } });
    remember(ws, store);
    ws.changed();
    expect(saves).toEqual([]);
  });

  it('never saves settings whose read failed', async () => {
    const { store, saves } = fakeStore({}, ['prefs|']);
    const ws = fakeWorkspace();
    remember(ws, store);
    await flush();
    ws.state = { ...ws.state, charts: [{ ...ws.state.charts[0], rendererConfig: { bg: 'x' } }] };
    ws.changed();
    expect(saves.some(([key]) => key === 'prefs|')).toBe(false);
  });

  it("saves the user's drawings without the app's trade markers", async () => {
    const { store, saves } = fakeStore();
    const ws = fakeWorkspace();
    remember(ws, store);
    await flush();
    ws.state = { ...ws.state, charts: [{ ...ws.state.charts[0], drawings: doc('d1', 'trade-1') }] };
    ws.changed();
    expect(saves.find(([key]) => key === 'symbol|EURUSD')?.[1]).toEqual(doc('d1'));
  });

  it('writes no empty drawings row where none is saved', async () => {
    const { store, saves } = fakeStore();
    const ws = fakeWorkspace();
    remember(ws, store, { scope: { kind: 'day', day: '2026-12-01' } });
    await flush();
    ws.state = { ...ws.state, charts: [{ ...ws.state.charts[0], drawings: doc('trade-1') }] };
    ws.changed();
    expect(saves.some(([key]) => key.startsWith('day|'))).toBe(false);
  });

  it('saves the last change when detached', async () => {
    const { store, saves } = fakeStore();
    const ws = fakeWorkspace();
    const detach = remember(ws, store);
    await flush();
    ws.state = { ...ws.state, charts: [{ ...ws.state.charts[0], drawings: doc('d2') }] };
    detach();
    expect(saves.find(([key]) => key === 'symbol|EURUSD')?.[1]).toEqual(doc('d2'));
  });
});

describe('rememberChart: symbol switch', () => {
  it("saves the old symbol's drawings, clears the chart, then brings the new symbol's", async () => {
    const { store, saves } = fakeStore({ 'symbol|GBPUSD': doc('g1') });
    const ws = fakeWorkspace();
    remember(ws, store);
    await flush();
    ws.state = { ...ws.state, charts: [{ ...ws.state.charts[0], drawings: doc('e1') }] };
    ws.chartEvent('load:start', { symbol: 'journotrades:GBPUSD', firstLoad: false });
    await flush();
    const drawingSaves = saves.filter(([key]) => key.startsWith('symbol|'));
    expect({ drawingSaves, fromJSON: ws.fromJSON }).toEqual({
      drawingSaves: [['symbol|EURUSD', doc('e1')]],
      fromJSON: [EMPTY_DRAWINGS, doc('g1')],
    });
  });

  it('ignores a timeframe change (same symbol)', async () => {
    const { store } = fakeStore();
    const ws = fakeWorkspace();
    remember(ws, store);
    await flush();
    ws.chartEvent('load:start', { symbol: 'journotrades:EURUSD', firstLoad: false });
    expect(ws.fromJSON).toEqual([]);
  });
});

describe('preferred timeframe', () => {
  const savedPrefs = (saves: Array<[string, unknown]>) =>
    saves.filter(([key]) => key === 'prefs|').map(([, s]) => (s as { timeframe?: string }).timeframe);

  it('reads the saved timeframe and zoom', async () => {
    const { store } = fakeStore({ 'prefs|': { ...prefsRow({}), timeframe: '240', visibleBars: 90 } });
    expect(await loadViewPrefs(U, store)).toEqual({ timeframe: '240', visibleBars: 90 });
  });

  it('is empty when the read fails', async () => {
    const { store } = fakeStore({}, ['prefs|']);
    expect(await loadViewPrefs(U, store)).toEqual({ timeframe: null, visibleBars: null });
  });

  it('saves a zoom the user makes, once it settles', async () => {
    const { store, saves } = fakeStore();
    const ws = fakeWorkspace();
    const detach = remember(ws, store);
    await flush();
    const H = 3_600_000;
    ws.visible = { from: 0, to: 199 * H };
    ws.chartEvent('load:end', {});
    ws.chartEvent('viewport:changed', { from: 0, to: 99 * H });
    detach(); // reports the zoom still settling
    const last = saves.filter(([key]) => key === 'prefs|').pop()?.[1] as { visibleBars?: number };
    expect(last?.visibleBars).toBe(100);
  });

  it('does not take a pan or a resize for a zoom', async () => {
    const { store, saves } = fakeStore();
    const ws = fakeWorkspace();
    let width = 1000;
    const detach = remember(ws, store, { widthOf: () => width });
    await flush();
    const H = 3_600_000;
    ws.visible = { from: 0, to: 199 * H };
    ws.chartEvent('load:end', {});
    ws.chartEvent('viewport:changed', { from: 50 * H, to: 249 * H }); // pan
    width = 1600;
    ws.chartEvent('viewport:changed', { from: 0, to: 319 * H }); // resize (full screen)
    detach();
    expect(saves.some(([key, s]) => key === 'prefs|' && 'visibleBars' in (s as object))).toBe(false);
  });

  it('saves a timeframe the user picks', async () => {
    const { store, saves } = fakeStore();
    const ws = fakeWorkspace();
    remember(ws, store);
    await flush();
    ws.chartEvent('load:start', { symbol: 'journotrades:EURUSD', timeframe: '15', firstLoad: false });
    expect(savedPrefs(saves).pop()).toBe('15');
  });

  it('keeps the preference when the chart opened on another timeframe', async () => {
    const { store, saves } = fakeStore({ 'prefs|': { ...prefsRow({}), timeframe: '1' } });
    const ws = fakeWorkspace();
    remember(ws, store, { timeframe: '5' });
    await flush();
    ws.state = { ...ws.state, charts: [{ ...ws.state.charts[0], rendererConfig: { bg: 'x' } }] };
    ws.changed();
    expect(savedPrefs(saves)).toEqual(['1']);
  });
});

describe('ordered saves', () => {
  it('keeps one save of a row in flight; the newest state waiting behind it wins', async () => {
    const sent: unknown[] = [];
    const releases: Array<() => void> = [];
    const store: ChartStateStore = {
      load: async () => null,
      save: (_user, key, state) => {
        if (key.scope === 'prefs') sent.push((state as { chart: { rendererConfig?: unknown } }).chart.rendererConfig);
        return new Promise<void>((resolve) => releases.push(resolve));
      },
    };
    const ws = fakeWorkspace();
    remember(ws, store);
    await flush();
    const setBg = (bg: string) => {
      ws.state = { ...ws.state, charts: [{ ...ws.state.charts[0], rendererConfig: { bg } }] };
      ws.changed();
    };
    setBg('white');
    setBg('cream');
    setBg('blue');
    expect(sent).toEqual([{ bg: 'white' }]);
    releases.forEach((release) => release());
    await flush();
    expect(sent).toEqual([{ bg: 'white' }, { bg: 'blue' }]);
  });
});
