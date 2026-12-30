/**
 * The primary candle sources, tried in order before the Twelve Data → Yahoo chain:
 *
 *  1. OANDA v20 API (_shared/oanda.ts): FX, metals, indices. Official, years of
 *     history at every interval. Only when OANDA_API_TOKEN is set.
 *  2. TradingView chart socket (_shared/tradingview.ts): OANDA's prices again
 *     (recent history only) plus Coinbase for crypto.
 *
 * Each source is cached under its own symbol key, so rows from different
 * sources never mix in one candle_cache key. Each counts its network calls
 * against its own budget buckets (providerBudget.ts); a spent budget, like any
 * failure, just moves the request on to the next source.
 */
import {
  type CandleHistoryRequest,
  type CandleHistoryResult,
  getMarketHistory,
  msToApiDate,
  parseDateMs,
} from '../_shared/candleCache.ts';
import type { CandleSource } from '../_shared/candleCacheStore.ts';
import { fetchOandaCandles, type OandaDeps, oandaConfigured } from '../_shared/oanda.ts';
import { log } from '../_shared/supabase.ts';
import { fetchTradingViewCandles, type TradingViewDeps } from '../_shared/tradingview.ts';
import type { Candle, CandleInterval } from '../_shared/twelvedata.ts';
import { ProviderBudgetExceededError } from './providerBudget.ts';
import type { CandleRequest, ChartInterval } from './request.ts';

/** Shared "today" cache TTL: concurrent viewers of a live chart share one fetch. */
const TODAY_TTL_SECONDS = 60;

export type ProviderGate = () => Promise<void>;
type HistoryClient = Parameters<typeof getMarketHistory>[0];

/** Test seams: index.test.ts swaps in fakes (a TradingView socket, OANDA's fetch). */
export const tradingViewDeps: TradingViewDeps = {};
export const oandaDeps: OandaDeps = {};

export interface PrimarySource {
  source: CandleSource;
  /** The source's own symbol: the candle_cache key for its rows. */
  cacheKey: string;
  fetch: (interval: CandleInterval, startMs: number, endMs: number) => Promise<Candle[] | null>;
}

export interface SourceGates {
  oanda: ProviderGate;
  tradingView: ProviderGate;
}

/** The window and cache options every source shares (the Twelve chain too). */
export function historyWindow(r: CandleRequest) {
  return {
    startDate: msToApiDate(r.fromMs),
    endDate: msToApiDate(r.toMs),
    // Twelve returns bar times in this zone; toChartCandles reads them as UTC.
    timezone: 'UTC',
    // Required by the type; the wrapper re-derives Yahoo's window from the dates above.
    period1: Math.floor(r.fromMs / 1000),
    period2: Math.floor(r.toMs / 1000),
    todayTtlSeconds: TODAY_TTL_SECONDS,
  };
}

/** The primary sources that can serve `r`, in the order to try them. */
export function primarySources(r: CandleRequest, gates: SourceGates): PrimarySource[] {
  const sources: PrimarySource[] = [];
  const { oandaInstrument, tvSymbol } = r;
  if (oandaInstrument && oandaConfigured()) {
    sources.push({
      source: 'oanda',
      cacheKey: `OANDA-V20:${oandaInstrument}`,
      fetch: (interval, startMs, endMs) =>
        fetchOandaCandles(oandaInstrument, interval, startMs, endMs, {
          ...oandaDeps,
          beforeFetch: gates.oanda,
        }),
    });
  }
  if (tvSymbol) {
    sources.push({
      source: 'tradingview',
      cacheKey: tvSymbol,
      fetch: (interval, startMs, endMs) =>
        fetchTradingViewCandles(tvSymbol, interval, startMs, endMs, {
          ...tradingViewDeps,
          beforeConnect: gates.tradingView,
        }),
    });
  }
  return sources;
}

/** The cache's provider fetch, answered by `src` (explicit UTC dates are always set). */
function cacheFetcher(src: PrimarySource) {
  return async (q: CandleHistoryRequest): Promise<CandleHistoryResult | null> => {
    if (!q.startDate || !q.endDate) return null;
    const candles = await src.fetch(q.interval, parseDateMs(q.startDate), parseDateMs(q.endDate));
    return candles === null ? null : { candles, source: src.source };
  };
}

/** Candles for `r` at `interval` from one primary source (cached), or null to move on. */
export async function loadFromSource(
  admin: HistoryClient,
  r: CandleRequest,
  interval: ChartInterval,
  src: PrimarySource,
): Promise<CandleHistoryResult | null> {
  let result: CandleHistoryResult | null;
  try {
    result = await getMarketHistory(admin, {
      ...historyWindow(r),
      symbol: src.cacheKey,
      interval,
      fetchCandles: cacheFetcher(src),
    });
  } catch (err) {
    if (!(err instanceof ProviderBudgetExceededError)) throw err;
    result = null;
  }
  if (!result) {
    log(`market-candles ${src.source} unavailable`, 'warn', { symbol: r.symbol, interval });
  }
  return result;
}
