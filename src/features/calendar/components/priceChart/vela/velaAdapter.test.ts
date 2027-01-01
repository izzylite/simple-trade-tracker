import type { ChartCandle } from '../../../services/candleService';
import type { ChartInterval } from '../../../utils/priceChartWindow';
import {
  fromVelaTimeframe,
  toVelaBars,
  toVelaTimeframe,
  VELA_TIMEFRAMES,
} from './velaAdapter';

describe('toVelaBars', () => {
  it('converts Unix-second times to epoch milliseconds and keeps OHLC', () => {
    const candles: ChartCandle[] = [
      { time: 1700000000, open: 1.1, high: 1.3, low: 1.0, close: 1.2 },
    ];

    expect(toVelaBars(candles)).toEqual([
      { time: 1700000000000, open: 1.1, high: 1.3, low: 1.0, close: 1.2 },
    ]);
  });

  it('keeps the input order', () => {
    const candles: ChartCandle[] = [
      { time: 300, open: 1, high: 2, low: 0, close: 1 },
      { time: 100, open: 1, high: 2, low: 0, close: 1 },
      { time: 200, open: 1, high: 2, low: 0, close: 1 },
    ];

    expect(toVelaBars(candles).map((bar) => bar.time)).toEqual([300000, 100000, 200000]);
  });

  it('drops any extra fields such as volume', () => {
    const withVolume = [
      { time: 60, open: 1, high: 2, low: 0, close: 1, volume: 999 },
    ] as unknown as ChartCandle[];

    expect(Object.keys(toVelaBars(withVolume)[0]).sort()).toEqual(
      ['close', 'high', 'low', 'open', 'time'],
    );
  });

  it('returns an empty array for no candles', () => {
    expect(toVelaBars([])).toEqual([]);
  });
});

describe('toVelaTimeframe', () => {
  it.each<[ChartInterval, string]>([
    ['1min', '1'],
    ['5min', '5'],
    ['15min', '15'],
    ['30min', '30'],
    ['1h', '60'],
    ['1day', 'D'],
  ])('maps %s to %s', (interval, expected) => {
    expect(toVelaTimeframe(interval)).toBe(expected);
  });
});

describe('fromVelaTimeframe', () => {
  it('lists the served and merged timeframes, finest first', () => {
    expect(VELA_TIMEFRAMES).toEqual(['1', '5', '15', '30', '60', '240', 'D', 'W', 'M', '12M']);
  });

  it('maps a merged timeframe onto the interval it is built from', () => {
    expect(fromVelaTimeframe('240')).toBe('1h');
    expect(fromVelaTimeframe('W')).toBe('1day');
    expect(fromVelaTimeframe('M')).toBe('1day');
    expect(fromVelaTimeframe('12M')).toBe('1day');
    expect(fromVelaTimeframe('1W')).toBe('1day');
    expect(fromVelaTimeframe('1M')).toBe('1day');
  });

  it.each(['1min', '5min', '15min', '30min', '1h', '1day'] as ChartInterval[])(
    'inverts toVelaTimeframe for %s',
    (interval) => {
      expect(fromVelaTimeframe(toVelaTimeframe(interval))).toBe(interval);
    },
  );

  it("accepts the '1D' spelling of a day as well as Vela's canonical 'D'", () => {
    expect(fromVelaTimeframe('1D')).toBe('1day');
    expect(fromVelaTimeframe('D')).toBe('1day');
  });

  it.each(['120', '3M', '1m', ''])('is null for %p, a timeframe the server lacks', (tf) => {
    expect(fromVelaTimeframe(tf)).toBeNull();
  });
});
