/**
 * The topbar "Pine" button that opens the Pine scripts panel (Vela's open-source shell has
 * no script editor). Like the Replay action: Vela's action registry is global, so the
 * action is registered once per page and routes each press to the workspace that projected
 * it (`ctx.host` is that workspace's root). A workspace with no attached opener hides it.
 */
import { registerWidgetAction, type WidgetContext } from '@luxalgo/vela/plugin';
import { registerIcon, svg16 } from '@luxalgo/vela/ui';

export const PINE_ACTION_ID = 'journotrades.pine';
const PINE_ICON_ID = 'journotrades-pine';

const openers = new WeakMap<HTMLElement, () => void>();
let registered = false;

/** Register the icon and the action, once per page. */
export function ensurePineAction(): void {
  if (registered) return;
  registered = true;
  // Code brackets: `< >`.
  registerIcon(PINE_ICON_ID, svg16('<path d="M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5"/>'));
  registerWidgetAction({
    id: PINE_ACTION_ID,
    target: 'topbar',
    label: 'Pine',
    icon: PINE_ICON_ID,
    align: 'left',
    when: (ctx: WidgetContext) => openers.has(ctx.host),
    run: (ctx: WidgetContext) => openers.get(ctx.host)?.(),
  });
}

/** Route the action of the workspace rooted at `root` to `open`; returns the detach. */
export function attachPineOpener(root: HTMLElement, open: () => void): () => void {
  openers.set(root, open);
  return () => {
    if (openers.get(root) === open) openers.delete(root);
  };
}
