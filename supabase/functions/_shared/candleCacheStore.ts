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

export type CandleSource = "twelvedata" | "yahoo";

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

export async function readCacheRows(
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

/** Today's shared partial row, if it is younger than `ttlSeconds`. */
export async function readFreshTodayRow(
  supabase: SupabaseClient,
  key: CacheKey,
  today: string,
  ttlSeconds: number,
): Promise<CachedDayRow | null> {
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
  const ageMs = Date.now() - Date.parse(data.fetched_at as string);
  if (!(ageMs <= ttlSeconds * 1000)) return null; // stale, or unparseable
  return {
    cache_date: today,
    candles: data.candles as Candle[],
    source: data.source as CandleSource,
  };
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
  if (days.length === 0) return;
  supabase
    .from("candle_cache")
    .update({ accessed_at: new Date().toISOString() })
    .eq("symbol", key.symbol.toUpperCase())
    .eq("interval", key.interval)
    .eq("timezone", key.timezone ?? "")
    .in("cache_date", days)
    .then(({ error }) => {
      if (error) log("Candle cache accessed_at bump failed", "warn", error);
    });
}
