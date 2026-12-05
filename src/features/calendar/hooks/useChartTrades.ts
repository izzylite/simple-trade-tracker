/**
 * The user's trades for one symbol over the chart's loaded range, for the trade markers.
 *
 * The query is scoped by the dialog's own calendar and range, never by the calendar page's
 * month: a trade opened from Performance, Events or Notes can belong to another calendar
 * and another month.
 *
 * Panning back grows the range one chunk at a time, so the hook never refetches what it
 * already holds. It remembers the span it has loaded for the current calendar + symbol and,
 * when the range grows, fetches only the new edge(s): [newFrom, loadedFrom] and
 * [loadedTo, newTo]. Edge rows are merged by id (the repository widens every query by a day,
 * so edges overlap what is loaded). Total rows moved stay O(trades), not O(chunks x trades).
 *
 * - a shrinking or unchanged range makes no query
 * - at most one request per edge is in flight; a range that grows meanwhile is fetched once
 *   the request lands, as the part still missing
 * - a failed edge keeps the loaded trades, surfaces `error`, and is not marked loaded: the
 *   next range change retries it
 * - trades are dropped when the symbol or calendar changes (they would be another
 *   instrument's markers), and that scope's in-flight requests are aborted
 */
import { useEffect, useRef, useState } from 'react';
import { parseSupabaseError } from 'utils/supabaseErrorHandler';
import { logger } from 'utils/logger';
import type { Trade } from '../types/dualWrite';
import { getTradeRepository } from '../services/calendarService';

export interface UseChartTradesResult {
  trades: Trade[];
  error: string | null;
}

interface Span {
  from: number;
  to: number;
}

/** `full` is the first load (nothing held yet); `left`/`right` extend the loaded span. */
type Edge = 'full' | 'left' | 'right';

interface Request extends Span {
  edge: Edge;
}

interface View extends UseChartTradesResult {
  scope: string;
}

/** Loading state for one calendar + symbol. Bookkeeping, so it lives in a ref, not state. */
interface Session {
  scope: string;
  calendarId: string;
  symbol: string;
  /** Aborted on a scope change or unmount; a request that sees it aborted drops its result. */
  controller: AbortController;
  /** The contiguous range fully loaded so far. */
  span: Span | null;
  /** The range the dialog currently shows. */
  want: Span | null;
  busy: Set<Edge>;
  byId: Map<string, Trade>;
  trades: Trade[];
  error: string | null;
  emit: () => void;
}

const NO_TRADES: Trade[] = [];
const IDLE: UseChartTradesResult = { trades: NO_TRADES, error: null };

const scopeOf = (calendarId: string, symbol: string) => `${calendarId}|${symbol}`;

const byTradeDate = (a: Trade, b: Trade) =>
  a.trade_date.getTime() - b.trade_date.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** What still has to be fetched to cover `want`, given what is loaded. */
function missingEdges(span: Span | null, want: Span): Request[] {
  if (!span) return [{ edge: 'full', ...want }];
  const requests: Request[] = [];
  if (want.from < span.from) requests.push({ edge: 'left', from: want.from, to: span.from });
  if (want.to > span.to) requests.push({ edge: 'right', from: span.to, to: want.to });
  return requests;
}

function growSpan(span: Span | null, req: Span): Span {
  if (!span) return { from: req.from, to: req.to };
  return { from: Math.min(span.from, req.from), to: Math.max(span.to, req.to) };
}

function merge(s: Session, incoming: Trade[]): void {
  for (const trade of incoming) s.byId.set(trade.id, trade);
  s.trades = Array.from(s.byId.values()).sort(byTradeDate);
}

/** Fetch whatever `want` still lacks, skipping edges already in flight (or all but `only`). */
function pump(s: Session, only?: Edge): void {
  if (!s.want) return;
  for (const req of missingEdges(s.span, s.want)) {
    if ((only === undefined || req.edge === only) && !s.busy.has(req.edge)) start(s, req);
  }
}

function start(s: Session, req: Request): void {
  s.busy.add(req.edge);
  if (s.error !== null) {
    s.error = null;
    s.emit();
  }
  const { signal } = s.controller;
  getTradeRepository()
    .getChartTrades(s.calendarId, s.symbol, new Date(req.from), new Date(req.to), signal)
    .then(
      (trades) => {
        if (signal.aborted) return;
        s.busy.delete(req.edge);
        s.span = growSpan(s.span, req);
        merge(s, trades);
        s.emit();
        // The range may have grown while this was in flight. A failed sibling edge is not
        // retried here: that waits for the next range change.
        pump(s, req.edge === 'full' ? undefined : req.edge);
      },
      (err) => {
        if (signal.aborted) return;
        s.busy.delete(req.edge);
        logger.error('Error loading chart trades:', err);
        s.error = parseSupabaseError(err).userMessage;
        s.emit();
      }
    );
}

export function useChartTrades(
  calendarId: string | null,
  symbol: string | null,
  fromMs: number | null,
  toMs: number | null
): UseChartTradesResult {
  const [view, setView] = useState<View | null>(null);
  const sessionRef = useRef<Session | null>(null);

  // One session per calendar + symbol: its loaded span and trades belong to that pair only.
  useEffect(() => {
    if (!calendarId || !symbol) return;
    const scope = scopeOf(calendarId, symbol);
    const s: Session = {
      scope,
      calendarId,
      symbol,
      controller: new AbortController(),
      span: null,
      want: null,
      busy: new Set(),
      byId: new Map(),
      trades: NO_TRADES,
      error: null,
      emit: () => setView({ scope, trades: s.trades, error: s.error }),
    };
    sessionRef.current = s;
    return () => {
      s.controller.abort();
      if (sessionRef.current === s) sessionRef.current = null;
    };
  }, [calendarId, symbol]);

  // Declared after the session effect, so a scope change pumps the new session.
  useEffect(() => {
    const s = sessionRef.current;
    if (!s || fromMs === null || toMs === null) return;
    s.want = { from: fromMs, to: toMs };
    pump(s);
  }, [calendarId, symbol, fromMs, toMs]);

  if (!calendarId || !symbol || fromMs === null || toMs === null) return IDLE;
  if (view?.scope !== scopeOf(calendarId, symbol)) return IDLE;
  return { trades: view.trades, error: view.error };
}
