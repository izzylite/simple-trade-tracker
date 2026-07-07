export type PaidTier = 'lite' | 'pro' | 'elite';
export type BillingCycle = 'monthly' | 'annual';

/**
 * SINGLE SOURCE OF TRUTH for charge amounts (smallest currency unit — USD
 * cents). The display prices in src/features/billing/pricing/tierData.ts
 * must equal these /100; enforced by the Jest drift test
 * src/features/billing/pricing/__tests__/tierAmounts.drift.test.ts
 * (values duplicated intentionally — edge fns can't import from src/).
 */
export const TIER_AMOUNTS_CENTS: Record<PaidTier, Record<BillingCycle, number>> = {
  lite: { monthly: 1900, annual: 18000 },
  pro: { monthly: 2900, annual: 27600 },
  elite: { monthly: 4900, annual: 46800 },
};

/** Minimal card-tokenization charge for the "update card" flow. */
export const CARD_UPDATE_AMOUNT_CENTS = 50;

export function isPaidTier(t: unknown): t is PaidTier {
  return t === 'lite' || t === 'pro' || t === 'elite';
}

export function isBillingCycle(c: unknown): c is BillingCycle {
  return c === 'monthly' || c === 'annual';
}

export function amountFor(tier: PaidTier, cycle: BillingCycle): number {
  return TIER_AMOUNTS_CENTS[tier][cycle];
}

export function billingCurrency(): string {
  return Deno.env.get('PAYSTACK_CURRENCY') ?? 'USD';
}
