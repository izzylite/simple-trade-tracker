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
    throw new Error(
      (data?.error as string | undefined) ?? 'Could not start checkout',
    );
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
