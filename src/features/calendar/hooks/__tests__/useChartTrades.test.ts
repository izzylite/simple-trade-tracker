import { act, renderHook, waitFor } from '@testing-library/react';
import type { Trade } from '../../types/dualWrite';
import { getTradeRepository } from '../../services/calendarService';
import { useChartTrades } from '../useChartTrades';

jest.mock('../../services/calendarService', () => ({ getTradeRepository: jest.fn() }));

const mockGetChartTrades = jest.fn();

const DAY = 24 * 60 * 60 * 1000;
const FROM = Date.UTC(2026, 11, 1);
const TO = Date.UTC(2026, 11, 4);
const EARLIER = FROM - 10 * DAY;
const EARLIEST = FROM - 20 * DAY;
const LATER = TO + 10 * DAY;

/** A lean chart trade; `at` is its trade_date. */
const makeChartTrade = (id: string, at = FROM, overrides: Partial<Trade> = {}): Trade =>
  ({
    id,
    calendar_id: 'cal-1',
    amount: 10,
    trade_type: 'win',
    trade_date: new Date(at),
    entry_time: new Date(at + 1000),
    ...overrides,
  }) as Trade;

const ids = (trades: Trade[]) => trades.map((t) => t.id);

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

/** The repository call `n` (0-based) as [calendarId, symbol, from, to] in ms, signal apart. */
const callAt = (n: number) => {
  const [calendarId, symbol, from, to] = mockGetChartTrades.mock.calls[n];
  return [calendarId, symbol, from.getTime(), to.getTime()];
};
const signalAt = (n: number): AbortSignal => mockGetChartTrades.mock.calls[n][4];

/** Mount and let the first range load with `first`. */
async function loaded(first: Trade[] = [makeChartTrade('t1')]) {
  mockGetChartTrades.mockResolvedValueOnce(first);
  const view = render();
  await waitFor(() => expect(ids(view.result.current.trades)).toEqual(ids(first)));
  return view;
}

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

describe('useChartTrades: first load', () => {
  it('queries with the calendar, symbol and range, then returns the trades', async () => {
    const trades = [makeChartTrade('t1')];
    mockGetChartTrades.mockResolvedValueOnce(trades);

    const { result } = render();
    await waitFor(() => expect(ids(result.current.trades)).toEqual(['t1']));

    expect(mockGetChartTrades).toHaveBeenCalledTimes(1);
    expect(mockGetChartTrades).toHaveBeenCalledWith(
      'cal-1',
      'EURUSD',
      new Date(FROM),
      new Date(TO),
      expect.any(AbortSignal)
    );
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
      new Date(otherTo),
      expect.any(AbortSignal)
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

describe('useChartTrades: range growth fetches only the new edges', () => {
  it('growing left fetches only [newFrom, oldFrom], keeping old trades meanwhile', async () => {
    const { result, rerender } = await loaded();
    const edge = deferred<Trade[]>();
    mockGetChartTrades.mockReturnValueOnce(edge.promise);

    rerender({ ...baseArgs, fromMs: EARLIER });
    expect(mockGetChartTrades).toHaveBeenCalledTimes(2);
    expect(callAt(1)).toEqual(['cal-1', 'EURUSD', EARLIER, FROM]);
    expect(ids(result.current.trades)).toEqual(['t1']); // no marker flicker

    await act(async () => edge.resolve([makeChartTrade('t0', EARLIER)]));
    expect(ids(result.current.trades)).toEqual(['t0', 't1']);
  });

  it('growing right fetches only [oldTo, newTo]', async () => {
    const { result, rerender } = await loaded();
    mockGetChartTrades.mockResolvedValueOnce([makeChartTrade('t2', TO)]);

    rerender({ ...baseArgs, toMs: LATER });
    expect(mockGetChartTrades).toHaveBeenCalledTimes(2);
    expect(callAt(1)).toEqual(['cal-1', 'EURUSD', TO, LATER]);
    await waitFor(() => expect(ids(result.current.trades)).toEqual(['t1', 't2']));
  });

  it('growing on both sides fetches both edges', async () => {
    const { result, rerender } = await loaded();
    const left = deferred<Trade[]>();
    const right = deferred<Trade[]>();
    mockGetChartTrades.mockReturnValueOnce(left.promise).mockReturnValueOnce(right.promise);

    rerender({ ...baseArgs, fromMs: EARLIER, toMs: LATER });
    expect(mockGetChartTrades).toHaveBeenCalledTimes(3);
    expect(callAt(1)).toEqual(['cal-1', 'EURUSD', EARLIER, FROM]);
    expect(callAt(2)).toEqual(['cal-1', 'EURUSD', TO, LATER]);

    await act(async () => right.resolve([makeChartTrade('t2', TO)]));
    await act(async () => left.resolve([makeChartTrade('t0', EARLIER)]));
    expect(ids(result.current.trades)).toEqual(['t0', 't1', 't2']);
  });

  it('dedupes by id the rows the widened edge query returns again', async () => {
    const { result, rerender } = await loaded([makeChartTrade('t1'), makeChartTrade('t2', TO)]);
    // The repository widens every query by a day, so the edge overlaps what is loaded.
    mockGetChartTrades.mockResolvedValueOnce([
      makeChartTrade('t0', EARLIER),
      makeChartTrade('t1'),
    ]);

    rerender({ ...baseArgs, fromMs: EARLIER });
    await waitFor(() => expect(ids(result.current.trades)).toEqual(['t0', 't1', 't2']));
    expect(result.current.trades).toHaveLength(3);
  });

  it('keeps the merged trades in trade_date order whichever edge lands first', async () => {
    const { result, rerender } = await loaded([makeChartTrade('mid', FROM + DAY)]);
    mockGetChartTrades
      .mockResolvedValueOnce([makeChartTrade('b', EARLIER + DAY), makeChartTrade('a', EARLIER)])
      .mockResolvedValueOnce([makeChartTrade('z', LATER)]);

    rerender({ ...baseArgs, fromMs: EARLIER, toMs: LATER });
    await waitFor(() => expect(result.current.trades).toHaveLength(4));
    expect(ids(result.current.trades)).toEqual(['a', 'b', 'mid', 'z']);
  });

  it('makes no query for a shrinking or unchanged range', async () => {
    const { rerender } = await loaded();

    rerender({ ...baseArgs, fromMs: FROM + DAY, toMs: TO - DAY });
    rerender({ ...baseArgs, fromMs: FROM + DAY });
    rerender({ ...baseArgs });
    expect(mockGetChartTrades).toHaveBeenCalledTimes(1);
  });

  it('makes no query for a range already covered by an earlier growth', async () => {
    const { result, rerender } = await loaded();
    mockGetChartTrades.mockResolvedValueOnce([makeChartTrade('t0', EARLIER)]);
    rerender({ ...baseArgs, fromMs: EARLIER });
    await waitFor(() => expect(result.current.trades).toHaveLength(2));

    rerender({ ...baseArgs, fromMs: EARLIER + 3 * DAY });
    rerender({ ...baseArgs });
    rerender({ ...baseArgs, fromMs: EARLIER });
    expect(mockGetChartTrades).toHaveBeenCalledTimes(2);
  });

  it('keeps one query per edge in flight, then fetches only what is still missing', async () => {
    const { rerender } = await loaded();
    const first = deferred<Trade[]>();
    mockGetChartTrades.mockReturnValueOnce(first.promise);

    rerender({ ...baseArgs, fromMs: EARLIER });
    rerender({ ...baseArgs, fromMs: EARLIEST });
    expect(mockGetChartTrades).toHaveBeenCalledTimes(2); // the second growth waits

    await act(async () => first.resolve([makeChartTrade('t0', EARLIER)]));
    expect(mockGetChartTrades).toHaveBeenCalledTimes(3);
    expect(callAt(2)).toEqual(['cal-1', 'EURUSD', EARLIEST, EARLIER]);
  });

  it('lets the other edge go ahead while one edge is in flight', async () => {
    const { rerender } = await loaded();
    const left = deferred<Trade[]>();
    mockGetChartTrades.mockReturnValueOnce(left.promise);
    rerender({ ...baseArgs, fromMs: EARLIER });

    rerender({ ...baseArgs, fromMs: EARLIER, toMs: LATER });
    expect(mockGetChartTrades).toHaveBeenCalledTimes(3);
    expect(callAt(2)).toEqual(['cal-1', 'EURUSD', TO, LATER]);
    await act(async () => left.resolve([]));
  });

  it('waits for an unfinished first load, then fetches the edges it missed', async () => {
    const initial = deferred<Trade[]>();
    mockGetChartTrades.mockReturnValueOnce(initial.promise);
    const { result, rerender } = render();

    rerender({ ...baseArgs, fromMs: EARLIER, toMs: LATER });
    expect(mockGetChartTrades).toHaveBeenCalledTimes(1);

    mockGetChartTrades.mockResolvedValue([]);
    await act(async () => initial.resolve([makeChartTrade('t1')]));
    expect(mockGetChartTrades).toHaveBeenCalledTimes(3);
    expect(callAt(1)).toEqual(['cal-1', 'EURUSD', EARLIER, FROM]);
    expect(callAt(2)).toEqual(['cal-1', 'EURUSD', TO, LATER]);
    expect(ids(result.current.trades)).toEqual(['t1']);
  });
});

describe('useChartTrades: scope changes', () => {
  it('refetches the full range for a new symbol and drops the old trades', async () => {
    const eur = [makeChartTrade('eur')];
    const pending = deferred<Trade[]>();
    mockGetChartTrades.mockResolvedValueOnce(eur).mockReturnValueOnce(pending.promise);

    const { result, rerender } = render();
    await waitFor(() => expect(ids(result.current.trades)).toEqual(['eur']));

    rerender({ ...baseArgs, symbol: 'GBPUSD' });
    expect(callAt(1)).toEqual(['cal-1', 'GBPUSD', FROM, TO]); // not an edge of EURUSD's span
    expect(result.current.trades).toEqual([]);

    await act(async () => pending.resolve([makeChartTrade('gbp')]));
    expect(ids(result.current.trades)).toEqual(['gbp']);
  });

  it('refetches the full range for a new calendar and drops the old trades', async () => {
    const pending = deferred<Trade[]>();
    mockGetChartTrades
      .mockResolvedValueOnce([makeChartTrade('one')])
      .mockReturnValueOnce(pending.promise);

    const { result, rerender } = render();
    await waitFor(() => expect(ids(result.current.trades)).toEqual(['one']));

    rerender({ ...baseArgs, calendarId: 'cal-2' });
    expect(callAt(1)).toEqual(['cal-2', 'EURUSD', FROM, TO]);
    expect(result.current.trades).toEqual([]);
    await act(async () => pending.resolve([]));
  });

  it('aborts the previous symbol\'s request and ignores its late response', async () => {
    const eurusd = deferred<Trade[]>();
    const gbpusd = deferred<Trade[]>();
    mockGetChartTrades.mockReturnValueOnce(eurusd.promise).mockReturnValueOnce(gbpusd.promise);

    const { result, rerender } = render();
    const eurSignal = signalAt(0);
    expect(eurSignal.aborted).toBe(false);
    rerender({ ...baseArgs, symbol: 'GBPUSD' });
    expect(eurSignal.aborted).toBe(true);
    expect(signalAt(1).aborted).toBe(false);

    await act(async () => gbpusd.resolve([makeChartTrade('gbp')]));
    await act(async () => eurusd.resolve([makeChartTrade('eur')]));
    expect(ids(result.current.trades)).toEqual(['gbp']);
    expect(result.current.error).toBeNull();
  });

  it('does not extend the new scope from the old scope\'s loaded span', async () => {
    mockGetChartTrades.mockResolvedValue([]);
    const { rerender } = render();
    await waitFor(() => expect(mockGetChartTrades).toHaveBeenCalledTimes(1));
    rerender({ ...baseArgs, symbol: 'GBPUSD' });
    await waitFor(() => expect(mockGetChartTrades).toHaveBeenCalledTimes(2));

    rerender({ ...baseArgs, symbol: 'GBPUSD', fromMs: EARLIER });
    await waitFor(() => expect(mockGetChartTrades).toHaveBeenCalledTimes(3));
    // Only GBPUSD's own edge: EURUSD's earlier load must not leak into it.
    expect(callAt(2)).toEqual(['cal-1', 'GBPUSD', EARLIER, FROM]);
  });

  it('drops to idle and aborts when the symbol becomes null', async () => {
    const pending = deferred<Trade[]>();
    mockGetChartTrades.mockReturnValueOnce(pending.promise);

    const { result, rerender } = render();
    const signal = signalAt(0);
    rerender({ ...baseArgs, symbol: null });
    expect(signal.aborted).toBe(true);
    await act(async () => pending.resolve([makeChartTrade('late')]));

    expect(result.current).toEqual({ trades: [], error: null });
  });
});

describe('useChartTrades: errors', () => {
  it('surfaces a user-facing message for a failed edge and keeps the loaded trades', async () => {
    mockGetChartTrades
      .mockResolvedValueOnce([makeChartTrade('t1')])
      .mockRejectedValueOnce({ message: 'connection reset', code: 'PGRST000' });

    const { result, rerender } = render();
    await waitFor(() => expect(ids(result.current.trades)).toEqual(['t1']));

    rerender({ ...baseArgs, fromMs: EARLIER });
    await waitFor(() => expect(result.current.error).not.toBeNull());
    expect(ids(result.current.trades)).toEqual(['t1']);
    expect(result.current.error).not.toBe('[object Object]');
  });

  it('does not mark a failed edge as loaded: the next change retries the gap', async () => {
    mockGetChartTrades
      .mockResolvedValueOnce([makeChartTrade('t1')])
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce([makeChartTrade('t0', EARLIEST)]);

    const { result, rerender } = render();
    await waitFor(() => expect(ids(result.current.trades)).toEqual(['t1']));
    rerender({ ...baseArgs, fromMs: EARLIER });
    await waitFor(() => expect(result.current.error).not.toBeNull());

    rerender({ ...baseArgs, fromMs: EARLIER }); // nothing changed: no retry loop
    expect(mockGetChartTrades).toHaveBeenCalledTimes(2);

    rerender({ ...baseArgs, fromMs: EARLIEST });
    expect(mockGetChartTrades).toHaveBeenCalledTimes(3);
    // From the still-loaded start, not from the failed edge's start.
    expect(callAt(2)).toEqual(['cal-1', 'EURUSD', EARLIEST, FROM]);
    expect(result.current.error).toBeNull();
    await waitFor(() => expect(ids(result.current.trades)).toEqual(['t0', 't1']));
  });

  it('retries a failed first load with the new range and clears the error', async () => {
    mockGetChartTrades.mockRejectedValueOnce(new Error('boom'));
    const { result, rerender } = render();
    await waitFor(() => expect(result.current.error).not.toBeNull());

    const pending = deferred<Trade[]>();
    mockGetChartTrades.mockReturnValueOnce(pending.promise);
    rerender({ ...baseArgs, fromMs: EARLIER });
    expect(callAt(1)).toEqual(['cal-1', 'EURUSD', EARLIER, TO]);
    expect(result.current.error).toBeNull();
    await act(async () => pending.resolve([]));
  });

  it('keeps going on the other edge when one edge fails', async () => {
    const { result, rerender } = await loaded();
    mockGetChartTrades
      .mockRejectedValueOnce(new Error('left failed'))
      .mockResolvedValueOnce([makeChartTrade('t2', TO)]);

    rerender({ ...baseArgs, fromMs: EARLIER, toMs: LATER });
    await waitFor(() => expect(ids(result.current.trades)).toEqual(['t1', 't2']));
    expect(result.current.error).not.toBeNull();
  });

  it('does not report a superseded scope\'s late error', async () => {
    const early = deferred<Trade[]>();
    mockGetChartTrades.mockReturnValueOnce(early.promise).mockResolvedValueOnce([]);

    const { result, rerender } = render();
    rerender({ ...baseArgs, symbol: 'GBPUSD' });
    await waitFor(() => expect(mockGetChartTrades).toHaveBeenCalledTimes(2));
    await act(async () => early.reject(new Error('late failure')));

    expect(result.current.error).toBeNull();
  });
});

describe('useChartTrades: unmount', () => {
  it('aborts the request and ignores a late response (no state update warning)', async () => {
    const pending = deferred<Trade[]>();
    mockGetChartTrades.mockReturnValueOnce(pending.promise);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    const { unmount } = render();
    const signal = signalAt(0);
    unmount();
    expect(signal.aborted).toBe(true);
    await act(async () => pending.resolve([makeChartTrade('late')]));

    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});
