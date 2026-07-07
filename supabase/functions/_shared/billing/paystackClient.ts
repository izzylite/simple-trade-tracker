const PAYSTACK_API_BASE = 'https://api.paystack.co';

export interface PaystackMetadata {
  user_id: string;
  tier: string;
  cycle: string;
  kind: 'initial' | 'renewal' | 'upgrade_proration' | 'card_update';
}

interface PaystackEnvelope<T> {
  status: boolean;
  message: string;
  data?: T;
}

export interface InitializeResult {
  authorization_url: string;
  access_code: string;
  reference: string;
}

export interface ChargeResult {
  success: boolean;
  reference: string | null;
  gatewayResponse: string | null;
  paystackId: number | null;
  authorization: Record<string, unknown> | null;
  amountCents: number | null;
}

function secretKey(): string {
  const key = Deno.env.get('PAYSTACK_SECRET_KEY');
  if (!key) throw new Error('PAYSTACK_SECRET_KEY not configured');
  return key;
}

async function paystackRequest<T>(
  path: string,
  init: { method: 'GET' | 'POST'; body?: Record<string, unknown> },
  fetchFn: typeof fetch = fetch,
): Promise<PaystackEnvelope<T>> {
  const res = await fetchFn(`${PAYSTACK_API_BASE}${path}`, {
    method: init.method,
    headers: {
      Authorization: `Bearer ${secretKey()}`,
      'Content-Type': 'application/json',
    },
    body: init.body ? JSON.stringify(init.body) : undefined,
  });
  const json = await res.json().catch(() => null);
  if (!json) {
    throw new Error(`Paystack ${path} returned non-JSON (HTTP ${res.status})`);
  }
  return json as PaystackEnvelope<T>;
}

export async function initializeTransaction(args: {
  email: string;
  amountCents: number;
  currency: string;
  metadata: PaystackMetadata;
  fetchFn?: typeof fetch;
}): Promise<InitializeResult> {
  const env = await paystackRequest<InitializeResult>(
    '/transaction/initialize',
    {
      method: 'POST',
      body: {
        email: args.email,
        amount: String(args.amountCents),
        currency: args.currency,
        channels: ['card'],
        metadata: args.metadata,
      },
    },
    args.fetchFn,
  );
  if (!env.status || !env.data) {
    throw new Error(`Paystack initialize failed: ${env.message}`);
  }
  return env.data;
}

// deno-lint-ignore no-explicit-any
function toChargeResult(env: PaystackEnvelope<any>, fallbackRef: string | null): ChargeResult {
  const d = env.data ?? {};
  return {
    success: env.status === true && d.status === 'success',
    reference: d.reference ?? fallbackRef,
    gatewayResponse: d.gateway_response ?? env.message ?? null,
    paystackId: d.id ?? null,
    authorization: d.authorization ?? null,
    amountCents: d.amount ?? null,
  };
}

/**
 * Charge a stored authorization. Declined charges resolve with
 * success=false so callers can run the dunning ladder; only configuration
 * or network errors throw.
 */
export async function chargeAuthorization(args: {
  authorizationCode: string;
  email: string;
  amountCents: number;
  currency: string;
  reference: string;
  metadata: PaystackMetadata;
  fetchFn?: typeof fetch;
}): Promise<ChargeResult> {
  // deno-lint-ignore no-explicit-any
  const env = await paystackRequest<any>(
    '/transaction/charge_authorization',
    {
      method: 'POST',
      body: {
        authorization_code: args.authorizationCode,
        email: args.email,
        amount: String(args.amountCents),
        currency: args.currency,
        reference: args.reference,
        metadata: args.metadata,
      },
    },
    args.fetchFn,
  );
  return toChargeResult(env, args.reference);
}

/**
 * Look up a transaction by reference. Used to recover the true outcome when
 * charge_authorization is rejected as a duplicate reference (e.g. a retried
 * attempt whose original charge actually succeeded before a crash).
 */
export async function verifyTransaction(
  reference: string,
  fetchFn?: typeof fetch,
): Promise<ChargeResult> {
  // deno-lint-ignore no-explicit-any
  const env = await paystackRequest<any>(
    `/transaction/verify/${encodeURIComponent(reference)}`,
    { method: 'GET' },
    fetchFn,
  );
  return toChargeResult(env, reference);
}
