import { FIB_RATIOS, fibLevels } from '../fibonacci';

describe('FIB_RATIOS', () => {
  it('lists the seven retracement ratios in order', () => {
    expect([...FIB_RATIOS]).toEqual([0, 0.236, 0.382, 0.5, 0.618, 0.786, 1]);
  });
});

describe('fibLevels', () => {
  it('puts ratio 0 at the end price and ratio 1 at the start price', () => {
    const levels = fibLevels(1.1, 1.0, 5);
    expect(levels).toHaveLength(FIB_RATIOS.length);
    expect(levels[0].ratio).toBe(0);
    expect(levels[0].price).toBeCloseTo(1.0, 10);
    expect(levels[levels.length - 1].ratio).toBe(1);
    expect(levels[levels.length - 1].price).toBeCloseTo(1.1, 10);
  });

  it('interpolates linearly between the two prices', () => {
    const byRatio = new Map(fibLevels(1.1, 1.0, 5).map((l) => [l.ratio, l.price]));
    expect(byRatio.get(0.5)).toBeCloseTo(1.05, 10);
    expect(byRatio.get(0.618)).toBeCloseTo(1.0618, 10);
    expect(byRatio.get(0.236)).toBeCloseTo(1.0236, 10);
  });

  it('labels each level with its percent and the price to the given precision', () => {
    const labels = fibLevels(1.1, 1.0, 5).map((l) => l.label);
    expect(labels).toEqual([
      '0% 1.00000',
      '23.6% 1.02360',
      '38.2% 1.03820',
      '50% 1.05000',
      '61.8% 1.06180',
      '78.6% 1.07860',
      '100% 1.10000',
    ]);
  });

  it('honours precision for other instruments', () => {
    const labels = fibLevels(2000, 1900, 2).map((l) => l.label);
    expect(labels[0]).toBe('0% 1900.00');
    expect(labels[4]).toBe('61.8% 1961.80');
    expect(labels[6]).toBe('100% 2000.00');
  });

  it('works when the end price is below the start in the other direction', () => {
    const levels = fibLevels(1.0, 1.1, 5);
    expect(levels[0].price).toBeCloseTo(1.1, 10);
    expect(levels[3].price).toBeCloseTo(1.05, 10);
    expect(levels[6].price).toBeCloseTo(1.0, 10);
  });

  it('returns exactly the start price at ratio 1, with no float drift', () => {
    const levels = fibLevels(1.1632, 5.5711, 4);
    expect(levels[levels.length - 1].price).toBe(1.1632);
    expect(levels[0].price).toBe(5.5711);
  });

  it('collapses every level to one price when start equals end', () => {
    const levels = fibLevels(1.25, 1.25, 4);
    expect(new Set(levels.map((l) => l.price))).toEqual(new Set([1.25]));
  });
});
