/**
 * PriceChart: a TradingView Lightweight Charts candlestick chart with trade markers and
 * price lines. The chart dialog's body (ChartDialogBody) is its one consumer.
 *
 * The chart is created once per mount and removed on unmount; candles, precision,
 * colours, markers and price lines each update in their own effect.
 *
 * `markers` must sit on existing candle times (lightweight-charts v5 requires it):
 * pass them through `alignMarkersToCandles` first.
 *
 * Paging support (all optional; without them every candle change refits the view):
 * `fitKey` refits only when it changes and keeps the view still when older candles are
 * prepended; `onNearStart` signals the user nearing the oldest bar; `onChartReady` hands
 * the chart and series over (null on unmount) so callers can attach primitives.
 */
import React, { useEffect, useMemo, useRef } from 'react';
import { Box } from '@mui/material';
import { useTheme } from '@mui/material/styles';
import {
  CandlestickSeries,
  createChart,
  createSeriesMarkers,
  type AutoscaleInfoProvider,
} from 'lightweight-charts';
import type { ChartCandle } from '../../services/candleService';
import type { PriceLineSpec, TradeMarkerSpec } from '../../utils/priceChartOverlays';
import type { ChartInterval } from '../../utils/priceChartWindow';
import {
  BASE_CHART_OPTIONS,
  candleColors,
  getPriceChartColors,
  includePricesInRange,
  themedChartOptions,
  toPriceLineOptions,
  toSeriesMarkers,
  type PriceChartColors,
} from './priceChartStyle';
import { chartTimeOptions } from './priceChartTime';
import {
  useCandleData,
  useNearStart,
  useStableCallback,
  watchRangeStart,
  type ChartApiHandles,
  type ChartHandles,
  type NearStart,
} from './usePriceChartRange';

export type { ChartApiHandles };

export interface PriceChartProps {
  candles: ChartCandle[];
  markers: TradeMarkerSpec[];
  priceLines: PriceLineSpec[];
  /** Price decimals (see `pricePrecision`). */
  precision: number;
  /** Pixels, or any CSS height such as `'100%'` to fill the parent. */
  height: number | string;
  /** The interval actually served: daily bars get UTC, date-only time labels. */
  interval: ChartInterval;
  /**
   * Refit the view only when this changes (and on the first candles). Candles prepended
   * under the same key keep the view where it was. Absent: refit on every candle change.
   * Change `fitKey` and `candles` together (same render) when a new initial window loads.
   */
  fitKey?: string;
  /** Fired once per approach when the view is within 20 bars of the oldest candle. */
  onNearStart?: () => void;
  /** Called with the chart and series once created, and with null when removed. */
  onChartReady?: (api: ChartApiHandles | null) => void;
}

/**
 * Create the chart once; `handles.current` is null before mount and after unmount.
 * Teardown runs in reverse: stop watching the range, tell the caller, remove the chart.
 */
function useChart(
  container: React.RefObject<HTMLDivElement | null>,
  nearStart: NearStart,
  notifyReady: NonNullable<PriceChartProps['onChartReady']>
) {
  const handles = useRef<ChartHandles | null>(null);
  useEffect(() => {
    if (!container.current) return;
    const chart = createChart(container.current, BASE_CHART_OPTIONS);
    const series = chart.addSeries(CandlestickSeries);
    const created = { chart, series, markers: createSeriesMarkers(series, []), alive: true };
    handles.current = created;
    const stopWatching = watchRangeStart(chart, nearStart);
    notifyReady({ chart, series });
    return () => {
      created.alive = false;
      handles.current = null;
      stopWatching();
      notifyReady(null);
      chart.remove();
    };
  }, [container, nearStart, notifyReady]);
  return handles;
}

/** Trade markers, SL/TP/entry lines, and an autoscale that keeps those lines on screen. */
function useChartOverlays(
  handles: React.RefObject<ChartHandles | null>,
  markers: TradeMarkerSpec[],
  priceLines: PriceLineSpec[],
  colors: PriceChartColors
) {
  useEffect(() => {
    handles.current?.markers.setMarkers(toSeriesMarkers(markers, priceLines, colors));
  }, [handles, markers, priceLines, colors]);

  useEffect(() => {
    const h = handles.current;
    if (!h) return;
    const lines = priceLines.map((line) =>
      h.series.createPriceLine(toPriceLineOptions(line, colors))
    );
    return () => {
      if (h.alive) lines.forEach((line) => h.series.removePriceLine(line));
    };
  }, [handles, priceLines, colors]);

  // Autoscale only sees candles: widen it so an SL/TP beyond them stays on screen.
  useEffect(() => {
    const prices = priceLines.map((line) => line.price);
    const autoscaleInfoProvider: AutoscaleInfoProvider = (original) =>
      includePricesInRange(original(), prices);
    handles.current?.series.applyOptions({ autoscaleInfoProvider });
  }, [handles, priceLines]);
}

const PriceChart: React.FC<PriceChartProps> = ({
  candles,
  markers,
  priceLines,
  precision,
  height,
  interval,
  fitKey,
  onNearStart,
  onChartReady,
}) => {
  const theme = useTheme();
  const container = useRef<HTMLDivElement>(null);
  const nearStart = useNearStart(onNearStart);
  const notifyReady = useStableCallback(onChartReady);
  const handles = useChart(container, nearStart, notifyReady);
  const colors = useMemo(() => getPriceChartColors(theme), [theme]);

  useEffect(() => {
    handles.current?.chart.applyOptions(chartTimeOptions(interval));
  }, [handles, interval]);

  useEffect(() => {
    handles.current?.chart.applyOptions(themedChartOptions(colors));
    handles.current?.series.applyOptions(candleColors(colors));
  }, [handles, colors]);

  useEffect(() => {
    const priceFormat = { type: 'price', precision, minMove: 10 ** -precision } as const;
    handles.current?.series.applyOptions({ priceFormat });
  }, [handles, precision]);

  useCandleData(handles, candles, fitKey, nearStart);
  useChartOverlays(handles, markers, priceLines, colors);

  return <Box ref={container} sx={{ width: '100%', height, minWidth: 0 }} />;
};

export default PriceChart;
