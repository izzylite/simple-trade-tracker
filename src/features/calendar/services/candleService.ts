/**
 * Client for the `market-candles` edge function: OHLC candles for the trade price chart.
 *
 * Contract (supabase/functions/market-candles/index.ts):
 *   POST { symbol, interval, from: ISO, to: ISO, live?: boolean }
 *   `live` marks a live chart's poll for its newest bars (≤ 50): served fresh, uncached.
 *   200 { candles, interval, source }, where `interval` is the one actually served
 *   (a sub-hour request can fall back to 1h) and an empty `candles` means market closed.
 *   Every error body carries a human-readable `error` (400, 401, 429 rate limit, 502).
 */
import { supabase } from 'config/supabase';
import { extractFunctionErrorMessage } from 'utils/supabaseErrorHandler';
import type { ChartInterval, ChartWindow } from '../utils/priceChartWindow';

/** One candle as the chart consumes it: `time` is unix seconds, UTC. Mirrors the server type. */
export interface ChartCandle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface CandleResponse {
  candles: ChartCandle[];
  /** The interval actually served; differs from the requested one after a fallback. */
  interval: ChartInterval;
  source: string;
}

const FUNCTION_NAME = 'market-candles';
const LOAD_FAILED = 'Could not load price data';

function isCandleResponse(data: unknown): data is CandleResponse {
  return Array.isArray((data as Partial<CandleResponse> | null)?.candles);
}

/** Fetch candles for `symbol` (a catalog symbol such as `EURUSD`) over the window. */
export async function fetchCandles(
  symbol: string,
  w: ChartWindow,
  opts: { live?: boolean } = {},
): Promise<CandleResponse> {
  const { data, error } = await supabase.functions.invoke(FUNCTION_NAME, {
    body: {
      symbol,
      interval: w.interval,
      from: new Date(w.fromMs).toISOString(),
      to: new Date(w.toMs).toISOString(),
      ...(opts.live && { live: true }),
    },
  });
  if (error) throw new Error(await extractFunctionErrorMessage(error, LOAD_FAILED));
  if (!isCandleResponse(data)) throw new Error(LOAD_FAILED);
  return data;
}
