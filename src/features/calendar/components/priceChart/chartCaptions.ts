/**
 * The words the chart surfaces show (the chart dialog, and the hint where a trade has no
 * chartable symbol), kept in one place so they cannot drift apart.
 */
import { CHART_INTERVAL_LABELS, type ChartInterval } from '../../utils/priceChartWindow';

export const MARKET_CLOSED = 'No price data for this period: market closed';
export const NO_SYMBOL_HINT = 'Add an Asset tag (e.g. EURUSD) to see this trade on the chart';

export const BROKER_CAVEAT = "Prices may differ slightly from your broker's feed";
const SOURCE_LABELS: Record<string, string> = { twelvedata: 'Twelve Data', yahoo: 'Yahoo Finance' };

/**
 * "Showing 1-hour candles · Source: Twelve Data · Prices may differ…". The first part only
 * appears when the server served another interval than the one requested (fallback to 1h).
 */
export function chartCaption(
  source: string,
  served: ChartInterval,
  requested: ChartInterval
): string {
  const label = `Source: ${SOURCE_LABELS[source] ?? source}`;
  const fallback = served !== requested && `Showing ${CHART_INTERVAL_LABELS[served]} candles`;
  return [fallback, label, BROKER_CAVEAT].filter(Boolean).join(' · ');
}
