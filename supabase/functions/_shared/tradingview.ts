/**
 * TradingView candles over its chart WebSocket, anonymous access.
 *
 * UNOFFICIAL: this is the protocol tradingview.com's own chart speaks, not a
 * published API. It can change without notice, so every failure (connect,
 * protocol error, timeout, unknown symbol) resolves to `null` and the caller
 * falls back to Twelve Data / Yahoo. Personal-use project only.
 *
 * Protocol (socket.io-style framing, `~m~<len>~m~<json>`):
 *   set_auth_token → chart_create_session → resolve_symbol → create_series
 *   ← timescale_update (the bars) ← series_completed
 * `~h~<n>` heartbeats must be echoed back or the server drops the socket.
 *
 * A past window is requested as `["bar_count", <end unix s>, <n>]`: the n bars
 * strictly before `end`. Anonymous history reaches roughly the latest 5000 bars
 * per resolution (1m ≈ 6 days, 1h ≈ 9 months, daily = years); a window beyond
 * that reach comes back empty, which is reported as `null` (fallback), never as
 * "market closed".
 */
import type { Candle, CandleInterval } from "./twelvedata.ts";
import { connectTextSocket, type TextSocket } from "./tlsWebSocket.ts";

export const TV_WS_URL = "wss://data.tradingview.com/socket.io/websocket?type=chart";
/** The upgrade is refused (403) without the chart page's origin. */
const TV_ORIGIN = "https://www.tradingview.com";
/** TradingView's public guest placeholder (what a logged-out browser sends). Not a credential. */
const GUEST_AUTH = "unauthorized_user_" + "token";
/** Largest series one create_series call returns. Bigger windows fall back. */
export const TV_MAX_BARS = 5000;
const DEFAULT_TIMEOUT_MS = 10_000;

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** Daily bars open at the broker's session start (FX: 17:00 New York). */
const HALF_DAY_MS = DAY_MS / 2;

const RESOLUTIONS: Partial<Record<CandleInterval, { resolution: string; ms: number }>> = {
  "1min": { resolution: "1", ms: MINUTE_MS },
  "5min": { resolution: "5", ms: 5 * MINUTE_MS },
  "15min": { resolution: "15", ms: 15 * MINUTE_MS },
  "30min": { resolution: "30", ms: 30 * MINUTE_MS },
  "1h": { resolution: "60", ms: 60 * MINUTE_MS },
  "1day": { resolution: "1D", ms: DAY_MS },
};

/**
 * How far back anonymous history reaches, per resolution (measured 2026-12-30
 * at ~5000 bars, rounded down for margin). A window starting earlier would only
 * come back empty after a ~1.5 s socket round trip, so it is skipped outright.
 */
const ANONYMOUS_REACH_MS: Partial<Record<CandleInterval, number>> = {
  "1min": 5 * DAY_MS,
  "5min": 24 * DAY_MS,
  "15min": 70 * DAY_MS,
  "30min": 140 * DAY_MS,
  "1h": 270 * DAY_MS,
};

const SERIES_ID = "sds_1";
const SYMBOL_ID = "sds_sym_1";
const FATAL_MESSAGES = new Set([
  "symbol_error",
  "series_error",
  "critical_error",
  "protocol_error",
]);

/** One raw TradingView bar: [time (unix s), open, high, low, close, volume?]. */
export type TvBar = number[];

export interface TradingViewDeps {
  /** Opens the chart socket. Injectable for tests; defaults to connectTextSocket. */
  connect?: () => Promise<TextSocket>;
  timeoutMs?: number;
  /** Clock for the reach check; injectable for tests. */
  nowMs?: () => number;
  /** Runs right before a socket is opened (never for a window rejected up
   *  front). A rejection propagates: callers use it as a budget veto. */
  beforeConnect?: () => Promise<void>;
}

type FrameOutcome = { status: "more" | "done" | "fatal"; reply?: string };

export function encodeFrame(method: string, params: unknown[]): string {
  const body = JSON.stringify({ m: method, p: params });
  return `~m~${body.length}~m~${body}`;
}

/** Split one socket message into its frame payloads (a message may carry several). */
export function decodeFrames(raw: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < raw.length) {
    const head = /^~m~(\d+)~m~/.exec(raw.slice(i));
    if (!head) break;
    const start = i + head[0].length;
    const len = Number(head[1]);
    out.push(raw.slice(start, start + len));
    i = start + len;
  }
  return out;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** UTC ms → the Candle datetime format candleTimeMs reads ("YYYY-MM-DD[ HH:mm:ss]"). */
function toCandleDatetime(ms: number, daily: boolean): string {
  const d = new Date(ms);
  const date = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  if (daily) return date;
  return `${date} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

/**
 * Daily bars are relabelled to their TRADING day at 00:00 UTC: an FX bar that
 * opens Sun 22:00 UTC is Monday's bar (how TradingView shows it). This keeps the
 * forming bar in today's UTC bucket, so the per-day cache never stores it as a
 * complete past day. Bars opening in the first half of a UTC day (crypto 00:00,
 * European sessions) keep their own date.
 */
function tradingDayMs(openMs: number): number {
  const shifted = new Date(openMs + HALF_DAY_MS);
  return Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate());
}

/** Raw bars → Candles, oldest first, one per time (first wins), non-finite dropped. */
export function barsToCandles(bars: TvBar[], interval: CandleInterval): Candle[] {
  const daily = interval === "1day";
  const byTime = new Map<number, Candle>();
  for (const [time, open, high, low, close, volume] of bars) {
    if (![time, open, high, low, close].every(Number.isFinite)) continue;
    const ms = daily ? tradingDayMs(time * 1000) : time * 1000;
    if (byTime.has(ms)) continue;
    byTime.set(ms, {
      datetime: toCandleDatetime(ms, daily),
      open,
      high,
      low,
      close,
      ...(Number.isFinite(volume) ? { volume } : {}),
    });
  }
  return [...byTime.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c);
}

/** Bars a [startMs, endMs] window can hold at most (markets close, so real ones hold fewer). */
export function windowBarCount(startMs: number, endMs: number, intervalMs: number): number {
  return Math.floor((endMs - startMs) / intervalMs) + 1;
}

/** The frames that open a chart session and ask for `count` bars before `endSec`. */
function openingFrames(symbol: string, resolution: string, count: number, endSec: number) {
  const session = `cs_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
  return [
    encodeFrame("set_auth_token", [GUEST_AUTH]),
    encodeFrame("chart_create_session", [session, ""]),
    encodeFrame("resolve_symbol", [
      session,
      SYMBOL_ID,
      "=" + JSON.stringify({ symbol, adjustment: "splits" }),
    ]),
    encodeFrame("create_series", [
      session,
      SERIES_ID,
      "s1",
      SYMBOL_ID,
      resolution,
      ["bar_count", endSec, count],
      "",
    ]),
  ];
}

/** Interpret one decoded frame, collecting bars into `bars`. A heartbeat needs a `reply`. */
function handleFrame(frame: string, bars: TvBar[]): FrameOutcome {
  if (frame.startsWith("~h~")) return { status: "more", reply: `~m~${frame.length}~m~${frame}` };
  let msg: { m?: string; p?: unknown[] };
  try {
    msg = JSON.parse(frame);
  } catch {
    return { status: "more" }; // non-JSON payloads
  }
  if (!msg || typeof msg !== "object" || !msg.m) return { status: "more" }; // the session hello
  if (FATAL_MESSAGES.has(msg.m)) return { status: "fatal" };
  if (msg.m === "timescale_update") {
    const series = (msg.p?.[1] as Record<string, { s?: { v: TvBar }[] }>)?.[SERIES_ID];
    for (const b of series?.s ?? []) bars.push(b.v);
  }
  return { status: msg.m === "series_completed" ? "done" : "more" };
}

/** Send the frames, then read until the series completes. Null on a fatal frame or early close. */
async function runSeries(socket: TextSocket, frames: string[]): Promise<TvBar[] | null> {
  for (const f of frames) await socket.send(f);
  const bars: TvBar[] = [];
  for await (const raw of socket.messages()) {
    for (const frame of decodeFrames(raw)) {
      const { status, reply } = handleFrame(frame, bars);
      if (reply) await socket.send(reply);
      if (status === "fatal") return null;
      if (status === "done") return bars;
    }
  }
  return null;
}

/** One series request on a fresh socket, bounded by the timeout. Null on any failure. */
async function requestBars(frames: string[], deps: TradingViewDeps): Promise<TvBar[] | null> {
  const connect = deps.connect ?? (() => connectTextSocket(TV_WS_URL, { Origin: TV_ORIGIN }));
  let socket: TextSocket | undefined;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve(null);
    }, deps.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  });
  const run = async () => {
    const opened = await connect();
    socket = opened;
    if (timedOut) {
      opened.close(); // connected after the deadline; nobody is reading it
      return null;
    }
    return await runSeries(opened, frames);
  };
  try {
    return await Promise.race([run().catch(() => null), timeout]);
  } finally {
    clearTimeout(timer);
    socket?.close(); // also aborts a read still pending after a timeout
  }
}

function candleMs(c: Candle): number {
  return Date.parse(
    c.datetime.includes(" ") ? `${c.datetime.replace(" ", "T")}Z` : `${c.datetime}T00:00:00Z`,
  );
}

/**
 * Candles for [startMs, endMs] (inclusive), oldest first. `[]` = the market was
 * closed for the whole window. `null` = unavailable here (failure, unsupported
 * interval, window too big, or older than anonymous history reaches; the last
 * two are decided without opening a socket): fall back.
 */
export async function fetchTradingViewCandles(
  symbol: string,
  interval: CandleInterval,
  startMs: number,
  endMs: number,
  deps: TradingViewDeps = {},
): Promise<Candle[] | null> {
  const spec = RESOLUTIONS[interval];
  if (!spec || !(endMs >= startMs)) return null;
  const count = windowBarCount(startMs, endMs, spec.ms);
  if (count > TV_MAX_BARS) return null;
  const reach = ANONYMOUS_REACH_MS[interval];
  if (reach !== undefined && startMs < (deps.nowMs ?? Date.now)() - reach) return null;

  if (deps.beforeConnect) await deps.beforeConnect();
  const endSec = Math.floor(endMs / 1000) + 1; // bars strictly before this
  const bars = await requestBars(openingFrames(symbol, spec.resolution, count, endSec), deps);
  if (!bars || bars.length === 0) return null;

  // Fewer bars than asked AND none at/before the window start: history ends
  // inside the window, so a partial answer would silently drop its older part.
  const oldestMs = Math.min(...bars.map((b) => b[0])) * 1000;
  if (bars.length < count && oldestMs > startMs) return null;

  return barsToCandles(bars, interval).filter((c) => {
    const ms = candleMs(c);
    return ms >= startMs && ms <= endMs;
  });
}
