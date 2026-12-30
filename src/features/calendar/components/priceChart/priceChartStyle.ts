/**
 * Theme colours for the chart, resolved from the MUI theme: Vela draws on canvas, which
 * cannot read CSS variables.
 *
 * Design rules (DESIGN.md): candles stay neutral because green/red are reserved for
 * win/loss; violet marks the entry.
 */
import type { Theme } from '@mui/material/styles';
import type { MarkerTone } from '../../utils/priceChartOverlays';

export interface PriceChartColors {
  entry: string;
  tone: Record<MarkerTone, string>;
  upCandle: string;
  downCandle: string;
}

export function getPriceChartColors(theme: Theme): PriceChartColors {
  const { palette } = theme;
  return {
    entry: palette.primary.main,
    tone: { win: palette.success.main, loss: palette.error.main, flat: palette.text.secondary },
    upCandle: palette.text.secondary,
    downCandle: palette.text.tertiary,
  };
}
