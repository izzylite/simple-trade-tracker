import {
  createServiceClient,
  errorResponse,
  handleCors,
  log,
  successResponse,
} from '../_shared/supabase.ts';
import { verifyFlutterwaveWebhook } from '../_shared/billing/signature.ts';
import {
  amountFor,
  billingCurrency,
  isBillingCycle,
  isPaidTier,
} from '../_shared/billing/tierAmounts.ts';
import { addCycle } from '../_shared/billing/periods.ts';
import {
  type ChargeResult,
  verifyByReference,
} from '../_shared/billing/flutterwaveClient.ts';

type ServiceClient = ReturnType<typeof createServiceClient>;

interface EventMeta {
  user_id: string;
  tier: string;
  cycle: string;
  kind: string;
}

Deno.serve(async (req) => {
  const cors = handleCors(req);
  if (cors) return cors;
  if (req.method !== 'POST') return errorResponse('Method not allowed', 405);

  // The webhook secret hash is set in the Flutterwave dashboard and is NOT the
  // API secret key (Paystack reused its secret key for signing; Flutterwave
  // does not).
  const secretHash = Deno.env.get('FLUTTERWAVE_WEBHOOK_HASH');
  if (!secretHash) {
    log('FLUTTERWAVE_WEBHOOK_HASH not configured', 'error');
    return errorResponse('Webhook not configured', 500);
  }

  const rawBody = await req.text();
  const auth = await verifyFlutterwaveWebhook(rawBody, req.headers, secretHash);
  if (!auth.valid) {
    log('Flutterwave webhook verification failed', 'warn', { method: auth.method });
    return errorResponse('Invalid signature', 401);
  }

  // deno-lint-ignore no-explicit-any
  let event: any;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return errorResponse('Invalid JSON', 400);
  }

  // Only completed charges drive state. Everything else is acknowledged with
  // 200 so Flutterwave never retry-storms events we don't handle.
  if (event?.event !== 'charge.completed') {
    return successResponse(
      { event: event?.event ?? 'unknown', applied: false },
      'Event ignored',
    );
  }

  const reference: string | undefined = event.data?.tx_ref;
  if (!reference) {
    // Defense-in-depth: a verified event with an unexpected shape must never
    // 4xx (that would trigger a retry storm we can't act on).
    log('charge.completed without a tx_ref — ignored', 'warn');
    return successResponse({ applied: false }, 'Missing reference');
  }

  // ---------------------------------------------------------------------------
  // Re-verify against the API before trusting ANY figure in this payload.
  //
  // On the `verif-hash` path the header only proves the sender knew the shared
  // secret — it says nothing about the body, so a tampered amount or status
  // would pass signature checks. Rather than branch on which header arrived, we
  // always refetch and treat the API response as the sole source of truth. The
  // webhook body is used for exactly two things: the event type, and the
  // tx_ref to look up.
  // ---------------------------------------------------------------------------
  let verified: ChargeResult | null;
  try {
    verified = await verifyByReference(reference);
  } catch (err) {
    // Network/config failure — 500 so Flutterwave retries and we get another
    // shot at verifying rather than silently dropping a real payment.
    log('Webhook re-verification threw', 'error', { reference, err: String(err) });
    return errorResponse('Verification failed', 500);
  }
  if (!verified) {
    log('tx_ref unknown to Flutterwave — ignored as forged', 'warn', { reference });
    return successResponse({ applied: false }, 'Unknown reference');
  }
  if (!verified.success) {
    log('Verified charge is not successful — no entitlement granted', 'info', {
      reference,
      gatewayResponse: verified.gatewayResponse,
    });
    return successResponse({ applied: false }, 'Charge not successful');
  }
  // Flutterwave's best practices require confirming the transaction reference
  // alongside amount and currency, not just querying by it. A mismatch means the
  // lookup resolved to a different transaction than the one we asked about —
  // never grant entitlement on that.
  if (verified.reference !== reference) {
    log('CRITICAL: verified tx_ref does not match the requested reference', 'error', {
      requested: reference,
      returned: verified.reference,
    });
    return successResponse({ applied: false }, 'Reference mismatch');
  }

  // Metadata comes from the VERIFIED transaction. E2E-verified 2026-08-03:
  // Flutterwave's charge.completed webhook body does not include meta at all —
  // only verify_by_reference returns it. The webhook-body fallback is kept for
  // hypothetical deliveries that do carry it, but the verified copy wins.
  const meta = (verified.meta ?? event.data?.meta ?? event.meta ?? {}) as Partial<EventMeta>;
  if (!meta.user_id || !meta.kind) {
    // A charge we didn't initiate (e.g. a dashboard test) — nothing to apply.
    log('charge.completed without our metadata — ignored', 'warn', { reference });
    return successResponse({ applied: false }, 'No metadata');
  }

  const service = createServiceClient();

  // Duplicate gate is a READ, not a write. Ledgering happens LAST, after side
  // effects succeed — see the write site for why ordering matters.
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

  const occurredAt = event.data?.created_at ?? null;

  if (meta.kind === 'initial') {
    const result = await applyInitial(service, verified, meta as EventMeta, occurredAt);
    if (!result.ok) {
      // Real DB-write failure: return 500 WITHOUT ledgering, so the Flutterwave
      // retry re-enters this handler, re-reads "no row", and re-runs activation.
      // Do not leak DB error detail to a public endpoint.
      log('Activation failed', 'error', { reason: result.reason, reference });
      return errorResponse('activation failed', 500);
    }
    // result.ok===true also covers non-activating anomaly branches (invalid
    // metadata, amount mismatch, stale event) — those fall through to
    // ledgering below intentionally, so we don't retry-storm on our own bugs.
  } else if (meta.kind === 'card_update') {
    await applyCardUpdate(service, verified, meta.user_id);
  }
  // kind renewal / upgrade_proration: billing-renew / billing-change-tier
  // already applied state synchronously; the ledger row below reconciles
  // (they may have already inserted this reference — ignoreDuplicates absorbs it).

  // Ledger write is LAST. Side effects above are idempotent re-runs (same
  // values on retry; applyInitial's upsert is safe to repeat — the stale-guard
  // uses strict `<`, so an equal timestamp re-applies harmlessly), so it's safe
  // for this insert to be the last thing that can fail. If it errors, log and
  // still return 200: state is already applied, and a retry would re-select
  // (no row), re-apply harmlessly, and re-attempt this same write.
  const { error: ledgerErr } = await service.from('billing_charges').upsert(
    {
      user_id: meta.user_id,
      reference,
      kind: meta.kind,
      tier: meta.tier ?? 'free',
      billing_cycle: meta.cycle ?? null,
      amount: verified.amountCents ?? 0,
      currency: verified.currency ?? billingCurrency(),
      status: 'success',
      gateway_response: verified.gatewayResponse,
      gateway_txn_id: verified.transactionId,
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
  charge: ChargeResult,
  meta: EventMeta,
  occurredAt: string | null,
): Promise<{ ok: boolean; reason?: string }> {
  const { tier, cycle } = meta;
  if (!isPaidTier(tier) || !isBillingCycle(cycle)) {
    log('initial charge with invalid tier/cycle metadata', 'error', meta);
    return { ok: true }; // our bug, not Flutterwave's — don't trigger retries
  }

  // Amount defense: what was paid must match the current price sheet. Both
  // sides are cents here — flutterwaveClient normalises the gateway's major
  // units on the way in, so this comparison never mixes scales.
  const expected = amountFor(tier, cycle);
  if (charge.amountCents !== expected || charge.currency !== billingCurrency()) {
    log('initial charge amount mismatch — NOT activating', 'error', {
      paid: charge.amountCents,
      expected,
      currency: charge.currency,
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
  if (existingAt && occurredAt &&
    new Date(occurredAt).getTime() < new Date(existingAt).getTime()) {
    log('Skipping stale initial event', 'info', { userId: meta.user_id });
    return { ok: true };
  }

  if (!charge.cardToken) {
    log('no card token on charge — renewal will need card re-entry', 'warn', {
      userId: meta.user_id,
    });
  }

  const paidAt = occurredAt ? new Date(occurredAt) : new Date();
  const periodEnd = addCycle(paidAt, cycle);

  const { error } = await service.from('subscriptions').upsert(
    {
      user_id: meta.user_id,
      tier,
      status: 'active',
      billing_cycle: cycle,
      gateway_customer_code: charge.customerId,
      gateway_card_token: charge.cardToken,
      // Display-only card fields (sanitized, token stripped) — without this the
      // billing page shows no card-on-file until the first card update.
      // E2E finding 2026-08-03: was missing from the initial-activation write.
      gateway_card_details: charge.cardDetails,
      // Flutterwave tokens expire a year after capture; stamp it so the
      // pre-expiry re-tokenization prompt has something to measure against.
      gateway_token_captured_at: charge.cardToken ? paidAt.toISOString() : null,
      billing_email: charge.customerEmail,
      currency: charge.currency ?? billingCurrency(),
      current_period_start: paidAt.toISOString(),
      current_period_end: periodEnd.toISOString(),
      next_charge_at: periodEnd.toISOString(),
      failed_charge_count: 0,
      cancel_at_period_end: false,
      pending_change: null,
      last_charge_at: paidAt.toISOString(),
      last_charge_reference: charge.reference,
      last_event_occurred_at: occurredAt ?? new Date().toISOString(),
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
  charge: ChargeResult,
  userId: string,
): Promise<void> {
  if (!charge.cardToken) {
    log('card_update produced no token — keeping old card', 'warn', { userId });
    return;
  }
  const { error } = await service
    .from('subscriptions')
    .update({
      gateway_card_token: charge.cardToken,
      gateway_token_captured_at: new Date().toISOString(),
      gateway_card_details: charge.cardDetails,
      billing_email: charge.customerEmail,
    })
    .eq('user_id', userId);
  if (error) log('Card update write failed', 'error', error);
  else log('Card on file updated', 'info', { userId });
}
