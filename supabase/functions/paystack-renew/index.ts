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
  chargeAuthorization,
  verifyTransaction,
  type ChargeResult,
} from '../_shared/billing/paystackClient.ts';

type ServiceClient = ReturnType<typeof createServiceClient>;

interface SubRow {
  user_id: string;
  tier: string;
  billing_cycle: string | null;
  current_period_end: string | null;
  paystack_authorization_code: string | null;
  billing_email: string | null;
  currency: string | null;
  failed_charge_count: number;
  pending_change: { tier?: string; cycle?: string } | null;
}

Deno.serve(async (req) => {
  const cors = handleCors(req);
  if (cors) return cors;
  if (req.method !== 'POST') return errorResponse('Method not allowed', 405);

  const expected = Deno.env.get('PAYSTACK_RENEW_SECRET');
  if (!expected) {
    log('PAYSTACK_RENEW_SECRET not configured', 'error');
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

  if (!sub.paystack_authorization_code || !sub.billing_email) {
    // No reusable card (reusable=false at capture, or data loss).
    await handleFailure(service, sub, tier, cycle, 'No reusable card on file');
    return false;
  }

  const amountCents = amountFor(tier, cycle);
  const currency = sub.currency ?? billingCurrency();
  const periodEndDate = (sub.current_period_end ?? new Date().toISOString())
    .slice(0, 10);
  // Deterministic per-attempt reference: same attempt re-run (lease expiry
  // after a crash) reuses the reference; Paystack rejects the duplicate and
  // verifyTransaction recovers the true outcome instead of double-charging.
  // Dash-separated: Paystack's documented reference alphabet is alphanumeric
  // plus `-`, `.`, `=` — underscores are not documented as allowed.
  const reference =
    `rnw-${sub.user_id}-${periodEndDate}-a${sub.failed_charge_count}`;

  let charge = await chargeAuthorization({
    authorizationCode: sub.paystack_authorization_code,
    email: sub.billing_email,
    amountCents,
    currency,
    reference,
    metadata: { user_id: sub.user_id, tier, cycle, kind: 'renewal' },
  });
  if (!charge.success && /duplicate/i.test(charge.gatewayResponse ?? '')) {
    charge = await verifyTransaction(reference);
    // Recovery-only entitlement guard: the duplicate reference means a prior
    // attempt already ran under this exact (tier, cycle, amount) triple, but
    // if the pending_change was edited between attempts we must not grant
    // entitlement for a different amount than the one that was actually
    // charged. Fail safe on missing verify data too.
    if (
      charge.success &&
      (charge.amountCents === null || charge.amountCents !== amountCents)
    ) {
      log('CRITICAL: verified charge amount mismatch — refusing to apply', 'error', {
        userId: sub.user_id,
        reference,
        verified: charge.amountCents,
        expected: amountCents,
      });
      charge = { ...charge, success: false };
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
      paystack_id: charge.paystackId,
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
  );
  return false;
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
  await notify(
    service,
    sub.user_id,
    'Payment failed',
    `We couldn't charge your card for the ${tier} plan (${reason}). ` +
      `We'll retry in ${delayDays} day${delayDays === 1 ? '' : 's'}. ` +
      `You can update your card in Billing.`,
  );
  log('Renewal failed — retry scheduled', 'warn', {
    userId: sub.user_id,
    failedCount,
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
