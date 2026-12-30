/**
 * The trades on a chart as Vela drawing specs: what `chart.drawings.add(type, init)` takes.
 * Pure (Vela types only), so it is tested without the chart bundle.
 *
 * Per trade: an entry marker at (entry_time, entry_price); with an exit time and price, a
 * dashed line from the entry to the exit and an exit marker labelled with the overlay text
 * (`↑ +$X` / `↓ −$X` / `$0`), both in the outcome tone. The focused trade (or a lone one)
 * also shows its levels: one Long/Short `position` when entry, SL, TP and entry time agree
 * with the trade's direction, otherwise a horizontal ray per SL / TP it has.
 *
 * Every init key below is one Vela reads (`@luxalgo/vela@0.11.1`): `anchors`/`style`/`text`/
 * `props` from `AddInit`; `props` per tool from its `readProps` (position: profitColor,
 * lossColor, showLossSize, showProgress; iconstamp: glyph, size).
 */
import type { DrawingPoint, DrawingStyle, DrawingText } from '@luxalgo/vela';
import type { Trade } from 'features/calendar/types/dualWrite';
import {
  buildTradeOverlays,
  exitMarkerTone,
  type PriceLineSpec,
} from '../../../utils/priceChartOverlays';
import { INTERVAL_SECONDS, type ChartInterval } from '../../../utils/priceChartWindow';

/** One drawing to place: `chart.drawings.add(type, init)`. */
export interface DrawingSpec {
  type: string;
  init: Record<string, unknown>;
  /** The trade it marks (not passed to Vela): keys the drawing with its content. */
  tradeId?: string;
}

/** At most this many trades are drawn at once (about three drawings each). */
export const MAX_DRAWN_TRADES = 150;

/**
 * Resolved colours (canvas cannot read CSS variables). `win`/`loss`/`flat` are the outcome
 * tones; `neutral` marks the entry (marker and the position's entry line).
 */
export interface TradeDrawingColors {
  win: string;
  loss: string;
  flat: string;
  neutral: string;
}

interface Context {
  colors: TradeDrawingColors;
  formatAmount: (n: number) => string;
  barMs: number;
}

type Prices = Partial<Record<PriceLineSpec['kind'], number>>;

/** How far an open position's box runs past its entry. */
const OPEN_POSITION_BARS = 20;
const ENTRY_TEXT = 'Entry';
/** A plain dot for an entry of unknown direction (one of Vela's stamp glyphs). */
const DOT_STAMP = { glyph: '●', size: 'small' };

function toMs(date: Date | null | undefined): number | null {
  if (!(date instanceof Date)) return null;
  const ms = date.getTime();
  return Number.isFinite(ms) ? ms : null;
}

function point(time: number | null, price: number | undefined): DrawingPoint | null {
  return time !== null && price !== undefined ? { time, price } : null;
}

function lineStyle(color: string, dashed = false): DrawingStyle {
  return { lineColor: color, lineWidth: 1, lineStyle: dashed ? 'dashed' : 'solid' };
}

function label(value: string, color: string): DrawingText {
  return { value, color, size: 'small', hAlign: 'left', vAlign: 'top' };
}

function spec(
  type: string,
  anchors: DrawingPoint[],
  style: DrawingStyle,
  extra: { text?: DrawingText; props?: Record<string, unknown> } = {}
): DrawingSpec {
  const { text, props } = extra;
  return { type, init: { anchors, style, ...(text && { text }), ...(props && { props }) } };
}

/** The prices the overlays kept: set ones only (0 means unset, see `buildTradeOverlays`). */
function pricesOf(lines: PriceLineSpec[]): Prices {
  return Object.fromEntries(lines.map((l) => [l.kind, l.price]));
}

function entryMarker(trade: Trade, at: DrawingPoint, ctx: Context, showText: boolean) {
  const style = lineStyle(ctx.colors.neutral);
  const text = showText ? label(ENTRY_TEXT, ctx.colors.neutral) : undefined;
  if (trade.direction === 'bullish') return spec('arrowmarkup', [at], style, { text });
  if (trade.direction === 'bearish') return spec('arrowmarkdown', [at], style, { text });
  return spec('iconstamp', [at], style, { props: DOT_STAMP });
}

/** The exit sits opposite a long's entry arrow (above), and below a short's. */
function exitDrawings(
  trade: Trade,
  entry: DrawingPoint | null,
  exit: DrawingPoint,
  text: string,
  ctx: Context
): DrawingSpec[] {
  const color = ctx.colors[exitMarkerTone(text)];
  const type = trade.direction === 'bearish' ? 'arrowmarkup' : 'arrowmarkdown';
  const marker = spec(type, [exit], lineStyle(color), { text: label(text, color) });
  if (!entry) return [marker];
  return [spec('trendline', [entry, exit], lineStyle(color, true)), marker];
}

/**
 * Vela reads long/short from the geometry (target above entry ⇒ long), so a position is
 * drawn only when SL and TP sit on the sides the direction (or, without one, the TP) implies.
 */
function isConsistentPosition(trade: Trade, entry: number, stop: number, target: number) {
  const long = stop < entry && target > entry;
  const short = stop > entry && target < entry;
  if (trade.direction === 'bullish') return long;
  if (trade.direction === 'bearish') return short;
  return long || short;
}

function positionEnd(entryMs: number, exitMs: number | null, barMs: number): number {
  return exitMs !== null && exitMs > entryMs ? exitMs : entryMs + OPEN_POSITION_BARS * barMs;
}

function levelRays(entryMs: number, prices: Prices, ctx: Context): DrawingSpec[] {
  const rays: Array<[number | undefined, string, string]> = [
    [prices.sl, 'SL', ctx.colors.loss],
    [prices.tp, 'TP', ctx.colors.win],
  ];
  return rays.flatMap(([price, title, color]) =>
    price === undefined
      ? []
      : [spec('hray', [{ time: entryMs, price }], lineStyle(color, true), {
          text: label(title, color),
        })]
  );
}

/** The focused trade's SL/TP: one position when it can, rays otherwise; none without a time. */
function levelDrawings(trade: Trade, prices: Prices, ctx: Context): DrawingSpec[] {
  const entryMs = toMs(trade.entry_time);
  if (entryMs === null) return [];
  const { entry, sl, tp } = prices;
  if (entry === undefined || sl === undefined || tp === undefined) {
    return levelRays(entryMs, prices, ctx);
  }
  if (!isConsistentPosition(trade, entry, sl, tp)) return levelRays(entryMs, prices, ctx);
  const end = positionEnd(entryMs, toMs(trade.exit_time), ctx.barMs);
  const anchors = [
    { time: entryMs, price: entry },
    { time: end, price: sl },
    { time: end, price: tp },
  ];
  const props = {
    profitColor: ctx.colors.win,
    lossColor: ctx.colors.loss,
    // Vela's loss/size line assumes a 10k account at 1% risk: not this trade's numbers.
    showLossSize: false,
    // Vela's replay against the bars could contradict the journaled exit.
    showProgress: false,
  };
  return [spec('position', anchors, lineStyle(ctx.colors.neutral), { props })];
}

/** When a trade happened: its entry, else its exit, else its trade date (epoch ms). */
function tradeTimeMs(trade: Trade): number {
  return toMs(trade.entry_time) ?? toMs(trade.exit_time) ?? toMs(trade.trade_date) ?? 0;
}

/**
 * The `limit` trades closest in time to `centerMs`, in their given order. The focused trade
 * is always kept (in place of the farthest one), so a busy symbol never loses its levels.
 */
export function nearestTrades(
  trades: Trade[],
  centerMs: number,
  focusedTradeId: string | null,
  limit = MAX_DRAWN_TRADES
): Trade[] {
  if (trades.length <= limit) return trades;
  const byDistance = trades
    .map((trade) => ({ trade, gap: Math.abs(tradeTimeMs(trade) - centerMs) }))
    .sort((a, b) => a.gap - b.gap)
    .map(({ trade }) => trade);
  const kept = new Set(byDistance.slice(0, limit));
  const focused = trades.find((t) => t.id === focusedTradeId);
  if (focused && !kept.has(focused)) {
    kept.delete(byDistance[limit - 1]);
    kept.add(focused);
  }
  return trades.filter((t) => kept.has(t));
}

function tradeDrawings(trade: Trade, withLevels: boolean, ctx: Context): DrawingSpec[] {
  const overlays = buildTradeOverlays(trade, ctx.formatAmount);
  const prices = pricesOf(overlays.priceLines);
  const entry = point(toMs(trade.entry_time), prices.entry);
  const exit = point(toMs(trade.exit_time), prices.exit);
  const exitText = overlays.markers.find((m) => m.kind === 'exit')?.text;

  const drawings = withLevels ? levelDrawings(trade, prices, ctx) : [];
  const hasPosition = drawings.some((d) => d.type === 'position');
  if (entry) drawings.push(entryMarker(trade, entry, ctx, !hasPosition));
  if (exit && exitText) drawings.push(...exitDrawings(trade, entry, exit, exitText, ctx));
  return drawings.map((d) => ({ ...d, tradeId: trade.id }));
}

/**
 * Drawing specs for the trades on one chart. Levels (position or SL/TP rays) belong to the
 * focused trade, or to the only trade; with several unfocused trades they would clutter.
 * `interval` sizes an open position (20 bars past its entry). Never throws on a trade
 * without times or prices: it just draws less.
 */
export function buildTradeDrawings(
  trades: Trade[],
  focusedTradeId: string | null,
  colors: TradeDrawingColors,
  formatAmount: (n: number) => string,
  interval: ChartInterval
): DrawingSpec[] {
  const ctx: Context = { colors, formatAmount, barMs: INTERVAL_SECONDS[interval] * 1000 };
  const focused = trades.find((t) => t.id === focusedTradeId);
  const levelTrade = focused ?? (trades.length === 1 ? trades[0] : undefined);
  return trades.flatMap((trade) => tradeDrawings(trade, trade === levelTrade, ctx));
}
