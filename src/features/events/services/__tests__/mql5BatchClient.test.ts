import { supabase } from 'config/supabase';
import { chunkArray, fetchMql5EventsBatch, MQL5_MAX_BATCH_EVENTS } from '../mql5BatchClient';

jest.mock('config/supabase', () => ({
  supabase: { functions: { invoke: jest.fn() } },
}));
jest.mock('utils/logger', () => ({
  logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), log: jest.fn() },
}));

const mockInvoke = supabase.functions.invoke as jest.Mock;

const events = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ event_name: `E${i}`, country: 'United States' }));

const okResponse = (chunk: Array<{ event_name: string; country: string }>) => ({
  data: {
    succeeded: chunk.length,
    failed: 0,
    results: chunk.map((e) => ({ ...e, success: true, data: {} })),
  },
  error: null,
});

beforeEach(() => mockInvoke.mockReset());

test('chunkArray splits into fixed-size chunks and rejects bad sizes', () => {
  expect(chunkArray([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
  expect(chunkArray([], 3)).toEqual([]);
  expect(() => chunkArray([1], 0)).toThrow();
});

test('never sends more than the server cap per request and merges results', async () => {
  mockInvoke.mockImplementation((_fn, { body }) => Promise.resolve(okResponse(body.events)));

  const outcome = await fetchMql5EventsBatch(events(MQL5_MAX_BATCH_EVENTS * 2 + 3));

  expect(mockInvoke).toHaveBeenCalledTimes(3);
  for (const [fn, { body }] of mockInvoke.mock.calls) {
    expect(fn).toBe('fetch-mql5-event');
    expect(body.events.length).toBeLessThanOrEqual(MQL5_MAX_BATCH_EVENTS);
  }
  expect(outcome.succeeded).toBe(53);
  expect(outcome.results).toHaveLength(53);
  expect(outcome).toMatchObject({ failedChunks: 0, totalChunks: 3 });
});

test('a failed chunk is counted and skipped; other chunks still return', async () => {
  mockInvoke
    .mockResolvedValueOnce({ data: null, error: new Error('boom') })
    .mockImplementationOnce((_fn, { body }) => Promise.resolve(okResponse(body.events)));

  const outcome = await fetchMql5EventsBatch(events(MQL5_MAX_BATCH_EVENTS + 1));

  expect(outcome).toMatchObject({ failedChunks: 1, totalChunks: 2, succeeded: 1 });
  expect(outcome.results.map((r) => r.event_name)).toEqual([`E${MQL5_MAX_BATCH_EVENTS}`]);
});
