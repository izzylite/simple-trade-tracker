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
  CARD_UPDATE_AMOUNT_CENTS,
  isBillingCycle,
  isPaidTier,
} from '../_shared/billing/tierAmounts.ts';
import {
  type FlutterwaveMeta,
  initializePayment,
} from '../_shared/billing/flutterwaveClient.ts';

Deno.serve(async (req) => {
  const cors = handleCors(req);
  if (cors) return cors;
  if (req.method !== 'POST') return errorResponse('Method not allowed', 405);

  const authed = await createAuthenticatedClient(req);
  if (!authed) return errorResponse('Unauthorized', 401);
  const email = authed.user.email;
  if (!email) return errorResponse('Account has no email on file', 400);

  const appBase = Deno.env.get('APP_BASE_URL');
  if (!appBase) {
    log('APP_BASE_URL not configured — cannot build redirect_url', 'error');
    return errorResponse('Checkout not configured', 500);
  }

  const body = await parseJsonBody<{
    tier?: string;
    cycle?: string;
    kind?: string;
  }>(req);
  const kind: FlutterwaveMeta['kind'] =
    body?.kind === 'card_update' ? 'card_update' : 'initial';

  const service = createServiceClient();
  const { data: sub } = await service
    .from('subscriptions')
    .select('tier, status, billing_cycle')
    .eq('user_id', authed.user.id)
    .maybeSingle();
  const subRow = sub as {
    tier: string;
    status: string;
    billing_cycle: string | null;
  } | null;

  let tier: string;
  let cycle: string;
  let amountCents: number;

  if (kind === 'card_update') {
    if (!subRow || subRow.tier === 'free') {
      return errorResponse('No paid subscription on file', 400);
    }
    // Gate on status too, not just tier: a cancelled or paused subscription has
    // nothing to renew, so taking a verification charge to re-tokenize a card we
    // will never charge again is just billing someone for nothing. past_due IS
    // allowed — that user needs a working card more than anyone.
    if (!['active', 'trialing', 'past_due'].includes(subRow.status)) {
      return errorResponse('Subscription is not active', 400);
    }
    tier = subRow.tier;
    cycle = subRow.billing_cycle ?? 'monthly';
    amountCents = CARD_UPDATE_AMOUNT_CENTS;
  } else {
    if (!isPaidTier(body?.tier) || !isBillingCycle(body?.cycle)) {
      return errorResponse('Invalid tier or cycle', 400);
    }
    // Users with a live paid sub change plans via billing-change-tier
    // (card already on file) — a second checkout would double-bill.
    const hasLivePaidSub = !!subRow && subRow.tier !== 'free' &&
      ['active', 'trialing', 'past_due'].includes(subRow.status);
    if (hasLivePaidSub) {
      return errorResponse('Already subscribed — use change plan instead', 409);
    }
    tier = body.tier;
    cycle = body.cycle;
    amountCents = amountFor(body.tier, body.cycle);
  }

  // Flutterwave requires the caller to mint tx_ref (Paystack generated its own
  // reference server-side). Time-scoped so an abandoned checkout never blocks a
  // retry: an unpaid reference is dead weight, and reusing one gets rejected.
  // Dash-separated to stay inside Flutterwave's reference alphabet.
  const reference = `ini-${authed.user.id}-${Date.now()}`;

  try {
    const result = await initializePayment({
      email,
      amountCents,
      currency: billingCurrency(),
      reference,
      // Hosted checkout returns the browser here. The page reads the
      // subscription row rather than trusting the redirect's query params —
      // anyone can forge a GET back to this URL.
      redirectUrl: `${appBase.replace(/\/$/, '')}/account/billing`,
      meta: { user_id: authed.user.id, tier, cycle, kind },
    });
    return successResponse({
      payment_link: result.paymentLink,
      reference: result.reference,
    });
  } catch (err) {
    log('Flutterwave initialize failed', 'error', err);
    return errorResponse('Could not start checkout', 502);
  }
});
