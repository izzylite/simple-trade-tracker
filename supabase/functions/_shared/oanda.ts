/**
 * OANDA v20 REST candles: the chart's primary feed (every chartable symbol).
 *
 * Official API (GET /v3/instruments/{instrument}/candles), authenticated with a
 * personal access token in OANDA_API_TOKEN. OANDA_API_HOST picks the server:
 * practice (default) and live serve the same prices.
 *
 * Mid prices (`price=M`), as OANDA's charts on TradingView draw them: checked
 * 2026-12-30, mid matched candle-for-candle (96-99% exact, the rest sub-pip
 * rounding), bid and ask did not. Daily candles align to the 17:00 New
 * York close and are relabelled to their trading day (candleTime.ts).
 *
 * Any failure (no token, HTTP error, timeout, bad body) is `null`, so the caller
 * falls back to the next source. An empty list is a real answer: the market was
 * closed for the window.
 */
import type { Candle, CandleInterval } from "./twelvedata.ts";
import { candleMs, toCandleDatetime, tradingDayMs } from "./candleTime.ts";

const DEFAULT_HOST = "https://api-fxpractice.oanda.com";
/** OANDA's per-request candle cap. */
export const OANDA_MAX_CANDLES = 5000;
/** A window needing more requests than this falls back (cache windows need 1-2). */
const MAX_REQUESTS = 4;
const TIMEOUT_MS = 8_000;
/** How far behind now `to` stays (OANDA's clock can trail ours by a moment). */
const CLOCK_MARGIN_MS = 5_000;

const MINUTE_MS = 60_000;
const HALF_DAY_MS = 12 * 60 * MINUTE_MS;
const GRANULARITIES: Partial<Record<CandleInterval, { granularity: string; ms: number }>> = {
  "1min": { granularity: "M1", ms: MINUTE_MS },
  "5min": { granularity: "M5", ms: 5 * MINUTE_MS },
  "15min": { granularity: "M15", ms: 15 * MINUTE_MS },
  "30min": { granularity: "M30", ms: 30 * MINUTE_MS },
  "1h": { granularity: "H1", ms: 60 * MINUTE_MS },
  "1day": { granularity: "D", ms: 24 * 60 * MINUTE_MS },
};

export interface OandaDeps {
  /** Injectable for tests; defaults to the global fetch. */
  fetch?: typeof fetch;
  /** Defaults to Deno.env OANDA_API_TOKEN. */
  token?: string;
  /** Defaults to Deno.env OANDA_API_HOST, else the practice server. */
  host?: string;
  /** Clock used to keep `to` out of the future (OANDA rejects that). */
  nowMs?: () => number;
  /** Runs before each HTTP request; a rejection propagates (budget veto). */
  beforeFetch?: () => Promise<void>;
}

interface OandaCandle {
  time: string;
  mid?: { o: string; h: string; l: string; c: string };
}

/** True when a token is configured, i.e. this source can be tried at all. */
export function oandaConfigured(): boolean {
  return Boolean(Deno.env.get("OANDA_API_TOKEN"));
}

/** API candles → Candles (unix-second times; daily relabelled to the trading day). */
export function toCandles(raw: OandaCandle[], interval: CandleInterval): Candle[] {
  const daily = interval === "1day";
  const out: Candle[] = [];
  for (const c of raw) {
    const openMs = Number(c.time) * 1000;
    const [open, high, low, close] = [c.mid?.o, c.mid?.h, c.mid?.l, c.mid?.c].map(Number);
    if (![openMs, open, high, low, close].every(Number.isFinite)) continue;
    const ms = daily ? tradingDayMs(openMs) : openMs;
    out.push({ datetime: toCandleDatetime(ms, daily), open, high, low, close });
  }
  return out;
}

/** One request for [fromMs, toMs]. Null on any failure. */
async function requestCandles(
  instrument: string,
  granularity: string,
  fromMs: number,
  toMs: number,
  deps: Required<Pick<OandaDeps, "fetch" | "token" | "host">> & OandaDeps,
): Promise<OandaCandle[] | null> {
  if (deps.beforeFetch) await deps.beforeFetch();
  const url = new URL(`${deps.host}/v3/instruments/${encodeURIComponent(instrument)}/candles`);
  url.search = new URLSearchParams({
    granularity,
    price: "M",
    // Whole seconds, rounded down: rounding up could push `to` past OANDA's clock.
    from: String(Math.floor(fromMs / 1000)),
    to: String(Math.floor(toMs / 1000)),
    alignmentTimezone: "America/New_York",
    dailyAlignment: "17",
  }).toString();
  try {
    const res = await deps.fetch(url, {
      headers: { Authorization: `Bearer ${deps.token}`, "Accept-Datetime-Format": "UNIX" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    const body = await res.json();
    return Array.isArray(body?.candles) ? body.candles : null;
  } catch {
    return null;
  }
}

/**
 * Mid candles for [startMs, endMs] (inclusive), oldest first. `[]` = market
 * closed for the window; `null` = unavailable (fall back).
 */
export async function fetchOandaCandles(
  instrument: string,
  interval: CandleInterval,
  startMs: number,
  endMs: number,
  deps: OandaDeps = {},
): Promise<Candle[] | null> {
  const spec = GRANULARITIES[interval];
  const token = deps.token ?? Deno.env.get("OANDA_API_TOKEN");
  if (!spec || !token) return null;
  // `to` is exclusive on OANDA's side (+1 s keeps a bar opening at endMs). OANDA
  // rejects a `to` even a moment past ITS clock ("Time is in the future"), so a
  // window reaching now stops CLOCK_MARGIN_MS short of it; the bar that opened in
  // those seconds arrives with the next fetch.
  const toMs = Math.min(endMs + 1000, (deps.nowMs ?? Date.now)() - CLOCK_MARGIN_MS);
  // A daily bar opens the evening before the trading day it is labelled with.
  const fromMs = interval === "1day" ? startMs - HALF_DAY_MS : startMs;
  if (!(toMs > fromMs)) return []; // nothing can have opened yet

  // Chunks of at most OANDA_MAX_CANDLES candle slots each.
  const chunkMs = (OANDA_MAX_CANDLES - 1) * spec.ms;
  if (Math.ceil((toMs - fromMs) / chunkMs) > MAX_REQUESTS) return null;
  const full = {
    ...deps,
    fetch: deps.fetch ?? fetch,
    token,
    host: deps.host ?? Deno.env.get("OANDA_API_HOST") ?? DEFAULT_HOST,
  };
  const raw: OandaCandle[] = [];
  for (let from = fromMs; from < toMs; from += chunkMs) {
    const part = await requestCandles(
      instrument,
      spec.granularity,
      from,
      Math.min(from + chunkMs, toMs),
      full,
    );
    if (part === null) return null;
    raw.push(...part);
  }

  const seen = new Set<string>();
  return toCandles(raw, interval).filter((c) => {
    const ms = candleMs(c);
    if (seen.has(c.datetime) || ms < startMs || ms > endMs) return false;
    seen.add(c.datetime);
    return true;
  });
}
