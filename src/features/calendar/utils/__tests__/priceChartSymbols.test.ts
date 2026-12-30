import { CHART_SYMBOLS } from '../../../../../supabase/functions/_shared/chartSymbols';
import { CHARTABLE_SYMBOLS, pricePrecision, resolveChartSymbol } from '../priceChartSymbols';

describe('CHARTABLE_SYMBOLS', () => {
  it('has exactly the keys of the server CHART_SYMBOLS map', () => {
    expect(Array.from(CHARTABLE_SYMBOLS).sort()).toEqual(Object.keys(CHART_SYMBOLS).sort());
    expect(CHARTABLE_SYMBOLS.size).toBe(41);
  });
});

describe('resolveChartSymbol', () => {
  it('returns the first Asset tag that has a chart mapping', () => {
    expect(resolveChartSymbol(['Asset:FOO', 'Asset:EURUSD', 'Asset:GBPUSD'])).toBe('EURUSD');
  });

  it('returns null for empty, missing, or unmapped tags', () => {
    expect(resolveChartSymbol([])).toBeNull();
    expect(resolveChartSymbol(undefined)).toBeNull();
    expect(resolveChartSymbol(['Asset:FOO', 'Setup:Breakout'])).toBeNull();
  });

  it('ignores mapped symbols that are not under the Asset group', () => {
    expect(resolveChartSymbol(['Setup:EURUSD'])).toBeNull();
  });
});

describe('pricePrecision', () => {
  it.each([
    ['USDJPY', 3],
    ['GBPJPY', 3],
    ['EURUSD', 5],
    ['AUDNZD', 5],
    ['XAUUSD', 2],
    ['XAGUSD', 3],
    ['BTCUSD', 2],
    ['ETHUSD', 2],
    ['NAS100', 1],
    ['JP225', 1],
    ['GER40', 1],
  ])('%s has %i decimal places', (symbol, decimals) => {
    expect(pricePrecision(symbol)).toBe(decimals);
  });
});
