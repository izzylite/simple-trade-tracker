/**
 * Optional trade entry/exit times for export + import.
 *
 * Standalone on purpose: shared by tradeExportImport (legacy file importer/exporter) and the
 * mapping-dialog import (importValidation / columnDetection). Must not import from either.
 */
import { parseISO } from 'date-fns';
import { warn } from 'utils/logger';

export type TradeTimeField = 'entry_time' | 'exit_time';

export interface TradeTimes {
  entry_time?: Date;
  exit_time?: Date;
}

export const isTradeTimeField = (field: string): field is TradeTimeField =>
  field === 'entry_time' || field === 'exit_time';

/**
 * An optional trade time as an ISO 8601 UTC instant (always `Z`), or null when unset or
 * invalid. Accepts a Date or an already-serialized string (e.g. a realtime record). Used
 * for the export columns and for the repository's DB writes.
 */
export const tradeTimeToISO = (value: Date | string | null | undefined): string | null => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return isNaN(date.getTime()) ? null : date.toISOString();
};

/** A time of day after the date: `T` or a space, then hours. */
const HAS_TIME_PART = /[T ]\d{2}/;

/**
 * Parse an ISO 8601 date-time cell. Anything else (numbers, free text, blanks) is ignored,
 * and so is a date with no time: parseISO would read it as local midnight, a made-up time.
 */
export const parseTradeTime = (value: unknown): Date | undefined => {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!HAS_TIME_PART.test(text)) return undefined;
  const parsed = parseISO(text);
  return isNaN(parsed.getTime()) ? undefined : parsed;
};

export const EXIT_BEFORE_ENTRY_MESSAGE = 'Exit time must be after entry time';

/** True when a failed save tripped the DB CHECK (trades_exit_after_entry) on a swapped pair. */
export const isExitBeforeEntryViolation = (err: unknown): boolean => {
  const message = (err as { message?: unknown } | null)?.message;
  return typeof message === 'string' && message.includes('trades_exit_after_entry');
};

/** True when both are set and the exit precedes the entry (the DB CHECK would reject it). */
export const isExitBeforeEntry = (
  entry: Date | null | undefined,
  exit: Date | null | undefined
): boolean => !!entry && !!exit && exit.getTime() < entry.getTime();

/**
 * Entry/exit times from a legacy export-format row ('Entry Time' / 'entryTime', ...).
 * A mis-ordered pair is dropped entirely: it would fail the DB CHECK for its whole insert batch.
 */
export const parseImportedTradeTimes = (row: any): TradeTimes => {
  const entry_time = parseTradeTime(row['Entry Time'] ?? row.entryTime);
  const exit_time = parseTradeTime(row['Exit Time'] ?? row.exitTime);
  if (isExitBeforeEntry(entry_time, exit_time)) {
    warn('Exit time is before entry time. Ignoring both times.');
    return {};
  }
  return {
    ...(entry_time && { entry_time }),
    ...(exit_time && { exit_time }),
  };
};
