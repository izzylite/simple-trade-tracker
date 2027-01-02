import type { WorkspaceState } from '@luxalgo/vela/workspace';
import {
  chartSymbol,
  drawingsKey,
  drawingsOf,
  EMPTY_DRAWINGS,
  parseLedger,
  parsePrefs,
  prefsOf,
  scriptNamesOf,
  withSaved,
} from './chartMemoryDoc';

const state = (chart: Record<string, unknown> = {}, workspace: Record<string, unknown> = {}) =>
  ({
    version: 1,
    layout: '1',
    timezone: 'Etc/UTC',
    sync: {},
    charts: [{ id: 'c1', symbol: 'journotrades:EURUSD', timeframe: '60', bars: 2500, ...chart }],
    ...workspace,
  }) as unknown as WorkspaceState;

describe('chartSymbol', () => {
  it('is the bare upper-case ticker', () => {
    expect(chartSymbol('journotrades:eurusd')).toBe('EURUSD');
  });
});

describe('drawingsKey', () => {
  it('keys the main chart by symbol, a day and a trade by themselves and the symbol', () => {
    expect([
      drawingsKey({ kind: 'symbol' }, 'journotrades:EURUSD'),
      drawingsKey({ kind: 'day', day: '2026-12-01' }, 'EURUSD'),
      drawingsKey({ kind: 'trade', tradeId: 't-1' }, 'eurusd'),
    ]).toEqual([
      { scope: 'symbol', key: 'EURUSD' },
      { scope: 'day', key: '2026-12-01|EURUSD' },
      { scope: 'trade', key: 't-1|EURUSD' },
    ]);
  });
});

describe('prefsOf', () => {
  it('keeps the look, toggles, indicators and tool settings, never the market or drawings', () => {
    const prefs = prefsOf(
      state(
        { rendererConfig: { bg: 'white' }, watermark: false, drawings: { version: 1, drawings: [] } },
        { favorites: ['hline'], drawingTools: { stay: true } },
      ),
    );
    expect(prefs).toEqual({
      workspace: { timezone: 'Etc/UTC', favorites: ['hline'], drawingTools: { stay: true } },
      chart: { rendererConfig: { bg: 'white' }, watermark: false },
    });
  });

  it('leaves comparisons out of the indicator list', () => {
    const prefs = prefsOf(state({ indicators: { manifest: [], natives: ['rsi', { type: 'compare' }] } }));
    expect(prefs.chart.indicators).toEqual({ manifest: [], natives: ['rsi'] });
  });
});

describe('parsePrefs', () => {
  it('keeps a saved timeframe', () => {
    expect(parsePrefs({ workspace: {}, chart: {}, timeframe: '240' })?.timeframe).toBe('240');
  });

  it('reads saved preferences and rejects anything else', () => {
    expect([parsePrefs({ workspace: {}, chart: {} }), parsePrefs({ chart: {} }), parsePrefs(null)]).toEqual([
      { workspace: {}, chart: {} },
      null,
      null,
    ]);
  });
});

describe('drawingsOf', () => {
  it("is the chart's drawings minus the app's", () => {
    const chart = state({ drawings: { version: 1, drawings: [{ id: 'a' }, { id: 'app' }] } }).charts[0];
    expect(drawingsOf(chart, (id) => id === 'app')).toEqual({ version: 1, drawings: [{ id: 'a' }] });
  });

  it('is an empty document for a chart without one', () => {
    expect(drawingsOf(undefined, () => false)).toEqual(EMPTY_DRAWINGS);
  });
});

describe('withSaved', () => {
  it('puts the saved preferences and drawings in, keeping the market and layout', () => {
    const drawings = { version: 1, drawings: [{ id: 'd' }] };
    const next = withSaved(
      state({ rendererConfig: { bg: 'dark' } }),
      { workspace: { favorites: ['box'] }, chart: { rendererConfig: { bg: 'white' } } },
      drawings,
    );
    expect(next).toMatchObject({
      layout: '1',
      favorites: ['box'],
      charts: [{ symbol: 'journotrades:EURUSD', bars: 2500, rendererConfig: { bg: 'white' }, drawings }],
    });
  });

  it('changes nothing with nothing saved', () => {
    const current = state();
    expect(withSaved(current, null, null)).toEqual(current);
  });
});

describe('scriptNamesOf', () => {
  it('names the indicator-list scripts, bare or with settings', () => {
    const prefs = {
      workspace: {},
      chart: { indicators: { manifest: ['EMA', { name: 'ICT', inputs: {} }], natives: [] } },
    };
    expect(scriptNamesOf(prefs)).toEqual(['EMA', 'ICT']);
  });
});

describe('parseLedger (the indicator list this browser kept)', () => {
  it('drops malformed entries and comparisons, and rejects a corrupt store', () => {
    const raw = JSON.stringify({ manifest: ['EMA', 5, { name: 'X', inputs: 'bad' }], natives: ['rsi', 'compare'] });
    expect([parseLedger(raw), parseLedger('{oops'), parseLedger(null)]).toEqual([
      { manifest: ['EMA'], natives: ['rsi'] },
      null,
      null,
    ]);
  });
});
