import {
  createServiceClient,
  errorResponse,
  handleCors,
  log,
  successResponse,
} from '../_shared/supabase.ts';
import { verifyPaystackSignature } from '../_shared/billing/signature.ts';
import {
  amountFor,
  billingCurrency,
  isBillingCycle,
  isPaidTier,
} from '../_shared/billing/tierAmounts.ts';
import { addCycle } from '../_shared/billing/periods.ts';

type ServiceClient = ReturnType<typeof createServiceClient>;

Deno.serve(async (req) => {
  const cors = handleCors(req);
  if (cors) return cors;
  if (req.method !== 'POST') return errorResponse('Method not allowed', 405);

  const secret = Deno.env.get('PAYSTACK_SECRET_KEY');
  if (!secret) {
    log('PAYSTACK_SECRET_KEY not configured', 'error');
    return errorResponse('Webhook not configured', 500);
  }

  const rawBody = await req.text();
  const valid = await verifyPaystackSignature(
    rawBody,
    req.headers.get('x-paystack-signature'),
    secret,
  );
  if (!valid) {
    log('Paystack signature verification failed', 'warn');
    return errorResponse('Invalid signature', 401);
  }

  // deno-lint-ignore no-explicit-any
  let event: any;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return errorResponse('Invalid JSON', 400);
  }

  // Only charge.success drives state in v1. Everything else is acknowledged
  // with 200 so Paystack never retry-storms events we don't handle.
  if (event?.event !== 'charge.success') {
    return successResponse(
      { event: event?.event ?? 'unknown', applied: false },
      'Event ignored',
    );
  }

  const data = event.data ?? {};
  const meta = data.metadata ?? {};
  const reference: string | undefined = data.reference;
  if (!reference) {
    // Defense-in-depth: a signature-valid event with an unexpected shape
    // must never 4xx (that would trigger a Paystack retry storm we can't act on).
    log('charge.success without a reference — ignored', 'warn');
    return successResponse({ applied: false }, 'Missing reference');
  }
  if (!meta.user_id || !meta.kind) {
    // A charge we didn't initiate (e.g. dashboard test) — nothing to apply.
    log('charge.success without our metadata — ignored', 'warn', { reference });
    return successResponse({ applied: false }, 'No metadata');
  }

  const service = createServiceClient();

  // Duplicate gate is a READ, not a write. Ledgering (below) happens LAST,
  // after side effects succeed — see the write site for why ordering matters.
  const { data: existingCharge, error: readErr } = await service
    .from('billing_charges')
    .select('id')
    .eq('reference', reference)
    .maybeSingle();
  if (readErr) {
    log('Ledger lookup failed', 'error', readErr);
    return errorResponse('Ledger lookup failed', 500);
  }
  if (existingCharge) {
    return successResponse({ applied: false }, 'Duplicate reference');
  }

  if (meta.kind === 'initial') {
    const result = await applyInitial(service, data, meta);
    if (!result.ok) {
      // Real DB-write failure: return 500 WITHOUT ledgering, so the Paystack
      // retry re-enters this handler, re-reads "no row", and re-runs
      // activation. Do not leak DB error detail to the public endpoint.
      log('Activation failed', 'error', { reason: result.reason, reference });
      return errorResponse('activation failed', 500);
    }
    // result.ok===true also covers non-activating anomaly branches (invalid
    // metadata, amount mismatch, stale event) — those fall through to
    // ledgering below intentionally, so we don't retry-storm on our own bugs.
  } else if (meta.kind === 'card_update') {
    await applyCardUpdate(service, data, meta.user_id);
  }
  // kind renewal / upgrade_proration: paystack-renew / paystack-change-tier
  // already applied state synchronously; the ledger row below reconciles
  // (cron may have already inserted this reference — ignoreDuplicates absorbs it).

  // Ledger write is LAST. Side effects above are idempotent re-runs (same
  // values on retry; applyInitial's subscriptions upsert is safe to repeat —
  // the stale-guard uses strict `<`, so an equal paid_at re-applies
  // harmlessly), so it's safe for this insert to be the last thing that can
  // fail. If it errors, log and still return 200: state is already applied,
  // and a Paystack retry would re-select (no row), re-apply harmlessly, and
  // re-attempt this same write.
  const { error: ledgerErr } = await service.from('billing_charges').upsert(
    {
      user_id: meta.user_id,
      reference,
      kind: meta.kind,
      tier: meta.tier ?? 'free',
      billing_cycle: meta.cycle ?? null,
      amount: data.amount ?? 0,
      currency: data.currency ?? 'USD',
      status: 'success',
      gateway_response: data.gateway_response ?? null,
      paystack_id: data.id ?? null,
    },
    { onConflict: 'reference', ignoreDuplicates: true },
  );
  if (ledgerErr) {
    log('Ledger insert failed (side effects already applied)', 'error', ledgerErr);
  }

  return successResponse({ applied: true, kind: meta.kind });
});

async function applyInitial(
  service: ServiceClient,
  // deno-lint-ignore no-explicit-any
  data: any,
  // deno-lint-ignore no-explicit-any
  meta: any,
): Promise<{ ok: boolean; reason?: string }> {
  const { tier, cycle } = meta;
  if (!isPaidTier(tier) || !isBillingCycle(cycle)) {
    log('initial charge with invalid tier/cycle metadata', 'error', meta);
    return { ok: true }; // our bug, not Paystack's — don't trigger retries
  }

  // Amount defense: what was paid must match the current price sheet.
  const expected = amountFor(tier, cycle);
  if (data.amount !== expected || data.currency !== billingCurrency()) {
    log('initial charge amount mismatch — NOT activating', 'error', {
      paid: data.amount,
      expected,
      currency: data.currency,
      userId: meta.user_id,
    });
    return { ok: true }; // ledger row records the anomaly for manual review
  }

  // Stale-delivery guard: never let an older event overwrite newer state.
  const { data: existing } = await service
    .from('subscriptions')
    .select('last_event_occurred_at')
    .eq('user_id', meta.user_id)
    .maybeSingle();
  const existingAt = (existing as { last_event_occurred_at?: string } | null)
    ?.last_event_occurred_at;
  if (existingAt && data.paid_at &&
    new Date(data.paid_at).getTime() < new Date(existingAt).getTime()) {
    log('Skipping stale initial event', 'info', { userId: meta.user_id });
    return { ok: true };
  }

  const auth = data.authorization ?? null;
  const reusable = auth?.reusable === true;
  if (!reusable) {
    log('authorization not reusable — renewal will need card re-entry', 'warn', {
      userId: meta.user_id,
    });
  }

  const paidAt = data.paid_at ? new Date(data.paid_at) : new Date();
  const periodEnd = addCycle(paidAt, cycle);

  const { error } = await service.from('subscriptions').upsert(
    {
      user_id: meta.user_id,
      tier,
      status: 'active',
      billing_cycle: cycle,
      paystack_customer_code: data.customer?.customer_code ?? null,
      paystack_authorization_code: reusable ? auth.authorization_code : null,
      paystack_authorization: auth,
      billing_email: data.customer?.email ?? null,
      currency: data.currency ?? 'USD',
      current_period_start: paidAt.toISOString(),
      current_period_end: periodEnd.toISOString(),
      next_charge_at: periodEnd.toISOString(),
      failed_charge_count: 0,
      cancel_at_period_end: false,
      pending_change: null,
      last_charge_at: paidAt.toISOString(),
      last_charge_reference: data.reference,
      last_event_occurred_at: data.paid_at ?? new Date().toISOString(),
    },
    { onConflict: 'user_id' },
  );
  if (error) {
    log('Failed to activate subscription', 'error', error);
    return { ok: false, reason: error.message };
  }
  log('Subscription activated', 'info', { userId: meta.user_id, tier, cycle });
  return { ok: true };
}

async function applyCardUpdate(
  service: ServiceClient,
  // deno-lint-ignore no-explicit-any
  data: any,
  userId: string,
): Promise<void> {
  const auth = data.authorization ?? null;
  if (auth?.reusable !== true) {
    log('card_update authorization not reusable — keeping old card', 'warn', {
      userId,
    });
    return;
  }
  const { error } = await service
    .from('subscriptions')
    .update({
      paystack_authorization_code: auth.authorization_code,
      paystack_authorization: auth,
      billing_email: data.customer?.email ?? null,
      paystack_customer_code: data.customer?.customer_code ?? null,
    })
    .eq('user_id', userId);
  if (error) log('Card update write failed', 'error', error);
  else log('Card on file updated', 'info', { userId });
}
