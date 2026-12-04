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

/** ISO 8601 UTC instant for the export columns ('' when unset or invalid). */
export const formatTradeTime = (value: Date | string | null | undefined): string => {
  if (!value) return '';
  const date = new Date(value);
  return isNaN(date.getTime()) ? '' : date.toISOString();
};

/** Parse an ISO 8601 cell. Anything else (numbers, free text, blanks) is ignored. */
export const parseTradeTime = (value: unknown): Date | undefined => {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const parsed = parseISO(value.trim());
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
