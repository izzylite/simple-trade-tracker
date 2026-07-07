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
  initializeTransaction,
  type PaystackMetadata,
} from '../_shared/billing/paystackClient.ts';

Deno.serve(async (req) => {
  const cors = handleCors(req);
  if (cors) return cors;
  if (req.method !== 'POST') return errorResponse('Method not allowed', 405);

  const authed = await createAuthenticatedClient(req);
  if (!authed) return errorResponse('Unauthorized', 401);
  const email = authed.user.email;
  if (!email) return errorResponse('Account has no email on file', 400);

  const body = await parseJsonBody<{
    tier?: string;
    cycle?: string;
    kind?: string;
  }>(req);
  const kind: PaystackMetadata['kind'] =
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
    tier = subRow.tier;
    cycle = subRow.billing_cycle ?? 'monthly';
    amountCents = CARD_UPDATE_AMOUNT_CENTS;
  } else {
    if (!isPaidTier(body?.tier) || !isBillingCycle(body?.cycle)) {
      return errorResponse('Invalid tier or cycle', 400);
    }
    // Users with a live paid sub change plans via paystack-change-tier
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

  try {
    const result = await initializeTransaction({
      email,
      amountCents,
      currency: billingCurrency(),
      metadata: { user_id: authed.user.id, tier, cycle, kind },
    });
    return successResponse({
      access_code: result.access_code,
      reference: result.reference,
    });
  } catch (err) {
    log('Paystack initialize failed', 'error', err);
    return errorResponse('Could not start checkout', 502);
  }
});
