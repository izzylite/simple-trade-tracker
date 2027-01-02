import { DAY_MS, HOUR_MS, MINUTE_MS } from '../../../utils/priceChartWindow';
import { pickFocusTimeframe } from './chartFocus';
import { firstLoadReachMs } from './providerWindows';

const NOW = Date.UTC(2026, 11, 6, 12);

describe('pickFocusTimeframe', () => {
  it('opens a trade 5 months old on a timeframe whose first load reaches it', () => {
    const start = NOW - 150 * DAY_MS;
    const interval = pickFocusTimeframe(start, NOW);
    expect(firstLoadReachMs(interval)).toBeGreaterThanOrEqual(NOW - start + DAY_MS);
  });

  it('opens a trade 5 months old on 1h: 5m and 30m first loads stop short of it', () => {
    expect(pickFocusTimeframe(NOW - 150 * DAY_MS, NOW)).toBe('1h');
  });

  it('keeps a day of margin: 2.6 days back is past the 1m first load (~3.5 days), so 5m', () => {
    expect(pickFocusTimeframe(NOW - 2.6 * DAY_MS, NOW)).toBe('5min');
  });

  it('uses 1m for a recent short trade', () => {
    expect(pickFocusTimeframe(NOW - 2 * DAY_MS, NOW, NOW - 2 * DAY_MS + 30 * MINUTE_MS)).toBe(
      '1min',
    );
  });

  it('never picks finer than ~300 bars of the focus span allow', () => {
    // A 3-day trade at 1m would be 4320 bars: 15m (288 bars) is the finest that fits.
    const start = NOW - 4 * DAY_MS;
    expect(pickFocusTimeframe(start, NOW, start + 3 * DAY_MS)).toBe('15min');
  });

  it('picks the coarser of depth and span', () => {
    const start = NOW - 60 * DAY_MS; // the reach needs 30m (15m's first load is ~52 days)
    expect(pickFocusTimeframe(start, NOW, start + 2 * HOUR_MS)).toBe('30min');
    expect(pickFocusTimeframe(start, NOW, start + 10 * DAY_MS)).toBe('1h');
  });

  it('falls back to daily beyond every intraday first load', () => {
    expect(pickFocusTimeframe(NOW - 4000 * DAY_MS, NOW)).toBe('1day');
  });

  it('treats a focus in the future as now', () => {
    expect(pickFocusTimeframe(NOW + DAY_MS, NOW)).toBe('1min');
  });
});

describe('pickFocusTimeframe with an ended history', () => {
  it('counts the reach back from where history ends: an old trade opens on fine candles', () => {
    const start = NOW - 150 * DAY_MS;
    expect(pickFocusTimeframe(start, NOW, start + 2 * HOUR_MS, start + 14 * HOUR_MS)).toBe('5min');
  });

  it('still keeps to the depth cap counted from now (1m: 31 days)', () => {
    const start = NOW - 40 * DAY_MS;
    expect(pickFocusTimeframe(start, NOW, start + 10 * MINUTE_MS, start + HOUR_MS)).not.toBe('1min');
  });
});
