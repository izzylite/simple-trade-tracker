import { supabase } from 'config/supabase';
import type { BillingCycle, Tier } from 'features/billing/pricing/tierData';

export type CheckoutKind = 'initial' | 'card_update';

export interface CheckoutResult {
  status: 'success' | 'cancelled';
  reference?: string;
}

/**
 * Starts a Paystack Inline checkout. Resolves when the popup closes.
 *
 * IMPORTANT: popup "success" means Paystack accepted the payment — the
 * subscription row flips only when our webhook lands. Callers show an
 * "activating…" state and let SubscriptionContext's realtime channel
 * deliver the actual tier change; never assume it already happened.
 *
 * @throws {Error} if checkout cannot start or the popup library fails to load/open;
 * resolves only for user-completed or user-cancelled popups.
 */
export async function startPaystackCheckout(args: {
  tier: Tier;
  cycle: BillingCycle;
  kind?: CheckoutKind;
}): Promise<CheckoutResult> {
  const { data, error } = await supabase.functions.invoke(
    'paystack-initialize',
    { body: { tier: args.tier, cycle: args.cycle, kind: args.kind ?? 'initial' } },
  );
  // Edge successResponse wraps payloads: { success, data: { access_code } }.
  const accessCode: string | undefined = data?.data?.access_code;
  const reference: string | undefined = data?.data?.reference;
  if (error || !accessCode) {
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

  const { default: PaystackPop } = await import('@paystack/inline-js');
  return new Promise<CheckoutResult>((resolve) => {
    const popup = new PaystackPop();
    popup.resumeTransaction(accessCode, {
      onSuccess: (tx) => resolve({ status: 'success', reference: tx.reference }),
      onCancel: () => resolve({ status: 'cancelled', reference }),
      onError: () => resolve({ status: 'cancelled', reference }),
    });
  });
}
