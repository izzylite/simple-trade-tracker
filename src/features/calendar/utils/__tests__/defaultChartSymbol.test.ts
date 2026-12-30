import {
  DEFAULT_CHART_SYMBOL,
  mostTradedChartSymbol,
  pickDefaultChartSymbol,
} from '../defaultChartSymbol';

describe('pickDefaultChartSymbol', () => {
  it('returns the most frequent chartable symbol', () => {
    const tagLists = [
      ['Asset:GBPUSD'],
      ['Asset:XAUUSD', 'Setup:Breakout'],
      ['Asset:GBPUSD'],
      ['Asset:EURUSD'],
      ['Asset:GBPUSD', 'Session:London'],
    ];
    expect(pickDefaultChartSymbol(tagLists)).toBe('GBPUSD');
  });

  it('counts a trade once, by its first chartable symbol', () => {
    // Two trades carry both tags; resolveChartSymbol takes the first chartable one, so
    // GBPUSD wins 2 to 1 even though USDJPY appears on every list.
    const tagLists = [
      ['Asset:GBPUSD', 'Asset:USDJPY'],
      ['Asset:GBPUSD', 'Asset:USDJPY'],
      ['Asset:USDJPY'],
    ];
    expect(pickDefaultChartSymbol(tagLists)).toBe('GBPUSD');
  });

  it('breaks a tie in favour of the symbol seen first', () => {
    expect(pickDefaultChartSymbol([['Asset:USDJPY'], ['Asset:GBPUSD']])).toBe('USDJPY');
    const twoEach = [['Asset:GBPUSD'], ['Asset:USDJPY'], ['Asset:USDJPY'], ['Asset:GBPUSD']];
    expect(pickDefaultChartSymbol(twoEach)).toBe('GBPUSD');
  });

  it('ignores trades with no chartable symbol', () => {
    const tagLists = [['Asset:FOO'], [], ['Setup:Breakout'], ['Asset:FOO'], ['Asset:NAS100']];
    expect(pickDefaultChartSymbol(tagLists)).toBe('NAS100');
  });

  it('falls back to EURUSD when nothing is chartable', () => {
    expect(DEFAULT_CHART_SYMBOL).toBe('EURUSD');
    expect(pickDefaultChartSymbol([])).toBe('EURUSD');
    expect(pickDefaultChartSymbol([[], ['Asset:FOO'], ['Setup:Breakout']])).toBe('EURUSD');
  });
});

describe('mostTradedChartSymbol', () => {
  it('is the most frequent chartable symbol, or null when nothing is chartable', () => {
    expect(mostTradedChartSymbol([['Asset:XAUUSD'], ['Asset:GBPUSD'], ['Asset:GBPUSD']])).toBe(
      'GBPUSD'
    );
    expect(mostTradedChartSymbol([[], ['Setup:Breakout']])).toBeNull();
  });
});
