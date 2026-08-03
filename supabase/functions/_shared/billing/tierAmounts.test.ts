import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import {
  amountFor,
  billingCurrency,
  CARD_UPDATE_AMOUNT_CENTS,
  centsFromMajor,
  isBillingCycle,
  isPaidTier,
  toMajorUnits,
} from './tierAmounts.ts';

Deno.test('amountFor matches the price sheet', () => {
  assertEquals(amountFor('lite', 'monthly'), 1900);
  assertEquals(amountFor('lite', 'annual'), 18000);
  assertEquals(amountFor('pro', 'monthly'), 2900);
  assertEquals(amountFor('pro', 'annual'), 27600);
  assertEquals(amountFor('elite', 'monthly'), 4900);
  assertEquals(amountFor('elite', 'annual'), 46800);
});

Deno.test('isPaidTier rejects free and junk', () => {
  assertEquals(isPaidTier('lite'), true);
  assertEquals(isPaidTier('free'), false);
  assertEquals(isPaidTier('platinum'), false);
  assertEquals(isPaidTier(undefined), false);
});

Deno.test('isBillingCycle accepts only monthly/annual', () => {
  assertEquals(isBillingCycle('monthly'), true);
  assertEquals(isBillingCycle('annual'), true);
  assertEquals(isBillingCycle('weekly'), false);
});

Deno.test('billingCurrency defaults to USD', () => {
  Deno.env.delete('BILLING_CURRENCY');
  assertEquals(billingCurrency(), 'USD');
});

// The 100x guard. Flutterwave bills in major units while everything internal is
// cents, so a missed conversion here overcharges by two orders of magnitude.
Deno.test('toMajorUnits converts every price-sheet amount correctly', () => {
  assertEquals(toMajorUnits(1900), 19);
  assertEquals(toMajorUnits(18000), 180);
  assertEquals(toMajorUnits(2900), 29);
  assertEquals(toMajorUnits(27600), 276);
  assertEquals(toMajorUnits(4900), 49);
  assertEquals(toMajorUnits(46800), 468);
});

Deno.test('toMajorUnits keeps float artifacts out of the wire format', () => {
  // 2029 / 100 is 20.290000000000003 in binary floating point; a proration
  // delta hitting that would be rejected or silently rounded by the gateway.
  assertEquals(toMajorUnits(2029), 20.29);
  assertEquals(toMajorUnits(1234), 12.34);
  assertEquals(toMajorUnits(1), 0.01);
  assertEquals(toMajorUnits(0), 0);
});

Deno.test('centsFromMajor round-trips gateway amounts back to canonical', () => {
  assertEquals(centsFromMajor(19), 1900);
  assertEquals(centsFromMajor(20.29), 2029);
  assertEquals(centsFromMajor(0.01), 1);
  // Round, not truncate: 12.34 * 100 is 1233.9999999999998 in floating point.
  assertEquals(centsFromMajor(12.34), 1234);
});

Deno.test('card-update charge clears Flutterwave minimum in major units', () => {
  // $0.50 would serialise as 0.5 and be rejected as below the minimum.
  assertEquals(toMajorUnits(CARD_UPDATE_AMOUNT_CENTS) >= 1, true);
});
