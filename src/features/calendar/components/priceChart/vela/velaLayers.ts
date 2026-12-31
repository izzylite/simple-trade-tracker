/**
 * Vela mounts its dialogs, menus and tooltips on <body> (`.vela-ui-layer`), stacked by its
 * `--vela-z-*` tokens (dialog 40, menu 50, tooltip 60). The chart itself lives in an MUI
 * dialog at Z_INDEX.NESTED_DIALOG (1650), so every Vela dialog opened behind it. This lifts
 * those layers onto the app's z-index scale, keeping their order among themselves.
 *
 * Vela declares the tokens inside `@layer vela.theme`; an unlayered rule outranks any layered
 * one, so this plain rule wins without `!important`. Vela's form popovers already use 6000.
 */
import { Z_INDEX } from 'styles/zIndex';

export const VELA_LAYER_STYLE_ID = 'journotrades-vela-layers';

export const VELA_LAYER_CSS = `.vela-ui-layer {
  --vela-z-dialog: ${Z_INDEX.CHART_VELA_DIALOG};
  --vela-z-menu: ${Z_INDEX.CHART_VELA_MENU};
  --vela-z-tooltip: ${Z_INDEX.CHART_VELA_TOOLTIP};
}`;

/** Install the rule once per document. */
export function ensureVelaLayerStyles(doc: Document = document): void {
  if (doc.getElementById(VELA_LAYER_STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = VELA_LAYER_STYLE_ID;
  style.textContent = VELA_LAYER_CSS;
  doc.head.appendChild(style);
}
