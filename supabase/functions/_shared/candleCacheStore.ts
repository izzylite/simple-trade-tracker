/**
 * Candle cache storage: the `candle_cache` table reads/writes used by
 * candleCache.ts. Split out so the orchestration file stays within the
 * 500-line limit. Behaviour is unchanged from when these lived there.
 *
 * Must NOT import from candleCache.ts (that file imports this one).
 */

import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { log } from "./supabase.ts";
import type { Candle } from "./twelvedata.ts";

export type CandleSource = "twelvedata" | "yahoo" | "tradingview" | "oanda";

/** The columns that identify a cache row (with a UTC date): the PK minus the day. */
export interface CacheKey {
  /** Yahoo-format symbol; stored upper-cased. */
  symbol: string;
  interval: string;
  timezone?: string;
}

export interface CachedDayRow {
  cache_date: string;
  candles: Candle[];
  source: CandleSource;
}

/**
 * PostgREST carries `.in()` values in the URL (~13 chars per date once
 * encoded), so one query for a 2-year daily window (~730 dates, ~9.5 KB) is
 * over the gateway's ~8 KB limit: the read errors and the cache is bypassed.
 * Past-day lists are therefore split into queries of at most this many dates.
 */
const DAYS_PER_QUERY = 80;

function dayChunks(days: string[]): string[][] {
  const chunks: string[][] = [];
  for (let i = 0; i < days.length; i += DAYS_PER_QUERY) {
    chunks.push(days.slice(i, i + DAYS_PER_QUERY));
  }
  return chunks;
}

/** Rows for one bounded list of days. A failed query returns [] (its days are
 *  treated as misses and refetched), never throws. */
async function readCacheChunk(
  supabase: SupabaseClient,
  key: CacheKey,
  days: string[],
): Promise<CachedDayRow[]> {
  const { data, error } = await supabase
    .from("candle_cache")
    .select("cache_date, candles, source")
    .eq("symbol", key.symbol.toUpperCase())
    .eq("interval", key.interval)
    .eq("timezone", key.timezone ?? "")
    .in("cache_date", days)
    // A partial row is today's still-forming snapshot from an earlier
    // request; once that day is in the past it must be refetched whole.
    .eq("is_partial", false);
  if (error) {
    log("Candle cache read error", "warn", error);
    return [];
  }
  return (data ?? []).map((r) => ({
    // Postgres DATE normally comes back as "YYYY-MM-DD", but driver
    // versions occasionally include a time/zone suffix. Slicing to 10
    // chars matches the format we generate locally via toIsoDate, so
    // Map keys line up regardless of driver quirks.
    cache_date: (r.cache_date as string).slice(0, 10),
    candles: r.candles as Candle[],
    source: r.source as CandleSource,
  }));
}

export async function readCacheRows(
  supabase: SupabaseClient,
  key: CacheKey,
  days: string[],
): Promise<CachedDayRow[]> {
  const pages = await Promise.all(
    dayChunks(days).map((chunk) => readCacheChunk(supabase, key, chunk)),
  );
  return pages.flat();
}

/** Today's shared partial row at any age, with what the refresh lease needs. */
export interface TodayCacheRow extends CachedDayRow {
  /** fetched_at exactly as stored: the compare-and-set value for the lease. */
  fetchedAt: string;
  ageMs: number;
}

/** Today's shared partial row, or null when absent, unreadable or undated. */
export async function readTodayRow(
  supabase: SupabaseClient,
  key: CacheKey,
  today: string,
): Promise<TodayCacheRow | null> {
  const { data, error } = await supabase
    .from("candle_cache")
    .select("cache_date, candles, source, fetched_at")
    .eq("symbol", key.symbol.toUpperCase())
    .eq("interval", key.interval)
    .eq("timezone", key.timezone ?? "")
    .eq("cache_date", today)
    .maybeSingle();
  if (error) {
    log("Candle cache today read error", "warn", error);
    return null;
  }
  if (!data) return null;
  const fetchedAt = data.fetched_at as string;
  const ageMs = Date.now() - Date.parse(fetchedAt);
  if (Number.isNaN(ageMs)) return null; // unparseable: refetch
  return {
    cache_date: today,
    candles: data.candles as Candle[],
    source: data.source as CandleSource,
    fetchedAt,
    ageMs,
  };
}

/**
 * Cross-isolate refresh lease for a stale today row: bump fetched_at only if
 * it still holds the value this request read (compare-and-set). Exactly one
 * concurrent request matches, so exactly one refetches; the bump also makes
 * later arrivals see the row as fresh until the winner's write lands.
 * `won` = this request must fetch; `claimedAt` is the value it wrote, so a
 * fetch that produces nothing can hand the lease back (releaseTodayRefresh).
 * A DB error also wins, with no claimedAt (fail open: fetch, as before the
 * lease existed).
 */
export async function claimTodayRefresh(
  supabase: SupabaseClient,
  key: CacheKey,
  today: string,
  seenFetchedAt: string,
): Promise<{ won: boolean; claimedAt?: string }> {
  const claimedAt = new Date().toISOString();
  const { data, error } = await supabase
    .from("candle_cache")
    .update({ fetched_at: claimedAt })
    .eq("symbol", key.symbol.toUpperCase())
    .eq("interval", key.interval)
    .eq("timezone", key.timezone ?? "")
    .eq("cache_date", today)
    .eq("fetched_at", seenFetchedAt)
    .select("cache_date");
  if (error) {
    log("Candle cache refresh lease failed; fetching", "warn", error);
    return { won: true };
  }
  return (data ?? []).length > 0 ? { won: true, claimedAt } : { won: false };
}

/**
 * Hand back a won lease whose fetch produced nothing (provider failure or a
 * budget veto): restore the row's real fetched_at, so the stale data is not
 * passed off as fresh for a whole TTL. Compare-and-set on the claimed value:
 * a no-op if anyone has written the row since. Errors are logged, not thrown.
 */
export async function releaseTodayRefresh(
  supabase: SupabaseClient,
  key: CacheKey,
  today: string,
  claimedAt: string,
  previousFetchedAt: string,
): Promise<void> {
  const { error } = await supabase
    .from("candle_cache")
    .update({ fetched_at: previousFetchedAt })
    .eq("symbol", key.symbol.toUpperCase())
    .eq("interval", key.interval)
    .eq("timezone", key.timezone ?? "")
    .eq("cache_date", today)
    .eq("fetched_at", claimedAt);
  if (error) log("Candle cache refresh lease release failed", "warn", error);
}

export async function writeCacheRows(
  supabase: SupabaseClient,
  rows: Array<{
    symbol: string;
    interval: string;
    timezone: string;
    cache_date: string;
    candles: Candle[];
    source: CandleSource;
    fetched_at: string;
    accessed_at: string;
    /** Always sent: an upsert over an old partial row must clear it. */
    is_partial: boolean;
  }>,
): Promise<void> {
  if (rows.length === 0) return;
  // Default conflict target = the PK (symbol, interval, timezone,
  // cache_date); concurrent writers of the same day just last-write-win.
  const { error } = await supabase.from("candle_cache").upsert(rows);
  if (error) log("Candle cache write error", "warn", error);
}

/** Fire-and-forget LRU bump. Stale accessed_at only shortens this
 *  row's lifetime by at most one cron tick — never a correctness risk. */
export function bumpAccessedAt(
  supabase: SupabaseClient,
  key: CacheKey,
  days: string[],
): void {
  for (const chunk of dayChunks(days)) {
    supabase
      .from("candle_cache")
      .update({ accessed_at: new Date().toISOString() })
      .eq("symbol", key.symbol.toUpperCase())
      .eq("interval", key.interval)
      .eq("timezone", key.timezone ?? "")
      .in("cache_date", chunk)
      .then(({ error }) => {
        if (error) log("Candle cache accessed_at bump failed", "warn", error);
      });
  }
}
