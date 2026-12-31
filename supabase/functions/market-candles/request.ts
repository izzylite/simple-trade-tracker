/**
 * Pure request/response helpers for the market-candles edge function:
 * validation, interval fallback, and provider-candle → chart-candle mapping.
 * No I/O, so everything here is unit-testable without a network.
 */
import { toOandaInstrument, toProviderSymbol } from '../_shared/chartSymbols.ts';
import { candleTimeMs } from '../_shared/candleCache.ts';
import type { Candle } from '../_shared/twelvedata.ts';

/** No 2h/4h: Yahoo (the fallback provider) has no such granularity. */
export type ChartInterval = '1min' | '5min' | '15min' | '30min' | '1h' | '1day';

/** One candle as the chart consumes it: `time` is unix seconds, UTC. */
export interface ChartCandle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface CandleRequest {
  /** Broker symbol as sent by the client, e.g. `XAUUSD`. */
  symbol: string;
  /** Yahoo-format symbol the data layer expects, e.g. `XAUUSD=X`. */
  providerSymbol: string;
  /** OANDA v20 instrument (the primary source), e.g. `XAU_USD`. */
  oandaInstrument: string | null;
  /** A live chart's poll for its newest bars: served fresh from OANDA, never from or into
   *  the candle cache (a cached row written every few seconds would churn the database). */
  live: boolean;
  interval: ChartInterval;
  fromMs: number;
  toMs: number;
}

export type ParseResult =
  | { ok: true; value: CandleRequest }
  | { ok: false; error: string };

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

const INTERVAL_MS: Record<ChartInterval, number> = {
  '1min': MINUTE_MS,
  '5min': 5 * MINUTE_MS,
  '15min': 15 * MINUTE_MS,
  '30min': 30 * MINUTE_MS,
  '1h': 60 * MINUTE_MS,
  '1day': DAY_MS,
};

/** Per-request window cap. Intraday stays at 31 days (the bar cap bites first
 *  below 1h); daily bars are cheap, so a daily chart may span 2 years. */
export const MAX_WINDOW_MS_BY_INTERVAL: Record<ChartInterval, number> = {
  '1min': 31 * DAY_MS,
  '5min': 31 * DAY_MS,
  '15min': 31 * DAY_MS,
  '30min': 31 * DAY_MS,
  '1h': 31 * DAY_MS,
  '1day': 730 * DAY_MS,
};
/** Client clock-skew slack for `from`; a later `from` has no data and would
 *  dodge the cache (every request a provider call), so it is rejected. */
export const MAX_FROM_AHEAD_MS = 5 * MINUTE_MS;
export const MAX_BARS = 2000;
/** Bars a live poll may span: it asks only for the newest few, uncached. */
export const LIVE_MAX_BARS = 50;

/** ISO-8601 with an explicit zone: a zone-less string would parse in the host zone. */
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

function isChartInterval(v: unknown): v is ChartInterval {
  return typeof v === 'string' && Object.hasOwn(INTERVAL_MS, v);
}

function parseIsoMs(v: unknown): number | null {
  if (typeof v !== 'string' || !ISO_WITH_ZONE.test(v)) return null;
  const ms = Date.parse(v);
  return Number.isNaN(ms) ? null : ms;
}

const fail = (error: string): ParseResult => ({ ok: false, error });

/**
 * Validate a `{ symbol, interval, from, to }` body. Error messages are static
 * (they never echo input), so they are safe to return to the client.
 * `nowMs` is injectable for tests.
 */
export function parseCandleRequest(body: unknown, nowMs: number = Date.now()): ParseResult {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return fail('Invalid request body');
  }
  const { symbol, interval, from, to, live } = body as Record<string, unknown>;

  const providerSymbol = typeof symbol === 'string' ? toProviderSymbol(symbol) : null;
  if (!providerSymbol) return fail('Unsupported symbol');
  if (!isChartInterval(interval)) return fail('Unsupported interval');

  const fromMs = parseIsoMs(from);
  const toMs = parseIsoMs(to);
  if (fromMs === null || toMs === null) {
    return fail('from and to must be ISO-8601 timestamps with a time zone');
  }
  if (toMs <= fromMs) return fail('to must be after from');
  if (live !== undefined && typeof live !== 'boolean') return fail('live must be a boolean');
  if (fromMs > nowMs + MAX_FROM_AHEAD_MS) return fail('from must not be in the future');

  const spanMs = toMs - fromMs;
  const maxWindowMs = MAX_WINDOW_MS_BY_INTERVAL[interval];
  if (spanMs > maxWindowMs) return fail(`Window too large (max ${maxWindowMs / DAY_MS} days)`);
  // Upper bound on bars: markets close, so real windows hold fewer.
  const bars = Math.ceil(spanMs / INTERVAL_MS[interval]);
  if (bars > MAX_BARS) {
    return fail(`Too many bars (max ${MAX_BARS}); use a coarser interval or a shorter window`);
  }
  if (live === true && bars > LIVE_MAX_BARS) {
    return fail(`A live request spans at most ${LIVE_MAX_BARS} bars`);
  }

  return {
    ok: true,
    value: {
      symbol: symbol as string,
      providerSymbol,
      oandaInstrument: toOandaInstrument(symbol as string),
      live: live === true,
      interval,
      fromMs,
      toMs,
    },
  };
}

/** Coarser interval to retry once when the provider fails: sub-hour → 1h, else none. */
export function fallbackInterval(i: ChartInterval): ChartInterval | null {
  return INTERVAL_MS[i] < INTERVAL_MS['1h'] ? '1h' : null;
}

/**
 * Provider candles → chart candles. Datetimes are read as UTC (see candleTimeMs);
 * output is strictly ascending with duplicate times dropped (first wins), which
 * is what the chart library requires. Bars with unparseable times or non-finite
 * prices are dropped.
 */
export function toChartCandles(candles: Candle[]): ChartCandle[] {
  const byTime = new Map<number, ChartCandle>();
  for (const c of candles) {
    const ms = candleTimeMs(c);
    const { open, high, low, close } = c;
    if (!Number.isFinite(ms) || ![open, high, low, close].every(Number.isFinite)) continue;
    const time = Math.floor(ms / 1000);
    if (!byTime.has(time)) byTime.set(time, { time, open, high, low, close });
  }
  return [...byTime.values()].sort((a, b) => a.time - b.time);
}
