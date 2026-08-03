import { centsFromMajor, toMajorUnits } from './tierAmounts.ts';

const FLW_API_BASE = 'https://api.flutterwave.com/v3';

/**
 * Stand-in cardholder IP for merchant-initiated transactions (cron renewals).
 *
 * `ip` is a required field on tokenized charges, but an unattended renewal has no
 * cardholder and an edge function cannot discover its own egress address. Confirm
 * during sandbox smoke-testing that Flutterwave accepts this; if it rejects the
 * charge, a real egress IP has to be supplied via config instead.
 */
const MIT_PLACEHOLDER_IP = '0.0.0.0';

/**
 * Redirect target for tokenized charges. E2E-verified 2026-08-03:
 * /v3/tokenized-charges REJECTS requests without a redirect_url, and rejects
 * non-public URLs (localhost fails "Please enter a valid redirect url").
 * The URL is only ever visited if a cardholder completes a 3DS challenge, so
 * the production billing page is the correct constant fallback even when
 * APP_BASE_URL points at a dev machine.
 */
export function tokenizedRedirectUrl(): string {
  const base = Deno.env.get('APP_BASE_URL') ?? '';
  const publicBase = base.startsWith('https://')
    ? base.replace(/\/$/, '')
    : 'https://journotrades.com';
  return `${publicBase}/account/billing`;
}

/** Extract the caller's IP from proxy headers, for user-present charges. */
export function clientIpFrom(req: Request): string | undefined {
  const fwd = req.headers.get('x-forwarded-for');
  // x-forwarded-for is a comma-separated chain; the client is the first entry.
  const first = fwd?.split(',')[0]?.trim();
  return first && first.length > 0 ? first : undefined;
}

/**
 * Metadata round-tripped through Flutterwave's `meta` object. It comes back on
 * the webhook payload and on verify, and is how we map a gateway event to a
 * user + entitlement. Keep the shape flat: Flutterwave does not guarantee
 * nested objects survive every channel.
 */
export interface FlutterwaveMeta {
  user_id: string;
  tier: string;
  cycle: string;
  kind: 'initial' | 'renewal' | 'upgrade_proration' | 'card_update';
}

interface FlutterwaveEnvelope<T> {
  status: 'success' | 'error' | string;
  message: string;
  data?: T;
}

export interface InitializeResult {
  /** Hosted checkout URL — the browser is redirected here. */
  paymentLink: string;
  reference: string;
}

export interface ChargeResult {
  success: boolean;
  /**
   * The gateway wants cardholder 3DS/OTP interaction. Distinct from a decline:
   * the card is fine, but the charge cannot complete unattended. Renewals
   * treat this as a soft failure and ask the user to re-authorise, because a
   * cron has nobody to hand the redirect to.
   */
  authRequired: boolean;
  reference: string | null;
  gatewayResponse: string | null;
  /** Flutterwave's own numeric transaction id. */
  transactionId: number | null;
  /** Reusable card token, present on successful card charges. */
  cardToken: string | null;
  /** Display-safe card metadata (last4, expiry, brand) for the billing page. */
  cardDetails: Record<string, unknown> | null;
  /**
   * Email the token is bound to. Flutterwave ties a token to the email used on
   * the first charge, so renewals MUST resend this exact address, not whatever
   * the account's current email happens to be.
   */
  customerEmail: string | null;
  /** Gateway-side customer id, kept so support can find the payer in the dashboard. */
  customerId: string | null;
  /** Normalised to minor units so callers never juggle both scales. */
  amountCents: number | null;
  currency: string | null;
  /**
   * The `meta` we attached at initialize, echoed back on the transaction.
   * E2E-verified 2026-08-03: Flutterwave's charge.completed WEBHOOK body does
   * NOT carry meta, but verify_by_reference does — so entitlement mapping must
   * read it from here, never from the webhook payload.
   */
  meta: Record<string, unknown> | null;
}

function secretKey(): string {
  const key = Deno.env.get('FLUTTERWAVE_SECRET_KEY');
  if (!key) throw new Error('FLUTTERWAVE_SECRET_KEY not configured');
  return key;
}

/**
 * Charge-routing country for the merchant account. Nigerian-registered
 * accounts default to NG even when collecting USD; override only if
 * Flutterwave support tells you otherwise for your settlement setup.
 */
function chargeCountry(): string {
  return Deno.env.get('FLUTTERWAVE_COUNTRY') ?? 'NG';
}

async function flwRequest<T>(
  path: string,
  init: { method: 'GET' | 'POST'; body?: Record<string, unknown> },
  fetchFn: typeof fetch = fetch,
): Promise<FlutterwaveEnvelope<T>> {
  const res = await fetchFn(`${FLW_API_BASE}${path}`, {
    method: init.method,
    headers: {
      Authorization: `Bearer ${secretKey()}`,
      'Content-Type': 'application/json',
    },
    body: init.body ? JSON.stringify(init.body) : undefined,
  });
  const json = await res.json().catch(() => null);
  if (!json) {
    throw new Error(`Flutterwave ${path} returned non-JSON (HTTP ${res.status})`);
  }
  return json as FlutterwaveEnvelope<T>;
}

/**
 * Create a hosted-checkout session. The amount is set server-side and never
 * accepted from the browser — Flutterwave's inline modal takes the amount as a
 * client argument, which is why we deliberately use Standard/hosted instead.
 */
export async function initializePayment(args: {
  email: string;
  amountCents: number;
  currency: string;
  reference: string;
  redirectUrl: string;
  meta: FlutterwaveMeta;
  fetchFn?: typeof fetch;
}): Promise<InitializeResult> {
  const env = await flwRequest<{ link: string }>(
    '/payments',
    {
      method: 'POST',
      body: {
        tx_ref: args.reference,
        amount: toMajorUnits(args.amountCents),
        currency: args.currency,
        redirect_url: args.redirectUrl,
        payment_options: 'card',
        customer: { email: args.email },
        meta: args.meta,
        customizations: {
          title: 'JournoTrades',
          description: `${args.meta.tier} plan (${args.meta.cycle})`,
        },
      },
    },
    args.fetchFn,
  );
  if (env.status !== 'success' || !env.data?.link) {
    throw new Error(`Flutterwave initialize failed: ${env.message}`);
  }
  return { paymentLink: env.data.link, reference: args.reference };
}

/**
 * Keep only display fields from the gateway's card object.
 *
 * This lands in `subscriptions.gateway_card_details`, which users can SELECT
 * on their own row via RLS. The reusable token must never appear there — it
 * lives in `gateway_card_token`, which no client-facing policy exposes.
 * Allowlist rather than delete-the-token, so a new field in the gateway
 * response can't silently become client-visible.
 */
// deno-lint-ignore no-explicit-any
function sanitizeCard(card: any): Record<string, unknown> {
  return {
    first_6digits: card.first_6digits ?? null,
    last_4digits: card.last_4digits ?? null,
    issuer: card.issuer ?? null,
    country: card.country ?? null,
    type: card.type ?? null,
    expiry: card.expiry ?? null,
  };
}

// deno-lint-ignore no-explicit-any
function toChargeResult(env: FlutterwaveEnvelope<any>, fallbackRef: string | null): ChargeResult {
  const d = env.data ?? {};
  const envelopeOk = env.status === 'success';
  const success = envelopeOk && d.status === 'successful';

  // Auth-required means "the cardholder must do something" — distinct from a
  // decline, because retrying on a schedule can never fix it.
  //
  // `auth_model` is NOT a reliable signal on its own: v3 returns it on virtually
  // every card transaction, including successes ("noauth") and plain declines.
  // Treating its mere presence as a 3DS demand mislabels ordinary declines and
  // tells the user to re-authorise a perfectly good card. Only a model that
  // isn't noauth counts (PIN, OTP, VBVSECURECODE, AVS_*, REDIRECT, …).
  const redirect = d.meta?.authorization?.redirect ?? d.auth_url ?? null;
  const authModel = typeof d.auth_model === 'string'
    ? d.auth_model.toLowerCase()
    : null;
  const authRequired = !success && envelopeOk && (
    (authModel !== null && authModel !== 'noauth') ||
    d.status === 'pending' ||
    typeof redirect === 'string'
  );

  return {
    success,
    authRequired,
    reference: d.tx_ref ?? fallbackRef,
    gatewayResponse: d.processor_response ?? env.message ?? null,
    transactionId: typeof d.id === 'number' ? d.id : null,
    cardToken: d.card?.token ?? null,
    cardDetails: d.card ? sanitizeCard(d.card) : null,
    customerEmail: d.customer?.email ?? null,
    customerId: d.customer?.id != null ? String(d.customer.id) : null,
    amountCents: typeof d.amount === 'number' ? centsFromMajor(d.amount) : null,
    currency: d.currency ?? null,
    meta: d.meta && typeof d.meta === 'object' ? d.meta : null,
  };
}

/**
 * Charge a stored card token. Declines and auth-required outcomes resolve with
 * success=false so callers can run the dunning ladder; only configuration or
 * network errors throw.
 */
export async function chargeToken(args: {
  token: string;
  email: string;
  amountCents: number;
  currency: string;
  reference: string;
  narration?: string;
  /**
   * Cardholder IP. Documented as REQUIRED on /v3/tokenized-charges even though
   * the prose docs omit it (see Context7 /flutterwave/node-v3 required-field
   * list). Pass the real client IP when a user is present; renewals are
   * merchant-initiated with no cardholder attached and fall back to
   * MIT_PLACEHOLDER_IP.
   */
  ip?: string;
  fetchFn?: typeof fetch;
}): Promise<ChargeResult> {
  // deno-lint-ignore no-explicit-any
  const env = await flwRequest<any>(
    '/tokenized-charges',
    {
      method: 'POST',
      body: {
        token: args.token,
        email: args.email,
        amount: toMajorUnits(args.amountCents),
        currency: args.currency,
        country: chargeCountry(),
        ip: args.ip ?? MIT_PLACEHOLDER_IP,
        tx_ref: args.reference,
        narration: args.narration ?? 'JournoTrades subscription',
        redirect_url: tokenizedRedirectUrl(),
      },
    },
    args.fetchFn,
  );
  return toChargeResult(env, args.reference);
}

/**
 * Look up a transaction by OUR reference. This is the crash-recovery path: after
 * a mid-charge crash we know only the tx_ref we minted, never Flutterwave's
 * numeric id, so verifying by id is useless here.
 *
 * Returns null when the reference is unknown to Flutterwave, which is the
 * "charge never landed" signal — distinct from a charge that landed and failed.
 */
export async function verifyByReference(
  reference: string,
  fetchFn?: typeof fetch,
): Promise<ChargeResult | null> {
  // deno-lint-ignore no-explicit-any
  const env = await flwRequest<any>(
    `/transactions/verify_by_reference?tx_ref=${encodeURIComponent(reference)}`,
    { method: 'GET' },
    fetchFn,
  );
  // Unknown reference comes back as a non-success envelope with no data.
  if (env.status !== 'success' && !env.data) return null;
  return toChargeResult(env, reference);
}
