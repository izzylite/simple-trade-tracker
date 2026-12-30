/**
 * The chart toolbar's default symbol: the most-traded chartable instrument in a set of
 * recent trades.
 */
import { resolveChartSymbol } from './priceChartSymbols';

/** Used when no recent trade carries a chartable `Asset:<SYM>` tag. */
export const DEFAULT_CHART_SYMBOL = 'EURUSD';

/**
 * The most frequent chartable symbol across `tagLists` (one list per trade, each counted
 * once under its own chart symbol). A tie goes to the symbol seen first; null when nothing
 * is chartable.
 */
export function mostTradedChartSymbol(tagLists: string[][]): string | null {
  const counts = new Map<string, number>(); // Map keeps first-seen order for ties
  for (const tags of tagLists) {
    const symbol = resolveChartSymbol(tags);
    if (symbol !== null) counts.set(symbol, (counts.get(symbol) ?? 0) + 1);
  }

  let best: string | null = null;
  let bestCount = 0;
  counts.forEach((count, symbol) => {
    if (count > bestCount) {
      best = symbol;
      bestCount = count;
    }
  });
  return best;
}

/** `mostTradedChartSymbol`, or `DEFAULT_CHART_SYMBOL` when nothing is chartable. */
export function pickDefaultChartSymbol(tagLists: string[][]): string {
  return mostTradedChartSymbol(tagLists) ?? DEFAULT_CHART_SYMBOL;
}
