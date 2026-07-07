/** Below this, apply the upgrade free rather than nickel-and-diming. */
export const MIN_CHARGE_CENTS = 50;

export interface ProrationInput {
  oldAmountCents: number;
  newAmountCents: number;
  periodStart: Date;
  periodEnd: Date;
  now: Date;
}

/**
 * Prorated upgrade delta: (new - old) scaled by the remaining fraction of
 * the current period, floored to whole cents. Returns 0 when the result is
 * below MIN_CHARGE_CENTS or the period is degenerate/elapsed.
 */
export function prorateUpgradeCents(input: ProrationInput): number {
  const { oldAmountCents, newAmountCents, periodStart, periodEnd, now } = input;
  const periodMs = periodEnd.getTime() - periodStart.getTime();
  if (periodMs <= 0) return 0;
  const remainingMs = Math.max(
    0,
    Math.min(periodEnd.getTime() - now.getTime(), periodMs),
  );
  const delta = Math.floor(
    (newAmountCents - oldAmountCents) * (remainingMs / periodMs),
  );
  return delta < MIN_CHARGE_CENTS ? 0 : delta;
}
