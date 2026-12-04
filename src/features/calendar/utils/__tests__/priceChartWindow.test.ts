import { makeTrade } from 'test-utils/makeTrade';
import { getSessionTimeRange } from 'utils/sessionTimeUtils';
import {
  CHART_INTERVAL_LABELS,
  INTERVAL_SECONDS,
  chooseInterval,
  currentMinuteMs,
  dayChartWindow,
  snapToBar,
  tradeChartWindow,
  type ChartWindow,
} from '../priceChartWindow';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

// Explicit-zone ISO strings keep every window test independent of the runner's time zone.
const at = (iso: string) => new Date(iso);
const FAR_FUTURE = Date.UTC(2030, 0, 1);

const barCount = (w: ChartWindow) =>
  Math.ceil((w.toMs - w.fromMs) / (INTERVAL_SECONDS[w.interval] * 1000));

describe('chooseInterval', () => {
  it('picks the finest interval that fits within 300 bars', () => {
    expect(chooseInterval(2 * HOUR)).toBe('1min');
    expect(chooseInterval(24 * HOUR)).toBe('5min');
  });

  it('is inclusive at the bar limit and steps up just past it', () => {
    expect(chooseInterval(300 * MIN)).toBe('1min');
    expect(chooseInterval(300 * MIN + 1)).toBe('5min');
  });

  it('keeps a 26 h swing at or under 300 bars', () => {
    const interval = chooseInterval(26 * HOUR);
    expect(interval).not.toBe('1min');
    expect(Math.ceil((26 * HOUR) / (INTERVAL_SECONDS[interval] * 1000))).toBeLessThanOrEqual(300);
  });

  it("falls back to '1day' when nothing finer fits", () => {
    expect(chooseInterval(30 * DAY)).toBe('1day');
  });

  it('honours a custom bar budget', () => {
    expect(chooseInterval(2 * HOUR, 60)).toBe('5min');
  });
});

describe('snapToBar', () => {
  it('floors a UTC+1 09:42 entry onto the 08:40 UTC 5-minute bar', () => {
    const entry = new Date('2026-12-01T09:42:00+01:00');
    expect(snapToBar(entry.getTime(), '5min')).toBe(1796114400);
    expect(snapToBar(entry.getTime(), '5min')).toBe(Date.UTC(2026, 11, 1, 8, 40) / 1000);
  });

  it.each([
    ['1min', Date.UTC(2026, 11, 1, 8, 42)],
    ['15min', Date.UTC(2026, 11, 1, 8, 30)],
    ['30min', Date.UTC(2026, 11, 1, 8, 30)],
    ['1h', Date.UTC(2026, 11, 1, 8, 0)],
    ['1day', Date.UTC(2026, 11, 1, 0, 0)],
  ] as const)('floors to a %s boundary in unix seconds', (interval, expectedMs) => {
    expect(snapToBar(Date.UTC(2026, 11, 1, 8, 42, 59, 999), interval)).toBe(expectedMs / 1000);
  });

  it('leaves an already-aligned instant unchanged', () => {
    const aligned = Date.UTC(2026, 11, 1, 8, 40);
    expect(snapToBar(aligned, '5min')).toBe(aligned / 1000);
  });
});

describe('tradeChartWindow: entry/exit times', () => {
  it('pads a short trade by 30 minutes each side at 1-minute bars', () => {
    const trade = makeTrade({
      entry_time: at('2026-12-01T09:00:00Z'),
      exit_time: at('2026-12-01T09:10:00Z'),
    });
    const w = tradeChartWindow(trade, FAR_FUTURE);
    expect(w.fromMs).toBe(Date.UTC(2026, 11, 1, 8, 30));
    expect(w.toMs).toBe(Date.UTC(2026, 11, 1, 9, 40));
    expect(w.interval).toBe('1min');
  });

  it('assumes a 1 hour span when there is no exit time', () => {
    const trade = makeTrade({ entry_time: at('2026-12-01T09:00:00Z') });
    const w = tradeChartWindow(trade, FAR_FUTURE);
    expect(w.fromMs).toBe(Date.UTC(2026, 11, 1, 8, 30));
    expect(w.toMs).toBe(Date.UTC(2026, 11, 1, 10, 30));
  });

  it('pads half the span for a longer trade', () => {
    const trade = makeTrade({
      entry_time: at('2026-12-01T08:00:00Z'),
      exit_time: at('2026-12-01T12:00:00Z'),
    });
    const w = tradeChartWindow(trade, FAR_FUTURE);
    expect(w.fromMs).toBe(Date.UTC(2026, 11, 1, 6, 0));
    expect(w.toMs).toBe(Date.UTC(2026, 11, 1, 14, 0));
  });

  it('caps the pad at one day', () => {
    const trade = makeTrade({
      entry_time: at('2026-11-20T00:00:00Z'),
      exit_time: at('2026-11-24T00:00:00Z'),
    });
    const w = tradeChartWindow(trade, FAR_FUTURE);
    expect(w.fromMs).toBe(Date.UTC(2026, 10, 19));
    expect(w.toMs).toBe(Date.UTC(2026, 10, 25));
  });

  it('spans both days of a 26 h swing at a coarser interval within 300 bars', () => {
    const entry = at('2026-12-01T20:00:00Z');
    const exit = at('2026-12-02T22:00:00Z');
    const w = tradeChartWindow(makeTrade({ entry_time: entry, exit_time: exit }), FAR_FUTURE);
    expect(w.fromMs).toBeLessThan(entry.getTime());
    expect(w.toMs).toBeGreaterThan(exit.getTime());
    expect(w.interval).not.toBe('1min');
    expect(barCount(w)).toBeLessThanOrEqual(300);
  });

  it('prefers the entry time over the session and the trade date', () => {
    const trade = makeTrade({ entry_time: at('2026-12-01T09:00:00Z'), session: 'London' });
    expect(tradeChartWindow(trade, FAR_FUTURE).fromMs).toBe(Date.UTC(2026, 11, 1, 8, 30));
  });
});

describe('tradeChartWindow: session and day fallbacks', () => {
  it('uses the session range padded by an hour when there is no entry time', () => {
    const tradeDate = new Date(2026, 0, 15);
    const range = getSessionTimeRange('London', tradeDate);
    const w = tradeChartWindow(makeTrade({ session: 'London', trade_date: tradeDate }), FAR_FUTURE);
    expect(w.fromMs).toBe(range.start.getTime() - HOUR);
    expect(w.toMs).toBe(range.end.getTime() + HOUR);
    expect(w.fromMs).toBe(Date.UTC(2026, 0, 15, 7, 0));
    expect(w.interval).toBe('5min');
  });

  it('uses the local calendar day when there is no entry time or session', () => {
    const tradeDate = new Date(2026, 5, 10, 15, 30);
    const w = tradeChartWindow(makeTrade({ trade_date: tradeDate }), FAR_FUTURE);
    expect(w.fromMs).toBe(new Date(2026, 5, 10).getTime());
    expect(w.toMs).toBe(new Date(2026, 5, 11).getTime());
    expect(w.interval).toBe('5min');
  });
});

describe('tradeChartWindow: clamping', () => {
  it('clamps the end to now', () => {
    const entry = at('2026-12-01T09:00:00Z');
    const now = entry.getTime() + 50 * MIN;
    const w = tradeChartWindow(makeTrade({ entry_time: entry }), now);
    expect(w.toMs).toBe(now);
    expect(w.fromMs).toBe(entry.getTime() - 30 * MIN);
  });

  it('limits the span to 30 days after clamping the end to now', () => {
    const now = Date.UTC(2026, 11, 4, 12);
    const trade = makeTrade({
      entry_time: new Date(now - 40 * DAY),
      exit_time: new Date(now - HOUR),
    });
    const w = tradeChartWindow(trade, now);
    expect(w.toMs).toBe(now);
    expect(w.toMs - w.fromMs).toBe(30 * DAY);
    expect(w.interval).toBe('1day');
  });

  it('gives a future-dated trade a valid 1 hour window ending now', () => {
    const now = Date.UTC(2026, 11, 4, 12);
    const trade = makeTrade({ entry_time: new Date(now + 5 * DAY) });
    const w = tradeChartWindow(trade, now);
    expect(w.toMs).toBe(now);
    expect(w.fromMs).toBe(now - HOUR);
    expect(w.interval).toBe('1min');
  });

  it('widens a window that clamping left under an hour to one hour', () => {
    const entry = at('2026-12-01T09:00:00Z');
    const now = entry.getTime() + 10 * MIN;
    const w = tradeChartWindow(makeTrade({ entry_time: entry }), now);
    expect(w.toMs).toBe(now);
    expect(w.toMs - w.fromMs).toBe(HOUR);
  });

  it('always yields a window the server accepts', () => {
    const now = Date.UTC(2026, 11, 4, 12);
    const trades = [
      makeTrade({ entry_time: new Date(now - 90 * DAY), exit_time: new Date(now - 80 * DAY) }),
      makeTrade({ entry_time: new Date(now + DAY) }),
      makeTrade({ session: 'Asia', trade_date: new Date(now + 3 * DAY) }),
      makeTrade({ trade_date: new Date(now - 200 * DAY) }),
    ];
    for (const trade of trades) {
      const w = tradeChartWindow(trade, now);
      expect(w.toMs).toBeGreaterThan(w.fromMs);
      expect(w.toMs).toBeLessThanOrEqual(now);
      expect(w.toMs - w.fromMs).toBeLessThanOrEqual(30 * DAY);
      expect(barCount(w)).toBeLessThanOrEqual(2000);
    }
  });
});

describe('dayChartWindow', () => {
  it('spans local midnight to the next local midnight', () => {
    const w = dayChartWindow(new Date(2026, 5, 10, 15, 30), FAR_FUTURE);
    expect(w.fromMs).toBe(new Date(2026, 5, 10).getTime());
    expect(w.toMs).toBe(new Date(2026, 5, 11).getTime());
    expect(barCount(w)).toBeLessThanOrEqual(300);
  });

  it('clamps today to now', () => {
    const now = new Date(2026, 5, 10, 15, 30).getTime();
    const w = dayChartWindow(new Date(2026, 5, 10), now);
    expect(w.fromMs).toBe(new Date(2026, 5, 10).getTime());
    expect(w.toMs).toBe(now);
  });

  it('widens to one hour right after midnight', () => {
    const now = new Date(2026, 5, 10, 0, 0, 30).getTime();
    const w = dayChartWindow(new Date(2026, 5, 10), now);
    expect(w.toMs).toBe(now);
    expect(w.toMs - w.fromMs).toBe(HOUR);
  });

  it('gives a future day a valid 1 hour window ending now', () => {
    const now = new Date(2026, 5, 10, 15, 30).getTime();
    const w = dayChartWindow(new Date(2026, 5, 20), now);
    expect(w.toMs).toBe(now);
    expect(w.fromMs).toBe(now - HOUR);
  });
});

const formatUsd = (n: number) => `$${n.toFixed(2)}`;

describe('currentMinuteMs', () => {
  afterEach(() => jest.useRealTimers());

  it('floors the clock to the minute, so a window built twice in a minute is identical', () => {
    jest.useFakeTimers();
    jest.setSystemTime(Date.UTC(2026, 11, 4, 12, 7, 41, 500));
    expect(currentMinuteMs()).toBe(Date.UTC(2026, 11, 4, 12, 7));
    jest.setSystemTime(Date.UTC(2026, 11, 4, 12, 7, 59, 999));
    expect(currentMinuteMs()).toBe(Date.UTC(2026, 11, 4, 12, 7));
  });
});

describe('CHART_INTERVAL_LABELS', () => {
  it('names every interval in words', () => {
    expect(CHART_INTERVAL_LABELS).toEqual({
      '1min': '1-minute',
      '5min': '5-minute',
      '15min': '15-minute',
      '30min': '30-minute',
      '1h': '1-hour',
      '1day': 'daily',
    });
  });
});
