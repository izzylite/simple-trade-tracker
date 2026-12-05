/**
 * VelaChart: a Vela (LuxAlgo) candlestick chart over offline candles, read-only.
 *
 * The chart is created once per mount and destroyed on unmount. Candles go in through
 * `setMarket({ data, timeframe, visibleRange })`; the theme, candle colours and price
 * precision update in place.
 *
 * View rules (same contract as the old PriceChart):
 * - the first candles, a new `fitKey` (or no key) frame the whole loaded window (Vela's own
 *   framing would keep the previous zoom and anchor the newest bar, so a trade-centred window
 *   could open with the trade off-screen);
 * - more candles under the same key keep the view: the range shown before the reload is
 *   handed to `setMarket`, so a prepend never jumps;
 * - `onNearStart` fires once per approach when the view's left edge is within 20 bars of
 *   the oldest bar, and re-arms when the view moves away. A reload's own viewport moves are
 *   ignored; the settled view is checked once the new bars are painted.
 */
import React, { useEffect, useRef } from 'react';
import { Box } from '@mui/material';
import { useTheme, type Theme } from '@mui/material/styles';
import { Vela, type MarketSwitch, type VelaFormatters, type VisibleRange } from '@luxalgo/vela';
import { logger } from 'utils/logger';
import type { ChartCandle } from '../../../services/candleService';
import type { ChartInterval } from '../../../utils/priceChartWindow';
import { getPriceChartColors } from '../priceChartStyle';
import { useStableCallback } from '../usePriceChartRange';
import { isNearOldest, toVelaBars, toVelaTimeframe, type VelaBar } from './velaAdapter';
import { velaTheme } from './velaTheme';

export interface VelaChartProps {
  /** Ascending, de-duplicated candles (Unix seconds). */
  candles: ChartCandle[];
  /** The interval actually served. */
  interval: ChartInterval;
  /** Price decimals (see `pricePrecision`). */
  precision: number;
  /** New key ⇒ load the new window fresh; same key + more candles ⇒ prepend, keep view. */
  fitKey?: string;
  /** Once per approach to the oldest bar (re-arms when the view moves away). */
  onNearStart?: () => void;
  /** The chart once created, and null when it is destroyed. */
  onChartReady?: (chart: Vela | null) => void;
}

/** What the chart currently shows: lets the next candle change tell a prepend from a reload. */
interface Drawn {
  candles: ChartCandle[];
  interval: ChartInterval;
  fitKey: string | undefined;
  /** False until real candles were shown for this key (emptied candles un-fit). */
  fitted: boolean;
}

interface Session {
  chart: Vela;
  /** False once destroyed: late promise callbacks and events must do nothing. */
  alive: boolean;
  /** `setMarket` calls in flight: their viewport moves are the reload's, not the user's. */
  pending: number;
  /** True when the next approach to the oldest bar should signal. */
  armed: boolean;
  drawn: Drawn;
  theme: Theme;
  precision: number;
}

type CreateInput = Pick<VelaChartProps, 'candles' | 'interval' | 'fitKey' | 'precision'> & {
  theme: Theme;
};

/** Vela has no price precision for offline data: format prices ourselves. */
function priceFormatters(precision: number): Partial<VelaFormatters> {
  return {
    price: (value, ctx) => (ctx.mode === 'price' ? value.toFixed(precision) : ctx.fallback()),
  };
}

function candleColorOptions(theme: Theme) {
  const colors = getPriceChartColors(theme);
  return { upColor: colors.upCandle, downColor: colors.downCandle };
}

/** The whole loaded window, first to last bar (epoch ms); undefined without bars. */
function fullRange(bars: VelaBar[]): VisibleRange | undefined {
  if (bars.length === 0) return undefined;
  return { from: bars[0].time, to: bars[bars.length - 1].time };
}

function createSession(el: HTMLElement, input: CreateInput): Session {
  const { candles, interval, fitKey, precision, theme } = input;
  const data = toVelaBars(candles);
  const visibleRange = fullRange(data);
  const chart = new Vela(el, {
    data,
    timeframe: toVelaTimeframe(interval),
    ...(visibleRange && { visibleRange }),
    theme: velaTheme(theme),
    live: false,
    volume: false,
    currentPriceLine: false,
    drawings: { toolbar: false },
    ...candleColorOptions(theme),
    formatters: priceFormatters(precision),
  });
  const drawn = { candles, interval, fitKey, fitted: candles.length > 0 };
  return { chart, alive: true, pending: 0, armed: true, drawn, theme, precision };
}

/** Feed the view's left edge (epoch ms); signals when this starts a new approach. */
function checkNearStart(s: Session, from: number, notify: () => void) {
  const oldest = s.drawn.candles[0];
  if (!oldest) return;
  if (!isNearOldest(from, oldest.time * 1000, s.drawn.interval)) {
    s.armed = true;
    return;
  }
  if (!s.armed) return;
  s.armed = false;
  notify();
}

function watchViewport(s: Session, notify: () => void): () => void {
  return s.chart.on('viewport:changed', ({ from }) => {
    if (s.alive && s.pending === 0) checkNearStart(s, from, notify);
  });
}

/** A reload landed: once none are left in flight, check the settled view afresh. */
function settleLoad(s: Session, notify: () => void) {
  s.pending -= 1;
  if (!s.alive || s.pending > 0) return;
  s.armed = true;
  const view = s.chart.getVisibleRange();
  if (view) checkNearStart(s, view.from, notify);
}

/** Push changed candles: keep the view under the same fitted key, else frame them all. */
function pushCandles(s: Session, next: Omit<Drawn, 'fitted'>, notify: () => void) {
  const prev = s.drawn;
  if (next.candles.length === 0) {
    // Nothing to show (a reload in flight): leave the old bars, fit the next data.
    s.drawn = { ...prev, fitKey: next.fitKey, fitted: false };
    return;
  }
  const keepView = next.fitKey !== undefined && next.fitKey === prev.fitKey && prev.fitted;
  const data = toVelaBars(next.candles);
  const market: MarketSwitch = { data, timeframe: toVelaTimeframe(next.interval) };
  // The kept view is read before the reload: setMarket clears the bars first.
  const range = keepView ? s.chart.getVisibleRange() : fullRange(data);
  if (range) market.visibleRange = range;
  s.drawn = { ...next, fitted: true };
  s.pending += 1;
  s.chart.setMarket(market).then(
    () => settleLoad(s, notify),
    (error: unknown) => {
      logger.error('VelaChart: setMarket failed', error);
      settleLoad(s, notify);
    }
  );
}

function useVelaSession(
  container: React.RefObject<HTMLDivElement | null>,
  latest: React.RefObject<CreateInput>,
  notifyNearStart: () => void,
  notifyReady: (chart: Vela | null) => void
) {
  const session = useRef<Session | null>(null);
  useEffect(() => {
    const el = container.current;
    if (!el) return;
    const s = createSession(el, latest.current);
    session.current = s;
    const stopWatching = watchViewport(s, notifyNearStart);
    notifyReady(s.chart);
    return () => {
      s.alive = false;
      session.current = null;
      stopWatching();
      notifyReady(null);
      s.chart.destroy();
    };
  }, [container, latest, notifyNearStart, notifyReady]);
  return session;
}

const VelaChart: React.FC<VelaChartProps> = ({
  candles,
  interval,
  precision,
  fitKey,
  onNearStart,
  onChartReady,
}) => {
  const theme = useTheme();
  const container = useRef<HTMLDivElement>(null);
  const latest = useRef<CreateInput>({ candles, interval, fitKey, precision, theme });
  latest.current = { candles, interval, fitKey, precision, theme };
  const notifyNearStart = useStableCallback(onNearStart);
  const notifyReady = useStableCallback(onChartReady);
  const session = useVelaSession(container, latest, notifyNearStart, notifyReady);

  useEffect(() => {
    const s = session.current;
    if (!s) return;
    const { drawn } = s;
    if (drawn.candles === candles && drawn.interval === interval && drawn.fitKey === fitKey) {
      return;
    }
    pushCandles(s, { candles, interval, fitKey }, notifyNearStart);
  }, [session, candles, interval, fitKey, notifyNearStart]);

  useEffect(() => {
    const s = session.current;
    if (!s || s.theme === theme) return;
    s.theme = theme;
    s.chart.setTheme(velaTheme(theme));
    s.chart.renderer.set(candleColorOptions(theme));
  }, [session, theme]);

  useEffect(() => {
    const s = session.current;
    if (!s || s.precision === precision) return;
    s.precision = precision;
    s.chart.setLocale({ formatters: priceFormatters(precision) });
  }, [session, precision]);

  return <Box ref={container} sx={{ width: '100%', height: '100%', minWidth: 0 }} />;
};

export default VelaChart;
