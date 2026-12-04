/**
 * Trade-chart symbols: which instruments get a price chart, and how many decimals
 * their prices carry.
 *
 * CHARTABLE_SYMBOLS must equal the keys of CHART_SYMBOLS in
 * supabase/functions/_shared/chartSymbols.ts (Deno and CRA cannot share a module).
 * priceChartSymbols.test.ts fails on drift.
 */
import {
  extractInstrumentsFromTags,
  getInstrumentCategory,
  INSTRUMENTS,
} from 'features/events/services/instrumentCatalog';

/**
 * Every catalog instrument has a chart mapping, so the catalog is the chartable set. A
 * catalog addition without a server mapping fails the drift test.
 */
export const CHARTABLE_SYMBOLS: ReadonlySet<string> = new Set(INSTRUMENTS);

/** The trade's chart symbol: its first `Asset:<SYM>` tag that has a chart mapping. */
export function resolveChartSymbol(tags?: string[]): string | null {
  const symbol = extractInstrumentsFromTags(tags ?? []).find((s) => CHARTABLE_SYMBOLS.has(s));
  return symbol ?? null;
}

/** Price decimals: JPY pairs 3, other FX 5, XAU 2, XAG 3, crypto 2, indices 1. */
export function pricePrecision(symbol: string): number {
  switch (getInstrumentCategory(symbol)) {
    case 'index':
      return 1;
    case 'crypto':
      return 2;
    case 'commodity':
      return symbol === 'XAGUSD' ? 3 : 2;
    default:
      return symbol.endsWith('JPY') ? 3 : 5;
  }
}
