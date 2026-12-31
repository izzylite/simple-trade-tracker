import { DAY_MS, HOUR_MS, MINUTE_MS } from '../../../utils/priceChartWindow';
import { pickFocusTimeframe } from './chartFocus';
import { DEPTH_CAP_MS } from './providerWindows';

const NOW = Date.UTC(2026, 11, 6, 12);

describe('pickFocusTimeframe', () => {
  it('opens a trade 8 months old on a timeframe whose depth reaches it (Review Focus 3)', () => {
    const start = NOW - 243 * DAY_MS;
    const interval = pickFocusTimeframe(start, NOW);
    expect(DEPTH_CAP_MS[interval]).toBeGreaterThanOrEqual(NOW - start + DAY_MS);
    expect(interval).toBe('5min');
  });

  it('keeps a day of margin: 30.5 days back is past 1m depth (31 days), so 5m', () => {
    expect(pickFocusTimeframe(NOW - 30.5 * DAY_MS, NOW)).toBe('5min');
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
    const start = NOW - 400 * DAY_MS; // depth needs 15m (5m reaches 365 days)
    expect(pickFocusTimeframe(start, NOW, start + 2 * HOUR_MS)).toBe('15min');
    expect(pickFocusTimeframe(start, NOW, start + 10 * DAY_MS)).toBe('1h');
  });

  it('falls back to daily beyond every intraday depth cap', () => {
    expect(pickFocusTimeframe(NOW - 4000 * DAY_MS, NOW)).toBe('1day');
  });

  it('treats a focus in the future as now', () => {
    expect(pickFocusTimeframe(NOW + DAY_MS, NOW)).toBe('1min');
  });
});
