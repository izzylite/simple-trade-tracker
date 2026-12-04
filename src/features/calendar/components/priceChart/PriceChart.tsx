/**
 * PriceChart: a TradingView Lightweight Charts candlestick chart with trade markers and
 * price lines. Shared by the trade detail chart and the day view.
 *
 * The chart is created once per mount and removed on unmount; candles, precision,
 * colours, markers and price lines each update in their own effect.
 *
 * `markers` must sit on existing candle times (lightweight-charts v5 requires it):
 * pass them through `alignMarkersToCandles` first.
 */
import React, { useEffect, useMemo, useRef } from 'react';
import { Box } from '@mui/material';
import { useTheme } from '@mui/material/styles';
import {
  CandlestickSeries,
  createChart,
  createSeriesMarkers,
  type AutoscaleInfoProvider,
  type IChartApi,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type Time,
  type UTCTimestamp,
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
} from './priceChartStyle';
import { chartTimeOptions } from './priceChartTime';

export interface PriceChartProps {
  candles: ChartCandle[];
  markers: TradeMarkerSpec[];
  priceLines: PriceLineSpec[];
  /** Price decimals (see `pricePrecision`). */
  precision: number;
  height: number;
  /** The interval actually served: daily bars get UTC, date-only time labels. */
  interval: ChartInterval;
}

interface ChartHandles {
  chart: IChartApi;
  series: ISeriesApi<'Candlestick'>;
  markers: ISeriesMarkersPluginApi<Time>;
  /** False once the chart is removed: its series and price lines are gone with it. */
  alive: boolean;
}

/** Create the chart once; `handles.current` is null before mount and after unmount. */
function useChart(container: React.RefObject<HTMLDivElement | null>) {
  const handles = useRef<ChartHandles | null>(null);
  useEffect(() => {
    if (!container.current) return;
    const chart = createChart(container.current, BASE_CHART_OPTIONS);
    const series = chart.addSeries(CandlestickSeries);
    const created = { chart, series, markers: createSeriesMarkers(series, []), alive: true };
    handles.current = created;
    return () => {
      created.alive = false;
      handles.current = null;
      chart.remove();
    };
  }, [container]);
  return handles;
}

const PriceChart: React.FC<PriceChartProps> = ({
  candles,
  markers,
  priceLines,
  precision,
  height,
  interval,
}) => {
  const theme = useTheme();
  const container = useRef<HTMLDivElement>(null);
  const handles = useChart(container);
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

  useEffect(() => {
    if (!handles.current) return;
    handles.current.series.setData(
      candles.map((c) => ({ ...c, time: c.time as UTCTimestamp }))
    );
    handles.current.chart.timeScale().fitContent();
  }, [handles, candles]);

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

  return <Box ref={container} sx={{ width: '100%', height, minWidth: 0 }} />;
};

export default PriceChart;
