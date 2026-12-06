/**
 * Pure adapters between the app's candle model and what Vela expects. No Vela runtime is
 * imported here (types only), so this module and its tests stay free of the chart bundle.
 */
import type { OHLCV } from '@luxalgo/vela';
import type { ChartCandle } from '../../../services/candleService';
import type { ChartInterval } from '../../../utils/priceChartWindow';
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
 * market-candles server serves, plus 4h and 1W merged from its 1h and daily candles.
 */
export const VELA_TIMEFRAMES: readonly string[] = ['1', '5', '15', '30', '60', '240', 'D', 'W'];

export function toVelaTimeframe(interval: ChartInterval): string {
  return TIMEFRAME_BY_INTERVAL[interval];
}

/** How a merged timeframe ('240', 'W') is built; undefined for a served one. */
export function aggregateOf(timeframe: string): Aggregate | undefined {
  return Object.prototype.hasOwnProperty.call(AGGREGATES, timeframe)
    ? AGGREGATES[timeframe]
    : undefined;
}

/**
 * Inverse of toVelaTimeframe (also reads the '1D' spelling of a day). A merged timeframe maps
 * onto the interval it is built from ('240' → '1h', 'W' → '1day'); null when not offered.
 */
export function fromVelaTimeframe(timeframe: string): ChartInterval | null {
  const merged = aggregateOf(timeframe);
  if (merged) return merged.base;
  const canonical = timeframe === '1D' ? 'D' : timeframe;
  const entry = Object.entries(TIMEFRAME_BY_INTERVAL).find(([, tf]) => tf === canonical);
  return entry ? (entry[0] as ChartInterval) : null;
}
