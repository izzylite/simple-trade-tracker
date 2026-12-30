/**
 * Candle time helpers shared by the session-based feeds (TradingView, OANDA).
 * Pure: no I/O.
 */
import type { Candle } from "./twelvedata.ts";

const DAY_MS = 86_400_000;
/** Daily bars open at the broker's session start (FX: 17:00 New York). */
const HALF_DAY_MS = DAY_MS / 2;

const pad = (n: number) => String(n).padStart(2, "0");

/** UTC ms → the Candle datetime format candleTimeMs reads ("YYYY-MM-DD[ HH:mm:ss]"). */
export function toCandleDatetime(ms: number, daily: boolean): string {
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
export function tradingDayMs(openMs: number): number {
  const shifted = new Date(openMs + HALF_DAY_MS);
  return Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate());
}

/** A Candle's datetime → UTC ms (daily "YYYY-MM-DD" reads as 00:00 UTC). */
export function candleMs(c: Candle): number {
  return Date.parse(
    c.datetime.includes(" ") ? `${c.datetime.replace(" ", "T")}Z` : `${c.datetime}T00:00:00Z`,
  );
}
