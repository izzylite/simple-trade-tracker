import { randomUUID } from 'crypto';
import { Trade } from '../../types/dualWrite';
import { exportTrades, importTrades } from '../../utils/tradeExportImport';
import { isExitBeforeEntryViolation } from '../../utils/tradeTimes';
import { makeTrade } from 'test-utils/makeTrade';
import {
  createEditTradeData,
  createNewTradeData,
  validateTradeTimes,
} from './tradeFormHelpers';

const ENTRY = new Date('2026-12-04T08:40:00.000Z');
const EXIT = new Date('2026-12-04T09:15:30.000Z');

describe('form mapping', () => {
  it('createNewTradeData starts with no entry/exit time', () => {
    const form = createNewTradeData();
    expect(form.entry_time).toBeNull();
    expect(form.exit_time).toBeNull();
  });

  it('createEditTradeData round-trips both times', () => {
    const form = createEditTradeData(makeTrade({ entry_time: ENTRY, exit_time: EXIT }));
    expect(form.entry_time).toEqual(ENTRY);
    expect(form.exit_time).toEqual(EXIT);
  });

  it('createEditTradeData keeps unset times as null', () => {
    expect(createEditTradeData(makeTrade({ entry_time: null, exit_time: null }))).toMatchObject({
      entry_time: null,
      exit_time: null,
    });
    expect(createEditTradeData(makeTrade())).toMatchObject({ entry_time: null, exit_time: null });
  });
});

describe('validateTradeTimes', () => {
  it('rejects an exit before the entry', () => {
    expect(validateTradeTimes(EXIT, ENTRY)).toBe('Exit time must be after entry time');
  });

  it('accepts exit equal to entry', () => {
    expect(validateTradeTimes(ENTRY, ENTRY)).toBeNull();
  });

  it('accepts exit after entry, including a swing across midnight', () => {
    const swingExit = new Date(ENTRY.getTime() + 26 * 60 * 60 * 1000);
    expect(validateTradeTimes(ENTRY, EXIT)).toBeNull();
    expect(validateTradeTimes(ENTRY, swingExit)).toBeNull();
  });

  it('rejects a partially typed (Invalid Date) time rather than saving it as null', () => {
    const incomplete = 'Enter a complete time or clear it';
    expect(validateTradeTimes(new Date(NaN), null)).toBe(incomplete);
    expect(validateTradeTimes(null, new Date(NaN))).toBe(incomplete);
    expect(validateTradeTimes(ENTRY, new Date(NaN))).toBe(incomplete);
    expect(validateTradeTimes(new Date(NaN), EXIT)).toBe(incomplete);
  });

  it('accepts a missing side', () => {
    expect(validateTradeTimes(null, ENTRY)).toBeNull();
    expect(validateTradeTimes(ENTRY, null)).toBeNull();
    expect(validateTradeTimes(null, null)).toBeNull();
  });
});

describe('isExitBeforeEntryViolation', () => {
  const CHECK_MESSAGE =
    'new row for relation "trades" violates check constraint "trades_exit_after_entry"';

  it('recognises the CHECK violation as a thrown Error or a raw Postgres error', () => {
    expect(isExitBeforeEntryViolation(new Error(CHECK_MESSAGE))).toBe(true);
    expect(isExitBeforeEntryViolation({ code: '23514', message: CHECK_MESSAGE })).toBe(true);
  });

  it('ignores other failures', () => {
    expect(isExitBeforeEntryViolation(new Error('Failed to update trade'))).toBe(false);
    expect(isExitBeforeEntryViolation({ code: '23514', message: 'some_other_check' })).toBe(false);
    expect(isExitBeforeEntryViolation(null)).toBe(false);
    expect(isExitBeforeEntryViolation('trades_exit_after_entry')).toBe(false);
  });
});

describe('export / import', () => {
  let exported: Blob | undefined;
  const originalCreateObjectURL = URL.createObjectURL;

  // jsdom (jest 27) ships no global `crypto`; the importer calls crypto.randomUUID().
  beforeAll(() => {
    Object.defineProperty(globalThis, 'crypto', {
      value: { randomUUID },
      configurable: true,
    });
  });

  beforeEach(() => {
    exported = undefined;
    URL.createObjectURL = jest.fn((blob: Blob) => {
      exported = blob;
      return 'blob:test';
    });
    jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  });

  afterEach(() => {
    URL.createObjectURL = originalCreateObjectURL;
    jest.restoreAllMocks();
  });

  const readBlob = (blob: Blob): Promise<string> =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = () => reject(reader.error);
      reader.readAsText(blob);
    });

  const exportCsv = async (trades: Trade[]): Promise<string> => {
    await exportTrades(trades, 0, 'csv');
    return readBlob(exported!);
  };

  const importCsv = (csv: string): Promise<Trade[]> =>
    importTrades(new File([csv], 'trades.csv', { type: 'text/csv' }));

  it('exports ISO 8601 instants under Entry Time / Exit Time', async () => {
    const csv = await exportCsv([makeTrade({ entry_time: ENTRY, exit_time: EXIT })]);
    const [header, row] = csv.split('\n');
    expect(header.split(',')).toEqual(expect.arrayContaining(['Entry Time', 'Exit Time']));
    expect(row).toContain('2026-12-04T08:40:00.000Z');
    expect(row).toContain('2026-12-04T09:15:30.000Z');
  });

  it('round-trips both times to the same instant', async () => {
    const csv = await exportCsv([makeTrade({ entry_time: ENTRY, exit_time: EXIT })]);
    const [imported] = await importCsv(csv);
    expect(imported.entry_time?.getTime()).toBe(ENTRY.getTime());
    expect(imported.exit_time?.getTime()).toBe(EXIT.getTime());
  });

  it('round-trips a trade with only one time', async () => {
    const csv = await exportCsv([makeTrade({ entry_time: ENTRY, exit_time: null })]);
    const [imported] = await importCsv(csv);
    expect(imported.entry_time?.getTime()).toBe(ENTRY.getTime());
    expect(imported.exit_time).toBeUndefined();
  });

  it('does not turn the time columns into tags', async () => {
    const csv = await exportCsv([makeTrade({ entry_time: ENTRY, exit_time: EXIT })]);
    const [imported] = await importCsv(csv);
    expect(imported.tags).toBeUndefined();
  });

  // One-row CSV with the given time headers/values, as a user might hand-edit it.
  const csvWithTimes = (headers: [string, string], values: [string, string]) =>
    `Date,Amount,${headers.join(',')}
01/15/2026,100,${values.join(',')}`;

  const ISO_ENTRY = '2026-12-04T08:40:00.000Z';
  const ISO_EXIT = '2026-12-04T09:15:30.000Z';

  it('accepts camelCase entryTime / exitTime headers', async () => {
    const [imported] = await importCsv(
      csvWithTimes(['entryTime', 'exitTime'], [ISO_ENTRY, ISO_EXIT])
    );
    expect(imported.entry_time?.getTime()).toBe(ENTRY.getTime());
    expect(imported.exit_time?.getTime()).toBe(EXIT.getTime());
  });

  it('ignores unparseable time values', async () => {
    const [imported] = await importCsv(
      csvWithTimes(['Entry Time', 'Exit Time'], ['not-a-time', ISO_EXIT])
    );
    expect(imported.entry_time).toBeUndefined();
    expect(imported.exit_time?.getTime()).toBe(EXIT.getTime());
  });

  it('drops both times when the exit is before the entry', async () => {
    const [imported] = await importCsv(
      csvWithTimes(['Entry Time', 'Exit Time'], [ISO_EXIT, ISO_ENTRY])
    );
    expect(imported.entry_time).toBeUndefined();
    expect(imported.exit_time).toBeUndefined();
  });
});
