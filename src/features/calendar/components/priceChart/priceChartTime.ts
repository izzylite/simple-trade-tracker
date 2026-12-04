/**
 * Time-axis and crosshair formatting for PriceChart. Timestamps are never pre-shifted:
 * candles carry UTC unix seconds and Intl.DateTimeFormat renders them.
 *
 *  - Intraday intervals: the browser's local time zone, with hours and minutes.
 *  - 1day: each bar is stamped at UTC midnight and stands for a UTC calendar day, so it is
 *    labelled in UTC, date only. In local time a UTC-5 user would see the 3 Dec bar as
 *    "2 Dec 19:00".
 */
import { TickMarkType, type ChartOptions, type DeepPartial, type Time } from 'lightweight-charts';
import type { ChartInterval } from '../../utils/priceChartWindow';

const HH_MM: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };
const DAY_MONTH: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short' };
const WEEKDAY_DATE: Intl.DateTimeFormatOptions = { weekday: 'short', ...DAY_MONTH };

/** Our candles always carry unix seconds; the other `Time` shapes are handled for safety. */
function timeToDate(time: Time): Date {
  if (typeof time === 'number') return new Date(time * 1000);
  if (typeof time === 'string') return new Date(time);
  return new Date(Date.UTC(time.year, time.month - 1, time.day));
}

interface Formatters {
  ticks: Record<TickMarkType, Intl.DateTimeFormat>;
  crosshair: Intl.DateTimeFormat;
}

/** `timeZone` undefined = the browser's zone. Without `withTime`, time ticks show the date. */
function buildFormatters(timeZone: string | undefined, withTime: boolean): Formatters {
  const format = (options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat(undefined, { ...options, timeZone });
  const dayOfMonth = format(DAY_MONTH);
  return {
    ticks: {
      [TickMarkType.Year]: format({ year: 'numeric' }),
      [TickMarkType.Month]: format({ month: 'short' }),
      [TickMarkType.DayOfMonth]: dayOfMonth,
      [TickMarkType.Time]: withTime ? format(HH_MM) : dayOfMonth,
      [TickMarkType.TimeWithSeconds]: withTime
        ? format({ ...HH_MM, second: '2-digit' })
        : dayOfMonth,
    },
    crosshair: format(
      withTime ? { ...WEEKDAY_DATE, ...HH_MM } : { ...WEEKDAY_DATE, year: 'numeric' }
    ),
  };
}

/**
 * Chart options for the interval actually served. `localTimeZone` exists for tests;
 * leave it undefined to use the browser's zone.
 */
export function chartTimeOptions(
  interval: ChartInterval,
  localTimeZone?: string
): DeepPartial<ChartOptions> {
  const daily = interval === '1day';
  const { ticks, crosshair } = buildFormatters(daily ? 'UTC' : localTimeZone, !daily);
  return {
    localization: { timeFormatter: (time: Time) => crosshair.format(timeToDate(time)) },
    timeScale: {
      timeVisible: !daily,
      secondsVisible: false,
      tickMarkFormatter: (time: Time, type: TickMarkType) => ticks[type].format(timeToDate(time)),
    },
  };
}
