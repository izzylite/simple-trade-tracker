/**
 * Theme colours, options, markers and price lines for PriceChart, as plain
 * lightweight-charts values. Canvas cannot read CSS variables, so every colour here is
 * a resolved string from the MUI theme.
 *
 * Design rules (DESIGN.md): candles stay neutral because green/red are reserved for
 * win/loss; violet marks the entry; the exit is triple-encoded (colour, arrow, sign).
 */
import type { Theme } from '@mui/material/styles';
import {
  ColorType,
  LineStyle,
  type AutoscaleInfo,
  type CandlestickStyleOptions,
  type ChartOptions,
  type CreatePriceLineOptions,
  type DeepPartial,
  type SeriesMarker,
  type Time,
} from 'lightweight-charts';
import {
  exitMarkerTone,
  type MarkerTone,
  type PriceLineSpec,
  type TradeMarkerSpec,
} from '../../utils/priceChartOverlays';

export interface PriceChartColors {
  entry: string;
  tone: Record<MarkerTone, string>;
  upCandle: string;
  downCandle: string;
  grid: string;
  axis: string;
  text: string;
  fontFamily: string;
}

export function getPriceChartColors(theme: Theme): PriceChartColors {
  const { palette } = theme;
  return {
    entry: palette.primary.main,
    tone: { win: palette.success.main, loss: palette.error.main, flat: palette.text.secondary },
    upCandle: palette.text.secondary,
    downCandle: palette.text.tertiary,
    grid: palette.divider,
    axis: palette.custom.hairline,
    text: palette.text.secondary,
    fontFamily: String(theme.typography.fontFamily),
  };
}

/**
 * Options that never change. Attribution keeps its default (on). Time formatting depends
 * on the served interval: see `chartTimeOptions` (priceChartTime.ts).
 */
export const BASE_CHART_OPTIONS: DeepPartial<ChartOptions> = { autoSize: true };

/** Theme-dependent chart options; re-applied when the theme mode changes. */
export function themedChartOptions(c: PriceChartColors): DeepPartial<ChartOptions> {
  const crosshairLine = { color: c.axis, labelBackgroundColor: c.text };
  return {
    layout: {
      background: { type: ColorType.Solid, color: 'transparent' },
      textColor: c.text,
      fontFamily: c.fontFamily,
      fontSize: 11,
    },
    grid: { vertLines: { color: c.grid }, horzLines: { color: c.grid } },
    rightPriceScale: { borderColor: c.axis },
    timeScale: { borderColor: c.axis },
    crosshair: { vertLine: crosshairLine, horzLine: crosshairLine },
  };
}

/** Neutral candles: up bars hollow with a text.secondary border, down bars filled tertiary. */
export function candleColors(c: PriceChartColors): Partial<CandlestickStyleOptions> {
  return {
    upColor: 'transparent',
    borderUpColor: c.upCandle,
    wickUpColor: c.upCandle,
    downColor: c.downCandle,
    borderDownColor: c.downCandle,
    wickDownColor: c.downCandle,
  };
}

function entryMarker(m: TradeMarkerSpec, c: PriceChartColors, showText: boolean) {
  const base = { time: m.time as Time, color: c.entry, text: showText ? m.text : undefined };
  if (m.direction === 'bullish') {
    return { ...base, shape: 'arrowUp', position: 'belowBar' } as const;
  }
  if (m.direction === 'bearish') {
    return { ...base, shape: 'arrowDown', position: 'aboveBar' } as const;
  }
  return { ...base, shape: 'circle', position: 'belowBar' } as const;
}

/** The exit sits on the side opposite the entry marker; its colour follows its own text. */
function exitMarker(m: TradeMarkerSpec, c: PriceChartColors) {
  return {
    time: m.time as Time,
    color: c.tone[exitMarkerTone(m.text)],
    text: m.text,
    shape: 'circle',
    position: m.direction === 'bearish' ? 'belowBar' : 'aboveBar',
  } as const;
}

/**
 * Lightweight-charts markers. With an entry price line on the chart, the entry marker
 * drops its text so "Entry" is not shown twice.
 */
export function toSeriesMarkers(
  markers: TradeMarkerSpec[],
  priceLines: PriceLineSpec[],
  c: PriceChartColors
): SeriesMarker<Time>[] {
  const showEntryText = !priceLines.some((line) => line.kind === 'entry');
  return markers.map((m) =>
    m.kind === 'entry' ? entryMarker(m, c, showEntryText) : exitMarker(m, c)
  );
}

/** Entry violet, exit neutral, SL red dashed, TP green dashed. */
export function toPriceLineOptions(
  line: PriceLineSpec,
  c: PriceChartColors
): CreatePriceLineOptions {
  const colors: Record<PriceLineSpec['kind'], string> = {
    entry: c.entry,
    exit: c.tone.flat,
    sl: c.tone.loss,
    tp: c.tone.win,
  };
  const dashed = line.kind === 'sl' || line.kind === 'tp';
  return {
    price: line.price,
    title: line.title,
    color: colors[line.kind],
    lineWidth: 1,
    lineStyle: dashed ? LineStyle.Dashed : LineStyle.Solid,
    axisLabelVisible: true,
  };
}

/**
 * Autoscale result widened to include `prices` (the price lines): lightweight-charts
 * autoscales to the visible candles only, so an SL or TP beyond them would sit off-screen.
 * `null` (no visible data) and a null price range pass through unchanged.
 */
export function includePricesInRange(
  info: AutoscaleInfo | null,
  prices: number[]
): AutoscaleInfo | null {
  const finite = prices.filter(Number.isFinite);
  if (!info?.priceRange || finite.length === 0) return info;
  const { minValue, maxValue } = info.priceRange;
  return {
    ...info,
    priceRange: {
      minValue: Math.min(minValue, ...finite),
      maxValue: Math.max(maxValue, ...finite),
    },
  };
}
