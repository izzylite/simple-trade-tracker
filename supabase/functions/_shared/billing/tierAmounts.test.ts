import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import {
  amountFor,
  billingCurrency,
  isBillingCycle,
  isPaidTier,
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
  Deno.env.delete('PAYSTACK_CURRENCY');
  assertEquals(billingCurrency(), 'USD');
});
