import { createAppTheme } from 'theme';
import { velaTheme } from './velaTheme';

// Jest cannot load Vela (ESM + WebGL): createTheme hands its input back so it can be read.
jest.mock('@luxalgo/vela', () => ({ createTheme: (input: unknown) => ({ input }) }));

const dark = createAppTheme('dark');
const light = createAppTheme('light');

describe('velaTheme', () => {
  it('starts from Vela dark in dark mode and light in light mode', () => {
    expect(velaTheme(dark).input.base).toBe('dark');
    expect(velaTheme(light).input.base).toBe('light');
  });

  it('takes the accent, font and surface from the MUI theme', () => {
    expect(velaTheme(dark).input).toEqual({
      base: 'dark',
      accent: dark.palette.primary.main,
      font: String(dark.typography.fontFamily),
      colors: { background: dark.palette.background.paper },
    });
    expect(velaTheme(light).input.colors).toEqual({
      background: light.palette.background.paper,
    });
  });
});
