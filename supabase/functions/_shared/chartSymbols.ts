/**
 * Trade-chart symbol map: broker instrument (the `Asset:<SYM>` tag value, see
 * src/features/events/services/instrumentCatalog.ts) → Yahoo-format provider symbol.
 *
 * This is deliberately NOT BROKER_TO_YAHOO in instruments.ts. That map serves
 * Orion's market-data tools and points metals at futures (`GC=F`) and NAS100 at
 * the Composite (`^IXIC`). A trader's chart must show the instrument they
 * actually traded: spot metals (Twelve Data `XAU/USD`) and the Nasdaq 100.
 *
 * Keep the keys in sync with CHARTABLE_SYMBOLS in
 * src/features/calendar/utils/priceChartSymbols.ts.
 */

/** The 28 forex pairs in the instrument catalog; each maps to `<PAIR>=X`. */
const FX_PAIRS = [
  'EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'USDCAD', 'NZDUSD', 'USDCHF',
  'EURJPY', 'EURGBP', 'EURAUD', 'EURCAD', 'EURCHF', 'EURNZD',
  'GBPJPY', 'GBPAUD', 'GBPCAD', 'GBPCHF', 'GBPNZD',
  'AUDJPY', 'CADJPY', 'CHFJPY', 'NZDJPY',
  'AUDCAD', 'AUDCHF', 'AUDNZD', 'CADCHF', 'NZDCAD', 'NZDCHF',
];

export const CHART_SYMBOLS: Record<string, string> = {
  ...Object.fromEntries(FX_PAIRS.map((pair) => [pair, `${pair}=X`])),
  // Metals: spot via Twelve Data (NOT the GC=F / SI=F futures).
  XAUUSD: 'XAUUSD=X',
  XAGUSD: 'XAGUSD=X',
  BTCUSD: 'BTC-USD',
  ETHUSD: 'ETH-USD',
  // Indices have no Twelve Data coverage on our plan, so they resolve via Yahoo.
  NAS100: '^NDX',
  US30: '^DJI',
  SPX500: '^GSPC',
  US2000: '^RUT',
  GER40: '^GDAXI',
  EU50: '^STOXX50E',
  UK100: '^FTSE',
  JP225: '^N225',
  AUS200: '^AXJO',
};

/** Provider symbol for a broker instrument, or null when it has no chart mapping. */
export function toProviderSymbol(broker: string): string | null {
  // Own-property check: `broker` is user input, so 'constructor' / '__proto__'
  // must not resolve through Object.prototype.
  return Object.hasOwn(CHART_SYMBOLS, broker) ? CHART_SYMBOLS[broker] : null;
}
