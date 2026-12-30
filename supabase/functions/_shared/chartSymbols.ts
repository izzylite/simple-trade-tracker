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

/**
 * Broker instrument → TradingView symbol: the chart's primary feed. OANDA's CFD
 * feed for FX, metals and indices (one retail broker's prices, sessions and
 * 17:00 New York daily close); Coinbase for crypto. To match a different
 * broker, change the prefixes here. Keys must equal CHART_SYMBOLS' keys.
 */
export const TRADINGVIEW_SYMBOLS: Record<string, string> = {
  ...Object.fromEntries(FX_PAIRS.map((pair) => [pair, `OANDA:${pair}`])),
  XAUUSD: 'OANDA:XAUUSD',
  XAGUSD: 'OANDA:XAGUSD',
  BTCUSD: 'COINBASE:BTCUSD',
  ETHUSD: 'COINBASE:ETHUSD',
  NAS100: 'OANDA:NAS100USD',
  US30: 'OANDA:US30USD',
  SPX500: 'OANDA:SPX500USD',
  US2000: 'OANDA:US2000USD',
  GER40: 'OANDA:DE30EUR',
  EU50: 'OANDA:EU50EUR',
  UK100: 'OANDA:UK100GBP',
  JP225: 'OANDA:JP225USD',
  AUS200: 'OANDA:AU200AUD',
};

/**
 * Broker instrument → OANDA v20 instrument (the primary feed, see _shared/oanda.ts).
 * Same prices as TRADINGVIEW_SYMBOLS' OANDA entries. Crypto is deliberately absent:
 * it charts from Coinbase via TradingView (the client's 4h grid assumes a 24x7 UTC
 * feed for crypto).
 */
export const OANDA_INSTRUMENTS: Record<string, string> = {
  ...Object.fromEntries(FX_PAIRS.map((pair) => [pair, `${pair.slice(0, 3)}_${pair.slice(3)}`])),
  XAUUSD: 'XAU_USD',
  XAGUSD: 'XAG_USD',
  NAS100: 'NAS100_USD',
  US30: 'US30_USD',
  SPX500: 'SPX500_USD',
  US2000: 'US2000_USD',
  GER40: 'DE30_EUR',
  EU50: 'EU50_EUR',
  UK100: 'UK100_GBP',
  JP225: 'JP225_USD',
  AUS200: 'AU200_AUD',
};

/** OANDA v20 instrument for a broker instrument, or null when it has none (crypto). */
export function toOandaInstrument(broker: string): string | null {
  return Object.hasOwn(OANDA_INSTRUMENTS, broker) ? OANDA_INSTRUMENTS[broker] : null;
}

/** TradingView symbol for a broker instrument, or null when it has none. */
export function toTradingViewSymbol(broker: string): string | null {
  return Object.hasOwn(TRADINGVIEW_SYMBOLS, broker) ? TRADINGVIEW_SYMBOLS[broker] : null;
}

/** Provider symbol for a broker instrument, or null when it has no chart mapping. */
export function toProviderSymbol(broker: string): string | null {
  // Own-property check: `broker` is user input, so 'constructor' / '__proto__'
  // must not resolve through Object.prototype.
  return Object.hasOwn(CHART_SYMBOLS, broker) ? CHART_SYMBOLS[broker] : null;
}
