import { renderHook } from '@testing-library/react';
import type { Vela } from '@luxalgo/vela';
import type { DrawingSpec } from './tradeDrawings';
import { useTradeDrawings } from './useTradeDrawings';

/** The `chart.drawings` surface the hook uses; `add` mints ids, null for a rejected type. */
function fakeChart() {
  let seq = 0;
  const drawings = {
    add: jest.fn((type: string) => (type === 'unsupported' ? null : { id: `dw-${(seq += 1)}` })),
    lock: jest.fn(),
    remove: jest.fn(),
    removeMany: jest.fn(),
    toJSON: jest.fn(),
  };
  return { chart: { drawings } as unknown as Vela, drawings };
}

const point = { time: 1_700_000_000_000, price: 100 };
const SPECS_A: DrawingSpec[] = [
  { type: 'arrowmarkup', init: { anchors: [point] } },
  { type: 'hray', init: { anchors: [point] } },
];
const SPECS_B: DrawingSpec[] = [{ type: 'trendline', init: { anchors: [point, point] } }];

type Props = { chart: Vela | null; specs: DrawingSpec[] };
const render = (initial: Props) =>
  renderHook(({ chart, specs }: Props) => useTradeDrawings(chart, specs), {
    initialProps: initial,
  });

describe('useTradeDrawings', () => {
  it('adds each spec, locks it, and returns the ids it owns', () => {
    const { chart, drawings } = fakeChart();
    const { result } = render({ chart, specs: SPECS_A });
    expect(drawings.add).toHaveBeenCalledWith('arrowmarkup', SPECS_A[0].init);
    expect(drawings.add).toHaveBeenCalledWith('hray', SPECS_A[1].init);
    expect(drawings.lock.mock.calls).toEqual([['dw-1'], ['dw-2']]);
    expect(Array.from(result.current)).toEqual(['dw-1', 'dw-2']);
  });

  it('returns an empty set and touches nothing without a chart', () => {
    const { result } = render({ chart: null, specs: SPECS_A });
    expect(result.current.size).toBe(0);
  });

  it('replaces its drawings when the specs change', () => {
    const { chart, drawings } = fakeChart();
    const { result, rerender } = render({ chart, specs: SPECS_A });
    rerender({ chart, specs: SPECS_B });
    expect(drawings.removeMany).toHaveBeenCalledTimes(1);
    expect(drawings.removeMany).toHaveBeenCalledWith(['dw-1', 'dw-2']);
    expect(drawings.add).toHaveBeenLastCalledWith('trendline', SPECS_B[0].init);
    expect(Array.from(result.current)).toEqual(['dw-3']);
  });

  it('keeps its drawings when re-rendered with equal specs in a new array', () => {
    const { chart, drawings } = fakeChart();
    const { result, rerender } = render({ chart, specs: SPECS_A });
    rerender({ chart, specs: SPECS_A.map((s) => ({ ...s })) });
    expect(drawings.removeMany).not.toHaveBeenCalled();
    expect(drawings.add).toHaveBeenCalledTimes(2);
    expect(Array.from(result.current)).toEqual(['dw-1', 'dw-2']);
  });

  it('skips a drawing Vela does not place (add returns null)', () => {
    const { chart, drawings } = fakeChart();
    const specs = [{ type: 'unsupported', init: {} }, ...SPECS_B];
    const { result } = render({ chart, specs });
    expect(drawings.lock.mock.calls).toEqual([['dw-1']]);
    expect(Array.from(result.current)).toEqual(['dw-1']);
  });

  it('draws on the new chart and leaves the old (destroyed) one alone', () => {
    const first = fakeChart();
    const second = fakeChart();
    const { result, rerender } = render({ chart: first.chart, specs: SPECS_A });
    rerender({ chart: null, specs: SPECS_A });
    expect(result.current.size).toBe(0);
    rerender({ chart: second.chart, specs: SPECS_A });
    expect(first.drawings.removeMany).not.toHaveBeenCalled();
    expect(second.drawings.add).toHaveBeenCalledTimes(2);
    expect(Array.from(result.current)).toEqual(['dw-1', 'dw-2']);
  });

  it('removes its drawings on unmount while the chart is alive', () => {
    const { chart, drawings } = fakeChart();
    const { unmount } = render({ chart, specs: SPECS_A });
    unmount();
    expect(drawings.removeMany).toHaveBeenCalledWith(['dw-1', 'dw-2']);
  });

  it('removes nothing on unmount after the chart went away', () => {
    const { chart, drawings } = fakeChart();
    const { rerender, unmount } = render({ chart, specs: SPECS_A });
    rerender({ chart: null, specs: SPECS_A });
    unmount();
    expect(drawings.removeMany).not.toHaveBeenCalled();
  });

  it('never serialises the drawings', () => {
    const { chart, drawings } = fakeChart();
    const { rerender, unmount } = render({ chart, specs: SPECS_A });
    rerender({ chart, specs: SPECS_B });
    unmount();
    expect(drawings.toJSON).not.toHaveBeenCalled();
  });
});
