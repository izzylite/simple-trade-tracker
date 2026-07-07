import { amountCents, TIERS } from '../tierData';

// Mirror of supabase/functions/_shared/billing/tierAmounts.ts —
// intentionally duplicated (edge fns can't import from src/). If this test
// fails, the price sheets have drifted: fix BOTH files together.
const SERVER_AMOUNTS_CENTS = {
  lite: { monthly: 1900, annual: 18000 },
  pro: { monthly: 2900, annual: 27600 },
  elite: { monthly: 4900, annual: 46800 },
} as const;

describe('tier amounts stay in sync with the server price sheet', () => {
  (['lite', 'pro', 'elite'] as const).forEach((tier) => {
    it(`${tier} monthly and annual match`, () => {
      expect(amountCents(tier, 'monthly')).toBe(
        SERVER_AMOUNTS_CENTS[tier].monthly,
      );
      expect(amountCents(tier, 'annual')).toBe(
        SERVER_AMOUNTS_CENTS[tier].annual,
      );
    });
  });

  it('free is always zero', () => {
    expect(amountCents('free', 'monthly')).toBe(0);
    expect(amountCents('free', 'annual')).toBe(0);
  });

  it('display prices equal cents / 100', () => {
    TIERS.filter((t) => t.id !== 'free').forEach((t) => {
      expect(t.monthlyPrice * 100).toBe(amountCents(t.id, 'monthly'));
      expect(t.annualPriceTotal * 100).toBe(amountCents(t.id, 'annual'));
    });
  });
});
