/**
 * The user's trades for one symbol over the chart's loaded range, for the trade markers.
 *
 * The query is scoped by the dialog's own calendar and range, never by the calendar page's
 * month: a trade opened from Performance, Events or Notes can belong to another calendar
 * and another month.
 *
 * - the range grows as the user pans back, so a new range requeries
 * - trades stay on screen while a wider range loads, but are dropped when the symbol or
 *   calendar changes (they would be another instrument's markers)
 * - a response for an earlier request is ignored
 */
import { useEffect, useState } from 'react';
import { parseSupabaseError } from 'utils/supabaseErrorHandler';
import { logger } from 'utils/logger';
import type { Trade } from '../types/dualWrite';
import { getTradeRepository } from '../services/calendarService';

export interface UseChartTradesResult {
  trades: Trade[];
  error: string | null;
}

interface Settled {
  /** Calendar and symbol: the trades belong to this pair, whatever the range. */
  scope: string;
  /** Scope plus range: an error belongs to the request that raised it. */
  key: string;
  trades: Trade[];
  error: string | null;
}

const NO_TRADES: Trade[] = [];
const IDLE: UseChartTradesResult = { trades: NO_TRADES, error: null };

const keysOf = (calendarId: string, symbol: string, fromMs: number, toMs: number) => {
  const scope = `${calendarId}|${symbol}`;
  return { scope, key: `${scope}|${fromMs}|${toMs}` };
};

export function useChartTrades(
  calendarId: string | null,
  symbol: string | null,
  fromMs: number | null,
  toMs: number | null
): UseChartTradesResult {
  const [settled, setSettled] = useState<Settled | null>(null);

  useEffect(() => {
    if (!calendarId || !symbol || fromMs === null || toMs === null) return;
    const { scope, key } = keysOf(calendarId, symbol, fromMs, toMs);

    // A key change or unmount flips this, so a late response never overwrites newer state.
    let cancelled = false;
    getTradeRepository()
      .getChartTrades(calendarId, symbol, new Date(fromMs), new Date(toMs))
      .then(
        (trades) => {
          if (!cancelled) setSettled({ scope, key, trades, error: null });
        },
        (err) => {
          if (cancelled) return;
          logger.error('Error loading chart trades:', err);
          const error = parseSupabaseError(err).userMessage;
          setSettled((prev) => ({
            scope,
            key,
            trades: prev?.scope === scope ? prev.trades : NO_TRADES,
            error,
          }));
        }
      );
    return () => {
      cancelled = true;
    };
  }, [calendarId, symbol, fromMs, toMs]);

  if (!calendarId || !symbol || fromMs === null || toMs === null) return IDLE;
  const { scope, key } = keysOf(calendarId, symbol, fromMs, toMs);
  return {
    trades: settled?.scope === scope ? settled.trades : NO_TRADES,
    error: settled?.key === key ? settled.error : null,
  };
}
