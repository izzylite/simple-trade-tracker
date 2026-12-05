import { TradeRepository, parseTradeTimes } from 'services/repositories/TradeRepository';
import { supabase } from 'config/supabase';
import { queryResolving } from 'test-utils/mockSupabase';
import { makeTrade } from 'test-utils/makeTrade';
import { detectColumnMapping } from 'features/calendar/utils/columnDetection';
import { validateImportData } from 'features/calendar/utils/importValidation';

// Mock the module that throws at import when env vars are missing, plus the
// heavy sibling imports TradeRepository pulls in at module load.
jest.mock('config/supabase', () => ({
  supabase: { from: jest.fn(), rpc: jest.fn(), auth: { getUser: jest.fn() } },
  supabaseUrl: 'http://test.local',
}));
jest.mock('utils/logger', () => ({
  logger: {
    log: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    info: jest.fn(),
    debug: jest.fn(),
  },
}));
jest.mock('services/supabaseStorageService', () => ({ uploadTradeImage: jest.fn() }));
jest.mock('features/events/services/tradeEconomicEventService', () => ({
  tradeEconomicEventService: {},
}));
jest.mock('features/events/services/instrumentCatalog', () => ({
  ASSET_TAG_GROUP: 'Asset',
  getRelevantCurrenciesFromTags: jest.fn(() => []),
}));

const mockFrom = supabase.from as jest.Mock;

const rawTrade = (overrides: Record<string, unknown> = {}) => ({
  id: 't1',
  calendar_id: 'c1',
  user_id: 'u1',
  amount: 100,
  trade_type: 'win',
  trade_date: '2026-01-15T10:00:00.000Z',
  created_at: '2026-01-15T10:00:00.000Z',
  updated_at: '2026-01-15T10:00:00.000Z',
  tags: ['zebra', 'alpha'], // intentionally unsorted
  ...overrides,
});

beforeEach(() => mockFrom.mockReset());

describe('findById', () => {
  it('transforms a row into a Trade with Date objects and sorted tags', async () => {
    mockFrom.mockReturnValue(queryResolving({ data: rawTrade(), error: null }));
    const trade = await new TradeRepository().findById('t1');
    expect(trade).not.toBeNull();
    expect(trade!.trade_date).toBeInstanceOf(Date);
    expect(trade!.created_at).toBeInstanceOf(Date);
    expect(trade!.tags).toEqual(['alpha', 'zebra']); // sorted
    expect(mockFrom).toHaveBeenCalledWith('trades');
  });

  it('returns null when no row is found', async () => {
    mockFrom.mockReturnValue(queryResolving({ data: null, error: null }));
    expect(await new TradeRepository().findById('missing')).toBeNull();
  });

  it('returns null (not throw) on a query error', async () => {
    mockFrom.mockReturnValue(queryResolving({ data: null, error: { message: 'boom' } }));
    expect(await new TradeRepository().findById('t1')).toBeNull();
  });
});

describe('findByUserId', () => {
  it('maps every row and applies the user filter and ordering', async () => {
    const builder = queryResolving({
      data: [rawTrade(), rawTrade({ id: 't2' })],
      error: null,
    });
    mockFrom.mockReturnValue(builder);

    const trades = await new TradeRepository().findByUserId('u1');
    expect(trades).toHaveLength(2);
    expect(builder.eq).toHaveBeenCalledWith('user_id', 'u1');
    expect(builder.order).toHaveBeenCalledWith('created_at', { ascending: false });
  });

  it('applies a limit when provided', async () => {
    const builder = queryResolving({ data: [rawTrade()], error: null });
    mockFrom.mockReturnValue(builder);
    await new TradeRepository().findByUserId('u1', { limit: 5 });
    expect(builder.limit).toHaveBeenCalledWith(5);
  });

  it('returns [] on a query error', async () => {
    mockFrom.mockReturnValue(queryResolving({ data: null, error: { message: 'nope' } }));
    expect(await new TradeRepository().findByUserId('u1')).toEqual([]);
  });
});

describe('findByCalendarId (pagination)', () => {
  const rows = (n: number) =>
    Array.from({ length: n }, (_, i) => rawTrade({ id: `t${i}` }));

  it('returns a single short page without requesting a second', async () => {
    mockFrom.mockReturnValueOnce(queryResolving({ data: rows(3), error: null }));
    const trades = await new TradeRepository().findByCalendarId('c1');
    expect(trades).toHaveLength(3);
    expect(mockFrom).toHaveBeenCalledTimes(1);
  });

  it('pages through a full page then stops on a short page', async () => {
    mockFrom
      .mockReturnValueOnce(queryResolving({ data: rows(1000), error: null }))
      .mockReturnValueOnce(queryResolving({ data: rows(2), error: null }));
    const trades = await new TradeRepository().findByCalendarId('c1');
    expect(trades).toHaveLength(1002);
    expect(mockFrom).toHaveBeenCalledTimes(2);
  });

  it('returns what it has so far if a page errors', async () => {
    mockFrom.mockReturnValueOnce(queryResolving({ data: null, error: { message: 'rls' } }));
    const trades = await new TradeRepository().findByCalendarId('c1');
    expect(trades).toEqual([]);
    expect(mockFrom).toHaveBeenCalledTimes(1);
  });
});

describe('entry/exit times', () => {
  const mockRpc = supabase.rpc as jest.Mock;
  const mockGetUser = (supabase.auth as unknown as { getUser: jest.Mock }).getUser;
  // 09:42 at UTC+1 is 08:42 UTC; a Date built from the offset string pins the instant.
  const ENTRY = new Date('2026-12-04T09:42:00+01:00');
  const EXIT = new Date('2026-12-04T10:15:30+01:00');
  // What supabase-js actually puts on the wire.
  const wire = (payload: unknown) => JSON.parse(JSON.stringify(payload));

  beforeEach(() => {
    mockRpc.mockReset();
    mockRpc.mockResolvedValue({
      data: { success: true, trade_id: 't1', tags_updated: false },
      error: null,
    });
    mockGetUser.mockReset();
    mockGetUser.mockResolvedValue({ data: { user: { id: 'u1' } }, error: null });
  });

  describe('reading', () => {
    it('parses both times into Dates and leaves unset ones undefined', async () => {
      mockFrom.mockReturnValue(
        queryResolving({
          data: rawTrade({ entry_time: '2026-12-04T08:42:00+00:00', exit_time: null }),
          error: null,
        })
      );
      const trade = await new TradeRepository().findById('t1');
      expect(trade!.entry_time).toBeInstanceOf(Date);
      expect(trade!.entry_time!.getTime()).toBe(ENTRY.getTime());
      expect(trade!.exit_time).toBeUndefined();
    });

    it('parses the times when a field subset is selected', async () => {
      mockFrom.mockReturnValue(
        queryResolving({
          data: [{ entry_time: '2026-12-04T08:42:00+00:00', exit_time: null }],
          error: null,
        })
      );
      const [row] = await new TradeRepository().getTradesByDay('c1', new Date(), [
        'entry_time',
        'exit_time',
      ]);
      expect(row.entry_time!.getTime()).toBe(ENTRY.getTime());
      expect(row.exit_time).toBeUndefined();
    });
  });

  describe('parseTradeTimes (raw realtime records)', () => {
    it('turns timestamptz strings into Dates and unset values into undefined', () => {
      const parsed = parseTradeTimes({ entry_time: '2026-12-04T08:42:00+00:00', exit_time: null });
      expect(parsed.entry_time!.getTime()).toBe(ENTRY.getTime());
      expect(parsed.exit_time).toBeUndefined();
      expect(parseTradeTimes({}).entry_time).toBeUndefined();
    });
  });

  describe('addTradeWithTags', () => {
    it('sends the times as UTC ISO-8601 instants', async () => {
      await new TradeRepository().addTradeWithTags(
        'c1',
        makeTrade({ entry_time: ENTRY, exit_time: EXIT })
      );
      const { p_trade } = wire(mockRpc.mock.calls[0][1]);
      expect(p_trade.entry_time).toBe('2026-12-04T08:42:00.000Z');
      expect(p_trade.exit_time).toBe('2026-12-04T09:15:30.000Z');
    });

    it('sends null for unset times', async () => {
      await new TradeRepository().addTradeWithTags('c1', makeTrade());
      const { p_trade } = wire(mockRpc.mock.calls[0][1]);
      expect(p_trade.entry_time).toBeNull();
      expect(p_trade.exit_time).toBeNull();
    });

    it('normalizes a time that arrived as an offset string', async () => {
      const trade = makeTrade({
        entry_time: '2026-12-04T08:42:00+00:00' as unknown as Date,
      });
      await new TradeRepository().addTradeWithTags('c1', trade);
      const { p_trade } = wire(mockRpc.mock.calls[0][1]);
      expect(p_trade.entry_time).toBe('2026-12-04T08:42:00.000Z');
    });
  });

  describe('updateTradeWithTags', () => {
    const update = async (trade: ReturnType<typeof makeTrade>) => {
      await new TradeRepository().updateTradeWithTags(trade.id, 'c1', trade);
      return wire(mockRpc.mock.calls[0][1]).p_trade_updates;
    };

    it('sets the times as UTC ISO-8601 instants', async () => {
      const updates = await update(makeTrade({ entry_time: ENTRY, exit_time: EXIT }));
      expect(updates.entry_time).toBe('2026-12-04T08:42:00.000Z');
      expect(updates.exit_time).toBe('2026-12-04T09:15:30.000Z');
    });

    it('clears a time with an explicit null (key present)', async () => {
      const updates = await update(makeTrade({ entry_time: null, exit_time: null }));
      expect(updates).toHaveProperty('entry_time', null);
      expect(updates).toHaveProperty('exit_time', null);
    });

    it('leaves the key absent when the times are undefined (kept server-side)', async () => {
      const updates = await update(makeTrade());
      expect(updates).not.toHaveProperty('entry_time');
      expect(updates).not.toHaveProperty('exit_time');
    });
  });

  describe('bulk writes', () => {
    it('bulkCreate sends the times (ISO) and null when unset', async () => {
      const builder = queryResolving({ data: [], error: null });
      builder.insert = jest.fn(() => builder);
      mockFrom.mockReturnValue(builder);

      await new TradeRepository().bulkCreate('c1', [
        makeTrade({ entry_time: ENTRY, exit_time: EXIT }),
        makeTrade(),
      ]);

      const [withTimes, without] = wire(builder.insert.mock.calls[0][0]);
      expect(withTimes.entry_time).toBe('2026-12-04T08:42:00.000Z');
      expect(withTimes.exit_time).toBe('2026-12-04T09:15:30.000Z');
      expect(without.entry_time).toBeNull();
      expect(without.exit_time).toBeNull();
    });

    it('bulkCreate sends the times of rows mapped by the import dialog', async () => {
      const row = {
        Date: '01/15/2026',
        Amount: '100',
        'Entry Time': '2026-12-04T09:42:00+01:00',
        'Exit Time': '2026-12-04T10:15:30+01:00',
      };
      const { previewRows } = validateImportData(
        [row],
        detectColumnMapping(Object.keys(row)),
        { skipErrorRows: false, createTagsFromUnmapped: false }
      );
      const builder = queryResolving({ data: [], error: null });
      builder.insert = jest.fn(() => builder);
      mockFrom.mockReturnValue(builder);

      // jsdom has no global crypto, so give the imported row the id bulkCreate would generate.
      const imported = previewRows.map((r) => ({ id: 'imported-1', ...r.mappedData }));
      await new TradeRepository().bulkCreate('c1', imported);

      const [sent] = wire(builder.insert.mock.calls[0][0]);
      expect(sent.entry_time).toBe('2026-12-04T08:42:00.000Z');
      expect(sent.exit_time).toBe('2026-12-04T09:15:30.000Z');
    });

    it('bulkUpdate never sends the times, so a partial load cannot wipe them', async () => {
      const builder = queryResolving({ data: [], error: null });
      builder.upsert = jest.fn(() => builder);
      mockFrom.mockReturnValue(builder);

      await new TradeRepository().bulkUpdate([
        makeTrade({ entry_time: ENTRY, exit_time: EXIT }),
        makeTrade(),
      ]);

      for (const row of wire(builder.upsert.mock.calls[0][0])) {
        expect(row).not.toHaveProperty('entry_time');
        expect(row).not.toHaveProperty('exit_time');
      }
    });
  });
});

describe('getChartTrades', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const FROM = new Date('2026-12-02T00:00:00.000Z');
  const TO = new Date('2026-12-04T12:00:00.000Z');
  // Only the lean chart columns: no created_at/updated_at/notes/images.
  const chartRow = (overrides: Record<string, unknown> = {}) => ({
    id: 't1',
    calendar_id: 'c1',
    trade_date: '2026-12-03T00:00:00.000Z',
    entry_time: '2026-12-03T08:42:00+00:00',
    exit_time: null,
    tags: ['Setup:Breakout', 'Asset:EURUSD'],
    amount: 120,
    trade_type: 'win',
    direction: 'bullish',
    entry_price: 1.0842,
    exit_price: 1.0871,
    stop_loss: 1.083,
    take_profit: 1.0875,
    ...overrides,
  });

  it('selects only the chart columns, never *', async () => {
    const builder = queryResolving({ data: [], error: null });
    mockFrom.mockReturnValue(builder);
    await new TradeRepository().getChartTrades('c1', 'EURUSD', FROM, TO);

    expect(mockFrom).toHaveBeenCalledWith('trades');
    expect(builder.select).toHaveBeenCalledWith(
      'id,calendar_id,trade_date,entry_time,exit_time,tags,amount,trade_type,direction,' +
        'entry_price,exit_price,stop_loss,take_profit'
    );
  });

  it('filters by calendar, symbol tag and timed trades, widening the range by a day', async () => {
    const builder = queryResolving({ data: [], error: null });
    mockFrom.mockReturnValue(builder);
    await new TradeRepository().getChartTrades('c1', 'EURUSD', FROM, TO);

    expect(builder.eq).toHaveBeenCalledWith('calendar_id', 'c1');
    expect(builder.gte).toHaveBeenCalledWith(
      'trade_date',
      new Date(FROM.getTime() - DAY).toISOString()
    );
    expect(builder.lte).toHaveBeenCalledWith(
      'trade_date',
      new Date(TO.getTime() + DAY).toISOString()
    );
    expect(builder.contains).toHaveBeenCalledWith('tags', ['Asset:EURUSD']);
    expect(builder.or).toHaveBeenCalledWith('entry_time.not.is.null,exit_time.not.is.null');
  });

  it('turns lean rows into trades without inventing unselected columns', async () => {
    mockFrom.mockReturnValue(
      queryResolving({ data: [chartRow(), chartRow({ id: 't2', direction: null })], error: null })
    );
    const [first, second] = await new TradeRepository().getChartTrades('c1', 'EURUSD', FROM, TO);

    expect(first.trade_date).toBeInstanceOf(Date);
    expect(first.entry_time!.getTime()).toBe(new Date('2026-12-03T08:42:00Z').getTime());
    expect(first.exit_time).toBeUndefined();
    expect(first.tags).toEqual(['Setup:Breakout', 'Asset:EURUSD']);
    expect(first).toMatchObject({ id: 't1', amount: 120, entry_price: 1.0842, stop_loss: 1.083 });
    expect(second.direction).toBeNull();
    // transformSupabaseTrade would stamp these with "now".
    expect(first).not.toHaveProperty('created_at');
    expect(first).not.toHaveProperty('updated_at');
  });

  it('pages past the 1000-row PostgREST cap', async () => {
    const rows = (n: number, from = 0) =>
      Array.from({ length: n }, (_, i) => chartRow({ id: `t${from + i}` }));
    const builder = queryResolving({ data: rows(1000), error: null });
    mockFrom
      .mockReturnValueOnce(builder)
      .mockReturnValueOnce(queryResolving({ data: rows(5, 1000), error: null }));

    const trades = await new TradeRepository().getChartTrades('c1', 'EURUSD', FROM, TO);

    expect(trades).toHaveLength(1005);
    expect(mockFrom).toHaveBeenCalledTimes(2);
    expect(builder.range).toHaveBeenCalledWith(0, 999);
    // A stable order is what keeps the pages from skipping or repeating rows.
    expect(builder.order).toHaveBeenCalledWith('trade_date', { ascending: true });
    expect(builder.order).toHaveBeenCalledWith('id', { ascending: true });
  });

  it('passes the abort signal to every page query when one is given', async () => {
    const controller = new AbortController();
    const first = queryResolving({
      data: Array.from({ length: 1000 }, () => chartRow()),
      error: null,
    });
    const second = queryResolving({ data: [chartRow()], error: null });
    first.abortSignal = jest.fn(() => first);
    second.abortSignal = jest.fn(() => second);
    mockFrom.mockReturnValueOnce(first).mockReturnValueOnce(second);

    await new TradeRepository().getChartTrades('c1', 'EURUSD', FROM, TO, controller.signal);

    expect(first.abortSignal).toHaveBeenCalledWith(controller.signal);
    expect(second.abortSignal).toHaveBeenCalledWith(controller.signal);
  });

  it('does not touch abortSignal when no signal is given', async () => {
    const builder = queryResolving({ data: [], error: null });
    builder.abortSignal = jest.fn(() => builder);
    mockFrom.mockReturnValue(builder);
    await new TradeRepository().getChartTrades('c1', 'EURUSD', FROM, TO);
    expect(builder.abortSignal).not.toHaveBeenCalled();
  });

  it('throws a query error instead of swallowing it', async () => {
    const error = { message: 'rls denied', code: '42501' };
    mockFrom.mockReturnValue(queryResolving({ data: null, error }));
    await expect(new TradeRepository().getChartTrades('c1', 'EURUSD', FROM, TO)).rejects.toBe(
      error
    );
  });

  it('throws when a later page fails rather than returning a partial list', async () => {
    const error = { message: 'timeout' };
    mockFrom
      .mockReturnValueOnce(
        queryResolving({ data: Array.from({ length: 1000 }, () => chartRow()), error: null })
      )
      .mockReturnValueOnce(queryResolving({ data: null, error }));
    await expect(new TradeRepository().getChartTrades('c1', 'EURUSD', FROM, TO)).rejects.toBe(
      error
    );
  });
});

describe('getRecentTradeTags', () => {
  const SINCE = new Date('2026-09-06T00:00:00.000Z');

  it('selects only tags for the calendar since the date, newest first and bounded', async () => {
    const builder = queryResolving({ data: [], error: null });
    mockFrom.mockReturnValue(builder);
    await new TradeRepository().getRecentTradeTags('c1', SINCE);

    expect(mockFrom).toHaveBeenCalledWith('trades');
    expect(builder.select).toHaveBeenCalledWith('tags');
    expect(builder.eq).toHaveBeenCalledWith('calendar_id', 'c1');
    expect(builder.gte).toHaveBeenCalledWith('trade_date', SINCE.toISOString());
    expect(builder.order).toHaveBeenCalledWith('trade_date', { ascending: false });
    expect(builder.limit).toHaveBeenCalledWith(1000);
  });

  it('returns one tag list per trade, with untagged trades as empty lists', async () => {
    mockFrom.mockReturnValue(
      queryResolving({
        data: [{ tags: ['Asset:EURUSD'] }, { tags: null }, { tags: ['Asset:XAUUSD', 'x'] }],
        error: null,
      })
    );
    expect(await new TradeRepository().getRecentTradeTags('c1', SINCE)).toEqual([
      ['Asset:EURUSD'],
      [],
      ['Asset:XAUUSD', 'x'],
    ]);
  });

  it('returns [] when there are no rows', async () => {
    mockFrom.mockReturnValue(queryResolving({ data: null, error: null }));
    expect(await new TradeRepository().getRecentTradeTags('c1', SINCE)).toEqual([]);
  });

  it('throws a query error instead of swallowing it', async () => {
    const error = { message: 'boom' };
    mockFrom.mockReturnValue(queryResolving({ data: null, error }));
    await expect(new TradeRepository().getRecentTradeTags('c1', SINCE)).rejects.toBe(error);
  });
});
