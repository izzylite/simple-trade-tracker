export type PaidTier = 'lite' | 'pro' | 'elite';
export type BillingCycle = 'monthly' | 'annual';

/**
 * SINGLE SOURCE OF TRUTH for charge amounts (smallest currency unit — USD
 * cents). The display prices in src/features/billing/pricing/tierData.ts
 * must equal these /100; enforced by the Jest drift test
 * src/features/billing/pricing/__tests__/tierData.amounts.test.ts
 * (values duplicated intentionally — edge fns can't import from src/).
 *
 * Cents stay the internal canonical scale everywhere: the ledger, proration,
 * and every entitlement comparison. Flutterwave is the only thing that wants
 * major units, so conversion happens at that boundary and nowhere else — see
 * toMajorUnits/centsFromMajor.
 */
export const TIER_AMOUNTS_CENTS: Record<PaidTier, Record<BillingCycle, number>> = {
  lite: { monthly: 1900, annual: 18000 },
  pro: { monthly: 2900, annual: 27600 },
  elite: { monthly: 4900, annual: 46800 },
};

/**
 * Minimal card-tokenization charge for the "update card" flow.
 *
 * $1.00, not $0.50: in major units a 50-cent charge is `0.5`, which sits under
 * Flutterwave's minimum chargeable amount and gets rejected outright.
 */
export const CARD_UPDATE_AMOUNT_CENTS = 100;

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
  return Deno.env.get('BILLING_CURRENCY') ?? 'USD';
}

/**
 * Cents -> major units for the Flutterwave wire format (1900 -> 19).
 *
 * Paystack took minor units, Flutterwave takes major; sending cents unconverted
 * would charge 100x. toFixed(2) before Number() keeps binary-float artifacts
 * (e.g. 1234/100 === 12.34 but 2029/100 === 20.290000000000003) out of the
 * request body.
 */
export function toMajorUnits(cents: number): number {
  return Number((cents / 100).toFixed(2));
}

/** Major units -> cents, for normalising gateway responses back to canonical. */
export function centsFromMajor(major: number): number {
  return Math.round(major * 100);
}
