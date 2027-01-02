/**
 * Pure adapters between the app's candle model and what Vela expects. No Vela runtime is
 * imported here (types only), so this module and its tests stay free of the chart bundle.
 */
import type { OHLCV } from '@luxalgo/vela';
import type { ChartCandle } from '../../../services/candleService';
import { INTERVAL_SECONDS, type ChartInterval } from '../../../utils/priceChartWindow';
import { AGGREGATES, type Aggregate } from './barAggregation';

/** Vela's price bar: `time` is the bar open in epoch milliseconds. */
export type VelaBar = OHLCV;

/**
 * Vela timeframes: bare minutes, or Vela's canonical 'D' for a day (it also reads '1D'; never
 * lowercase: '1m' is one minute).
 */
const TIMEFRAME_BY_INTERVAL: Record<ChartInterval, string> = {
  '1min': '1',
  '5min': '5',
  '15min': '15',
  '30min': '30',
  '1h': '60',
  '1day': 'D',
};

/** Unix-second candles to Vela bars (epoch ms). Keeps order and drops everything but OHLC. */
export function toVelaBars(candles: ChartCandle[]): VelaBar[] {
  return candles.map(({ time, open, high, low, close }) => ({
    time: time * 1000,
    open,
    high,
    low,
    close,
  }));
}

/**
 * The timeframes the chart offers, finest first, in Vela's notation: what the
 * market-candles server serves, plus 4h merged from its 1h candles and 1W, 1M and 12M merged
 * from its daily ones (Pine scripts ask for these too, e.g. `request.security(…, "12M", …)`).
 */
export const VELA_TIMEFRAMES: readonly string[] = [
  '1', '5', '15', '30', '60', '240', 'D', 'W', 'M', '12M',
];

export function toVelaTimeframe(interval: ChartInterval): string {
  return TIMEFRAME_BY_INTERVAL[interval];
}

/** Pine's spellings of Vela's day, week and month ('1D', '1W', '1M'); Pine passes them as is. */
const SPELLINGS: Readonly<Record<string, string>> = { '1D': 'D', '1W': 'W', '1M': 'M' };
const canonical = (timeframe: string) => SPELLINGS[timeframe] ?? timeframe;

/** How a merged timeframe ('240', 'W', 'M', '12M') is built; undefined for a served one. */
export function aggregateOf(timeframe: string): Aggregate | undefined {
  const tf = canonical(timeframe);
  return Object.prototype.hasOwnProperty.call(AGGREGATES, tf) ? AGGREGATES[tf] : undefined;
}

/**
 * A timeframe's bar length in seconds (a merged one's longest: 4h, 7 days, 31 days, 372 days);
 * null when not offered.
 */
export function timeframeSeconds(timeframe: string): number | null {
  const merged = aggregateOf(timeframe);
  if (merged) return INTERVAL_SECONDS[merged.base] * merged.factor;
  const interval = fromVelaTimeframe(timeframe);
  return interval ? INTERVAL_SECONDS[interval] : null;
}

/**
 * Inverse of toVelaTimeframe (also reads Pine's '1D', '1W' and '1M'). A merged timeframe maps
 * onto the interval it is built from ('240' → '1h', 'W'/'M'/'12M' → '1day'); null when not offered.
 */
export function fromVelaTimeframe(timeframe: string): ChartInterval | null {
  const merged = aggregateOf(timeframe);
  if (merged) return merged.base;
  const tf = canonical(timeframe);
  const entry = Object.entries(TIMEFRAME_BY_INTERVAL).find(([, served]) => served === tf);
  return entry ? (entry[0] as ChartInterval) : null;
}
