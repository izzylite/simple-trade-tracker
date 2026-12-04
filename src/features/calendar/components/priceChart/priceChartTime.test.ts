import type { TickMarkFormatter, Time, TimeFormatterFn } from 'lightweight-charts';
import { chartTimeOptions } from './priceChartTime';

// The real package ships ESM that Jest does not transform; only the enum is needed here.
jest.mock('lightweight-charts', () => ({
  TickMarkType: { Year: 0, Month: 1, DayOfMonth: 2, Time: 3, TimeWithSeconds: 4 },
}));

const TICK = { DayOfMonth: 2, Time: 3 } as const;

// The 1day bar for 3 Dec is stamped at 00:00 UTC, which is 2 Dec 19:00 in New York.
const DEC3_UTC = (Date.UTC(2026, 11, 3) / 1000) as Time;
const WEST = 'America/New_York';

type Options = ReturnType<typeof chartTimeOptions>;
const crosshair = (o: Options, t: Time) => (o.localization!.timeFormatter as TimeFormatterFn)(t);
const tick = (o: Options, t: Time, type: number) =>
  (o.timeScale!.tickMarkFormatter as TickMarkFormatter)(t, type, 'en-US');

describe('chartTimeOptions', () => {
  it('daily: dates in UTC, no time of day, even for a user west of UTC', () => {
    const o = chartTimeOptions('1day', WEST);
    expect(o.timeScale?.timeVisible).toBe(false);
    const label = crosshair(o, DEC3_UTC);
    expect(label).toBe(
      new Intl.DateTimeFormat(undefined, {
        weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC',
      }).format(new Date(Date.UTC(2026, 11, 3)))
    );
    expect(label).toMatch(/\b3\b/);
    expect(label).not.toMatch(/\d:\d\d/);
    expect(tick(o, DEC3_UTC, TICK.DayOfMonth)).toMatch(/\b3\b/);
    // Even a Time-type tick on a daily chart shows the date, never "19:00".
    expect(tick(o, DEC3_UTC, TICK.Time)).not.toMatch(/:/);
  });

  it('intraday: local time with hours and minutes', () => {
    const o = chartTimeOptions('1h', WEST);
    expect(o.timeScale?.timeVisible).toBe(true);
    const label = crosshair(o, DEC3_UTC);
    expect(label).toMatch(/19:00/);
    expect(label).toMatch(/\b2\b/);
    expect(tick(o, DEC3_UTC, TICK.Time)).toBe('19:00');
  });

  it('defaults to the browser zone when no zone is given', () => {
    const o = chartTimeOptions('5min');
    const local = new Intl.DateTimeFormat(undefined, {
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).format(new Date(Date.UTC(2026, 11, 3)));
    expect(tick(o, DEC3_UTC, TICK.Time)).toBe(local);
  });
});
