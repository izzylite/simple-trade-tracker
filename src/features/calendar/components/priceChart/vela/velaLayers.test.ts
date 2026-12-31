import { Z_INDEX } from 'styles/zIndex';
import { ensureVelaLayerStyles, VELA_LAYER_CSS, VELA_LAYER_STYLE_ID } from './velaLayers';

afterEach(() => document.getElementById(VELA_LAYER_STYLE_ID)?.remove());

describe('ensureVelaLayerStyles', () => {
  it("lifts Vela's dialogs, menus and tooltips above the chart dialog, in that order", () => {
    const z = [Z_INDEX.CHART_VELA_DIALOG, Z_INDEX.CHART_VELA_MENU, Z_INDEX.CHART_VELA_TOOLTIP];
    expect(z.every((v) => v > Z_INDEX.NESTED_DIALOG_POPUP && v < Z_INDEX.SNACKBAR)).toBe(true);
    expect([...z].sort((a, b) => a - b)).toEqual(z);
  });

  it('installs one rule with those values', () => {
    ensureVelaLayerStyles();
    ensureVelaLayerStyles();
    expect(document.querySelectorAll(`#${VELA_LAYER_STYLE_ID}`)).toHaveLength(1);
    expect(document.getElementById(VELA_LAYER_STYLE_ID)!.textContent).toBe(VELA_LAYER_CSS);
    expect(VELA_LAYER_CSS).toContain(`--vela-z-dialog: ${Z_INDEX.CHART_VELA_DIALOG};`);
  });
});
