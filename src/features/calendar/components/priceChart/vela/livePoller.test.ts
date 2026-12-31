import type { OHLCV } from '@luxalgo/vela';
import { POLL_MS, startLivePoller } from './livePoller';

const bar = (time: number): OHLCV => ({ time, open: 1, high: 2, low: 0, close: 1.5 });

/** Let the awaited fetch inside a tick settle. */
const flush = () => new Promise((resolve) => jest.requireActual('timers').setImmediate(resolve));

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe('startLivePoller', () => {
  it('fetches every POLL_MS and hands each bar over in order', async () => {
    const onBar = jest.fn();
    const fetchLatest = jest.fn(async () => [bar(1), bar(2)]);
    startLivePoller({ fetchLatest, onBar, isHidden: () => false });
    jest.advanceTimersByTime(POLL_MS);
    await flush();
    expect(onBar.mock.calls.map(([b]) => b.time)).toEqual([1, 2]);
  });

  it('never overlaps requests: the next poll waits for the current one', async () => {
    const fetchLatest = jest.fn(() => new Promise<OHLCV[]>(() => {}));
    startLivePoller({ fetchLatest, onBar: jest.fn(), isHidden: () => false });
    jest.advanceTimersByTime(POLL_MS * 4);
    await flush();
    expect(fetchLatest).toHaveBeenCalledTimes(1);
  });

  it('skips the fetch while the tab is hidden, and keeps ticking', async () => {
    let hidden = true;
    const fetchLatest = jest.fn(async () => [bar(1)]);
    startLivePoller({ fetchLatest, onBar: jest.fn(), isHidden: () => hidden });
    jest.advanceTimersByTime(POLL_MS);
    await flush();
    expect(fetchLatest).not.toHaveBeenCalled();
    hidden = false;
    jest.advanceTimersByTime(POLL_MS);
    await flush();
    expect(fetchLatest).toHaveBeenCalledTimes(1);
  });

  it('a failed poll is retried on the next tick', async () => {
    const fetchLatest = jest
      .fn()
      .mockRejectedValueOnce(new Error('429'))
      .mockResolvedValueOnce([bar(7)]);
    const onBar = jest.fn();
    startLivePoller({ fetchLatest, onBar, isHidden: () => false });
    jest.advanceTimersByTime(POLL_MS);
    await flush();
    jest.advanceTimersByTime(POLL_MS);
    await flush();
    expect(onBar).toHaveBeenCalledWith(bar(7));
  });

  it('stop ends polling and drops a result that lands afterwards', async () => {
    let resolve: (bars: OHLCV[]) => void = () => {};
    const fetchLatest = jest.fn(() => new Promise<OHLCV[]>((r) => { resolve = r; }));
    const onBar = jest.fn();
    const stop = startLivePoller({ fetchLatest, onBar, isHidden: () => false });
    jest.advanceTimersByTime(POLL_MS);
    stop();
    resolve([bar(1)]);
    await flush();
    jest.advanceTimersByTime(POLL_MS * 3);
    expect([onBar.mock.calls.length, fetchLatest.mock.calls.length]).toEqual([0, 1]);
  });
});
