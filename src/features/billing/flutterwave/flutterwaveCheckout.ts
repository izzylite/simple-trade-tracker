import { supabase } from 'config/supabase';
import type { BillingCycle, Tier } from 'features/billing/pricing/tierData';

export type CheckoutKind = 'initial' | 'card_update';

/**
 * Sends the browser to Flutterwave's hosted checkout.
 *
 * Hosted (not the inline modal) is deliberate: `FlutterwaveCheckout` takes the
 * amount as a client-side argument, so a tampered page could pick its own
 * price. Here the amount is set server-side in billing-initialize and the
 * browser only ever receives an opaque payment link.
 *
 * On success this function NAVIGATES AWAY — it does not resolve with an
 * outcome, and any code after the await should be treated as unreachable.
 * Flutterwave returns the user to /account/billing, which reads the real state
 * from the subscription row; the redirect's query params are attacker-forgeable
 * and must never grant entitlement.
 *
 * @throws {Error} if checkout cannot be started. Only the failure path returns
 * control to the caller.
 */
export async function startFlutterwaveCheckout(args: {
  tier: Tier;
  cycle: BillingCycle;
  kind?: CheckoutKind;
}): Promise<void> {
  const { data, error } = await supabase.functions.invoke(
    'billing-initialize',
    { body: { tier: args.tier, cycle: args.cycle, kind: args.kind ?? 'initial' } },
  );
  // Edge successResponse wraps payloads: { success, data: { payment_link } }.
  const paymentLink: string | undefined = data?.data?.payment_link;
  if (error || !paymentLink) {
    // supabase-js wraps non-2xx into a FunctionsHttpError whose `context` is
    // the raw fetch Response. Its JSON body carries { success:false, error:"..." }
    // from our errorResponse helper, so parse it asynchronously.
    let errorMessage = 'Could not start checkout';
    try {
      const ctx = (error as { context?: Response }).context;
      if (ctx && typeof ctx.json === 'function') {
        const body = await ctx.json();
        if (typeof body?.error === 'string') errorMessage = body.error;
      }
    } catch { /* non-JSON body or consumed stream — keep generic message */ }
    throw new Error(errorMessage);
  }

  window.location.assign(paymentLink);
}

/** Outcome Flutterwave reports on the redirect back. Messaging only. */
export type RedirectOutcome = 'successful' | 'cancelled' | 'failed' | null;

/**
 * Read the outcome Flutterwave appended to the return URL.
 *
 * Advisory ONLY — anyone can craft this URL. Use it to choose which message to
 * show while the webhook lands; never to decide what the user is entitled to.
 */
export function readRedirectOutcome(params: URLSearchParams): RedirectOutcome {
  const status = params.get('status');
  if (status === 'successful' || status === 'completed') return 'successful';
  if (status === 'cancelled') return 'cancelled';
  if (status === 'failed') return 'failed';
  return null;
}
