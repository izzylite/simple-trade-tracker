/**
 * Candles for a chart window, behind a small module-level cache.
 *
 * Every fetch costs the user a rate-limit unit, so the chart dialog's paged history
 * (useCandleHistory) goes through this cache: a window already fetched is not asked for
 * again, and concurrent requests for the same window share one network call.
 *
 * Cache rules:
 *  - key `${symbol}|${interval}|${fromMs}|${toMs}`
 *  - at most 50 entries; the least recently used one is evicted (a hit, like a store,
 *    moves the entry to the back of the Map's insertion order)
 *  - an entry is good for 60 s. After that it lives on only if its window had already
 *    ended more than 24 h before it was fetched: older windows are complete and never
 *    change. A window that was still recent when fetched has a forming last bar, so it
 *    is refetched even once it has since aged past 24 h.
 *  - errors are never cached
 */
import { fetchCandles, type CandleResponse } from './candleService';
import type { ChartWindow } from '../utils/priceChartWindow';

const MAX_ENTRIES = 50;
const RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;
const RECENT_TTL_MS = 60_000;

interface CacheEntry {
  response: CandleResponse;
  storedAtMs: number;
  toMs: number;
}

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<CandleResponse>>();

const candleKey = (symbol: string, w: ChartWindow) =>
  `${symbol}|${w.interval}|${w.fromMs}|${w.toMs}`;

function isFresh(entry: CacheEntry, nowMs: number): boolean {
  if (nowMs - entry.storedAtMs < RECENT_TTL_MS) return true;
  return entry.storedAtMs - entry.toMs > RECENT_WINDOW_MS;
}

/** The entry for `key` if it is still good. */
function peekCache(key: string): CacheEntry | undefined {
  const entry = cache.get(key);
  return entry && isFresh(entry, Date.now()) ? entry : undefined;
}

/** Store `entry` as the most recently used one and evict the oldest beyond the limit. */
function storeCache(key: string, entry: CacheEntry): void {
  cache.delete(key);
  cache.set(key, entry);
  if (cache.size > MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

/** Fetch a window, joining a request for the same key that is already in flight. */
function loadCandles(symbol: string, w: ChartWindow): Promise<CandleResponse> {
  const key = candleKey(symbol, w);
  const pending = inFlight.get(key);
  if (pending) return pending;

  const request = fetchCandles(symbol, w)
    .then((response) => {
      storeCache(key, { response, storedAtMs: Date.now(), toMs: w.toMs });
      return response;
    })
    .finally(() => {
      inFlight.delete(key);
    });
  inFlight.set(key, request);
  return request;
}

/**
 * A window's candles through the shared cache: a fresh cached response is returned
 * as-is (and touched), otherwise the fetch joins any in-flight request for the same key.
 */
export function loadCandlesCached(symbol: string, w: ChartWindow): Promise<CandleResponse> {
  const key = candleKey(symbol, w);
  const hit = peekCache(key);
  if (!hit) return loadCandles(symbol, w);
  storeCache(key, hit);
  return Promise.resolve(hit.response);
}

/** Empty the cache and forget in-flight requests. For tests. */
export function clearCandleCache(): void {
  cache.clear();
  inFlight.clear();
}

export const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));
