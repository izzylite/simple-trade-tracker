import type { ChartWindow } from '../../utils/priceChartWindow';
import { fetchCandles, type CandleResponse } from '../candleService';
import { clearCandleCache, errorMessage, loadCandlesCached } from '../candleCache';

jest.mock('../candleService', () => ({ fetchCandles: jest.fn() }));

const mockFetch = fetchCandles as jest.MockedFunction<typeof fetchCandles>;

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 4, 12, 0, 0);

/** Distinct windows per `n`; `endedAgoMs` is how long before NOW the window ended. */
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

describe('loadCandlesCached: loading', () => {
  it('fetches the window and returns the response', async () => {
    const w = makeWindow(DAY * 2);
    await expect(loadCandlesCached('EURUSD', w)).resolves.toEqual(makeResponse(w));
    expect(mockFetch).toHaveBeenCalledWith('EURUSD', w);
  });

  it('rejects with the fetch error and does not cache it', async () => {
    const w = makeWindow(DAY * 2);
    mockFetch.mockRejectedValueOnce(new Error('Too many chart requests. Try again in 12s.'));

    await expect(loadCandlesCached('EURUSD', w)).rejects.toThrow(
      'Too many chart requests. Try again in 12s.'
    );

    await expect(loadCandlesCached('EURUSD', w)).resolves.toEqual(makeResponse(w));
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('does not refetch when a caller passes an equal but new window object', async () => {
    const w = makeWindow(DAY * 2);
    await loadCandlesCached('EURUSD', w);
    await loadCandlesCached('EURUSD', { ...w });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

describe('loadCandlesCached: cache', () => {
  it('serves a repeat ask for the same key from the cache', async () => {
    const w = makeWindow(DAY * 2);
    await loadCandlesCached('EURUSD', w);

    await expect(loadCandlesCached('EURUSD', w)).resolves.toEqual(makeResponse(w));
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('keys on symbol, interval and both window edges', async () => {
    const w = makeWindow(DAY * 2);
    await loadCandlesCached('EURUSD', w);
    await loadCandlesCached('GBPUSD', w);
    await loadCandlesCached('EURUSD', { ...w, interval: '15min' });
    await loadCandlesCached('EURUSD', { ...w, fromMs: w.fromMs - 1 });
    await loadCandlesCached('EURUSD', { ...w, toMs: w.toMs - 1 });
    expect(mockFetch).toHaveBeenCalledTimes(5);
  });

  it('shares one request between callers that ask for the same window at once', async () => {
    const w = makeWindow(DAY * 2);
    const pending = deferred<CandleResponse>();
    mockFetch.mockReturnValueOnce(pending.promise);

    const first = loadCandlesCached('EURUSD', w);
    const second = loadCandlesCached('EURUSD', w);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    pending.resolve(makeResponse(w));
    await expect(first).resolves.toEqual(makeResponse(w));
    await expect(second).resolves.toEqual(makeResponse(w));
  });

  it('shares a failure between concurrent askers, then lets the next ask retry', async () => {
    const w = makeWindow(DAY * 2);
    const pending = deferred<CandleResponse>();
    mockFetch.mockReturnValueOnce(pending.promise);

    const first = loadCandlesCached('EURUSD', w);
    const second = loadCandlesCached('EURUSD', w);
    pending.reject(new Error('Price data unavailable'));
    await expect(first).rejects.toThrow('Price data unavailable');
    await expect(second).rejects.toThrow('Price data unavailable');

    await expect(loadCandlesCached('EURUSD', w)).resolves.toEqual(makeResponse(w));
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  describe('expiry', () => {
    it('refetches a window that ended within the last 24 h once 60 s have passed', async () => {
      const w = makeWindow(HOUR);
      await loadCandlesCached('EURUSD', w);

      now += 59_000;
      await loadCandlesCached('EURUSD', w);
      expect(mockFetch).toHaveBeenCalledTimes(1);

      now += 2_000;
      await loadCandlesCached('EURUSD', w);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('never expires a window that ended more than 24 h before it was fetched', async () => {
      const w = makeWindow(DAY + MIN);
      await loadCandlesCached('EURUSD', w);

      now += 30 * DAY;
      await loadCandlesCached('EURUSD', w);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('refetches a window recent when fetched, even once it ages past 24 h', async () => {
      // The last bar of this response was still forming; it must not become permanent.
      const w = makeWindow(HOUR);
      await loadCandlesCached('EURUSD', w);

      now += 2 * DAY;
      await loadCandlesCached('EURUSD', w);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });
  });

  describe('size limit', () => {
    const fill = async (count: number) => {
      for (let n = 0; n < count; n += 1) await loadCandlesCached('EURUSD', makeWindow(DAY * 2, n));
    };

    it('keeps 50 entries and evicts the least recently used one beyond that', async () => {
      await fill(50);
      expect(mockFetch).toHaveBeenCalledTimes(50);

      await loadCandlesCached('EURUSD', makeWindow(DAY * 2, 0)); // touch the oldest
      expect(mockFetch).toHaveBeenCalledTimes(50);

      await loadCandlesCached('EURUSD', makeWindow(DAY * 2, 50)); // 51st entry evicts window 1
      expect(mockFetch).toHaveBeenCalledTimes(51);

      await loadCandlesCached('EURUSD', makeWindow(DAY * 2, 0));
      expect(mockFetch).toHaveBeenCalledTimes(51); // survived
      await loadCandlesCached('EURUSD', makeWindow(DAY * 2, 1));
      expect(mockFetch).toHaveBeenCalledTimes(52); // evicted, so refetched
    });
  });
});

describe('errorMessage', () => {
  it('reads an Error message and stringifies anything else', () => {
    expect(errorMessage(new Error('boom'))).toBe('boom');
    expect(errorMessage('plain')).toBe('plain');
  });
});
