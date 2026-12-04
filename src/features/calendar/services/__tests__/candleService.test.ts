import { supabase } from 'config/supabase';
import { fetchCandles } from '../candleService';
import type { ChartWindow } from '../../utils/priceChartWindow';

jest.mock('config/supabase', () => ({
  supabase: { functions: { invoke: jest.fn() } },
}));

const mockInvoke = supabase.functions.invoke as jest.Mock;

const WINDOW: ChartWindow = {
  fromMs: Date.UTC(2026, 11, 3, 8, 0, 0),
  toMs: Date.UTC(2026, 11, 3, 10, 30, 0),
  interval: '5min',
};

const RESPONSE = {
  candles: [{ time: 1_780_000_000, open: 1.1, high: 1.2, low: 1.0, close: 1.15 }],
  interval: '5min',
  source: 'twelvedata',
};

/** What supabase-js hands back for a non-2xx: an error whose `context` is the raw Response. */
const httpError = (body: unknown) => ({
  message: 'Edge Function returned a non-2xx status code',
  context: { json: async () => body },
});

describe('fetchCandles', () => {
  it('posts the symbol, interval and ISO UTC edges to market-candles', async () => {
    mockInvoke.mockResolvedValue({ data: RESPONSE, error: null });

    await expect(fetchCandles('EURUSD', WINDOW)).resolves.toEqual(RESPONSE);
    expect(mockInvoke).toHaveBeenCalledWith('market-candles', {
      body: {
        symbol: 'EURUSD',
        interval: '5min',
        from: '2026-12-03T08:00:00.000Z',
        to: '2026-12-03T10:30:00.000Z',
      },
    });
  });

  it('returns an empty candle list as a valid answer (market closed)', async () => {
    const closed = { candles: [], interval: '5min', source: 'twelvedata' };
    mockInvoke.mockResolvedValue({ data: closed, error: null });
    await expect(fetchCandles('EURUSD', WINDOW)).resolves.toEqual(closed);
  });

  it("throws the server's message for a rate limit (429)", async () => {
    mockInvoke.mockResolvedValue({
      data: null,
      error: httpError({ success: false, error: 'Too many chart requests. Try again in 12s.' }),
    });
    await expect(fetchCandles('EURUSD', WINDOW)).rejects.toThrow(
      'Too many chart requests. Try again in 12s.',
    );
  });

  it("throws the server's message for a provider failure (502)", async () => {
    mockInvoke.mockResolvedValue({
      data: null,
      error: httpError({ error: 'Price data unavailable' }),
    });
    await expect(fetchCandles('EURUSD', WINDOW)).rejects.toThrow('Price data unavailable');
  });

  it('throws a readable message when the failure has no JSON body (network error)', async () => {
    mockInvoke.mockResolvedValue({ data: null, error: new Error('Failed to send a request') });
    await expect(fetchCandles('EURUSD', WINDOW)).rejects.toThrow('Could not load price data');
  });

  it('throws when a 2xx body is not a candle response', async () => {
    mockInvoke.mockResolvedValue({ data: { interval: '5min' }, error: null });
    await expect(fetchCandles('EURUSD', WINDOW)).rejects.toThrow('Could not load price data');
  });
});
