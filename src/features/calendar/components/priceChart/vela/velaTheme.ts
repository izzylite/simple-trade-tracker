/**
 * The Vela chart theme built from the app's MUI theme: Vela's own dark or light base,
 * re-skinned with the app's violet accent, font and card surface. Candle colours are not
 * part of it: ChartWorkspace sets them as explicit options so they stay neutral across
 * switches.
 */
import type { Theme } from '@mui/material/styles';
import { createTheme } from '@luxalgo/vela';

export function velaTheme(muiTheme: Theme): ReturnType<typeof createTheme> {
  const { palette, typography } = muiTheme;
  return createTheme({
    base: palette.mode,
    accent: palette.primary.main,
    font: String(typography.fontFamily),
    colors: { background: palette.background.paper },
  });
}
