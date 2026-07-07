import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { addCycle, retryDelayDays } from './periods.ts';

Deno.test('addCycle monthly adds one month', () => {
  const d = addCycle(new Date('2026-07-07T10:00:00Z'), 'monthly');
  assertEquals(d.toISOString(), '2026-08-07T10:00:00.000Z');
});

Deno.test('addCycle clamps Jan 31 to Feb 28', () => {
  const d = addCycle(new Date('2026-01-31T00:00:00Z'), 'monthly');
  assertEquals(d.toISOString(), '2026-02-28T00:00:00.000Z');
});

Deno.test('addCycle clamps to Feb 29 in leap years', () => {
  const d = addCycle(new Date('2028-01-31T00:00:00Z'), 'monthly');
  assertEquals(d.toISOString(), '2028-02-29T00:00:00.000Z');
});

Deno.test('addCycle annual adds one year', () => {
  const d = addCycle(new Date('2026-07-07T10:00:00Z'), 'annual');
  assertEquals(d.toISOString(), '2027-07-07T10:00:00.000Z');
});

Deno.test('addCycle annual clamps Feb 29 to Feb 28', () => {
  const d = addCycle(new Date('2028-02-29T00:00:00Z'), 'annual');
  assertEquals(d.toISOString(), '2029-02-28T00:00:00.000Z');
});

Deno.test('retryDelayDays follows the 1/3/5/7 dunning ladder', () => {
  assertEquals(retryDelayDays(1), 1); // day 1
  assertEquals(retryDelayDays(2), 2); // day 3
  assertEquals(retryDelayDays(3), 2); // day 5
  assertEquals(retryDelayDays(4), 2); // day 7
  assertEquals(retryDelayDays(5), null); // exhausted → downgrade
});
