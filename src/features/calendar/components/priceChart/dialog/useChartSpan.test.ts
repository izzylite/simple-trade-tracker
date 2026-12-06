import { renderHook, act } from '@testing-library/react';
import { DAY_MS, HOUR_MS } from '../../../utils/priceChartWindow';
import { fakeVelaChart } from '../vela/testing/fakeVelaChart';
import { frameSpan, useChartSpan } from './useChartSpan';

const NOW = Date.UTC(2026, 11, 4, 12);
const DAY = Date.UTC(2026, 10, 20);

describe('frameSpan', () => {
  it('is the screen plus one screen each side, in whole UTC days', () => {
    expect(frameSpan(null, DAY + 3 * HOUR_MS, DAY + 5 * HOUR_MS, NOW)).toMatchObject({
      from: DAY,
      to: DAY + DAY_MS,
    });
    expect(frameSpan(null, DAY, DAY + 3 * DAY_MS, NOW)).toMatchObject({
      from: DAY - 3 * DAY_MS,
      to: DAY + 6 * DAY_MS,
    });
  });

  it('never runs past now', () => {
    expect(frameSpan(null, NOW - HOUR_MS, NOW + DAY_MS, NOW)).toMatchObject({
      from: Date.UTC(2026, 11, 3),
      to: NOW,
    });
  });

  it("carries the screen's centre, not the span's middle, when now clips the span", () => {
    const span = frameSpan(null, NOW - 14 * DAY_MS, NOW, NOW)!;
    expect(span).toEqual({
      from: NOW - 28 * DAY_MS - 12 * HOUR_MS,
      to: NOW,
      centerMs: NOW - 7 * DAY_MS,
    });
  });

  it('keeps the same span (no new query) while the screen pans inside it', () => {
    const span = frameSpan(null, DAY, DAY + 3 * DAY_MS, NOW);
    expect(frameSpan(span, DAY + 2 * DAY_MS, DAY + 5 * DAY_MS, NOW)).toBe(span);
    expect(frameSpan(span, DAY, DAY + 2 * DAY_MS, NOW)).toBe(span);
  });

  it('re-centres on the screen once it leaves the span', () => {
    const span = frameSpan(null, DAY, DAY + 3 * DAY_MS, NOW);
    expect(frameSpan(span, DAY + 5 * DAY_MS, DAY + 8 * DAY_MS, NOW)).toMatchObject({
      from: DAY + 2 * DAY_MS,
      to: DAY + 11 * DAY_MS,
    });
  });

  it('re-centres after a deep zoom-in, so a zoomed-out span does not linger', () => {
    const span = frameSpan(null, DAY - 300 * DAY_MS, DAY + 300 * DAY_MS, NOW);
    expect(frameSpan(span, DAY + DAY_MS, DAY + DAY_MS + HOUR_MS, NOW)).toMatchObject({
      from: DAY,
      to: DAY + 2 * DAY_MS,
    });
  });

  it('ignores a range that is not a number', () => {
    expect(frameSpan(null, Number.NaN, NOW, NOW)).toBeNull();
  });
});

describe('useChartSpan', () => {
  const render = (chart: ReturnType<typeof fakeVelaChart>['chart']) =>
    renderHook(({ key }) => useChartSpan(chart, key, NOW), { initialProps: { key: 'A|1h' } });

  it('follows the screen, not the history Vela loads', () => {
    const fake = fakeVelaChart();
    fake.getVisibleRange.mockReturnValue({ from: DAY, to: DAY + 3 * DAY_MS });
    const { result } = render(fake.chart);
    const first = result.current;
    expect(first).toMatchObject({ from: DAY - 3 * DAY_MS, to: DAY + 6 * DAY_MS });
    act(() => fake.emit('history:complete', { oldestTime: DAY - 3000 * DAY_MS, barsLoaded: 9 }));
    expect(result.current).toBe(first);
    act(() => fake.emit('viewport:changed', { from: DAY - 9 * DAY_MS, to: DAY - 6 * DAY_MS }));
    expect(result.current).toMatchObject({ from: DAY - 12 * DAY_MS, to: DAY - 3 * DAY_MS });
  });

  it('starts over on a new market, from nothing while the chart is blank', () => {
    const fake = fakeVelaChart();
    fake.getVisibleRange.mockReturnValue({ from: DAY, to: DAY + DAY_MS });
    const { result, rerender } = render(fake.chart);
    expect(result.current).not.toBeNull();
    fake.getVisibleRange.mockReturnValue(null);
    rerender({ key: 'B|1h' });
    expect(result.current).toBeNull();
  });
});
