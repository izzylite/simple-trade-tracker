import type { ChartCandle } from '../../../services/candleService';
import { INTERVAL_SECONDS, type ChartInterval } from '../../../utils/priceChartWindow';
import {
  fromVelaTimeframe,
  isNearOldest,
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
    ['1day', '1D'],
  ])('maps %s to %s', (interval, expected) => {
    expect(toVelaTimeframe(interval)).toBe(expected);
  });
});

describe('isNearOldest', () => {
  const oldestMs = 1_700_000_000_000;
  const fiveMinMs = INTERVAL_SECONDS['5min'] * 1000;

  it('is true at exactly 20 bars from the oldest bar on 5min', () => {
    expect(isNearOldest(oldestMs + 20 * fiveMinMs, oldestMs, '5min')).toBe(true);
    expect(isNearOldest(oldestMs + 20 * 300_000, oldestMs, '5min')).toBe(true);
  });

  it('is false at 21 bars from the oldest bar on 5min', () => {
    expect(isNearOldest(oldestMs + 21 * fiveMinMs, oldestMs, '5min')).toBe(false);
  });

  it('is true when the view starts before the oldest bar', () => {
    expect(isNearOldest(oldestMs - 5 * fiveMinMs, oldestMs, '5min')).toBe(true);
  });

  it('honours a custom margin', () => {
    expect(isNearOldest(oldestMs + 3 * fiveMinMs, oldestMs, '5min', 3)).toBe(true);
    expect(isNearOldest(oldestMs + 4 * fiveMinMs, oldestMs, '5min', 3)).toBe(false);
  });

  it('scales the margin by the interval length', () => {
    const hourMs = INTERVAL_SECONDS['1h'] * 1000;

    expect(isNearOldest(oldestMs + 20 * hourMs, oldestMs, '1h')).toBe(true);
    expect(isNearOldest(oldestMs + 21 * hourMs, oldestMs, '1h')).toBe(false);
  });
});

describe('fromVelaTimeframe', () => {
  it('lists the served and merged timeframes, finest first', () => {
    expect(VELA_TIMEFRAMES).toEqual(['1', '5', '15', '30', '60', '240', '1D', 'W']);
  });

  it('maps a merged timeframe onto the interval it is built from', () => {
    expect(fromVelaTimeframe('240')).toBe('1h');
    expect(fromVelaTimeframe('W')).toBe('1day');
  });

  it.each(['1min', '5min', '15min', '30min', '1h', '1day'] as ChartInterval[])(
    'inverts toVelaTimeframe for %s',
    (interval) => {
      expect(fromVelaTimeframe(toVelaTimeframe(interval))).toBe(interval);
    },
  );

  it("accepts Vela's 'D' spelling of a day", () => {
    expect(fromVelaTimeframe('D')).toBe('1day');
  });

  it.each(['120', 'M', '1M', '1m', ''])('is null for %p, a timeframe the server lacks', (tf) => {
    expect(fromVelaTimeframe(tf)).toBeNull();
  });
});
