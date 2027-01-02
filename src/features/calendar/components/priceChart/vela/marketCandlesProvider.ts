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
 * '240' and 'W' are not served: they are merged from 1h and daily candles (see barAggregation;
 * 4h follows OANDA's 17:00 New York session), under those intervals' server and depth
 * caps, so every bottom-bar range chip loads.
 *
 * Each call walks backward in server-sized windows (≤ 31 days intraday, ≤ 730 days daily,
 * ≤ 2000 bars) on a fixed grid, so a window already fetched is answered by the candle cache,
 * until it has `limit` bars, reaches `from`, or reaches the timeframe's depth cap.
 *
 * Live: `subscribe` polls the newest bars every few seconds (livePoller) with `live: true`,
 * which the server answers fresh from OANDA and never caches. Without it Vela would poll
 * getBars itself, and those windows come from the candle caches.
 *
 * Ended history: a provider made with `endMs` (a past trade's or day's chart) serves nothing
 * after it, to every caller (first load, scroll-back, timeframe switches, Pine's
 * request.security), and has no live stream: no candle after it is ever fetched.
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
import { fetchCandles, type ChartCandle } from '../../../services/candleService';
import { mergeCandles } from '../../../utils/chartHistory';
import { CHARTABLE_SYMBOLS, pricePrecision } from '../../../utils/priceChartSymbols';
import {
  currentMinuteMs,
  INTERVAL_SECONDS,
  type ChartInterval,
  type ChartWindow,
} from '../../../utils/priceChartWindow';
import {
  aggregateCandles,
  bucketEndMs,
  firstWholeBucketMs,
  type Aggregate,
} from './barAggregation';
import { startLivePoller } from './livePoller';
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
  /** The newest moment any window may reach: now, or where an ended history stops. */
  ceilingMs: number;
  limit: number;
}

interface Walked {
  /** Ascending, none after the walk's `toMs`. */
  candles: ChartCandle[];
  /** The walk went all the way down to `lowerMs` (it did not stop on the limit or a failure). */
  reachedLower: boolean;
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
 * Consecutive grid windows back from `toMs` (see `windowEndingAt`), merged (deduped at the
 * seams) and clipped to `toMs`. A failure after some bars landed keeps them: Vela would read
 * the error as an empty answer and end the history, while a partial answer lets its backfill
 * ask again from the oldest bar. An older window served at another interval (the server fell
 * back to 1h there) also keeps them: history ends at that point, but the timeframe is served,
 * so it is refused only when the first window already falls back.
 */
async function walkBack(walk: Walk, timeframe: string): Promise<Walked> {
  const { symbol, interval, toMs, lowerMs, ceilingMs } = walk;
  let merged: ChartCandle[] = [];
  let w = windowEndingAt(toMs, interval, lowerMs, ceilingMs);
  while (w && merged.length < walk.limit) {
    let response;
    try {
      response = await loadCandlesCached(symbol, w);
    } catch (err) {
      if (merged.length > 0) return { candles: merged, reachedLower: false };
      throw err;
    }
    if (response.interval !== interval) {
      if (merged.length > 0) return { candles: merged, reachedLower: false };
      throw refuse(symbol, timeframe, FALLBACK_TIMEFRAME, FALLBACK_TIMEFRAME);
    }
    merged = mergeCandles(clipCandles(response.candles, undefined, toMs, Infinity), merged);
    w = windowEndingAt(w.fromMs, interval, lowerMs, ceilingMs);
  }
  return { candles: merged, reachedLower: w === null };
}

/**
 * Where the whole buckets start: `lowerMs` when the walk got there, else the first bucket
 * boundary at or after the oldest candle, since a walk that stopped short (limit, failure)
 * may have cut its oldest bucket. Vela never repairs its oldest bar, so a cut bucket is
 * dropped and the backfill asks for it whole; when nothing would be left, it is kept.
 */
function wholeBucketsFromMs(walk: Walk, agg: Aggregate, walked: Walked): number {
  const { candles, reachedLower } = walked;
  if (reachedLower || candles.length === 0) return walk.lowerMs;
  const wholeMs = firstWholeBucketMs(agg, candles[0].time * 1000);
  const newestMs = candles[candles.length - 1].time * 1000;
  return wholeMs <= newestMs ? Math.max(walk.lowerMs, wholeMs) : walk.lowerMs;
}

/** Base candles up to `toMs`, merged into the timeframe's buckets; the newest `limit`. */
async function mergedBars(walk: Walk, timeframe: string, agg: Aggregate): Promise<OHLCV[]> {
  const walked = await walkBack({ ...walk, limit: walk.limit * agg.factor }, timeframe);
  const fromMs = wholeBucketsFromMs(walk, agg, walked);
  const inRange = clipCandles(walked.candles, fromMs, walk.toMs, Infinity);
  const merged = aggregateCandles(inRange, agg.bucketOf);
  return toVelaBars(clipCandles(merged, undefined, walk.toMs, walk.limit));
}

async function getBars(
  ticker: string,
  timeframe: string,
  range: BarRange,
  endMs: number = Infinity,
): Promise<OHLCV[]> {
  const symbol = chartableSymbol(ticker);
  if (!symbol) throw new DataUnavailableError({ reason: 'symbol', symbol: ticker, timeframe });
  const interval = fromVelaTimeframe(timeframe);
  if (!interval) throw refuse(symbol, timeframe, FINEST_TIMEFRAME, DEFAULT_TIMEFRAME);
  const agg = aggregateOf(timeframe);

  // Whole minutes, so the windows (and the candle cache keys) repeat within a minute.
  const nowMs = currentMinuteMs();
  // A merged bar at `to` needs its whole bucket, not just the base candle at `to`.
  const askedTo = range.to !== undefined && agg ? bucketEndMs(agg, range.to) : range.to;
  // An ended history is never asked for past its end, not even inside a grid window.
  const ceilingMs = Math.min(nowMs, endMs);
  const toMs = Math.min(askedTo ?? ceilingMs, ceilingMs);
  const floorMs = Math.max(range.from ?? -Infinity, depthFloorMs(interval, nowMs));
  // Vela never repairs its oldest bar (a backfill keeps only bars older than it), so a
  // merged bar cut by the floor would stay partial: start at the first whole bucket.
  const lowerMs = agg ? firstWholeBucketMs(agg, floorMs) : floorMs;
  const limit = range.limit ?? (range.from === undefined ? DEFAULT_LIMIT : Infinity);
  const walk = { symbol, interval, toMs, lowerMs, ceilingMs, limit };
  if (agg) return mergedBars(walk, timeframe, agg);
  const { candles } = await walkBack(walk, timeframe);
  return toVelaBars(clipCandles(candles, lowerMs, toMs, limit));
}

/**
 * What one live poll asks for: the forming bar and the one before it, so a bar that just
 * closed gets its final values. A merged timeframe asks for the base candles of the current
 * and previous buckets (whole buckets, so a merged bar is never built from a cut one).
 */
export function liveWindow(
  interval: ChartInterval,
  agg: Aggregate | undefined,
  nowMs: number,
): ChartWindow {
  if (!agg) return { interval, fromMs: nowMs - 2 * INTERVAL_SECONDS[interval] * 1000, toMs: nowMs };
  const previousStart = agg.bucketOf(agg.bucketOf(Math.floor(nowMs / 1000)) - 1);
  return { interval, fromMs: previousStart * 1000, toMs: nowMs };
}

/** The newest (at most two) bars in Vela's terms, fresh from the server. */
async function latestBars(
  symbol: string,
  interval: ChartInterval,
  agg: Aggregate | undefined,
): Promise<OHLCV[]> {
  const res = await fetchCandles(symbol, liveWindow(interval, agg, Date.now()), { live: true });
  // A fallback interval (sub-hour answered at 1h) would splice foreign bars into the series.
  if (res.interval !== interval) return [];
  const candles = agg ? aggregateCandles(res.candles, agg.bucketOf) : res.candles;
  return toVelaBars(candles.slice(-2));
}

function subscribe(ticker: string, timeframe: string, onBar: (bar: OHLCV) => void) {
  const symbol = chartableSymbol(ticker);
  const interval = fromVelaTimeframe(timeframe);
  if (!symbol || !interval) return () => {};
  const agg = aggregateOf(timeframe);
  return startLivePoller({ fetchLatest: () => latestBars(symbol, interval, agg), onBar });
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
    // Pine's `syminfo.tickerid` / `syminfo.prefix`: without them `request.security(
    // syminfo.tickerid, …)` asks for no symbol and every higher-timeframe value is na.
    tickerid: `${PROVIDER_NAME}:${symbol}`,
    prefix: PROVIDER_NAME,
    type: symbolType(symbol),
    timezone: 'Etc/UTC',
    timeframes: { finest: FINEST_TIMEFRAME, default: DEFAULT_TIMEFRAME, list: VELA_TIMEFRAMES },
    volume: false,
    mintick: Number((10 ** -decimals).toFixed(decimals)),
    pricescale: 10 ** decimals,
  };
}

function info(stream: boolean): ProviderInfo {
  return {
    name: PROVIDER_NAME,
    displayName: 'JournoTrades',
    supportedTimeframes: VELA_TIMEFRAMES,
    capabilities: { enumerate: true, stream, symbolInfo: true },
  };
}

/**
 * The market-candles provider. Stateless: ticker and timeframe come from each call. With
 * `endMs` (epoch ms), history ends there and nothing streams (see the header).
 */
export function createMarketCandlesProvider(endMs?: number): DataProvider {
  if (endMs === undefined) {
    return { getBars, listSymbols, getSymbolInfo, info: () => info(true), subscribe };
  }
  return {
    getBars: (ticker, timeframe, range) => getBars(ticker, timeframe, range, endMs),
    listSymbols,
    getSymbolInfo,
    info: () => info(false),
  };
}
