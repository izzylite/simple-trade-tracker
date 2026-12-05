import { act, renderHook } from '@testing-library/react';
import type { IChartApi, ISeriesApi } from 'lightweight-charts';
import { FibRetracementPrimitive, type FibColors } from './FibRetracementPrimitive';
import { useFibTool } from './useFibTool';

jest.mock('lightweight-charts', () => ({
  MismatchDirection: { NearestLeft: -1, None: 0, NearestRight: 1 },
}));

const COLORS: FibColors = { line: '#8a8f98', highlight: '#7c3aed', fontFamily: 'Inter' };
const SCROLL = { mouseWheel: true, pressedMouseMove: true };
const SCALE = { mouseWheel: true, pinch: true, axisPressedMouseMove: { time: true, price: true } };
/** Container offset on the page: pointer coordinates are relative to it. */
const LEFT = 10;
const TOP = 20;
/** Bars exist for x < 500; beyond it coordinateToTime returns null (past the last bar). */
const LAST_BAR_X = 500;
const LAST_BAR_TIME = 9_000;

function makeApi() {
  const timeScale = {
    coordinateToTime: jest.fn((x: number) => (x < LAST_BAR_X ? 1_000 + x : null)),
    coordinateToLogical: jest.fn((x: number) => x / 10),
    timeToCoordinate: jest.fn(() => 0),
  };
  const chart = {
    applyOptions: jest.fn(),
    options: jest.fn(() => ({ handleScroll: SCROLL, handleScale: SCALE })),
    timeScale: () => timeScale,
  };
  const series = {
    attachPrimitive: jest.fn(),
    detachPrimitive: jest.fn(),
    coordinateToPrice: jest.fn((y: number) => 2 - y / 100),
    priceToCoordinate: jest.fn(() => 0),
    dataByIndex: jest.fn((index: number, direction: number) =>
      direction === -1 && index >= LAST_BAR_X / 10 ? { time: LAST_BAR_TIME } : null
    ),
  };
  const api = {
    chart: chart as unknown as IChartApi,
    series: series as unknown as ISeriesApi<'Candlestick'>,
  };
  return { api, chart, series, timeScale };
}

function makeContainer() {
  const container = document.createElement('div');
  container.getBoundingClientRect = () => ({ left: LEFT, top: TOP }) as DOMRect;
  // A pre-existing value, to prove it is put back after Fib mode.
  container.style.touchAction = 'pan-y';
  document.body.appendChild(container);
  return container;
}

/** jsdom has no PointerEvent: a MouseEvent with a pointerId stands in for one. */
function pointer(target: EventTarget, type: string, x: number, y: number, extra = {}) {
  const event = new MouseEvent(type, {
    clientX: LEFT + x,
    clientY: TOP + y,
    button: 0,
    bubbles: true,
    cancelable: true,
    ...extra,
  });
  Object.defineProperty(event, 'pointerId', { value: 1 });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

function pressEscape() {
  const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  act(() => {
    document.body.dispatchEvent(event);
  });
  return event;
}

function setup() {
  const mocks = makeApi();
  const container = makeContainer();
  const setAnchors = jest.spyOn(FibRetracementPrimitive.prototype, 'setAnchors');
  const view = renderHook(
    ({ api }) => useFibTool(api, { precision: 2, colors: COLORS, container }),
    { initialProps: { api: mocks.api as typeof mocks.api | null } }
  );
  const toggle = () => act(() => view.result.current.toggle());
  return { ...mocks, container, setAnchors, view, toggle };
}

/** Anchor the hook produces for container point (x, y): time 1000 + x, price 2 - y / 100. */
const anchorAt = (x: number, y: number) => ({ time: 1_000 + x, price: 2 - y / 100 });

afterEach(() => {
  jest.restoreAllMocks();
  document.body.textContent = '';
});

describe('useFibTool', () => {
  it('attaches one primitive to the series and starts inactive with no Fib', () => {
    const { series, view } = setup();
    expect(series.attachPrimitive).toHaveBeenCalledTimes(1);
    expect(series.attachPrimitive.mock.calls[0][0]).toBeInstanceOf(FibRetracementPrimitive);
    expect(view.result.current.active).toBe(false);
    expect(view.result.current.hasFib).toBe(false);
  });

  it('toggle on disables chart scroll/scale and page touch scrolling', () => {
    const { chart, container, view, toggle } = setup();
    toggle();
    expect(view.result.current.active).toBe(true);
    expect(chart.applyOptions).toHaveBeenCalledWith({ handleScroll: false, handleScale: false });
    expect(container.style.touchAction).toBe('none');
  });

  it('toggle off restores the previous scroll/scale options', () => {
    const { chart, container, view, toggle } = setup();
    toggle();
    toggle();
    expect(view.result.current.active).toBe(false);
    expect(chart.applyOptions).toHaveBeenLastCalledWith({
      handleScroll: SCROLL,
      handleScale: SCALE,
    });
    expect(container.style.touchAction).toBe('pan-y');
  });

  it('ignores pointer events while inactive', () => {
    const { container, setAnchors } = setup();
    pointer(container, 'pointerdown', 100, 100);
    pointer(container, 'pointermove', 200, 50);
    pointer(container, 'pointerup', 200, 50);
    expect(setAnchors).not.toHaveBeenCalled();
  });

  it('down sets A, move updates B live, up fixes B and leaves Fib mode', () => {
    const { chart, container, setAnchors, view, toggle } = setup();
    toggle();

    pointer(container, 'pointerdown', 100, 100);
    expect(setAnchors).toHaveBeenLastCalledWith(anchorAt(100, 100), null);

    pointer(container, 'pointermove', 200, 50);
    expect(setAnchors).toHaveBeenLastCalledWith(anchorAt(100, 100), anchorAt(200, 50));

    pointer(container, 'pointerup', 250, 20);
    expect(setAnchors).toHaveBeenLastCalledWith(anchorAt(100, 100), anchorAt(250, 20));
    expect(view.result.current.active).toBe(false);
    expect(view.result.current.hasFib).toBe(true);
    expect(chart.applyOptions).toHaveBeenLastCalledWith({
      handleScroll: SCROLL,
      handleScale: SCALE,
    });
    expect(container.style.touchAction).toBe('pan-y');
  });

  it('prevents the default action of the drawing pointerdown', () => {
    const { container, toggle } = setup();
    toggle();
    expect(pointer(container, 'pointerdown', 100, 100).defaultPrevented).toBe(true);
  });

  it('clamps a point past the last bar to the last bar instead of dropping it', () => {
    const { container, setAnchors, series, toggle } = setup();
    toggle();
    pointer(container, 'pointerdown', 100, 100);
    pointer(container, 'pointermove', 640, 50);
    expect(series.dataByIndex).toHaveBeenCalledWith(64, -1);
    expect(setAnchors).toHaveBeenLastCalledWith(anchorAt(100, 100), {
      time: LAST_BAR_TIME,
      price: 1.5,
    });
  });

  it('ignores non-primary mouse buttons', () => {
    const { container, setAnchors, toggle } = setup();
    toggle();
    pointer(container, 'pointerdown', 100, 100, { button: 2 });
    expect(setAnchors).not.toHaveBeenCalled();
  });

  it('a tap without a price change places nothing and stays in Fib mode', () => {
    const { container, setAnchors, view, toggle } = setup();
    toggle();
    pointer(container, 'pointerdown', 100, 100);
    pointer(container, 'pointerup', 100, 100);
    expect(setAnchors).toHaveBeenLastCalledWith(null, null);
    expect(view.result.current.active).toBe(true);
    expect(view.result.current.hasFib).toBe(false);
  });

  it('clear() removes the Fib', () => {
    const { container, setAnchors, view, toggle } = setup();
    toggle();
    pointer(container, 'pointerdown', 100, 100);
    pointer(container, 'pointerup', 200, 50);
    act(() => view.result.current.clear());
    expect(setAnchors).toHaveBeenLastCalledWith(null, null);
    expect(view.result.current.hasFib).toBe(false);
  });

  it('clear() mid-draw cancels the draw and leaves Fib mode', () => {
    const { chart, container, setAnchors, view, toggle } = setup();
    toggle();
    pointer(container, 'pointerdown', 100, 100);
    act(() => view.result.current.clear());
    expect(view.result.current.active).toBe(false);
    expect(chart.applyOptions).toHaveBeenLastCalledWith({
      handleScroll: SCROLL,
      handleScale: SCALE,
    });
    setAnchors.mockClear();
    pointer(container, 'pointermove', 200, 50);
    expect(setAnchors).not.toHaveBeenCalled();
  });

  it('Escape mid-draw cancels the draw, leaves Fib mode and restores scrolling', () => {
    const { chart, container, setAnchors, view, toggle } = setup();
    toggle();
    pointer(container, 'pointerdown', 100, 100);
    pointer(container, 'pointermove', 200, 50);

    pressEscape();
    expect(setAnchors).toHaveBeenLastCalledWith(null, null);
    expect(view.result.current.active).toBe(false);
    expect(view.result.current.hasFib).toBe(false);
    expect(chart.applyOptions).toHaveBeenLastCalledWith({
      handleScroll: SCROLL,
      handleScale: SCALE,
    });

    setAnchors.mockClear();
    pointer(container, 'pointermove', 300, 10);
    pointer(container, 'pointerup', 300, 10);
    expect(setAnchors).not.toHaveBeenCalled();
  });

  it('Escape while redrawing restores the Fib that was already placed', () => {
    const { container, setAnchors, view, toggle } = setup();
    toggle();
    pointer(container, 'pointerdown', 100, 100);
    pointer(container, 'pointerup', 200, 50);
    toggle();
    pointer(container, 'pointerdown', 300, 10);
    pointer(container, 'pointermove', 350, 80);

    pressEscape();
    expect(setAnchors).toHaveBeenLastCalledWith(anchorAt(100, 100), anchorAt(200, 50));
    expect(view.result.current.hasFib).toBe(true);
  });

  it('Escape in Fib mode does not reach other listeners (e.g. a dialog closing)', () => {
    const { toggle } = setup();
    const outer = jest.fn();
    document.addEventListener('keydown', outer);
    toggle();
    pressEscape();
    expect(outer).not.toHaveBeenCalled();
    pressEscape();
    expect(outer).toHaveBeenCalledTimes(1);
    document.removeEventListener('keydown', outer);
  });

  it('pointercancel abandons the draw but stays in Fib mode', () => {
    const { container, setAnchors, view, toggle } = setup();
    toggle();
    pointer(container, 'pointerdown', 100, 100);
    pointer(container, 'pointercancel', 100, 100);
    expect(setAnchors).toHaveBeenLastCalledWith(null, null);
    expect(view.result.current.active).toBe(true);
  });

  it('unmount detaches the primitive, restores options and removes listeners', () => {
    const { chart, series, container, setAnchors, view, toggle } = setup();
    toggle();
    pointer(container, 'pointerdown', 100, 100);
    view.unmount();

    expect(series.detachPrimitive).toHaveBeenCalledWith(series.attachPrimitive.mock.calls[0][0]);
    expect(chart.applyOptions).toHaveBeenLastCalledWith({
      handleScroll: SCROLL,
      handleScale: SCALE,
    });
    expect(container.style.touchAction).toBe('pan-y');
    setAnchors.mockClear();
    pointer(container, 'pointermove', 200, 50);
    expect(setAnchors).not.toHaveBeenCalled();
  });

  it('survives teardown after the chart was already removed', () => {
    const { chart, series, view, toggle } = setup();
    toggle();
    chart.applyOptions.mockImplementation(() => {
      throw new Error('Value is null');
    });
    series.detachPrimitive.mockImplementation(() => {
      throw new Error('Value is null');
    });
    expect(() => view.unmount()).not.toThrow();
  });

  it('a new api detaches from the old series, attaches to the new one and drops the Fib', () => {
    const { series, container, view, toggle } = setup();
    toggle();
    pointer(container, 'pointerdown', 100, 100);
    pointer(container, 'pointerup', 200, 50);
    expect(view.result.current.hasFib).toBe(true);

    const next = makeApi();
    view.rerender({ api: next.api });
    expect(series.detachPrimitive).toHaveBeenCalledTimes(1);
    expect(next.series.attachPrimitive).toHaveBeenCalledTimes(1);
    expect(view.result.current.hasFib).toBe(false);
  });

  it('a null api detaches the primitive', () => {
    const { series, view } = setup();
    view.rerender({ api: null });
    expect(series.detachPrimitive).toHaveBeenCalledTimes(1);
  });
});
