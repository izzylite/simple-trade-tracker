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
import type { UseCandlesResult } from '../../hooks/useCandles';
import { pricePrecision } from '../../utils/priceChartSymbols';
import type { ChartInterval } from '../../utils/priceChartWindow';
import type { TradeOverlays } from '../../utils/priceChartOverlays';
import PriceChart from './PriceChart';
import { MARKET_CLOSED, chartCaption } from './chartCaptions';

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
        {chartCaption(data.source, data.interval, requestedInterval)}
      </Typography>
      {footer}
    </>
  );
};

export default CandleChartBody;
