import {
  createServiceClient,
  errorResponse,
  handleCors,
  log,
  successResponse,
} from '../_shared/supabase.ts';
import { constantTimeEquals } from '../_shared/crypto.ts';
import {
  amountFor,
  billingCurrency,
  isBillingCycle,
  isPaidTier,
  type BillingCycle,
  type PaidTier,
} from '../_shared/billing/tierAmounts.ts';
import { addCycle, retryDelayDays } from '../_shared/billing/periods.ts';
import {
  type ChargeResult,
  chargeToken,
  verifyByReference,
} from '../_shared/billing/flutterwaveClient.ts';

type ServiceClient = ReturnType<typeof createServiceClient>;

/**
 * Flutterwave card tokens stop working one year after capture. Refuse to
 * attempt a charge past that instead of burning a dunning slot on a decline we
 * can predict — the user needs to re-enter the card either way, and the copy
 * should say so.
 */
const TOKEN_LIFETIME_MS = 365 * 24 * 60 * 60 * 1000;

interface SubRow {
  user_id: string;
  tier: string;
  billing_cycle: string | null;
  current_period_end: string | null;
  gateway_card_token: string | null;
  gateway_token_captured_at: string | null;
  billing_email: string | null;
  currency: string | null;
  failed_charge_count: number;
  pending_change: { tier?: string; cycle?: string } | null;
}

Deno.serve(async (req) => {
  const cors = handleCors(req);
  if (cors) return cors;
  if (req.method !== 'POST') return errorResponse('Method not allowed', 405);

  const expected = Deno.env.get('BILLING_RENEW_SECRET');
  if (!expected) {
    log('BILLING_RENEW_SECRET not configured', 'error');
    return errorResponse('Not configured', 500);
  }
  if (!constantTimeEquals(req.headers.get('x-renew-secret') ?? '', expected)) {
    log('Rejected renew call: bad x-renew-secret', 'warn');
    return errorResponse('Unauthorized', 401);
  }

  const service = createServiceClient();

  // Sweep: cancelled subs whose paid period has lapsed drop to free.
  const { error: sweepErr } = await service
    .from('subscriptions')
    .update({
      tier: 'free',
      status: 'cancelled',
      next_charge_at: null,
      pending_change: null,
    })
    .eq('cancel_at_period_end', true)
    .neq('tier', 'free')
    .lte('current_period_end', new Date().toISOString());
  if (sweepErr) log('Cancellation sweep failed', 'error', sweepErr);

  const { data: due, error: claimErr } = await service.rpc(
    'claim_due_renewals',
    { p_limit: 50 },
  );
  if (claimErr) {
    log('claim_due_renewals failed', 'error', claimErr);
    return errorResponse('Claim failed', 500);
  }

  let renewed = 0;
  let failed = 0;
  let deferred = 0;
  const rows = (due ?? []) as SubRow[];
  const batchStartedMs = Date.now();
  for (let i = 0; i < rows.length; i++) {
    if (Date.now() - batchStartedMs > 100_000) {
      deferred = rows.length - i;
      log('Wall-clock guard: deferring remaining renewals to next run', 'warn', {
        remaining: deferred,
      });
      break;
    }
    const row = rows[i];
    try {
      const ok = await renewOne(service, row);
      if (ok) renewed++;
      else failed++;
    } catch (err) {
      failed++;
      log('renewOne threw — row left on 1h lease', 'error', {
        userId: row.user_id,
        err: String(err),
      });
    }
  }

  return successResponse({ processed: rows.length, renewed, failed, deferred });
});

async function renewOne(service: ServiceClient, sub: SubRow): Promise<boolean> {
  // Apply a due pending change first — the renewal charges the NEW plan.
  let tier = sub.tier;
  let cycle: string | null = sub.billing_cycle;
  const pc = sub.pending_change;
  if (pc && isPaidTier(pc.tier) && isBillingCycle(pc.cycle)) {
    tier = pc.tier;
    cycle = pc.cycle;
  }
  if (!isPaidTier(tier) || !isBillingCycle(cycle)) {
    log('Unrenewable row — bad tier/cycle', 'error', { userId: sub.user_id });
    return false;
  }

  if (!sub.gateway_card_token || !sub.billing_email) {
    // No stored token (never captured, or data loss).
    await handleFailure(service, sub, tier, cycle, 'no card on file', true);
    return false;
  }

  if (isTokenExpired(sub.gateway_token_captured_at)) {
    await handleFailure(
      service,
      sub,
      tier,
      cycle,
      'card authorisation expired',
      true,
    );
    return false;
  }

  const amountCents = amountFor(tier, cycle);
  const currency = sub.currency ?? billingCurrency();
  const periodEndDate = (sub.current_period_end ?? new Date().toISOString())
    .slice(0, 10);
  // Deterministic per-attempt reference: a re-run of the same attempt (lease
  // expiry after a crash) reuses the reference, so the verify-by-reference
  // recovery below finds the original charge instead of double-charging.
  // Dash-separated to stay inside Flutterwave's reference alphabet.
  const reference =
    `rnw-${sub.user_id}-${periodEndDate}-a${sub.failed_charge_count}`;

  let charge = await chargeToken({
    token: sub.gateway_card_token,
    // MUST be the email the token was bound to, not the account's current one.
    email: sub.billing_email,
    amountCents,
    currency,
    reference,
    narration: `JournoTrades ${tier} (${cycle})`,
  });

  // Crash recovery. Unlike Paystack we do NOT pattern-match a "duplicate
  // reference" message — Flutterwave's wording isn't contractual. Any
  // non-success is re-checked against the transaction record, which is
  // authoritative and covers both "never charged" and "already charged but we
  // crashed before writing state".
  if (!charge.success) {
    const verified = await verifyByReference(reference).catch((err) => {
      log('Recovery verify threw — treating as unresolved', 'warn', {
        reference,
        err: String(err),
      });
      return null;
    });
    if (verified?.success) {
      // Recovery-only entitlement guard: a prior attempt ran under this exact
      // reference, but if pending_change was edited between attempts we must
      // not grant entitlement for a different amount than what was charged.
      // Fail safe on missing verify data too.
      if (verified.amountCents === null || verified.amountCents !== amountCents) {
        log('CRITICAL: verified charge amount mismatch — refusing to apply', 'error', {
          userId: sub.user_id,
          reference,
          verified: verified.amountCents,
          expected: amountCents,
        });
      } else {
        charge = verified;
      }
    }
  }

  const { error: ledgerErr } = await service.from('billing_charges').upsert(
    {
      user_id: sub.user_id,
      reference: charge.reference ?? reference,
      kind: 'renewal',
      tier,
      billing_cycle: cycle,
      amount: amountCents,
      currency,
      status: charge.success ? 'success' : 'failed',
      gateway_response: charge.gatewayResponse,
      gateway_txn_id: charge.transactionId,
    },
    { onConflict: 'reference', ignoreDuplicates: true },
  );
  if (ledgerErr) {
    log('Ledger write failed for renewal charge', 'error', {
      reference,
      error: ledgerErr.message,
    });
  }

  if (charge.success) {
    await applySuccess(service, sub, tier, cycle, charge);
    return true;
  }
  await handleFailure(
    service,
    sub,
    tier,
    cycle,
    charge.gatewayResponse ?? 'charge failed',
    // A 3DS/OTP demand is not a decline — the card is fine but a cron has
    // nobody to hand the challenge to, so the user has to act.
    charge.authRequired,
  );
  return false;
}

function isTokenExpired(capturedAt: string | null): boolean {
  // Unknown capture time is treated as usable: the migration backfills a date
  // for every existing token, so null here means a token we just captured.
  if (!capturedAt) return false;
  return Date.now() - new Date(capturedAt).getTime() > TOKEN_LIFETIME_MS;
}

async function applySuccess(
  service: ServiceClient,
  sub: SubRow,
  tier: PaidTier,
  cycle: BillingCycle,
  charge: ChargeResult,
): Promise<void> {
  const newStart = sub.current_period_end
    ? new Date(sub.current_period_end)
    : new Date();
  const newEnd = addCycle(newStart, cycle);

  // Flutterwave sometimes returns a fresh token on a tokenized charge. Rolling
  // it forward resets the one-year clock, which is the difference between a
  // long-lived subscriber renewing silently and one hitting expiry mid-life.
  const rolledToken = charge.cardToken && charge.cardToken !== sub.gateway_card_token
    ? charge.cardToken
    : null;

  const { error } = await service
    .from('subscriptions')
    .update({
      tier,
      billing_cycle: cycle,
      status: 'active',
      current_period_start: newStart.toISOString(),
      current_period_end: newEnd.toISOString(),
      next_charge_at: newEnd.toISOString(),
      failed_charge_count: 0,
      pending_change: null,
      last_charge_at: new Date().toISOString(),
      last_charge_reference: charge.reference,
      ...(rolledToken
        ? {
          gateway_card_token: rolledToken,
          gateway_token_captured_at: new Date().toISOString(),
        }
        : {}),
    })
    .eq('user_id', sub.user_id);
  if (error) {
    log('CRITICAL: renewal charged but period update failed', 'error', {
      userId: sub.user_id,
      error: error.message,
    });
  } else {
    log('Renewal succeeded', 'info', { userId: sub.user_id, tier, cycle });
  }
}

async function handleFailure(
  service: ServiceClient,
  sub: SubRow,
  tier: PaidTier,
  cycle: BillingCycle,
  reason: string,
  needsUserAction = false,
): Promise<void> {
  const failedCount = (sub.failed_charge_count ?? 0) + 1;
  const delayDays = retryDelayDays(failedCount);

  if (delayDays === null) {
    // Dunning exhausted — drop to free.
    const { error } = await service
      .from('subscriptions')
      .update({
        tier: 'free',
        status: 'active',
        next_charge_at: null,
        pending_change: null,
        failed_charge_count: failedCount,
        cancel_at_period_end: false,
      })
      .eq('user_id', sub.user_id);
    if (error) log('Downgrade write failed', 'error', error);
    await notify(
      service,
      sub.user_id,
      'Subscription ended',
      `We couldn't renew your ${tier} plan after several attempts. ` +
        `Your account is now on the Free plan. Resubscribe from Pricing ` +
        `whenever you're ready.`,
    );
    log('Dunning exhausted — downgraded to free', 'warn', {
      userId: sub.user_id,
      reason,
    });
    return;
  }

  const nextAttempt = new Date(Date.now() + delayDays * 24 * 60 * 60 * 1000);
  const { error } = await service
    .from('subscriptions')
    .update({
      status: 'past_due',
      failed_charge_count: failedCount,
      next_charge_at: nextAttempt.toISOString(),
    })
    .eq('user_id', sub.user_id);
  if (error) log('past_due write failed', 'error', error);

  // Separate copy for "your bank said no" vs "your card needs re-authorising":
  // retrying the latter on a schedule will never succeed on its own, so the
  // message has to ask for action instead of promising another attempt.
  await notify(
    service,
    sub.user_id,
    needsUserAction ? 'Card needs re-authorising' : 'Payment failed',
    needsUserAction
      // No parenthetical reason here: for a 3DS demand the gateway's message is
      // "Approved"/"Charge initiated", which reads as nonsense next to
      // "needs re-authorising" (observed E2E 2026-08-03).
      ? `We couldn't renew your ${tier} plan because your card needs to be ` +
        `re-authorised. Please re-enter your card in Billing to ` +
        `keep your plan active.`
      : `We couldn't charge your card for the ${tier} plan (${reason}). ` +
        `We'll retry in ${delayDays} day${delayDays === 1 ? '' : 's'}. ` +
        `You can update your card in Billing.`,
  );
  log('Renewal failed — retry scheduled', 'warn', {
    userId: sub.user_id,
    failedCount,
    needsUserAction,
    nextAttempt: nextAttempt.toISOString(),
  });
}

async function notify(
  service: ServiceClient,
  userId: string,
  title: string,
  preview: string,
): Promise<void> {
  const { error } = await service.from('notifications').insert({
    user_id: userId,
    type: 'billing',
    title,
    payload: { preview },
  });
  if (error) log('Billing notification insert failed', 'warn', error);
}
