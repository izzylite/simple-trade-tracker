import type { BillingCycle } from './tierAmounts.ts';

/**
 * Add one billing cycle in UTC, clamping to the last day of the target
 * month (Jan 31 + 1 month = Feb 28/29; Feb 29 + 1 year = Feb 28).
 */
export function addCycle(from: Date, cycle: BillingCycle): Date {
  const months = cycle === 'monthly' ? 1 : 12;
  const target = new Date(Date.UTC(
    from.getUTCFullYear(),
    from.getUTCMonth() + months,
    1,
    from.getUTCHours(),
    from.getUTCMinutes(),
    from.getUTCSeconds(),
    from.getUTCMilliseconds(),
  ));
  const daysInTarget = new Date(
    Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
  ).getUTCDate();
  target.setUTCDate(Math.min(from.getUTCDate(), daysInTarget));
  return target;
}

/**
 * Dunning schedule. The renewal itself is attempt day 0; retries land on
 * days 1/3/5/7 (offsets +1d, +2d, +2d, +2d). Returns days until the next
 * retry for the given consecutive-failure count, or null when retries are
 * exhausted (caller downgrades to Free).
 */
const RETRY_OFFSETS_DAYS = [1, 2, 2, 2];

export function retryDelayDays(failedChargeCount: number): number | null {
  return RETRY_OFFSETS_DAYS[failedChargeCount - 1] ?? null;
}
