/**
 * CandleChartBody: what a price-chart section shows once a candle request is made. The
 * trade detail chart and the day chart share it, so they cannot drift apart: a shimmer
 * while loading, the error, a market-closed note, or the chart with its source caption.
 *
 * The caller owns the `useCandles` call and the section around this (header, chips).
 */
import React from 'react';
import { Typography } from '@mui/material';
import InfoStrip from 'components/common/InfoStrip';
import Shimmer from 'components/Shimmer';
import { useIsMobile } from 'hooks/useResponsive';
import type { CandleResponse } from '../../services/candleService';
import type { UseCandlesResult } from '../../hooks/useCandles';
import { pricePrecision } from '../../utils/priceChartSymbols';
import { CHART_INTERVAL_LABELS, type ChartInterval } from '../../utils/priceChartWindow';
import type { TradeOverlays } from '../../utils/priceChartOverlays';
import PriceChart from './PriceChart';

const MARKET_CLOSED = 'No price data for this period: market closed';
const BROKER_CAVEAT = "Prices may differ slightly from your broker's feed";
const SOURCE_LABELS: Record<string, string> = { twelvedata: 'Twelve Data', yahoo: 'Yahoo Finance' };

const MOBILE_HEIGHT = 260;
const DESKTOP_HEIGHT = 320;

export interface CandleChartBodyProps {
  symbol: string;
  /** The interval that was asked for; the response's may differ (fallback to 1h). */
  requestedInterval: ChartInterval;
  result: UseCandlesResult;
  /** Overlays built from `result.data`; null until there is data. */
  overlays: TradeOverlays | null;
  /** Rendered under the caption when the chart is drawn. */
  footer?: React.ReactNode;
}

function captionText(data: CandleResponse, requestedInterval: ChartInterval): string {
  const source = `Source: ${SOURCE_LABELS[data.source] ?? data.source}`;
  const fallback =
    data.interval !== requestedInterval &&
    `Showing ${CHART_INTERVAL_LABELS[data.interval]} candles`;
  return [fallback, source, BROKER_CAVEAT].filter(Boolean).join(' · ');
}

const CandleChartBody: React.FC<CandleChartBodyProps> = ({
  symbol,
  requestedInterval,
  result,
  overlays,
  footer,
}) => {
  const height = useIsMobile() ? MOBILE_HEIGHT : DESKTOP_HEIGHT;
  const { data, loading, error } = result;

  if (loading) return <Shimmer height={height} />;
  if (error) return <InfoStrip tone="warning">{error}</InfoStrip>;
  if (!data || !overlays) return null;
  if (data.candles.length === 0) return <InfoStrip>{MARKET_CLOSED}</InfoStrip>;

  return (
    <>
      <PriceChart
        candles={data.candles}
        markers={overlays.markers}
        priceLines={overlays.priceLines}
        precision={pricePrecision(symbol)}
        height={height}
        interval={data.interval}
      />
      <Typography variant="caption" sx={{ display: 'block', mt: 0.75, color: 'text.tertiary' }}>
        {captionText(data, requestedInterval)}
      </Typography>
      {footer}
    </>
  );
};

export default CandleChartBody;
