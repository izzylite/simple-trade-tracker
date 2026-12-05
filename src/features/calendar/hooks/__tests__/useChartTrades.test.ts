import { act, renderHook, waitFor } from '@testing-library/react';
import type { Trade } from '../../types/dualWrite';
import { getTradeRepository } from '../../services/calendarService';
import { useChartTrades } from '../useChartTrades';

jest.mock('../../services/calendarService', () => ({ getTradeRepository: jest.fn() }));

const mockGetChartTrades = jest.fn();

const DAY = 24 * 60 * 60 * 1000;
const FROM = Date.UTC(2026, 11, 1);
const TO = Date.UTC(2026, 11, 4);

const makeChartTrade = (id: string, overrides: Partial<Trade> = {}): Trade =>
  ({
    id,
    calendar_id: 'cal-1',
    amount: 10,
    trade_type: 'win',
    trade_date: new Date(FROM),
    entry_time: new Date(FROM + 1000),
    ...overrides,
  }) as Trade;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type Args = {
  calendarId: string | null;
  symbol: string | null;
  fromMs: number | null;
  toMs: number | null;
};
const baseArgs: Args = { calendarId: 'cal-1', symbol: 'EURUSD', fromMs: FROM, toMs: TO };
const render = (initialProps: Args = baseArgs) =>
  renderHook((p: Args) => useChartTrades(p.calendarId, p.symbol, p.fromMs, p.toMs), {
    initialProps,
  });

beforeEach(() => {
  mockGetChartTrades.mockReset();
  mockGetChartTrades.mockResolvedValue([]);
  (getTradeRepository as jest.Mock).mockReturnValue({ getChartTrades: mockGetChartTrades });
});

describe('useChartTrades: idle', () => {
  it.each([
    ['calendarId', { calendarId: null }],
    ['symbol', { symbol: null }],
    ['fromMs', { fromMs: null }],
    ['toMs', { toMs: null }],
  ])('does not query while %s is null', (_name, patch) => {
    const { result } = render({ ...baseArgs, ...patch });
    expect(result.current).toEqual({ trades: [], error: null });
    expect(mockGetChartTrades).not.toHaveBeenCalled();
  });
});

describe('useChartTrades: query', () => {
  it('queries with the calendar, symbol and range, then returns the trades', async () => {
    const trades = [makeChartTrade('t1')];
    mockGetChartTrades.mockResolvedValueOnce(trades);

    const { result } = render();
    await waitFor(() => expect(result.current.trades).toBe(trades));

    expect(mockGetChartTrades).toHaveBeenCalledTimes(1);
    const [calendarId, symbol, from, to] = mockGetChartTrades.mock.calls[0];
    expect(calendarId).toBe('cal-1');
    expect(symbol).toBe('EURUSD');
    expect(from).toEqual(new Date(FROM));
    expect(to).toEqual(new Date(TO));
    expect(result.current.error).toBeNull();
  });

  it("uses the trade's own calendar and the loaded range, not the page's month", async () => {
    // A trade opened from Performance: another calendar, a month the calendar page is not on.
    const otherFrom = Date.UTC(2025, 7, 10);
    const otherTo = Date.UTC(2025, 7, 20);
    const { result } = render({
      calendarId: 'cal-from-performance',
      symbol: 'GBPUSD',
      fromMs: otherFrom,
      toMs: otherTo,
    });
    await waitFor(() => expect(mockGetChartTrades).toHaveBeenCalledTimes(1));

    expect(mockGetChartTrades).toHaveBeenCalledWith(
      'cal-from-performance',
      'GBPUSD',
      new Date(otherFrom),
      new Date(otherTo)
    );
    await act(async () => undefined);
    expect(result.current.error).toBeNull();
  });

  it('does not requery on a rerender with the same inputs', async () => {
    const { result, rerender } = render();
    await waitFor(() => expect(mockGetChartTrades).toHaveBeenCalledTimes(1));
    await act(async () => undefined);

    rerender({ ...baseArgs });
    expect(mockGetChartTrades).toHaveBeenCalledTimes(1);
    expect(result.current.error).toBeNull();
  });
});

describe('useChartTrades: range growth', () => {
  it('requeries when fromMs moves earlier and keeps the old trades while it loads', async () => {
    const first = [makeChartTrade('t1')];
    const second = [makeChartTrade('t0'), makeChartTrade('t1')];
    const pending = deferred<Trade[]>();
    mockGetChartTrades.mockResolvedValueOnce(first).mockReturnValueOnce(pending.promise);

    const { result, rerender } = render();
    await waitFor(() => expect(result.current.trades).toBe(first));

    rerender({ ...baseArgs, fromMs: FROM - 30 * DAY });
    expect(mockGetChartTrades).toHaveBeenCalledTimes(2);
    expect(mockGetChartTrades.mock.calls[1][2]).toEqual(new Date(FROM - 30 * DAY));
    expect(result.current.trades).toBe(first); // no flicker while the wider query runs

    await act(async () => pending.resolve(second));
    expect(result.current.trades).toBe(second);
  });

  it('requeries when toMs moves later', async () => {
    const { rerender } = render();
    await waitFor(() => expect(mockGetChartTrades).toHaveBeenCalledTimes(1));

    rerender({ ...baseArgs, toMs: TO + 2 * DAY });
    await waitFor(() => expect(mockGetChartTrades).toHaveBeenCalledTimes(2));
    expect(mockGetChartTrades.mock.calls[1][3]).toEqual(new Date(TO + 2 * DAY));
  });

  it('ignores a late response for an earlier range', async () => {
    const early = deferred<Trade[]>();
    const wide = [makeChartTrade('wide')];
    mockGetChartTrades.mockReturnValueOnce(early.promise).mockResolvedValueOnce(wide);

    const { result, rerender } = render();
    rerender({ ...baseArgs, fromMs: FROM - 30 * DAY });
    await waitFor(() => expect(result.current.trades).toBe(wide));

    await act(async () => early.resolve([makeChartTrade('stale')]));
    expect(result.current.trades).toBe(wide);
  });
});

describe('useChartTrades: scope changes', () => {
  it('ignores a stale response after the symbol changes', async () => {
    const eurusd = deferred<Trade[]>();
    const gbpusd = deferred<Trade[]>();
    mockGetChartTrades.mockReturnValueOnce(eurusd.promise).mockReturnValueOnce(gbpusd.promise);

    const { result, rerender } = render();
    rerender({ ...baseArgs, symbol: 'GBPUSD' });

    const gbpTrades = [makeChartTrade('gbp')];
    await act(async () => gbpusd.resolve(gbpTrades));
    expect(result.current.trades).toBe(gbpTrades);

    await act(async () => eurusd.resolve([makeChartTrade('eur')]));
    expect(result.current.trades).toBe(gbpTrades);
    expect(result.current.error).toBeNull();
  });

  it('does not show the previous symbol\'s trades while the new symbol loads', async () => {
    const eurTrades = [makeChartTrade('eur')];
    const pending = deferred<Trade[]>();
    mockGetChartTrades.mockResolvedValueOnce(eurTrades).mockReturnValueOnce(pending.promise);

    const { result, rerender } = render();
    await waitFor(() => expect(result.current.trades).toBe(eurTrades));

    rerender({ ...baseArgs, symbol: 'GBPUSD' });
    expect(result.current.trades).toEqual([]);
    await act(async () => pending.resolve([]));
  });

  it('does not show another calendar\'s trades while the new calendar loads', async () => {
    const calOne = [makeChartTrade('one')];
    const pending = deferred<Trade[]>();
    mockGetChartTrades.mockResolvedValueOnce(calOne).mockReturnValueOnce(pending.promise);

    const { result, rerender } = render();
    await waitFor(() => expect(result.current.trades).toBe(calOne));

    rerender({ ...baseArgs, calendarId: 'cal-2' });
    expect(result.current.trades).toEqual([]);
    await act(async () => pending.resolve([]));
  });

  it('drops to idle when the symbol becomes null, ignoring the in-flight response', async () => {
    const pending = deferred<Trade[]>();
    mockGetChartTrades.mockReturnValueOnce(pending.promise);

    const { result, rerender } = render();
    rerender({ ...baseArgs, symbol: null });
    await act(async () => pending.resolve([makeChartTrade('late')]));

    expect(result.current).toEqual({ trades: [], error: null });
  });
});

describe('useChartTrades: errors', () => {
  it('surfaces a user-facing message and keeps the trades already shown', async () => {
    const first = [makeChartTrade('t1')];
    mockGetChartTrades
      .mockResolvedValueOnce(first)
      .mockRejectedValueOnce({ message: 'connection reset', code: 'PGRST000' });

    const { result, rerender } = render();
    await waitFor(() => expect(result.current.trades).toBe(first));

    rerender({ ...baseArgs, fromMs: FROM - 30 * DAY });
    await waitFor(() => expect(result.current.error).not.toBeNull());
    expect(result.current.trades).toBe(first);
    expect(result.current.error).not.toBe('[object Object]');
  });

  it('clears the error as soon as the next range starts loading', async () => {
    const pending = deferred<Trade[]>();
    mockGetChartTrades
      .mockRejectedValueOnce(new Error('boom'))
      .mockReturnValueOnce(pending.promise);

    const { result, rerender } = render();
    await waitFor(() => expect(result.current.error).not.toBeNull());

    rerender({ ...baseArgs, fromMs: FROM - 30 * DAY });
    expect(result.current.error).toBeNull();
    await act(async () => pending.resolve([]));
  });

  it('does not report an earlier range\'s late error', async () => {
    const early = deferred<Trade[]>();
    mockGetChartTrades.mockReturnValueOnce(early.promise).mockResolvedValueOnce([]);

    const { result, rerender } = render();
    rerender({ ...baseArgs, fromMs: FROM - 30 * DAY });
    await waitFor(() => expect(mockGetChartTrades).toHaveBeenCalledTimes(2));
    await act(async () => early.reject(new Error('late failure')));

    expect(result.current.error).toBeNull();
  });
});

describe('useChartTrades: unmount', () => {
  it('ignores a response that lands after unmount (no state update warning)', async () => {
    const pending = deferred<Trade[]>();
    mockGetChartTrades.mockReturnValueOnce(pending.promise);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    const { unmount } = render();
    unmount();
    await act(async () => pending.resolve([makeChartTrade('late')]));

    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});
