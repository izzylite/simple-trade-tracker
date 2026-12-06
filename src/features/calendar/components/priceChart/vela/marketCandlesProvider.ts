/**
 * A Vela DataProvider over the market-candles edge function, for VelaWorkspace's symbol
 * search, timeframe menu, range chips and replay.
 *
 * How Vela calls getBars (read from its feed, @luxalgo/vela 0.11.1):
 *  - initial load / switch: `{ limit: bars }` (no from/to), one call up to 5000 bars;
 *    deeper loads ask `{ limit: 10000 }` then backfill `{ to: oldest, limit: n + 1 }`
 *  - a cached series re-opened: `{ from: lastCachedBar, limit }` (overlapping `from`)
 *  - a thrown error reads as an EMPTY answer, and an empty backfill answer ends the
 *    history for good ("genesis") — so closed-market spans are stepped over here.
 *
 * '240' and 'W' are not served: they are merged from 1h and daily candles (see barAggregation),
 * under those intervals' server and depth caps, so every bottom-bar range chip loads.
 *
 * Each call walks backward in server-sized windows (≤ 31 days intraday, ≤ 730 days daily,
 * ≤ 2000 bars) until it has `limit` bars, reaches `from`, or reaches the timeframe's depth
 * cap. No `subscribe`: the chart is not live (the workspace must keep `live` off, or Vela
 * polls getBars every 3 s).
 */
import {
  DataUnavailableError,
  type BarRange,
  type DataProvider,
  type OHLCV,
  type ProviderInfo,
  type SymbolDescriptor,
  type SymbolInfo,
} from '@luxalgo/vela';
import { getInstrumentCategory } from 'features/events/services/instrumentCatalog';
import { loadCandlesCached } from '../../../services/candleCache';
import type { ChartCandle } from '../../../services/candleService';
import { mergeCandles } from '../../../utils/chartHistory';
import { CHARTABLE_SYMBOLS, pricePrecision } from '../../../utils/priceChartSymbols';
import type { ChartInterval } from '../../../utils/priceChartWindow';
import {
  aggregateCandles,
  bucketEndMs,
  firstWholeBucketMs,
  type Aggregate,
} from './barAggregation';
import { clipCandles, depthFloorMs, windowEndingAt } from './providerWindows';
import { aggregateOf, fromVelaTimeframe, toVelaBars, VELA_TIMEFRAMES } from './velaAdapter';

/** The name the provider is registered under. */
export const PROVIDER_NAME = 'journotrades';

/** Vela's own default depth (`bars ?? 500`), for a request that names no limit. */
const DEFAULT_LIMIT = 500;
const FINEST_TIMEFRAME = '1';
const DEFAULT_TIMEFRAME = '60';
/** What the server serves when it cannot serve a sub-hour interval. */
const FALLBACK_TIMEFRAME = '60';

interface Walk {
  symbol: string;
  interval: ChartInterval;
  toMs: number;
  lowerMs: number;
  limit: number;
}

function refuse(symbol: string, timeframe: string, finest: string, fallback: string) {
  return new DataUnavailableError({
    reason: 'timeframe',
    symbol,
    timeframe,
    finest,
    default: fallback,
  });
}

function chartableSymbol(ticker: string): string | null {
  const symbol = ticker.trim().toUpperCase();
  return CHARTABLE_SYMBOLS.has(symbol) ? symbol : null;
}

/**
 * Consecutive windows back from `toMs`, merged (deduped at the seams). A failure after
 * some bars landed keeps them: Vela would read the error as an empty answer and end the
 * history, while a partial answer lets its backfill ask again from the oldest bar. An older
 * window served at another interval (the server fell back to 1h there) also keeps them:
 * history ends at that point, but the timeframe is served, so it is refused only when the
 * first window already falls back.
 */
async function walkBack(walk: Walk, timeframe: string): Promise<ChartCandle[]> {
  let merged: ChartCandle[] = [];
  let w = windowEndingAt(walk.toMs, walk.interval, walk.lowerMs);
  while (w && merged.length < walk.limit) {
    let response;
    try {
      response = await loadCandlesCached(walk.symbol, w);
    } catch (err) {
      if (merged.length > 0) return merged;
      throw err;
    }
    if (response.interval !== walk.interval) {
      if (merged.length > 0) return merged;
      throw refuse(walk.symbol, timeframe, FALLBACK_TIMEFRAME, FALLBACK_TIMEFRAME);
    }
    merged = mergeCandles(response.candles, merged);
    w = windowEndingAt(w.fromMs, walk.interval, walk.lowerMs);
  }
  return merged;
}

/** Base candles up to `toMs`, merged into the timeframe's buckets; the newest `limit`. */
async function mergedBars(walk: Walk, timeframe: string, agg: Aggregate): Promise<OHLCV[]> {
  const base = await walkBack({ ...walk, limit: walk.limit * agg.factor }, timeframe);
  const inRange = clipCandles(base, walk.lowerMs, walk.toMs, Infinity);
  const merged = aggregateCandles(inRange, agg.bucketOf);
  return toVelaBars(clipCandles(merged, undefined, walk.toMs, walk.limit));
}

async function getBars(ticker: string, timeframe: string, range: BarRange): Promise<OHLCV[]> {
  const symbol = chartableSymbol(ticker);
  if (!symbol) throw new DataUnavailableError({ reason: 'symbol', symbol: ticker, timeframe });
  const interval = fromVelaTimeframe(timeframe);
  if (!interval) throw refuse(symbol, timeframe, FINEST_TIMEFRAME, DEFAULT_TIMEFRAME);
  const agg = aggregateOf(timeframe);

  const nowMs = Date.now();
  // A merged bar at `to` needs its whole bucket, not just the base candle at `to`.
  const askedTo = range.to !== undefined && agg ? bucketEndMs(agg, range.to) : range.to;
  const toMs = Math.min(askedTo ?? nowMs, nowMs);
  const floorMs = Math.max(range.from ?? -Infinity, depthFloorMs(interval, nowMs));
  // Vela never repairs its oldest bar (a backfill keeps only bars older than it), so a
  // merged bar cut by the floor would stay partial: start at the first whole bucket.
  const lowerMs = agg ? firstWholeBucketMs(agg, floorMs) : floorMs;
  const limit = range.limit ?? (range.from === undefined ? DEFAULT_LIMIT : Infinity);
  const walk = { symbol, interval, toMs, lowerMs, limit };
  if (agg) return mergedBars(walk, timeframe, agg);
  const candles = await walkBack(walk, timeframe);
  return toVelaBars(clipCandles(candles, lowerMs, toMs, limit));
}

/** Vela's instrument class: every FX tier reads as 'forex' (it derives pip size from it). */
function symbolType(symbol: string): string {
  const category = getInstrumentCategory(symbol);
  return ['major', 'minor', 'exotic'].includes(category) ? 'forex' : category;
}

async function listSymbols(): Promise<SymbolDescriptor[]> {
  return Array.from(CHARTABLE_SYMBOLS, (ticker) => ({ ticker, type: symbolType(ticker) }));
}

async function getSymbolInfo(ticker: string): Promise<SymbolInfo | undefined> {
  const symbol = chartableSymbol(ticker);
  if (!symbol) return undefined;
  const decimals = pricePrecision(symbol);
  return {
    ticker: symbol,
    type: symbolType(symbol),
    timezone: 'Etc/UTC',
    timeframes: { finest: FINEST_TIMEFRAME, default: DEFAULT_TIMEFRAME, list: VELA_TIMEFRAMES },
    volume: false,
    mintick: Number((10 ** -decimals).toFixed(decimals)),
    pricescale: 10 ** decimals,
  };
}

function info(): ProviderInfo {
  return {
    name: PROVIDER_NAME,
    displayName: 'JournoTrades',
    supportedTimeframes: VELA_TIMEFRAMES,
    capabilities: { enumerate: true, stream: false, symbolInfo: true },
  };
}

/** The market-candles provider. Stateless: ticker and timeframe come from each call. */
export function createMarketCandlesProvider(): DataProvider {
  return { getBars, listSymbols, getSymbolInfo, info };
}
