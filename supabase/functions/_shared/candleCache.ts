/**
 * Candle history cache wrapper — Twelve Data primary, Yahoo fallback,
 * cross-user DB-backed cache keyed by UTC calendar day.
 *
 * Design (see migration 20260518000005):
 *   - One DB row per (symbol, interval, timezone, UTC date).
 *   - A row stores ALL bars for its UTC date, oldest→newest. Empty
 *     array means "market closed that day" — also a valid cache hit.
 *   - When a request misses, we expand the provider call to cover full
 *     UTC days (00:00–23:59:59), then bucket the response per UTC date
 *     and upsert one row per missing day.
 *   - On read we look up every requested day, concatenate cached + any
 *     freshly-fetched candles, then slice to the user's exact window.
 *
 * By default today's day is never READ or WRITTEN (its bars are still
 * forming). A mixed-range request (e.g. "last week through now") still
 * caches its past UTC days — only today's bucket is held back from the
 * upsert. Today's portion is fetched in the same provider call that
 * covers the missing past days, so the mixed case costs one API credit.
 *
 * Opt-in `todayTtlSeconds` (migration 20261204165211): today's bucket is
 * cached as a shared row flagged `is_partial=true` and served while its
 * `fetched_at` is younger than the TTL. Past-day reads only accept
 * `is_partial=false`, so yesterday's partial row is refetched (and
 * overwritten as complete) instead of being served as a full day.
 * When that row goes stale, a compare-and-set lease on `fetched_at` lets ONE
 * request refetch; concurrent requests serve the stale row for up to
 * TODAY_STALE_GRACE_MS more instead of all hitting the provider.
 */

import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  type Candle,
  type CandleInterval,
  fetchTimeSeries,
} from "./twelvedata.ts";
import { fetchYahooTimeSeries } from "./prices.ts";
import {
  bumpAccessedAt,
  type CachedDayRow,
  type CandleSource,
  claimTodayRefresh,
  releaseTodayRefresh,
  readCacheRows,
  readTodayRow,
  writeCacheRows,
} from "./candleCacheStore.ts";

export type { CandleSource };

export interface CandleHistoryRequest {
  /** Yahoo-format symbol (the wrapper translates internally). With
   *  `fetchCandles` it is only the cache key, so use a key no other source
   *  writes (e.g. the TradingView symbol). */
  symbol: string;
  interval: CandleInterval;
  startDate?: string;
  endDate?: string;
  /** Last-N-bars mode. Not cacheable — touches the forming bar. */
  outputsize?: number;
  /** Twelve `timezone` param — defaults to exchange tz on Twelve's side. */
  timezone?: string;
  /** Unix seconds for the Yahoo fallback path. Required when there's no
   *  start/end (outputsize mode). When start/end are set, the wrapper
   *  re-derives Yahoo's window from them internally. */
  period1: number;
  period2: number;
  /** Opt-in: cache today's still-forming UTC day as a shared partial row,
   *  served while younger than this many seconds. Undefined/0 = today is
   *  never read from or written to the cache. */
  todayTtlSeconds?: number;
  /** Runs right before a provider fetch this request actually needs (cache
   *  miss, stale today, or an uncached path) — never on a full cache hit.
   *  A rejection propagates out of getMarketHistory (it is NOT swallowed or
   *  turned into null), so a caller can veto provider spend, e.g. a budget
   *  limit. Unset = behaviour unchanged. */
  beforeProviderFetch?: () => Promise<void>;
  /** Replaces the Twelve → Yahoo chain for this request's provider fetches,
   *  which then get explicit UTC startDate/endDate ("YYYY-MM-DD HH:mm:ss").
   *  Null = unavailable (nothing is cached). */
  fetchCandles?: (req: CandleHistoryRequest) => Promise<CandleHistoryResult | null>;
}

export interface CandleHistoryResult {
  /** Always oldest → newest. */
  candles: Candle[];
  source: CandleSource;
}

const MS_PER_DAY = 86_400_000;

/** How long past its TTL a stale today row may still be served to a request
 *  that lost the refresh lease (the winner's fetch is in flight). */
const TODAY_STALE_GRACE_MS = 30_000;

// ============================================================
// Time helpers
// ============================================================

/** Parse "YYYY-MM-DD" or "YYYY-MM-DD HH:mm:ss" → UTC ms (or NaN).
 *  A zone-less date-time is read as UTC explicitly (Date.parse would use
 *  the host zone; the edge runtime is UTC, local dev machines may not be). */
export function parseDateMs(d: string): number {
  const iso = d.includes(" ") ? d.replace(" ", "T") : d;
  const zoneless = /T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(iso);
  const ms = Date.parse(zoneless ? `${iso}Z` : iso);
  return Number.isNaN(ms) ? NaN : ms;
}

function startOfUtcDayMs(ms: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

function toIsoDate(ms: number): string {
  // "YYYY-MM-DD" — Postgres DATE-compatible.
  return new Date(ms).toISOString().slice(0, 10);
}

/** UTC ms → "YYYY-MM-DD HH:mm:ss" (the format Twelve Data's start_date /
 *  end_date params expect). */
export function msToApiDate(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    d.getUTCFullYear() + "-" +
    pad(d.getUTCMonth() + 1) + "-" +
    pad(d.getUTCDate()) + " " +
    pad(d.getUTCHours()) + ":" +
    pad(d.getUTCMinutes()) + ":" +
    pad(d.getUTCSeconds())
  );
}

/** Parse a Candle's datetime → UTC ms. Handles both daily-format
 *  ("YYYY-MM-DD") and intraday ("YYYY-MM-DD HH:mm:ss"). */
export function candleTimeMs(c: Candle): number {
  const iso = c.datetime.includes(" ")
    ? c.datetime.replace(" ", "T") + "Z"
    : c.datetime + "T00:00:00Z";
  return Date.parse(iso);
}

/** UTC calendar date the bar's start belongs to. */
function candleUtcDate(c: Candle): string {
  return toIsoDate(candleTimeMs(c));
}

// ============================================================
// Provider call (Twelve → Yahoo fallback)
// ============================================================

/**
 * Run the two-provider chain once. Returns oldest→newest, or null if
 * both providers were unreachable. Used both for uncached bypass paths
 * and for the expanded full-day fetch behind the cache.
 *
 * When startDate/endDate are present we derive Yahoo's period1/period2
 * from them, so an internally-expanded fetch doesn't have to thread new
 * period values through. For outputsize mode we use whatever the caller
 * passed in.
 *
 * Every provider call in this file goes through here, so this is where the
 * caller's `beforeProviderFetch` veto runs (before any network I/O).
 */
async function fetchFromProviders(
  req: CandleHistoryRequest,
): Promise<CandleHistoryResult | null> {
  if (req.beforeProviderFetch) await req.beforeProviderFetch();
  if (req.fetchCandles) return req.fetchCandles(req);
  const twelve = await fetchTimeSeries(req.symbol, {
    interval: req.interval,
    outputsize: req.outputsize,
    startDate: req.startDate,
    endDate: req.endDate,
    timezone: req.timezone,
  });
  if (twelve !== null) {
    const asc = twelve.length > 0 ? [...twelve].reverse() : twelve;
    return { candles: asc, source: "twelvedata" };
  }

  // Yahoo fallback. If the caller has explicit dates, derive period
  // from them (handles internal expansion correctly); otherwise fall
  // back to caller-supplied period1/period2.
  let p1 = req.period1;
  let p2 = req.period2;
  if (req.startDate && req.endDate) {
    const sMs = parseDateMs(req.startDate);
    const eMs = parseDateMs(req.endDate);
    if (!Number.isNaN(sMs) && !Number.isNaN(eMs)) {
      p1 = Math.floor(sMs / 1000);
      p2 = Math.floor(eMs / 1000);
    }
  }
  if (Number.isNaN(p1) || Number.isNaN(p2)) return null;

  const yahoo = await fetchYahooTimeSeries(req.symbol, {
    interval: req.interval,
    period1: p1,
    period2: p2,
  });
  if (yahoo === null) return null;
  return { candles: yahoo, source: "yahoo" };
}

// ============================================================
// Today's shared row (opt-in TTL + refresh lease)
// ============================================================

/** A won refresh lease: what was written, and the real fetched_at it hid. */
interface TodayLease {
  claimedAt: string;
  previousFetchedAt: string;
}

/**
 * Today's cached row if this request should serve it, else null (fetch).
 * Fresh (age ≤ TTL) → serve. Stale → try the refresh lease: the winner
 * fetches (and gets `lease`, to hand back if that fetch produces nothing); a
 * loser serves the stale row while age ≤ TTL + grace, and fetches when it is
 * older than that. No row → fetch, no lease.
 */
async function resolveTodayRow(
  supabase: SupabaseClient,
  req: CandleHistoryRequest,
  today: string,
  ttlSeconds: number,
): Promise<{ row: CachedDayRow | null; lease?: TodayLease }> {
  const row = await readTodayRow(supabase, req, today);
  if (!row) return { row: null };
  const served: CachedDayRow = {
    cache_date: row.cache_date,
    candles: row.candles,
    source: row.source,
  };
  const ttlMs = ttlSeconds * 1000;
  if (row.ageMs <= ttlMs) return { row: served };
  const { won, claimedAt } = await claimTodayRefresh(supabase, req, today, row.fetchedAt);
  if (won) {
    const lease = claimedAt ? { claimedAt, previousFetchedAt: row.fetchedAt } : undefined;
    return { row: null, lease };
  }
  return { row: row.ageMs <= ttlMs + TODAY_STALE_GRACE_MS ? served : null };
}

// ============================================================
// Slicing
// ============================================================

/** Filter candles to [startMs, endMs] inclusive. Matches Twelve's
 *  start_date/end_date semantics (both ends included). */
function sliceCandles(
  candles: Candle[],
  startMs: number,
  endMs: number,
): Candle[] {
  return candles.filter((c) => {
    const t = candleTimeMs(c);
    return t >= startMs && t <= endMs;
  });
}

// ============================================================
// Main entry point
// ============================================================

export async function getMarketHistory(
  supabase: SupabaseClient | undefined,
  req: CandleHistoryRequest,
): Promise<CandleHistoryResult | null> {
  // Daily outputsize → past-and-today window conversion.
  //
  // Orion asks for "last week candles" as outputsize=7 at interval=1day.
  // We rewrite the request to an explicit window of [today − (N−1) days,
  // now] so the mixed-range cache path below can cache the N−1 closed
  // past days while still fetching today's in-progress bar in the SAME
  // provider call (one API credit). Today's bucket is held back from
  // the upsert because the forming bar would go stale within minutes.
  //
  // We INCLUDE today (vs. the older "last N closed past days" framing)
  // because Orion needs the current intraday level for narration like
  // "price is currently at X" — dropping today silently hid that.
  //
  // Sub-daily intervals keep the bypass at the next check: per-UTC-day
  // rows don't fit intraday bar densities, and outputsize semantics
  // there (last N minutes/hours) are too volatile to cache usefully.
  if (
    !req.startDate &&
    !req.endDate &&
    req.outputsize !== undefined &&
    req.outputsize > 0 &&
    req.interval === "1day"
  ) {
    const todayUtcMs = startOfUtcDayMs(Date.now());
    const startMs = todayUtcMs - (req.outputsize - 1) * MS_PER_DAY;
    const endMs = Date.now();
    req = {
      ...req,
      startDate: msToApiDate(startMs),
      endDate: msToApiDate(endMs),
      outputsize: undefined,
    };
  }

  // No-cache paths: outputsize mode (anything not converted above),
  // malformed dates, no supabase client.
  if (!req.startDate || !req.endDate || !supabase) {
    return fetchFromProviders(req);
  }
  const startMs = parseDateMs(req.startDate);
  const rawEndMs = parseDateMs(req.endDate);
  if (Number.isNaN(startMs) || Number.isNaN(rawEndMs)) {
    return fetchFromProviders(req);
  }

  // Clamp request end to "now" so future-spanning requests can't drag
  // the fetch window into territory the provider has no data for. After
  // clamping, a fully-future range collapses to endMs < startMs → drop
  // to the provider's own error handling.
  const nowMs = Date.now();
  const endMs = Math.min(rawEndMs, nowMs);
  if (endMs < startMs) {
    return fetchFromProviders(req);
  }

  const todayUtcMs = startOfUtcDayMs(nowMs);
  const todayDateStr = toIsoDate(todayUtcMs);

  // Enumerate UTC days in [startMs, clamped endMs]. Today appears in
  // the list iff the request reaches at least today's midnight UTC.
  const startDayMs = startOfUtcDayMs(startMs);
  const endDayMs = startOfUtcDayMs(endMs);
  const dayList: string[] = [];
  for (let d = startDayMs; d <= endDayMs; d += MS_PER_DAY) {
    dayList.push(toIsoDate(d));
  }

  // Past UTC days (strictly < today) come from complete rows. Today is
  // only read when the caller opts in with todayTtlSeconds; a row past the
  // TTL is served only to requests that lost the refresh lease.
  const pastDaysInRange = dayList.filter((d) => d < todayDateStr);
  const todayInRange = dayList.includes(todayDateStr);
  const todayTtl = todayInRange ? (req.todayTtlSeconds ?? 0) : 0;

  const [cachedRows, today] = await Promise.all([
    pastDaysInRange.length > 0
      ? readCacheRows(supabase, req, pastDaysInRange)
      : Promise.resolve([]),
    todayTtl > 0
      ? resolveTodayRow(supabase, req, todayDateStr, todayTtl)
      : Promise.resolve({ row: null }),
  ]);
  const todayRow = today.row;
  const lease = "lease" in today ? today.lease : undefined;
  if (todayRow) cachedRows.push(todayRow);
  const cachedByDay = new Map(cachedRows.map((r) => [r.cache_date, r]));
  const pastMissingDays = pastDaysInRange.filter((d) => !cachedByDay.has(d));

  // We need a provider call when any past day is missing OR when the
  // request touches today and no fresh today row satisfied it.
  const todayNeedsFetch = todayInRange && !todayRow;
  const cacheToday = todayNeedsFetch && todayTtl > 0;
  const needsFetch = pastMissingDays.length > 0 || todayNeedsFetch;

  let fetched: CandleHistoryResult | null = null;
  const fetchedByDay = new Map<string, Candle[]>();
  if (needsFetch) {
    // Fetch window:
    //   start = earliest missing past day at 00:00 UTC, OR — if only
    //           today's portion is needed — the user's start clamped
    //           to today's midnight (no point asking for yesterday's
    //           bars when we already have them cached). When today is
    //           being cached, today's midnight: the shared row must hold
    //           the whole day so far, not just this caller's slice.
    //   end   = clamped endMs when today is in range (use the user's
    //           actual end, don't fake 23:59:59 since today isn't done),
    //           or "now" when today is being cached (same reason);
    //           otherwise latest missing past day at 23:59:59 to expand
    //           the response into a full-day cache row.
    // A past-day miss plus a stale today is still ONE provider call.
    const fetchStartMs = pastMissingDays.length > 0
      ? parseDateMs(`${pastMissingDays[0]} 00:00:00`)
      : cacheToday
      ? todayUtcMs
      : Math.max(startMs, todayUtcMs);
    const fetchEndMs = cacheToday
      ? nowMs
      : todayNeedsFetch
      ? endMs
      : parseDateMs(
        `${pastMissingDays[pastMissingDays.length - 1]} 23:59:59`,
      );

    try {
      fetched = await fetchFromProviders({
        ...req,
        startDate: msToApiDate(fetchStartMs),
        endDate: msToApiDate(fetchEndMs),
      });
    } finally {
      // A won lease whose fetch produced nothing (null, or a thrown budget
      // veto) is handed back, so the stale row keeps its real age.
      if (fetched === null && lease) {
        await releaseTodayRefresh(
          supabase,
          req,
          todayDateStr,
          lease.claimedAt,
          lease.previousFetchedAt,
        );
      }
    }
    if (fetched === null) return null;

    // Bucket the response by UTC date — used both for the write payload
    // below AND for the assembly loop. Days with no bars (market closed)
    // simply won't appear in the bucket; we still write a `[]` row for
    // every past missing day so the next query gets an instant empty
    // hit. Today's bucket is written only when opted in, as partial.
    for (const c of fetched.candles) {
      const d = candleUtcDate(c);
      const list = fetchedByDay.get(d);
      if (list) list.push(c);
      else fetchedByDay.set(d, [c]);
    }
    const writeDays = cacheToday
      ? [...pastMissingDays, todayDateStr]
      : pastMissingDays;
    if (writeDays.length > 0) {
      const nowIso = new Date().toISOString();
      const writePayload = writeDays.map((d) => ({
        symbol: req.symbol.toUpperCase(),
        interval: req.interval,
        timezone: req.timezone ?? "",
        cache_date: d,
        candles: fetchedByDay.get(d) ?? [],
        source: fetched!.source,
        fetched_at: nowIso,
        accessed_at: nowIso,
        is_partial: d === todayDateStr,
      }));
      await writeCacheRows(supabase, writePayload);
    }
  }

  // Assemble: walk dayList in order; cached row wins for past days,
  // fetched bucket fills in everything else (past misses + today).
  const allCandles: Candle[] = [];
  let pickedSource: CandleSource | null = null;
  for (const day of dayList) {
    const row = cachedByDay.get(day);
    if (row) {
      allCandles.push(...row.candles);
      if (!pickedSource) pickedSource = row.source;
    } else {
      const fresh = fetchedByDay.get(day) ?? [];
      allCandles.push(...fresh);
      if (!pickedSource && fetched) pickedSource = fetched.source;
    }
  }

  // Bump LRU for cached past days that contributed.
  if (cachedRows.length > 0) {
    bumpAccessedAt(supabase, req, cachedRows.map((r) => r.cache_date));
  }

  return {
    candles: sliceCandles(allCandles, startMs, endMs),
    // Fall back to twelvedata if we had no data anywhere (empty result
    // from an all-closed window). Caller treats source as cosmetic.
    source: pickedSource ?? "twelvedata",
  };
}
