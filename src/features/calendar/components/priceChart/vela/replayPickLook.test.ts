import { PICK_CURSOR_CSS, showPickLook } from './replayPickLook';

function setup() {
  const root = document.createElement('div');
  document.body.appendChild(root);
  const renderer = { set: jest.fn() };
  return { root, renderer };
}

afterEach(() => {
  document.head.innerHTML = '';
  document.body.innerHTML = '';
});

describe('showPickLook', () => {
  it('veils the bars after the hovered one with the chart background', () => {
    const { root, renderer } = setup();
    showPickLook(root, renderer, '#161616');
    expect(renderer.set.mock.calls[0][0].crosshairOverride.shadeRight.color).toBe('#161616');
  });

  it('marks the workspace so the plot shows the scissors cursor', () => {
    const { root, renderer } = setup();
    showPickLook(root, renderer, '#161616');
    expect(root).toHaveAttribute('data-jt-replay-pick');
  });

  it('adds the cursor stylesheet once, however often picking starts', () => {
    const { root, renderer } = setup();
    showPickLook(root, renderer, '#161616')();
    showPickLook(root, renderer, '#161616');
    const sheets = Array.from(document.head.querySelectorAll('style'));
    expect(sheets.filter((s) => s.textContent === PICK_CURSOR_CSS)).toHaveLength(1);
  });

  it("restores Vela's own crosshair and cursor on undo", () => {
    const { root, renderer } = setup();
    showPickLook(root, renderer, '#161616')();
    expect(root).not.toHaveAttribute('data-jt-replay-pick');
    expect(renderer.set).toHaveBeenLastCalledWith({ crosshairOverride: null });
  });
});
