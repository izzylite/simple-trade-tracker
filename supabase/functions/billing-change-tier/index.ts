import {
  createAuthenticatedClient,
  createServiceClient,
  errorResponse,
  handleCors,
  log,
  parseJsonBody,
  successResponse,
} from '../_shared/supabase.ts';
import {
  amountFor,
  billingCurrency,
  isBillingCycle,
  isPaidTier,
} from '../_shared/billing/tierAmounts.ts';
import { prorateUpgradeCents } from '../_shared/billing/proration.ts';
import { chargeToken, clientIpFrom } from '../_shared/billing/flutterwaveClient.ts';

const TOKEN_LIFETIME_MS = 365 * 24 * 60 * 60 * 1000;

interface SubRow {
  tier: string;
  status: string;
  billing_cycle: string | null;
  current_period_start: string | null;
  current_period_end: string | null;
  gateway_card_token: string | null;
  gateway_token_captured_at: string | null;
  billing_email: string | null;
  currency: string | null;
}

Deno.serve(async (req) => {
  const cors = handleCors(req);
  if (cors) return cors;
  if (req.method !== 'POST') return errorResponse('Method not allowed', 405);

  const authed = await createAuthenticatedClient(req);
  if (!authed) return errorResponse('Unauthorized', 401);

  const body = await parseJsonBody<{ tier?: string; cycle?: string }>(req);
  if (!isPaidTier(body?.tier) || !isBillingCycle(body?.cycle)) {
    return errorResponse('Invalid tier or cycle', 400);
  }
  const targetTier = body.tier;
  const targetCycle = body.cycle;

  const service = createServiceClient();
  const { data } = await service
    .from('subscriptions')
    .select(
      'tier, status, billing_cycle, current_period_start, current_period_end, ' +
        'gateway_card_token, gateway_token_captured_at, billing_email, currency',
    )
    .eq('user_id', authed.user.id)
    .maybeSingle();
  const sub = data as SubRow | null;

  if (!sub || sub.tier === 'free' ||
    !['active', 'past_due'].includes(sub.status)) {
    return errorResponse('No changeable subscription — subscribe first', 409);
  }
  if (!isPaidTier(sub.tier) || !sub.current_period_end) {
    return errorResponse('Subscription state is incomplete', 500);
  }
  const currentCycle = isBillingCycle(sub.billing_cycle)
    ? sub.billing_cycle
    : 'monthly';

  // Selecting the current plan reverts any scheduled change.
  if (targetTier === sub.tier && targetCycle === currentCycle) {
    const { error } = await service
      .from('subscriptions')
      .update({ pending_change: null })
      .eq('user_id', authed.user.id);
    if (error) {
      log('Could not revert pending subscription change', 'error', error);
      return errorResponse('Could not update subscription', 500);
    }
    return successResponse({ applied: 'reverted' });
  }

  const oldAmount = amountFor(sub.tier, currentCycle);
  const newAmount = amountFor(targetTier, targetCycle);
  const immediateUpgrade = targetCycle === currentCycle && newAmount > oldAmount;

  if (!immediateUpgrade) {
    // Downgrades and any billing-cycle change apply at period end.
    const { error } = await service
      .from('subscriptions')
      .update({ pending_change: { tier: targetTier, cycle: targetCycle } })
      .eq('user_id', authed.user.id);
    if (error) {
      log('Could not schedule subscription change', 'error', error);
      return errorResponse('Could not update subscription', 500);
    }
    return successResponse({
      applied: 'scheduled',
      effective_at: sub.current_period_end,
    });
  }

  if (!sub.gateway_card_token || !sub.billing_email) {
    return errorResponse('no_card_on_file', 409);
  }
  if (
    sub.gateway_token_captured_at &&
    Date.now() - new Date(sub.gateway_token_captured_at).getTime() > TOKEN_LIFETIME_MS
  ) {
    // Flutterwave tokens die at one year. Charging would just decline, so send
    // the user to re-tokenize instead of taking them through a failure first.
    return errorResponse('card_reauth_required', 409);
  }

  const delta = prorateUpgradeCents({
    oldAmountCents: oldAmount,
    newAmountCents: newAmount,
    periodStart: new Date(sub.current_period_start ?? sub.current_period_end),
    periodEnd: new Date(sub.current_period_end),
    now: new Date(),
  });

  if (delta > 0) {
    // Time-scoped reference: retries after a decline mint a new reference.
    // Dash-separated to stay inside Flutterwave's reference alphabet.
    const reference =
      `upg-${authed.user.id}-${targetTier}-${targetCycle}-${Date.now()}`;
    const charge = await chargeToken({
      token: sub.gateway_card_token,
      email: sub.billing_email,
      amountCents: delta,
      currency: sub.currency ?? billingCurrency(),
      reference,
      narration: `JournoTrades upgrade to ${targetTier}`,
      // The user is present for an upgrade, so send their real IP rather than
      // the merchant-initiated placeholder.
      ip: clientIpFrom(req),
    });
    const { error: ledgerErr } = await service.from('billing_charges').upsert(
      {
        user_id: authed.user.id,
        reference: charge.reference ?? reference,
        kind: 'upgrade_proration',
        tier: targetTier,
        billing_cycle: targetCycle,
        amount: delta,
        currency: sub.currency ?? billingCurrency(),
        status: charge.success ? 'success' : 'failed',
        gateway_response: charge.gatewayResponse,
        gateway_txn_id: charge.transactionId,
      },
      { onConflict: 'reference', ignoreDuplicates: true },
    );
    if (ledgerErr) {
      log('Ledger write failed for upgrade charge', 'error', {
        reference,
        error: ledgerErr.message,
      });
    }
    if (!charge.success) {
      log('Upgrade proration charge not completed', 'warn', {
        userId: authed.user.id,
        reason: charge.gatewayResponse,
        authRequired: charge.authRequired,
      });
      // A 3DS demand is not a decline. We can't complete it inline here (the
      // saved token has no browser attached), so route the user to re-enter the
      // card, which produces a freshly authorised token.
      if (charge.authRequired) {
        return errorResponse('card_reauth_required', 409);
      }
      return errorResponse(
        `Card declined: ${charge.gatewayResponse ?? 'charge failed'}`,
        402,
      );
    }
  }

  const { error } = await service
    .from('subscriptions')
    .update({
      tier: targetTier,
      pending_change: null,
      last_charge_at: delta > 0 ? new Date().toISOString() : undefined,
    })
    .eq('user_id', authed.user.id);
  if (error) {
    // Charge went through but the tier write failed — surface loudly.
    log('CRITICAL: upgrade charged but tier update failed', 'error', {
      userId: authed.user.id,
      error: error.message,
    });
    return errorResponse('Charged but plan update failed — contact support', 500);
  }

  log('Tier upgraded', 'info', {
    userId: authed.user.id,
    tier: targetTier,
    chargedCents: delta,
  });
  return successResponse({ applied: 'upgraded', charged_cents: delta });
});
