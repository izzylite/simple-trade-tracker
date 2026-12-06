import { DAY_MS, HOUR_MS } from '../../../utils/priceChartWindow';
import { growSpan } from './useChartSpan';

const NOW = Date.UTC(2026, 11, 4, 12);
const DAY = Date.UTC(2026, 10, 20);

describe('growSpan', () => {
  it('starts from the range in whole UTC days, capped at now', () => {
    expect(growSpan(null, DAY + 3 * HOUR_MS, DAY + 5 * HOUR_MS, NOW)).toEqual({
      from: DAY,
      to: DAY + DAY_MS,
    });
    expect(growSpan(null, NOW - HOUR_MS, NOW + DAY_MS, NOW)).toEqual({
      from: Date.UTC(2026, 11, 4),
      to: NOW,
    });
  });

  it('keeps the same span (no new query) for a range it already covers', () => {
    const span = growSpan(null, DAY, DAY + 3 * DAY_MS, NOW);
    expect(growSpan(span, DAY + HOUR_MS, DAY + 2 * DAY_MS, NOW)).toBe(span);
  });

  it('only grows: an older or later range widens it, a narrower one does not shrink it', () => {
    const span = growSpan(null, DAY, DAY + DAY_MS, NOW);
    expect(growSpan(span, DAY - 2 * DAY_MS + HOUR_MS, DAY + HOUR_MS, NOW)).toEqual({
      from: DAY - 2 * DAY_MS,
      to: DAY + DAY_MS,
    });
    expect(growSpan(span, DAY, DAY + 2 * DAY_MS, NOW)).toEqual({
      from: DAY,
      to: DAY + 2 * DAY_MS,
    });
  });

  it('ignores a range that is not a number', () => {
    expect(growSpan(null, Number.NaN, NOW, NOW)).toBeNull();
  });
});
