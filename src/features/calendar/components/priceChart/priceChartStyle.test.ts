import { includePricesInRange } from './priceChartStyle';

jest.mock('lightweight-charts', () => ({
  ColorType: { Solid: 'solid' },
  LineStyle: { Solid: 0, Dashed: 2 },
}));

const info = (minValue: number, maxValue: number) => ({ priceRange: { minValue, maxValue } });

describe('includePricesInRange', () => {
  it('widens the candle range to take in SL below and TP above', () => {
    expect(includePricesInRange(info(1.1, 1.12), [1.09, 1.15])).toEqual(info(1.09, 1.15));
  });

  it('leaves the range alone when every line is already inside it', () => {
    expect(includePricesInRange(info(1, 2), [1.5])).toEqual(info(1, 2));
  });

  it('keeps the margins and does not mutate the input', () => {
    const original = { ...info(1, 2), margins: { above: 4, below: 4 } };
    const result = includePricesInRange(original, [3]);
    expect(result).toEqual({ priceRange: { minValue: 1, maxValue: 3 }, margins: original.margins });
    expect(original.priceRange.maxValue).toBe(2);
  });

  it('passes null (no visible data) and a null price range through', () => {
    expect(includePricesInRange(null, [1])).toBeNull();
    expect(includePricesInRange({ priceRange: null }, [1])).toEqual({ priceRange: null });
  });

  it('ignores non-finite prices and an empty list', () => {
    expect(includePricesInRange(info(1, 2), [NaN, Infinity])).toEqual(info(1, 2));
    expect(includePricesInRange(info(1, 2), [])).toEqual(info(1, 2));
  });
});
