import { act, renderHook, waitFor } from '@testing-library/react';
import {
  fetchCandles,
  type CandleResponse,
  type ChartCandle,
} from '../../services/candleService';
import { previousChunkWindow, SERVER_MAX_BARS } from '../../utils/chartHistory';
import {
  INTERVAL_SECONDS,
  MINUTE_MS,
  type ChartInterval,
  type ChartWindow,
} from '../../utils/priceChartWindow';
import { useCandleHistory } from '../useCandleHistory';
import { clearCandleCache } from '../../services/candleCache';

jest.mock('../../services/candleService', () => ({ fetchCandles: jest.fn() }));

const mockFetch = fetchCandles as jest.MockedFunction<typeof fetchCandles>;

/** Monday 2026-11-30 10:00 UTC: 300 five-minute bars back reaches into the weekend. */
const T = Date.UTC(2026, 10, 30, 10, 0, 0);
const INITIAL: ChartWindow = { fromMs: T - 300 * 5 * MINUTE_MS, toMs: T, interval: '5min' };

const candle = (time: number, close = 1): ChartCandle => ({
  time,
  open: close,
  high: close,
  low: close,
  close,
});

/** Bars every `interval` from `fromSec` to `toSec`, both ends included (like the server). */
function bars(fromSec: number, toSec: number, interval: ChartInterval): ChartCandle[] {
  const step = INTERVAL_SECONDS[interval];
  const out: ChartCandle[] = [];
  for (let t = Math.ceil(fromSec / step) * step; t <= toSec; t += step) out.push(candle(t));
  return out;
}

const response = (candles: ChartCandle[], interval: ChartInterval = '5min'): CandleResponse => ({
  candles,
  interval,
  source: 'twelvedata',
});

/** A chunk response covering the whole window, inclusive `to` (repeats the boundary bar). */
const fullChunk = (w: ChartWindow) =>
  response(bars(w.fromMs / 1000, w.toMs / 1000, w.interval), w.interval);

/** A market-closed chunk: only the inclusive-`to` boundary bar comes back. */
const boundaryOnly = (w: ChartWindow) => response([candle(w.toMs / 1000)], w.interval);

const INITIAL_BARS = bars(INITIAL.fromMs / 1000, INITIAL.toMs / 1000, '5min');
const OLDEST = INITIAL_BARS[0].time;
/** The initial bars plus one full older chunk, its repeated boundary bar dropped. */
const WITH_ONE_CHUNK = INITIAL_BARS.length + 300;

const span = (w: ChartWindow) => w.toMs - w.fromMs;
const olderCalls = () => mockFetch.mock.calls.slice(1).map(([, w]) => w);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Mount with `initial` loaded; later fetches are answered by `older`. */
async function mountLoaded(older: (w: ChartWindow) => Promise<CandleResponse>) {
  mockFetch.mockImplementation(async (_s, w) =>
    w.toMs === INITIAL.toMs && w.fromMs === INITIAL.fromMs ? response(INITIAL_BARS) : older(w),
  );
  const view = renderHook(
    ({ symbol, initial }: { symbol: string | null; initial: ChartWindow | null }) =>
      useCandleHistory(symbol, initial),
    { initialProps: { symbol: 'EURUSD' as string | null, initial: INITIAL as ChartWindow | null } },
  );
  await waitFor(() => expect(view.result.current.loading).toBe(false));
  return view;
}

beforeEach(() => {
  mockFetch.mockReset();
  clearCandleCache();
});

describe('useCandleHistory: initial load', () => {
  it('is idle and does not fetch without a symbol or window', () => {
    const { result } = renderHook(() => useCandleHistory(null, INITIAL));
    expect(result.current.loading).toBe(false);
    expect(result.current.candles).toEqual([]);
    act(() => result.current.loadOlder());
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('loads the initial window and reports what was served', async () => {
    const { result } = await mountLoaded(async (w) => fullChunk(w));
    expect(mockFetch).toHaveBeenCalledWith('EURUSD', INITIAL);
    expect(result.current.candles).toEqual(INITIAL_BARS);
    expect(result.current.servedInterval).toBe('5min');
    expect(result.current.source).toBe('twelvedata');
    expect(result.current.error).toBeNull();
    expect(result.current.olderStop).toBe('none');
  });

  it('reports an initial load error', async () => {
    mockFetch.mockRejectedValue(new Error('Could not load price data'));
    const { result } = renderHook(() => useCandleHistory('EURUSD', INITIAL));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBe('Could not load price data');
    expect(result.current.candles).toEqual([]);
  });
});

describe('useCandleHistory: loadOlder', () => {
  it('prepends the previous 300-bar chunk, dropping the repeated boundary bar', async () => {
    const { result } = await mountLoaded(async (w) => fullChunk(w));
    act(() => result.current.loadOlder());
    await waitFor(() => expect(result.current.loadingOlder).toBe(false));

    expect(olderCalls()).toEqual([previousChunkWindow(OLDEST, '5min')]);
    const times = result.current.candles.map((c) => c.time);
    expect(times.length).toBe(WITH_ONE_CHUNK);
    expect(new Set(times).size).toBe(WITH_ONE_CHUNK);
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(times[300]).toBe(OLDEST);
    expect(result.current.olderStop).toBe('none');
  });

  it('steps over an empty weekend chunk to Friday, with a 2000-bar probe (Focus 1)', async () => {
    // First chunk returns only the boundary bar: it must count as empty, not as data.
    let n = 0;
    const { result } = await mountLoaded(async (w) => (n++ === 0 ? boundaryOnly(w) : fullChunk(w)));
    act(() => result.current.loadOlder());
    await waitFor(() => expect(result.current.loadingOlder).toBe(false));

    const [first, second] = olderCalls();
    expect(olderCalls()).toHaveLength(2);
    expect(first).toEqual(previousChunkWindow(OLDEST, '5min'));
    expect(second).toEqual(previousChunkWindow(first.fromMs / 1000, '5min', SERVER_MAX_BARS));
    expect(span(second)).toBe(2000 * 5 * MINUTE_MS);
    expect(result.current.candles[0].time).toBe(second.fromMs / 1000);
    expect(result.current.candles.length).toBeGreaterThan(300);
    expect(result.current.olderStop).toBe('none');
  });

  it('probes 2000 one-minute bars after an empty 300-bar chunk', async () => {
    const initial: ChartWindow = { fromMs: T - 300 * MINUTE_MS, toMs: T, interval: '1min' };
    let n = 0;
    mockFetch.mockImplementation(async (_s, w) => {
      if (w.toMs === T) return response(bars(w.fromMs / 1000, T / 1000, '1min'), '1min');
      return n++ === 0 ? response([], '1min') : fullChunk(w);
    });
    const { result } = renderHook(() => useCandleHistory('EURUSD', initial));
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.loadOlder());
    await waitFor(() => expect(result.current.loadingOlder).toBe(false));

    const [first, second] = olderCalls();
    expect(span(first)).toBe(300 * MINUTE_MS);
    expect(span(second)).toBe(2000 * MINUTE_MS);
    expect(second.toMs).toBe(first.fromMs);
  });

  it("stops as 'exhausted' after 3 empty chunks and makes no 4th call", async () => {
    const { result } = await mountLoaded(async (w) => boundaryOnly(w));
    act(() => result.current.loadOlder());
    await waitFor(() => expect(result.current.loadingOlder).toBe(false));

    expect(result.current.olderStop).toBe('exhausted');
    expect(olderCalls()).toHaveLength(3);
    expect(result.current.candles).toEqual(INITIAL_BARS);
    act(() => result.current.loadOlder());
    expect(olderCalls()).toHaveLength(3);
  });

  it("stops at 'interval-limit' without merging when the server serves 1h (Focus 2)", async () => {
    const { result } = await mountLoaded(async (w) =>
      response(bars(w.fromMs / 1000, w.toMs / 1000, '1h'), '1h'),
    );
    act(() => result.current.loadOlder());
    await waitFor(() => expect(result.current.loadingOlder).toBe(false));

    expect(result.current.olderStop).toBe('interval-limit');
    expect(result.current.candles).toEqual(INITIAL_BARS);
    act(() => result.current.loadOlder());
    expect(olderCalls()).toHaveLength(1);
  });

  it('pauses on a 429 with the server message and resumes on the next call (Focus 6)', async () => {
    const message = 'Too many chart requests. Try again in 30s.';
    let n = 0;
    const { result } = await mountLoaded(async (w) => {
      if (n++ === 0) throw new Error(message);
      return fullChunk(w);
    });
    act(() => result.current.loadOlder());
    await waitFor(() => expect(result.current.olderError).toBe(message));
    expect(result.current.loadingOlder).toBe(false);
    expect(result.current.olderStop).toBe('none');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(olderCalls()).toHaveLength(1);

    act(() => result.current.loadOlder());
    await waitFor(() => expect(result.current.candles.length).toBe(WITH_ONE_CHUNK));
    expect(result.current.olderError).toBeNull();
    expect(olderCalls()).toHaveLength(2);
    expect(olderCalls()[1]).toEqual(olderCalls()[0]);
  });

  it('keeps one older request in flight at a time', async () => {
    const gate = deferred<CandleResponse>();
    const { result } = await mountLoaded(() => gate.promise);
    act(() => result.current.loadOlder());
    expect(result.current.loadingOlder).toBe(true);
    act(() => result.current.loadOlder());
    act(() => result.current.loadOlder());
    expect(olderCalls()).toHaveLength(1);
    await act(async () => gate.resolve(fullChunk(olderCalls()[0])));
    await waitFor(() => expect(result.current.loadingOlder).toBe(false));
    expect(result.current.candles.length).toBe(WITH_ONE_CHUNK);
  });

  it('discards a late older chunk after the symbol changes', async () => {
    const gate = deferred<CandleResponse>();
    const { result, rerender } = await mountLoaded(() => gate.promise);
    act(() => result.current.loadOlder());
    const lateWindow = olderCalls()[0];

    mockFetch.mockImplementation(async () => response([candle(OLDEST, 7)]));
    rerender({ symbol: 'GBPUSD', initial: INITIAL });
    await waitFor(() => expect(result.current.candles).toEqual([candle(OLDEST, 7)]));

    await act(async () => gate.resolve(fullChunk(lateWindow)));
    expect(result.current.candles).toEqual([candle(OLDEST, 7)]);
    expect(result.current.loadingOlder).toBe(false);
    expect(result.current.olderStop).toBe('none');
  });
});
