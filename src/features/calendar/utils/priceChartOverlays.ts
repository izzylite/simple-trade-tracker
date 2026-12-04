/**
 * Markers and price lines drawn over a trade's chart, as plain specs the chart
 * component turns into lightweight-charts primitives.
 */
import type { Trade, TradeDirection } from 'features/calendar/types/dualWrite';
import { snapToBar, type ChartInterval } from './priceChartWindow';

export interface PriceLineSpec {
  price: number;
  kind: 'entry' | 'exit' | 'sl' | 'tp';
  title: string;
}

export interface TradeMarkerSpec {
  /** Unix seconds of the bar the marker sits on. */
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

const MINUS = '−';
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
  return sign > 0 ? `↑ +${magnitude}` : `↓ ${MINUS}${magnitude}`;
}

function buildMarkers(
  trade: Trade,
  interval: ChartInterval,
  formatAmount: (n: number) => string
): TradeMarkerSpec[] {
  const common = { direction: trade.direction ?? null, outcome: trade.trade_type };
  const markers: TradeMarkerSpec[] = [];
  if (trade.entry_time) {
    const time = snapToBar(trade.entry_time.getTime(), interval);
    markers.push({ ...common, kind: 'entry', time, text: 'Entry' });
  }
  if (trade.exit_time) {
    const time = snapToBar(trade.exit_time.getTime(), interval);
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
 * Pass the interval the candles actually came back at: the server can fall back to 1h.
 */
export function buildTradeOverlays(
  trade: Trade,
  interval: ChartInterval,
  formatAmount: (n: number) => string
): TradeOverlays {
  return {
    markers: buildMarkers(trade, interval, formatAmount),
    priceLines: buildPriceLines(trade),
  };
}
