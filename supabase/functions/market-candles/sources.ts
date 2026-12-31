/**
 * The primary candle source, tried before the Twelve Data → Yahoo chain: OANDA's
 * v20 API (_shared/oanda.ts), official, years of history at every interval, for
 * every chartable symbol. Only when OANDA_API_TOKEN is set.
 *
 * Cached under its own symbol key, so its rows never mix with Twelve/Yahoo ones
 * in one candle_cache key. Its calls count against its own budget buckets
 * (providerBudget.ts); a spent budget, like any failure, just moves the request
 * on to the fallback chain.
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
import type { Candle, CandleInterval } from '../_shared/twelvedata.ts';
import { ProviderBudgetExceededError } from './providerBudget.ts';
import type { CandleRequest, ChartInterval } from './request.ts';

/** Shared "today" cache TTL: concurrent viewers of a live chart share one fetch. */
const TODAY_TTL_SECONDS = 60;

export type ProviderGate = () => Promise<void>;
type HistoryClient = Parameters<typeof getMarketHistory>[0];

/** Test seam: index.test.ts swaps in a fake OANDA fetch. */
export const oandaDeps: OandaDeps = {};

export interface PrimarySource {
  source: CandleSource;
  /** The source's own symbol: the candle_cache key for its rows. */
  cacheKey: string;
  fetch: (interval: CandleInterval, startMs: number, endMs: number) => Promise<Candle[] | null>;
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

/** The OANDA source for `r`, or null when it has no instrument or no token is set. */
export function oandaSource(r: CandleRequest, gate: ProviderGate): PrimarySource | null {
  const { oandaInstrument } = r;
  if (!oandaInstrument || !oandaConfigured()) return null;
  return {
    source: 'oanda',
    cacheKey: `OANDA-V20:${oandaInstrument}`,
    fetch: (interval, startMs, endMs) =>
      fetchOandaCandles(oandaInstrument, interval, startMs, endMs, {
        ...oandaDeps,
        beforeFetch: gate,
      }),
  };
}

/** The cache's provider fetch, answered by `src` (explicit UTC dates are always set). */
function cacheFetcher(src: PrimarySource) {
  return async (q: CandleHistoryRequest): Promise<CandleHistoryResult | null> => {
    if (!q.startDate || !q.endDate) return null;
    const candles = await src.fetch(q.interval, parseDateMs(q.startDate), parseDateMs(q.endDate));
    return candles === null ? null : { candles, source: src.source };
  };
}

/**
 * A live poll's newest bars straight from the primary source: no candle_cache read or
 * write. Null (failure, or its budget spent) means fall back to the cached path.
 */
export async function loadLive(
  r: CandleRequest,
  interval: ChartInterval,
  src: PrimarySource,
): Promise<CandleHistoryResult | null> {
  try {
    const candles = await src.fetch(interval, r.fromMs, r.toMs);
    return candles === null ? null : { candles, source: src.source };
  } catch (err) {
    if (err instanceof ProviderBudgetExceededError) return null;
    throw err;
  }
}

/** Candles for `r` at `interval` from the primary source (cached), or null to fall back. */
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
