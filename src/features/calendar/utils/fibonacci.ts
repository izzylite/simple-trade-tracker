/** Fibonacci retracement maths for the chart dialog's read-only Fib tool. */

export const FIB_RATIOS = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1] as const;

export interface FibLevel {
  ratio: number;
  price: number;
  /** e.g. "61.8% 1.08345" */
  label: string;
}

/** 0.236 -> "23.6", 0.5 -> "50", 1 -> "100" (no trailing ".0"). */
function percentText(ratio: number): string {
  return String(parseFloat((ratio * 100).toFixed(1)));
}

/**
 * Retracement levels between two prices, TradingView-style: ratio 0 sits at the end (B)
 * price and ratio 1 at the start (A) price, so levels retrace back toward the start.
 */
export function fibLevels(startPrice: number, endPrice: number, precision: number): FibLevel[] {
  return FIB_RATIOS.map((ratio) => {
    // Ratio 1 is the start price itself; interpolating it can drift in the last digit.
    const price = ratio === 1 ? startPrice : endPrice + (startPrice - endPrice) * ratio;
    return { ratio, price, label: `${percentText(ratio)}% ${price.toFixed(precision)}` };
  });
}
