import type { Vela } from '@luxalgo/vela';
import {
  createEscapeGuard,
  SURFACE_CLOSE_EVENT,
  SURFACE_OPEN_EVENT,
  type EscapeGuardHost,
} from './workspaceEscape';

function fakeChart() {
  let tool: string | null = null;
  let mode: string | null = null;
  let onSelected: ((p: { ids: string[] }) => void) | null = null;
  const drawings = {
    getTool: () => tool,
    getMode: () => mode,
    setTool: jest.fn((t: string | null) => (tool = t)),
    setMode: jest.fn((m: string | null) => (mode = m)),
    select: jest.fn(),
  };
  const on = jest.fn((event: string, handler: (p: { ids: string[] }) => void) => {
    if (event === 'drawing:selected') onSelected = handler;
    return jest.fn();
  });
  const chart = { drawings, on } as unknown as Vela;
  return {
    chart,
    drawings,
    arm: (t: string) => (tool = t),
    enterMode: (m: string) => (mode = m),
    selectIds: (ids: string[]) => onSelected?.({ ids }),
  };
}

let root: HTMLElement;
let chart: ReturnType<typeof fakeChart>;
let ws: { root: HTMLElement; chart: Vela; fullscreen: boolean };
let picking: boolean;
let exitReplayPick: jest.Mock;

beforeEach(() => {
  root = document.createElement('div');
  document.body.appendChild(root);
  chart = fakeChart();
  ws = { root, chart: chart.chart, fullscreen: false };
  picking = false;
  exitReplayPick = jest.fn();
});

afterEach(() => root.remove());

const guardFor = () => {
  const host: EscapeGuardHost = {
    ws: ws as unknown as EscapeGuardHost['ws'],
    replayPicking: () => picking,
    exitReplayPick,
  };
  const guard = createEscapeGuard(host);
  guard.follow(chart.chart);
  return guard;
};

/** Press a key on `target` the way a browser does (window capture sees it first). */
function press(target: HTMLElement, key = 'Escape') {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
}

const surface = (kind: string) => {
  const el = document.createElement('div');
  root.appendChild(el);
  el.dispatchEvent(new CustomEvent(SURFACE_OPEN_EVENT, { bubbles: true, detail: { kind } }));
  return el;
};

describe('createEscapeGuard', () => {
  it('leaves other keys and an idle chart to the dialog', () => {
    const guard = guardFor();
    expect(guard.claim(press(root, 'Enter'))).toBe('free');
    expect(guard.claim(press(root))).toBe('free');
  });

  it('stops picking a replay start bar first', () => {
    picking = true;
    chart.arm('trendline');
    const guard = guardFor();
    expect(guard.claim(press(root))).toBe('consumed');
    expect(exitReplayPick).toHaveBeenCalledTimes(1);
    expect(chart.drawings.setTool).not.toHaveBeenCalled();
  });

  it('disarms an armed tool, then lets the next Escape close', () => {
    chart.arm('fibretracement');
    const guard = guardFor();
    expect(guard.claim(press(root))).toBe('consumed');
    expect(chart.drawings.setTool).toHaveBeenCalledWith(null);
    expect(guard.claim(press(root))).toBe('free');
  });

  it('keeps a held Escape on what its first press cancelled', () => {
    chart.arm('trendline');
    const guard = guardFor();
    expect(guard.claim(press(root))).toBe('consumed');
    const repeat = new KeyboardEvent('keydown', { key: 'Escape', repeat: true });
    expect(guard.claim(repeat)).toBe('consumed');
    // A fresh press is judged again: nothing is armed now.
    expect(guard.claim(press(root))).toBe('free');
    expect(guard.claim(new KeyboardEvent('keydown', { key: 'Escape', repeat: true })))
      .toBe('free');
  });

  it('leaves the measure or eraser mode', () => {
    chart.enterMode('eraser');
    const guard = guardFor();
    expect(guard.claim(press(root))).toBe('consumed');
    expect(chart.drawings.setMode).toHaveBeenCalledWith(null);
  });

  it('clears a drawing selection', () => {
    const guard = guardFor();
    chart.selectIds(['d1']);
    expect(guard.claim(press(root))).toBe('consumed');
    expect(chart.drawings.select).toHaveBeenCalledWith(null);
    chart.selectIds([]);
    expect(guard.claim(press(root))).toBe('free');
  });

  it('leaves an Escape to an open Vela menu, judged as the key went down', () => {
    const guard = guardFor();
    const menu = surface('menu');
    // Vela's popovers close on the document's capture phase, before the dialog hears it.
    const closeFirst = () =>
      menu.dispatchEvent(new CustomEvent(SURFACE_CLOSE_EVENT, { bubbles: true, detail: {} }));
    document.addEventListener('keydown', closeFirst, true);
    const event = press(root);
    document.removeEventListener('keydown', closeFirst, true);
    expect(guard.claim(event)).toBe('vela');
    expect(guard.claim(press(root))).toBe('free');
  });

  it('ignores side panels (Escape does not close them)', () => {
    const guard = guardFor();
    surface('panel');
    expect(guard.claim(press(root))).toBe('free');
  });

  it('forgets a surface that left the DOM without announcing it', () => {
    const guard = guardFor();
    surface('popover').remove();
    expect(guard.claim(press(root))).toBe('free');
  });

  it('leaves an Escape that exits full screen to the workspace', () => {
    ws.fullscreen = true;
    const guard = guardFor();
    // Vela leaves full screen on the window's capture phase, after the guard's snapshot.
    const leave = () => (ws.fullscreen = false);
    window.addEventListener('keydown', leave, true);
    const event = press(root);
    window.removeEventListener('keydown', leave, true);
    expect(guard.claim(event)).toBe('vela');
  });

  it('leaves an Escape typed in a text field, or already handled, to Vela', () => {
    const guard = guardFor();
    const input = document.createElement('input');
    root.appendChild(input);
    expect(guard.claim(press(input))).toBe('vela');
    const handled = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
    handled.preventDefault();
    expect(guard.claim(handled)).toBe('vela');
  });

  it('stops listening once destroyed', () => {
    const remove = jest.spyOn(window, 'removeEventListener');
    const guard = guardFor();
    guard.destroy();
    expect(remove).toHaveBeenCalledWith('keydown', expect.any(Function), true);
    remove.mockRestore();
  });
});
