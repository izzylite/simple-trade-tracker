import type { VelaWorkspace } from '@luxalgo/vela/workspace';
import {
  indicatorStorageKey,
  parseLedger,
  rememberedScriptNames,
  rememberIndicators,
} from './indicatorMemory';

const KEY = indicatorStorageKey('user-1');

/** The slice of a workspace indicator memory touches. */
function fakeWorkspace(onChart: unknown = { manifest: [], natives: [] }) {
  let changed: (() => void) | null = null;
  const ws = {
    active: {
      rehydrate: jest.fn(),
      dehydrate: jest.fn(() => ({ indicators: onChart })),
    },
    on: jest.fn((event: string, handler: () => void) => {
      if (event === 'state:changed') changed = handler;
      return () => {
        changed = null;
      };
    }),
  };
  return {
    ws,
    asWorkspace: ws as unknown as VelaWorkspace,
    change: () => changed?.(),
    listening: () => changed !== null,
  };
}

describe('parseLedger', () => {
  it('reads nothing from an empty store', () => {
    expect(parseLedger(null)).toBeNull();
  });

  it('reads nothing from a corrupt store', () => {
    expect(parseLedger('{not json')).toBeNull();
  });

  it('drops malformed entries and keeps the rest', () => {
    const raw = JSON.stringify({
      manifest: ['Sessions', 42, { name: 'EMA', inputs: { len: 9 } }, { name: 'X', inputs: 3 }],
      natives: ['rsi', { type: 'macd', hidden: true }, { kind: 'nope' }],
    });
    expect(parseLedger(raw)).toEqual({
      manifest: ['Sessions', { name: 'EMA', inputs: { len: 9 } }],
      natives: ['rsi', { type: 'macd', hidden: true }],
    });
  });

  it('never brings back a comparison', () => {
    const raw = JSON.stringify({
      manifest: [],
      natives: ['rsi', { type: 'compare', inputs: { symbol: 'GBPUSD' } }],
    });
    expect(parseLedger(raw)?.natives).toEqual(['rsi']);
  });
});

describe('rememberIndicators', () => {
  beforeEach(() => window.localStorage.clear());

  it('puts the remembered indicators back on the chart', () => {
    const ledger = { manifest: ['Liquidity & Sessions'], natives: ['rsi'] };
    window.localStorage.setItem(KEY, JSON.stringify(ledger));
    const { ws, asWorkspace } = fakeWorkspace();
    rememberIndicators(asWorkspace, 'user-1');
    expect(ws.active.rehydrate).toHaveBeenCalledWith({ indicators: ledger });
  });

  it('leaves a first chart alone', () => {
    const { ws, asWorkspace } = fakeWorkspace();
    rememberIndicators(asWorkspace, 'user-1');
    expect(ws.active.rehydrate).not.toHaveBeenCalled();
  });

  it("never restores another account's indicators", () => {
    window.localStorage.setItem(indicatorStorageKey('user-2'), '{"manifest":["A"],"natives":[]}');
    const { ws, asWorkspace } = fakeWorkspace();
    rememberIndicators(asWorkspace, 'user-1');
    expect(ws.active.rehydrate).not.toHaveBeenCalled();
  });

  it('remembers the indicators as they change', () => {
    const onChart = { manifest: ['EMA'], natives: [] };
    const { asWorkspace, change } = fakeWorkspace(onChart);
    rememberIndicators(asWorkspace, 'user-1');
    change();
    expect(JSON.parse(window.localStorage.getItem(KEY) ?? 'null')).toEqual(onChart);
  });

  it('saves once more on close, for a change still inside the save debounce', () => {
    const onChart = { manifest: [], natives: ['rsi'] };
    const { asWorkspace } = fakeWorkspace(onChart);
    rememberIndicators(asWorkspace, 'user-1')();
    expect(JSON.parse(window.localStorage.getItem(KEY) ?? 'null')).toEqual(onChart);
  });

  it('stops listening once detached', () => {
    const { asWorkspace, listening } = fakeWorkspace();
    rememberIndicators(asWorkspace, 'user-1')();
    expect(listening()).toBe(false);
  });

  it('keeps comparisons out of the memory', () => {
    const onChart = { manifest: [], natives: ['rsi', { type: 'compare', inputs: {} }] };
    const { asWorkspace, change } = fakeWorkspace(onChart);
    rememberIndicators(asWorkspace, 'user-1');
    change();
    expect(JSON.parse(window.localStorage.getItem(KEY) ?? 'null').natives).toEqual(['rsi']);
  });

  it('opens the chart anyway when the restore throws', () => {
    window.localStorage.setItem(KEY, '{"manifest":[],"natives":["gone"]}');
    const { ws, asWorkspace } = fakeWorkspace();
    ws.active.rehydrate.mockImplementation(() => {
      throw new Error('unknown native');
    });
    expect(() => rememberIndicators(asWorkspace, 'user-1')).not.toThrow();
  });
});

describe('rememberedScriptNames', () => {
  it("names the account's remembered scripts, bare or with settings", () => {
    const storage = window.localStorage;
    storage.setItem(
      indicatorStorageKey('user-9'),
      JSON.stringify({ manifest: ['EMA', { name: 'ICT', inputs: { a: 1 } }], natives: ['rsi'] }),
    );
    expect(rememberedScriptNames('user-9', storage)).toEqual(['EMA', 'ICT']);
  });

  it('names nothing for an account with no memory', () => {
    expect(rememberedScriptNames('nobody', window.localStorage)).toEqual([]);
  });
});
