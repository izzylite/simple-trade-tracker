/**
 * The Vela chart theme built from the app's MUI theme: Vela's own dark or light base,
 * re-skinned with the app's violet accent, font and card surface. Candle colours are not
 * part of it: ChartWorkspace sets them as explicit options so they stay neutral across
 * switches.
 */
import type { Theme } from '@mui/material/styles';
import { createTheme, resolveTheme } from '@luxalgo/vela';

export function velaTheme(muiTheme: Theme): ReturnType<typeof createTheme> {
  const { palette, typography } = muiTheme;
  return createTheme({
    base: palette.mode,
    accent: palette.primary.main,
    font: String(typography.fontFamily),
    colors: { background: palette.background.paper },
  });
}

/** A chart's background and text colors (its renderer config's `layout`). */
export interface LayoutColors {
  background?: string;
  textColor?: string;
}

/**
 * The colors in `layout` the user set, i.e. the ones that differ from what `muiTheme` gives
 * the chart. Vela's `setTheme` resets both to the new theme's (any new theme object, even an
 * equal one), so an app light/dark switch would throw away a background the user chose.
 */
export function customLayoutColors(layout: LayoutColors | undefined, muiTheme: Theme): LayoutColors {
  const themed = resolveTheme(velaTheme(muiTheme));
  const custom: LayoutColors = {};
  if (layout?.background && layout.background !== themed.background) custom.background = layout.background;
  if (layout?.textColor && layout.textColor !== themed.textColor) custom.textColor = layout.textColor;
  return custom;
}
