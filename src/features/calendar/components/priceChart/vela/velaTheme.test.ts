import { createAppTheme } from 'theme';
import { customLayoutColors, velaTheme } from './velaTheme';

// Jest cannot load Vela (ESM + WebGL): createTheme hands its input back so it can be read,
// and resolveTheme gives the surface as the background and a fixed text colour per base.
jest.mock('@luxalgo/vela', () => ({
  createTheme: (input: unknown) => ({ input }),
  resolveTheme: (t: { input: { base: string; colors: { background: string } } }) => ({
    background: t.input.colors.background,
    textColor: t.input.base === 'dark' ? '#b2b5be' : '#1e293b',
  }),
}));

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

describe('customLayoutColors', () => {
  it('is empty while the chart shows the theme\'s own colours', () => {
    const layout = { background: dark.palette.background.paper, textColor: '#b2b5be' };
    expect(customLayoutColors(layout, dark)).toEqual({});
  });

  it('keeps the colours the user chose', () => {
    expect(customLayoutColors({ background: '#ffffff', textColor: '#b2b5be' }, dark)).toEqual({
      background: '#ffffff',
    });
  });
});
