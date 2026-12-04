/**
 * Markers and price lines drawn over a trade's chart, as plain specs the chart
 * component turns into lightweight-charts primitives.
 */
import type { Trade, TradeDirection } from 'features/calendar/types/dualWrite';
import { INTERVAL_SECONDS, type ChartInterval } from './priceChartWindow';

export interface PriceLineSpec {
  price: number;
  kind: 'entry' | 'exit' | 'sl' | 'tp';
  title: string;
}

export interface TradeMarkerSpec {
  /**
   * Unix seconds. From `buildTradeOverlays` this is the raw trade time;
   * `alignMarkersToCandles` moves it onto the candle that contains it.
   */
  time: number;
  kind: 'entry' | 'exit';
  direction: TradeDirection | null;
  outcome: Trade['trade_type'];
  text: string;
}

export interface TradeOverlays {
  markers: TradeMarkerSpec[];
  priceLines: PriceLineSpec[];
}

export type MarkerTone = 'win' | 'loss' | 'flat';

const MINUS = '−';
const UP = '↑';
const DOWN = '↓';
const BREAKEVEN_TEXT = '$0';

const PRICE_LINES = [
  { kind: 'entry', field: 'entry_price', title: 'Entry' },
  { kind: 'exit', field: 'exit_price', title: 'Exit' },
  { kind: 'sl', field: 'stop_loss', title: 'SL' },
  { kind: 'tp', field: 'take_profit', title: 'TP' },
] as const;

/** The app treats a price of 0 as "not set" (see the trade form), so it draws no line. */
const hasPrice = (price: number | undefined): price is number =>
  typeof price === 'number' && Number.isFinite(price) && price > 0;

function buildPriceLines(trade: Trade): PriceLineSpec[] {
  return PRICE_LINES.flatMap(({ kind, field, title }) => {
    const price = trade[field];
    return hasPrice(price) ? [{ price, kind, title }] : [];
  });
}

/** +1 win, -1 loss, 0 flat. The amount's sign decides; trade_type only breaks a 0 tie. */
function exitSign(trade: Trade): -1 | 0 | 1 {
  if (trade.amount > 0) return 1;
  if (trade.amount < 0) return -1;
  if (trade.trade_type === 'win') return 1;
  return trade.trade_type === 'loss' ? -1 : 0;
}

function exitText(trade: Trade, formatAmount: (n: number) => string): string {
  const sign = exitSign(trade);
  if (sign === 0) return BREAKEVEN_TEXT;
  // Strip any sign the formatter adds, like PnlValue: the arrow and sign are ours.
  const magnitude = formatAmount(Math.abs(trade.amount || 0)).replace(/^[+\-−]/, '');
  return sign > 0 ? `${UP} +${magnitude}` : `${DOWN} ${MINUS}${magnitude}`;
}

const toUnixSeconds = (date: Date) => Math.floor(date.getTime() / 1000);

function buildMarkers(trade: Trade, formatAmount: (n: number) => string): TradeMarkerSpec[] {
  const common = { direction: trade.direction ?? null, outcome: trade.trade_type };
  const markers: TradeMarkerSpec[] = [];
  if (trade.entry_time) {
    const time = toUnixSeconds(trade.entry_time);
    markers.push({ ...common, kind: 'entry', time, text: 'Entry' });
  }
  if (trade.exit_time) {
    const time = toUnixSeconds(trade.exit_time);
    markers.push({ ...common, kind: 'exit', time, text: exitText(trade, formatAmount) });
  }
  return markers;
}

/**
 * Markers exist only for times the trade has; lines only for prices it has. The exit
 * marker reads `↑ +$X` for a win, `↓ −$X` for a loss, `$0` for breakeven, where X is
 * `formatAmount(Math.abs(amount))`. `formatAmount` returns the whole money string,
 * currency symbol included (e.g. `formatCurrency` from utils/formatters).
 *
 * Marker times are the raw trade times, not snapped to any interval grid: bars are not
 * always on that grid (index 1h bars start at :30), so only `alignMarkersToCandles`,
 * which sees the real candles, positions them.
 */
export function buildTradeOverlays(
  trade: Trade,
  formatAmount: (n: number) => string
): TradeOverlays {
  return {
    markers: buildMarkers(trade, formatAmount),
    priceLines: buildPriceLines(trade),
  };
}

/**
 * The exit marker's tone, read from its own text, so the colour can never disagree with
 * the arrow and sign the marker shows.
 */
export function exitMarkerTone(text: string): MarkerTone {
  if (text.startsWith(UP)) return 'win';
  return text.startsWith(DOWN) ? 'loss' : 'flat';
}

/** Time of the last candle at or before `time`; candles are sorted ascending. */
function lastCandleAtOrBefore(candles: ReadonlyArray<{ time: number }>, time: number): number {
  let lo = 0;
  let hi = candles.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (candles[mid].time <= time) lo = mid;
    else hi = mid - 1;
  }
  return candles[lo].time;
}

/**
 * Put each marker on an existing candle, as lightweight-charts requires: the last candle
 * at or before the marker's time (index 1h bars can be stamped at :30, not :00). Markers
 * before the first candle, or at or past the last candle plus one interval, are dropped.
 * The result is sorted by time. `candles` must be sorted ascending.
 */
export function alignMarkersToCandles(
  markers: TradeMarkerSpec[],
  candles: ReadonlyArray<{ time: number }>,
  interval: ChartInterval
): TradeMarkerSpec[] {
  if (candles.length === 0) return [];
  const first = candles[0].time;
  const end = candles[candles.length - 1].time + INTERVAL_SECONDS[interval];
  return markers
    .filter((m) => m.time >= first && m.time < end)
    .map((m) => ({ ...m, time: lastCandleAtOrBefore(candles, m.time) }))
    .sort((a, b) => a.time - b.time);
}

/**
 * The overlays for the trades drawn on one chart: every trade's markers, each on its candle
 * and sorted by time. Price lines come only from a lone trade, because several trades'
 * entry/SL/TP lines would clutter the chart.
 */
export function buildChartOverlays(
  trades: Trade[],
  candles: ReadonlyArray<{ time: number }>,
  interval: ChartInterval,
  formatAmount: (n: number) => string
): TradeOverlays {
  const built = trades.map((trade) => buildTradeOverlays(trade, formatAmount));
  return {
    markers: alignMarkersToCandles(built.flatMap((o) => o.markers), candles, interval),
    priceLines: built.length === 1 ? built[0].priceLines : [],
  };
}
