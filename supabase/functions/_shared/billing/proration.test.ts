import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { prorateUpgradeCents } from './proration.ts';

const start = new Date('2026-07-01T00:00:00Z');
const end = new Date('2026-07-31T00:00:00Z'); // 30-day period

Deno.test('half the period remaining charges half the delta', () => {
  // lite→pro monthly: delta 1000; 15 of 30 days left → 500
  const cents = prorateUpgradeCents({
    oldAmountCents: 1900,
    newAmountCents: 2900,
    periodStart: start,
    periodEnd: end,
    now: new Date('2026-07-16T00:00:00Z'),
  });
  assertEquals(cents, 500);
});

Deno.test('full period remaining charges the full delta', () => {
  const cents = prorateUpgradeCents({
    oldAmountCents: 1900,
    newAmountCents: 4900,
    periodStart: start,
    periodEnd: end,
    now: start,
  });
  assertEquals(cents, 3000);
});

Deno.test('below the minimum charge returns 0 (apply free)', () => {
  // 1 hour left of a 30-day period on a 1000-cent delta ≈ 1 cent
  const cents = prorateUpgradeCents({
    oldAmountCents: 1900,
    newAmountCents: 2900,
    periodStart: start,
    periodEnd: end,
    now: new Date('2026-07-30T23:00:00Z'),
  });
  assertEquals(cents, 0);
});

Deno.test('now past periodEnd returns 0', () => {
  const cents = prorateUpgradeCents({
    oldAmountCents: 1900,
    newAmountCents: 2900,
    periodStart: start,
    periodEnd: end,
    now: new Date('2026-08-02T00:00:00Z'),
  });
  assertEquals(cents, 0);
});

Deno.test('degenerate period returns 0', () => {
  const cents = prorateUpgradeCents({
    oldAmountCents: 1900,
    newAmountCents: 2900,
    periodStart: end,
    periodEnd: start,
    now: start,
  });
  assertEquals(cents, 0);
});
