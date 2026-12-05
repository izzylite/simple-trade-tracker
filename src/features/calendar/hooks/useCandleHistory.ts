/**
 * Candle history for the chart dialog: the initial window, then older chunks prepended
 * as the user pans back.
 *
 * Paging rules (see utils/chartHistory):
 *  - each older chunk ends at the oldest bar loaded; the server's `to` is inclusive, so
 *    that bar can come back and is dropped before anything else looks at the chunk
 *  - an empty chunk (market closed) steps back on its own with a 2000-bar probe, until
 *    data arrives or `pagingStop` says the run is exhausted
 *  - a chunk served at another interval (server fell back to 1h) is never merged and
 *    stops paging with 'interval-limit'
 *  - an error pauses paging (`olderError`) until `loadOlder()` is called again
 *  - at most one older request is in flight; every fetch goes through the shared cache
 *
 * A new symbol or initial window resets everything; late responses for the old one
 * are ignored.
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import type { CandleResponse, ChartCandle } from '../services/candleService';
import {
  HISTORY_CHUNK_BARS,
  SERVER_MAX_BARS,
  mergeCandles,
  nextEmptyRun,
  pagingStop,
  previousChunkWindow,
  type EmptyRun,
  type PagingStop,
} from '../utils/chartHistory';
import type { ChartInterval, ChartWindow } from '../utils/priceChartWindow';
import { errorMessage, loadCandlesCached } from '../services/candleCache';

export interface CandleHistory {
  candles: ChartCandle[];
  servedInterval: ChartInterval | null;
  source: string | null;
  /** Initial load. */
  loading: boolean;
  /** Initial load error. */
  error: string | null;
  loadingOlder: boolean;
  olderStop: PagingStop;
  /** e.g. the 429 message; paging is paused until loadOlder() is called again. */
  olderError: string | null;
  /** No-op while an older chunk is loading or once olderStop is not 'none'. */
  loadOlder(): void;
}

type HistoryState = Omit<CandleHistory, 'loadOlder'> & { key: string };
type SetHistory = Dispatch<SetStateAction<HistoryState | null>>;

/** Where paging stands between loadOlder calls. Mutated in place; reset per window. */
interface Paging {
  /** Bumped on every reset: a loop holding an older generation is stale. */
  gen: number;
  /** Symbol and served interval of the loaded window; null until it has loaded. */
  symbol: string | null;
  interval: ChartInterval | null;
  /** End (unix seconds) of the next older chunk: the oldest bar, or an empty chunk's start. */
  endSec: number;
  run: EmptyRun;
  stop: PagingStop;
  busy: boolean;
}

/** One older chunk's outcome. `done` ends the auto-continue loop. */
interface Step {
  done: boolean;
  stop: PagingStop;
  older: ChartCandle[];
}

const NO_RUN: EmptyRun = { chunks: 0, spanMs: 0 };

const blank = (key: string, loading: boolean): HistoryState => ({
  key,
  candles: [],
  servedInterval: null,
  source: null,
  loading,
  error: null,
  loadingOlder: false,
  olderStop: 'none',
  olderError: null,
});

function resetPaging(paging: Paging): number {
  paging.gen += 1;
  paging.symbol = null;
  paging.interval = null;
  paging.run = NO_RUN;
  paging.stop = 'none';
  paging.busy = false;
  return paging.gen;
}

/** Record one older chunk against the paging state and decide whether to keep going. */
function applyChunk(paging: Paging, w: ChartWindow, res: CandleResponse): Step {
  const endSec = w.toMs / 1000;
  const older = res.candles.filter((c) => c.time < endSec); // inclusive `to` repeats it
  paging.run = nextEmptyRun(paging.run, w, older);
  const stop = pagingStop(w.interval, res.interval, paging.run);
  paging.stop = stop;
  if (stop === 'interval-limit') return { done: true, stop, older: [] };
  if (older.length > 0) {
    paging.endSec = older.reduce((min, c) => Math.min(min, c.time), endSec);
    return { done: true, stop, older };
  }
  paging.endSec = w.fromMs / 1000;
  return { done: stop !== 'none', stop, older: [] };
}

/** Fetch older chunks until one has data, paging stops, or a request fails. */
async function pageBack(paging: Paging, set: SetHistory) {
  const { gen, symbol, interval } = paging;
  if (symbol === null || interval === null) return;
  for (;;) {
    const bars = paging.run.chunks > 0 ? SERVER_MAX_BARS : HISTORY_CHUNK_BARS;
    const w = previousChunkWindow(paging.endSec, interval, bars);
    let res: CandleResponse;
    try {
      res = await loadCandlesCached(symbol, w);
    } catch (err) {
      if (paging.gen !== gen) return;
      paging.busy = false;
      set((prev) => prev && { ...prev, loadingOlder: false, olderError: errorMessage(err) });
      return;
    }
    if (paging.gen !== gen) return;
    const step = applyChunk(paging, w, res);
    if (!step.done) continue;
    paging.busy = false;
    set((prev) => prev && {
      ...prev,
      loadingOlder: false,
      olderStop: step.stop,
      candles: step.older.length > 0 ? mergeCandles(step.older, prev.candles) : prev.candles,
    });
    return;
  }
}

export function useCandleHistory(
  symbol: string | null,
  initial: ChartWindow | null,
): CandleHistory {
  const fromMs = initial?.fromMs ?? null;
  const toMs = initial?.toMs ?? null;
  const interval = initial?.interval ?? null;
  const ready = symbol !== null && fromMs !== null && toMs !== null && interval !== null;
  const key = ready ? `${symbol}|${interval}|${fromMs}|${toMs}` : null;

  const [state, setState] = useState<HistoryState | null>(null);
  const pagingRef = useRef<Paging>({
    gen: 0, symbol: null, interval: null, endSec: 0, run: NO_RUN, stop: 'none', busy: false,
  });

  useEffect(() => {
    const paging = pagingRef.current;
    const gen = resetPaging(paging);
    if (symbol === null || fromMs === null || toMs === null || interval === null) return;
    const range: ChartWindow = { fromMs, toMs, interval };
    const stateKey = `${symbol}|${interval}|${fromMs}|${toMs}`;
    loadCandlesCached(symbol, range).then(
      (res) => {
        if (paging.gen !== gen) return;
        paging.symbol = symbol;
        paging.interval = res.interval;
        paging.endSec = res.candles[0]?.time ?? Math.floor(fromMs / 1000);
        const loaded = { candles: res.candles, servedInterval: res.interval, source: res.source };
        setState({ ...blank(stateKey, false), ...loaded });
      },
      (err) => {
        if (paging.gen !== gen) return;
        setState({ ...blank(stateKey, false), error: errorMessage(err) });
      },
    );
    return () => { resetPaging(paging); };
  }, [symbol, fromMs, toMs, interval]);

  const loadOlder = useCallback(() => {
    const paging = pagingRef.current;
    if (paging.interval === null || paging.busy || paging.stop !== 'none') return;
    paging.busy = true;
    setState((prev) => prev && { ...prev, loadingOlder: true, olderError: null });
    void pageBack(paging, setState);
  }, []);

  if (key === null) return { ...blank('', false), loadOlder };
  const current = state?.key === key ? state : blank(key, true);
  const { key: _key, ...history } = current;
  return { ...history, loadOlder };
}
