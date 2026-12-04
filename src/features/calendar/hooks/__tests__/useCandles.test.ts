import { act, renderHook, waitFor } from '@testing-library/react';
import { fetchCandles, type CandleResponse } from '../../services/candleService';
import type { ChartWindow } from '../../utils/priceChartWindow';
import { clearCandleCache, useCandles } from '../useCandles';

jest.mock('../../services/candleService', () => ({ fetchCandles: jest.fn() }));

const mockFetch = fetchCandles as jest.MockedFunction<typeof fetchCandles>;

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 4, 12, 0, 0);

/** Distinct windows per `n`; `endedAgoMs` is how long before NOW the window ends. */
const makeWindow = (endedAgoMs: number, n = 0): ChartWindow => ({
  fromMs: NOW - endedAgoMs - 2 * HOUR - n * MIN,
  toMs: NOW - endedAgoMs,
  interval: '5min',
});

const makeResponse = (w: ChartWindow): CandleResponse => ({
  candles: [{ time: Math.floor(w.fromMs / 1000), open: 1, high: 2, low: 0.5, close: 1.5 }],
  interval: w.interval,
  source: 'twelvedata',
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let now = NOW;

beforeEach(() => {
  now = NOW;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  mockFetch.mockImplementation(async (_symbol, w) => makeResponse(w));
  clearCandleCache();
});

afterEach(() => {
  jest.restoreAllMocks();
});

/** Mount, wait for the load to settle, unmount: a "view" of one chart window. */
async function view(symbol: string, w: ChartWindow) {
  const { result, unmount } = renderHook(() => useCandles(symbol, w));
  await waitFor(() => expect(result.current.loading).toBe(false));
  unmount();
  return result.current;
}

describe('useCandles: idle', () => {
  it('does not fetch for a null symbol', () => {
    const { result } = renderHook(() => useCandles(null, makeWindow(DAY * 2)));
    expect(result.current).toEqual({ data: null, loading: false, error: null });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('does not fetch for a null window', () => {
    const { result } = renderHook(() => useCandles('EURUSD', null));
    expect(result.current).toEqual({ data: null, loading: false, error: null });
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe('useCandles: loading', () => {
  it('reports loading, then the candles', async () => {
    const w = makeWindow(DAY * 2);
    const { result } = renderHook(() => useCandles('EURUSD', w));
    expect(result.current).toEqual({ data: null, loading: true, error: null });

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current).toEqual({ data: makeResponse(w), loading: false, error: null });
    expect(mockFetch).toHaveBeenCalledWith('EURUSD', w);
  });

  it('surfaces the error message and does not cache it', async () => {
    const w = makeWindow(DAY * 2);
    mockFetch.mockRejectedValueOnce(new Error('Too many chart requests. Try again in 12s.'));

    const failed = await view('EURUSD', w);
    expect(failed).toEqual({
      data: null,
      loading: false,
      error: 'Too many chart requests. Try again in 12s.',
    });

    const retried = await view('EURUSD', w);
    expect(retried.data).toEqual(makeResponse(w));
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('does not refetch when a caller passes an equal but new window object', async () => {
    const w = makeWindow(DAY * 2);
    const { result, rerender } = renderHook(
      ({ window }) => useCandles('EURUSD', window),
      { initialProps: { window: w } },
    );
    await waitFor(() => expect(result.current.loading).toBe(false));

    rerender({ window: { ...w } });
    expect(result.current.loading).toBe(false);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

describe('useCandles: cache', () => {
  it('serves a second mount of the same key from the cache with no loading flash', async () => {
    const w = makeWindow(DAY * 2);
    await view('EURUSD', w);

    const { result } = renderHook(() => useCandles('EURUSD', w));
    expect(result.current).toEqual({ data: makeResponse(w), loading: false, error: null });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('keys on symbol, interval and both window edges', async () => {
    const w = makeWindow(DAY * 2);
    await view('EURUSD', w);
    await view('GBPUSD', w);
    await view('EURUSD', { ...w, interval: '15min' });
    await view('EURUSD', { ...w, fromMs: w.fromMs - 1 });
    await view('EURUSD', { ...w, toMs: w.toMs - 1 });
    expect(mockFetch).toHaveBeenCalledTimes(5);
  });

  it('shares one request between components that ask for the same window at once', async () => {
    const w = makeWindow(DAY * 2);
    const pending = deferred<CandleResponse>();
    mockFetch.mockReturnValueOnce(pending.promise);

    const { result: first } = renderHook(() => useCandles('EURUSD', w));
    const { result: second } = renderHook(() => useCandles('EURUSD', w));
    expect(mockFetch).toHaveBeenCalledTimes(1);

    await act(async () => pending.resolve(makeResponse(w)));
    expect(first.current.data).toEqual(makeResponse(w));
    expect(second.current.data).toEqual(makeResponse(w));
  });

  it('shares a failure between concurrent askers, then lets the next ask retry', async () => {
    const w = makeWindow(DAY * 2);
    const pending = deferred<CandleResponse>();
    mockFetch.mockReturnValueOnce(pending.promise);

    const { result: first } = renderHook(() => useCandles('EURUSD', w));
    const { result: second } = renderHook(() => useCandles('EURUSD', w));
    await act(async () => pending.reject(new Error('Price data unavailable')));
    expect(first.current.error).toBe('Price data unavailable');
    expect(second.current.error).toBe('Price data unavailable');

    const retried = await view('EURUSD', w);
    expect(retried.error).toBeNull();
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  describe('expiry', () => {
    it('refetches a window that ended within the last 24 h once 60 s have passed', async () => {
      const w = makeWindow(HOUR);
      await view('EURUSD', w);

      now += 59_000;
      await view('EURUSD', w);
      expect(mockFetch).toHaveBeenCalledTimes(1);

      now += 2_000;
      await view('EURUSD', w);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('never expires a window that ended more than 24 h before it was fetched', async () => {
      const w = makeWindow(DAY + MIN);
      await view('EURUSD', w);

      now += 30 * DAY;
      await view('EURUSD', w);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('refetches a window recent when fetched, even once it ages past 24 h', async () => {
      // The last bar of this response was still forming; it must not become permanent.
      const w = makeWindow(HOUR);
      await view('EURUSD', w);

      now += 2 * DAY;
      await view('EURUSD', w);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });
  });

  describe('size limit', () => {
    const fill = async (count: number) => {
      for (let n = 0; n < count; n += 1) await view('EURUSD', makeWindow(DAY * 2, n));
    };

    it('keeps 50 entries and evicts the least recently used one beyond that', async () => {
      await fill(50);
      expect(mockFetch).toHaveBeenCalledTimes(50);

      await view('EURUSD', makeWindow(DAY * 2, 0)); // touch the oldest: now most recent
      expect(mockFetch).toHaveBeenCalledTimes(50);

      await view('EURUSD', makeWindow(DAY * 2, 50)); // 51st entry evicts window 1
      expect(mockFetch).toHaveBeenCalledTimes(51);

      await view('EURUSD', makeWindow(DAY * 2, 0));
      expect(mockFetch).toHaveBeenCalledTimes(51); // survived
      await view('EURUSD', makeWindow(DAY * 2, 1));
      expect(mockFetch).toHaveBeenCalledTimes(52); // evicted, so refetched
    });
  });
});

describe('useCandles: stale responses', () => {
  it('ignores the late response of an earlier key after the key changes', async () => {
    const first = makeWindow(DAY * 2, 0);
    const second = makeWindow(DAY * 2, 1);
    const firstPending = deferred<CandleResponse>();
    const secondPending = deferred<CandleResponse>();
    mockFetch.mockReturnValueOnce(firstPending.promise).mockReturnValueOnce(secondPending.promise);

    const { result, rerender } = renderHook(({ w }) => useCandles('EURUSD', w), {
      initialProps: { w: first },
    });
    rerender({ w: second });
    expect(result.current).toEqual({ data: null, loading: true, error: null });

    await act(async () => secondPending.resolve(makeResponse(second)));
    expect(result.current.data).toEqual(makeResponse(second));

    await act(async () => firstPending.resolve(makeResponse(first)));
    expect(result.current).toEqual({ data: makeResponse(second), loading: false, error: null });
  });

  it('ignores a late error of an earlier key', async () => {
    const first = makeWindow(DAY * 2, 0);
    const second = makeWindow(DAY * 2, 1);
    const firstPending = deferred<CandleResponse>();
    mockFetch.mockReturnValueOnce(firstPending.promise);

    const { result, rerender } = renderHook(({ w }) => useCandles('EURUSD', w), {
      initialProps: { w: first },
    });
    rerender({ w: second });
    await waitFor(() => expect(result.current.data).toEqual(makeResponse(second)));

    await act(async () => firstPending.reject(new Error('late failure')));
    expect(result.current.error).toBeNull();
    expect(result.current.data).toEqual(makeResponse(second));
  });

  it('keeps the current key\'s error when an earlier key\'s response lands late', async () => {
    const first = makeWindow(DAY * 2, 0);
    const second = makeWindow(DAY * 2, 1);
    const firstPending = deferred<CandleResponse>();
    mockFetch
      .mockReturnValueOnce(firstPending.promise)
      .mockRejectedValueOnce(new Error('Price data unavailable'));

    const { result, rerender } = renderHook(({ w }) => useCandles('EURUSD', w), {
      initialProps: { w: first },
    });
    rerender({ w: second });
    await waitFor(() => expect(result.current.error).toBe('Price data unavailable'));

    await act(async () => firstPending.resolve(makeResponse(first)));
    expect(result.current).toEqual({ data: null, loading: false, error: 'Price data unavailable' });
  });

  it('drops to idle when the symbol becomes null, ignoring the in-flight response', async () => {
    const w = makeWindow(DAY * 2);
    const pending = deferred<CandleResponse>();
    mockFetch.mockReturnValueOnce(pending.promise);

    const { result, rerender } = renderHook(({ symbol }) => useCandles(symbol, w), {
      initialProps: { symbol: 'EURUSD' as string | null },
    });
    rerender({ symbol: null });
    expect(result.current).toEqual({ data: null, loading: false, error: null });

    await act(async () => pending.resolve(makeResponse(w)));
    expect(result.current).toEqual({ data: null, loading: false, error: null });
  });

  it('ignores a response that lands after unmount, but still caches it', async () => {
    const w = makeWindow(DAY * 2);
    const pending = deferred<CandleResponse>();
    mockFetch.mockReturnValueOnce(pending.promise);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    const { unmount } = renderHook(() => useCandles('EURUSD', w));
    unmount();
    await act(async () => pending.resolve(makeResponse(w)));
    expect(errorSpy).not.toHaveBeenCalled();

    const next = await view('EURUSD', w);
    expect(next.data).toEqual(makeResponse(w));
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});
