import { ImportConfig } from '../../types/import';
import { detectColumnMapping, validateAndCorrectMappings } from '../columnDetection';
import { mapRowToTrade, TRADE_FIELD_METADATA, validateImportData } from '../importValidation';
import { parseTradeTime, tradeTimeToISO } from '../tradeTimes';

const ISO_ENTRY = '2026-12-04T08:40:00.000Z';
const ISO_EXIT = '2026-12-04T09:15:30.000Z';
const CONFIG: ImportConfig = { skipErrorRows: false, createTagsFromUnmapped: false };

// The header set the app's own export produces, so an exported file re-imports cleanly.
const EXPORT_COLUMNS = ['Date', 'Amount', 'Entry Price', 'Exit Price', 'Entry Time', 'Exit Time'];

const targetOf = (columns: string[], column: string) =>
  detectColumnMapping(columns).find((m) => m.fileColumn === column)?.target;

const mapRow = (row: Record<string, unknown>, columns = EXPORT_COLUMNS) =>
  mapRowToTrade(row, detectColumnMapping(columns), CONFIG, 0);

const baseRow = { Date: '01/15/2026', Amount: '100' };

describe('time fields in the import field metadata', () => {
  it('registers entry_time and exit_time as optional date fields', () => {
    for (const field of ['entry_time', 'exit_time'] as const) {
      expect(TRADE_FIELD_METADATA[field]).toMatchObject({ name: field, required: false });
      expect(TRADE_FIELD_METADATA[field].type).toBe('date');
    }
  });
});

describe('column auto-detection', () => {
  it("maps 'Entry Time' / 'Exit Time' to the time fields, not the date or price fields", () => {
    expect(targetOf(EXPORT_COLUMNS, 'Entry Time')).toBe('entry_time');
    expect(targetOf(EXPORT_COLUMNS, 'Exit Time')).toBe('exit_time');
  });

  it('leaves the neighbouring columns on their own fields', () => {
    expect(targetOf(EXPORT_COLUMNS, 'Date')).toBe('trade_date');
    expect(targetOf(EXPORT_COLUMNS, 'Entry Price')).toBe('entry_price');
    expect(targetOf(EXPORT_COLUMNS, 'Exit Price')).toBe('exit_price');
  });

  it.each([
    ['entryTime', 'exitTime'],
    ['entry_time', 'exit_time'],
    ['ENTRY TIME', 'EXIT TIME'],
  ])('also recognises %s / %s', (entry, exit) => {
    expect(targetOf(['Date', 'Amount', entry, exit], entry)).toBe('entry_time');
    expect(targetOf(['Date', 'Amount', entry, exit], exit)).toBe('exit_time');
  });
});

describe('mapping a row', () => {
  it('delivers both times as Dates at the same instant', () => {
    const { trade, errors } = mapRow({
      ...baseRow,
      'Entry Time': ISO_ENTRY,
      'Exit Time': ISO_EXIT,
    });
    expect(errors).toEqual([]);
    expect(trade.entry_time).toBeInstanceOf(Date);
    expect(trade.entry_time!.getTime()).toBe(new Date(ISO_ENTRY).getTime());
    expect(trade.exit_time).toBeInstanceOf(Date);
    expect(trade.exit_time!.getTime()).toBe(new Date(ISO_EXIT).getTime());
  });

  it('keeps the instant for an offset time (09:42 at UTC+1 is 08:42 UTC)', () => {
    const { trade } = mapRow({ ...baseRow, 'Entry Time': '2026-12-04T09:42:00+01:00' });
    expect(trade.entry_time!.toISOString()).toBe('2026-12-04T08:42:00.000Z');
  });

  it('maps a single time on its own', () => {
    const { trade, errors } = mapRow({ ...baseRow, 'Entry Time': ISO_ENTRY, 'Exit Time': '' });
    expect(errors).toEqual([]);
    expect(trade.entry_time).toBeInstanceOf(Date);
    expect(trade).not.toHaveProperty('exit_time');
  });

  it.each([
    ['free text', 'not-a-time'],
    ['an Excel serial number', 46000],
    ['a numeric string', '5'],
    ['a blank', '   '],
    ['a date with no time', '2026-12-04'],
  ])('ignores %s without raising a row error', (_label, value) => {
    const { trade, errors } = mapRow({ ...baseRow, 'Entry Time': value, 'Exit Time': ISO_EXIT });
    expect(errors).toEqual([]);
    expect(trade).not.toHaveProperty('entry_time');
    expect(trade.exit_time).toBeInstanceOf(Date);
  });

  it('drops both times (with a warning) when the exit is before the entry', () => {
    const { trade, errors, warnings } = mapRow({
      ...baseRow,
      'Entry Time': ISO_EXIT,
      'Exit Time': ISO_ENTRY,
    });
    expect(errors).toEqual([]);
    expect(trade).not.toHaveProperty('entry_time');
    expect(trade).not.toHaveProperty('exit_time');
    expect(warnings.some((w) => w.field === 'exit_time')).toBe(true);
  });

  it('flows through validateImportData into the preview rows that get imported', () => {
    const rows = [{ ...baseRow, 'Entry Time': ISO_ENTRY, 'Exit Time': ISO_EXIT }];
    const { previewRows } = validateImportData(rows, detectColumnMapping(EXPORT_COLUMNS), CONFIG);
    expect(previewRows[0].isValid).toBe(true);
    expect(previewRows[0].mappedData.entry_time!.getTime()).toBe(new Date(ISO_ENTRY).getTime());
    expect(previewRows[0].mappedData.exit_time!.getTime()).toBe(new Date(ISO_EXIT).getTime());
  });
});

describe('mapping compatibility check', () => {
  const fileData = (values: unknown[]) => ({
    columns: ['Entry Time'],
    rows: values.map((v) => ({ 'Entry Time': v })),
  });
  const entryMapping = detectColumnMapping(['Entry Time']);

  it('keeps an ISO time column mapped', () => {
    const { corrections, correctedMappings } = validateAndCorrectMappings(
      entryMapping,
      fileData([ISO_ENTRY, ISO_EXIT, ''])
    );
    expect(corrections).toEqual([]);
    expect(correctedMappings[0].target).toBe('entry_time');
  });

  it('un-maps a column whose values are not ISO 8601 times', () => {
    const { corrections, correctedMappings } = validateAndCorrectMappings(
      entryMapping,
      fileData(['morning', 'afternoon', 'late'])
    );
    expect(corrections).toHaveLength(1);
    expect(correctedMappings[0].target).toBe('ignore');
  });
});

describe('parseTradeTime', () => {
  it('reads ISO date-times, with T or a space, in UTC or with an offset', () => {
    expect(parseTradeTime(ISO_ENTRY)?.toISOString()).toBe(ISO_ENTRY);
    expect(parseTradeTime('2026-12-04T09:40:00+01:00')?.toISOString()).toBe(ISO_ENTRY);
    expect(parseTradeTime(' 2026-12-04 09:40 ')).toBeInstanceOf(Date);
  });

  it('rejects a date with no time part instead of reading it as local midnight', () => {
    expect(parseTradeTime('2026-12-04')).toBeUndefined();
    expect(parseTradeTime('20261204')).toBeUndefined();
  });
});

describe('tradeTimeToISO', () => {
  it('serializes a Date or an ISO string as a UTC instant', () => {
    expect(tradeTimeToISO(new Date(ISO_ENTRY))).toBe(ISO_ENTRY);
    expect(tradeTimeToISO('2026-12-04T09:40:00+01:00')).toBe(ISO_ENTRY);
  });

  it('returns null when unset or invalid', () => {
    [null, undefined, '', 'nope', new Date(NaN)].forEach((v) =>
      expect(tradeTimeToISO(v)).toBeNull()
    );
  });
});
