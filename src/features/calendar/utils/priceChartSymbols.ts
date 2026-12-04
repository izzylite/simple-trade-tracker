/**
 * Trade-chart symbols: which instruments get a price chart, and how many decimals
 * their prices carry.
 *
 * CHARTABLE_SYMBOLS duplicates the keys of CHART_SYMBOLS in
 * supabase/functions/_shared/chartSymbols.ts on purpose (Deno and CRA cannot share
 * a module). Keep the two in sync; priceChart.test.ts fails on drift.
 */
import {
  extractInstrumentsFromTags,
  getInstrumentCategory,
} from 'features/events/services/instrumentCatalog';

/** The 28 forex pairs in the instrument catalog. */
const FX_PAIRS = [
  'EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'USDCAD', 'NZDUSD', 'USDCHF',
  'EURJPY', 'EURGBP', 'EURAUD', 'EURCAD', 'EURCHF', 'EURNZD',
  'GBPJPY', 'GBPAUD', 'GBPCAD', 'GBPCHF', 'GBPNZD',
  'AUDJPY', 'CADJPY', 'CHFJPY', 'NZDJPY',
  'AUDCAD', 'AUDCHF', 'AUDNZD', 'CADCHF', 'NZDCAD', 'NZDCHF',
];

const OTHER_SYMBOLS = [
  'XAUUSD', 'XAGUSD', 'BTCUSD', 'ETHUSD',
  'NAS100', 'US30', 'SPX500', 'US2000', 'GER40', 'EU50', 'UK100', 'JP225', 'AUS200',
];

export const CHARTABLE_SYMBOLS: ReadonlySet<string> = new Set([...FX_PAIRS, ...OTHER_SYMBOLS]);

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
