import React, { useCallback, useEffect, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Container,
  Divider,
  Stack,
  Typography,
} from '@mui/material';
import { useNavigate, useSearchParams } from 'react-router-dom';
import CardShell from 'components/common/CardShell';
import { supabase } from 'config/supabase';
import { useAuth } from 'contexts/SupabaseAuthContext';
import { useSubscription } from 'features/billing/contexts/SubscriptionContext';
import { startPaystackCheckout } from 'features/billing/paystack/paystackCheckout';
import InvoiceHistoryTable from 'features/billing/components/InvoiceHistoryTable';
import type { BillingCycle, Tier } from 'features/billing/pricing/tierData';

interface SubRow {
  tier: Tier;
  status: string;
  billing_cycle: string | null;
  current_period_end: string | null;
  cancel_at_period_end: boolean;
  paystack_authorization: { brand?: string; last4?: string } | null;
  pending_change: { tier?: string; cycle?: string } | null;
}

const TIER_LABELS: Record<Tier, string> = {
  free: 'Free',
  lite: 'Lite',
  pro: 'Pro',
  elite: 'Elite',
};

/**
 * Best-effort extraction of a server-provided error message from a Supabase
 * Functions invoke error. Non-2xx responses arrive as a FunctionsHttpError
 * whose `context` is the raw fetch Response; our edge functions' errorResponse
 * helper puts a human-readable string at `{ success: false, error }`. Falls
 * back to `fallback` if the body is missing, non-JSON, or already consumed.
 */
async function extractErrorMessage(error: unknown, fallback: string): Promise<string> {
  try {
    const ctx = (error as { context?: Response } | null)?.context;
    if (ctx && typeof ctx.json === 'function') {
      const body = await ctx.json();
      if (typeof body?.error === 'string' && body.error.trim()) return body.error;
    }
  } catch {
    // non-JSON body or already-consumed stream — keep fallback
  }
  return fallback;
}

const AccountBillingPage: React.FC = () => {
  const { user } = useAuth();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const subscription = useSubscription();
  const [sub, setSub] = useState<SubRow | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const justPurchased = searchParams.get('status') === 'success';

  const loadSub = useCallback(async () => {
    if (!user) return;
    const { data } = await supabase
      .from('subscriptions')
      .select(
        'tier, status, billing_cycle, current_period_end, ' +
          'cancel_at_period_end, paystack_authorization, pending_change',
      )
      .eq('user_id', user.id)
      .maybeSingle();
    setSub(data as SubRow | null);
    setLoading(false);
  }, [user]);

  useEffect(() => {
    if (!user) {
      navigate('/');
      return;
    }
    loadSub();
  }, [user, navigate, loadSub]);

  // Refetch when the realtime-synced context flips (webhook landed).
  useEffect(() => {
    if (subscription.loaded) loadSub();
  }, [subscription.tier, subscription.status, subscription.loaded, loadSub]);

  const handleCancelToggle = async (cancel: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const { data, error: invokeError } = await supabase.functions.invoke(
        'paystack-cancel',
        { body: { cancel } },
      );
      if (invokeError || !data?.success) {
        const message = await extractErrorMessage(
          invokeError,
          'Could not update your subscription. Please try again.',
        );
        setError(message);
        return;
      }
      setNotice(
        cancel
          ? 'Cancellation scheduled. You keep access until the period ends.'
          : 'Cancellation reverted — your plan will renew as usual.',
      );
      await loadSub();
    } finally {
      setBusy(false);
    }
  };

  const handleUpdateCard = async () => {
    if (!sub) return;
    setBusy(true);
    setError(null);
    try {
      const result = await startPaystackCheckout({
        tier: sub.tier,
        cycle: (sub.billing_cycle as BillingCycle) ?? 'monthly',
        kind: 'card_update',
      });
      if (result.status === 'success') {
        setNotice(
          'Card updated. A small one-time verification charge was made.',
        );
        await loadSub();
      }
    } catch (err) {
      setError(
        err instanceof Error && err.message
          ? err.message
          : 'Could not start the card update. Please try again.',
      );
    } finally {
      setBusy(false);
    }
  };

  if (loading) {
    return (
      <Box sx={{ p: 4 }}>
        <CircularProgress />
      </Box>
    );
  }

  const auth = sub?.paystack_authorization;
  const isPaidTier = sub && sub.tier !== 'free';

  return (
    <Container maxWidth="md" sx={{ py: 6 }}>
      <Typography variant="h4" sx={{ fontWeight: 600, mb: 3 }}>
        Billing
      </Typography>

      {error && (
        <Alert severity="error" sx={{ mb: 3 }} onClose={() => setError(null)}>
          {error}
        </Alert>
      )}
      {notice && (
        <Alert severity="success" sx={{ mb: 3 }} onClose={() => setNotice(null)}>
          {notice}
        </Alert>
      )}
      {justPurchased && (
        <Alert severity="success" sx={{ mb: 3 }}>
          Thanks for subscribing. Your plan may take a few seconds to activate.
        </Alert>
      )}

      <CardShell elevation="md" sx={{ p: { xs: 2, sm: 4 }, mb: 3 }}>
        <Stack direction="row" alignItems="center" spacing={2} sx={{ mb: 2 }}>
          <Typography variant="h5" sx={{ fontWeight: 500 }}>
            {TIER_LABELS[sub?.tier ?? 'free']}
          </Typography>
          {sub?.status && sub.status !== 'active' && (
            <Chip
              label={sub.status}
              size="small"
              color={sub.status === 'past_due' ? 'warning' : 'default'}
            />
          )}
        </Stack>

        {sub?.billing_cycle && (
          <Typography variant="body2" sx={{ color: 'text.secondary', mb: 1 }}>
            Billed {sub.billing_cycle}
          </Typography>
        )}
        {sub?.current_period_end && (
          <Typography variant="body2" sx={{ color: 'text.secondary', mb: 1 }}>
            {sub.cancel_at_period_end ? 'Access ends ' : 'Renews '}
            {new Date(sub.current_period_end).toLocaleDateString()}
          </Typography>
        )}
        {sub?.pending_change?.tier && (
          <Typography variant="body2" sx={{ color: 'text.secondary', mb: 1 }}>
            Changes to {sub.pending_change.tier} ({sub.pending_change.cycle}) on{' '}
            {sub.current_period_end
              ? new Date(sub.current_period_end).toLocaleDateString()
              : 'next renewal'}
          </Typography>
        )}
        {isPaidTier && auth?.last4 && (
          <Typography variant="body2" sx={{ color: 'text.secondary', mb: 2 }}>
            Card on file: {(auth.brand ?? 'card').trim()} •••• {auth.last4}
          </Typography>
        )}

        <Stack direction="row" spacing={2} sx={{ flexWrap: 'wrap', gap: 1 }}>
          {!isPaidTier ? (
            <Button variant="contained" onClick={() => navigate('/pricing')}>
              See plans
            </Button>
          ) : (
            <>
              <Button
                variant="outlined"
                onClick={() => navigate('/pricing')}
                disabled={busy}
              >
                Change plan
              </Button>
              <Button variant="outlined" onClick={handleUpdateCard} disabled={busy}>
                Update card
              </Button>
              {sub?.cancel_at_period_end ? (
                <Button
                  variant="text"
                  onClick={() => handleCancelToggle(false)}
                  disabled={busy}
                >
                  Resume subscription
                </Button>
              ) : (
                <Button
                  variant="text"
                  color="error"
                  onClick={() => handleCancelToggle(true)}
                  disabled={busy}
                >
                  Cancel subscription
                </Button>
              )}
            </>
          )}
        </Stack>

        <Typography
          variant="caption"
          sx={{ display: 'block', mt: 2, color: 'text.secondary' }}
        >
          Payments are processed securely by Paystack. Card details never
          touch our servers.
        </Typography>
      </CardShell>

      {user && (
        <CardShell elevation="md" sx={{ p: { xs: 2, sm: 4 } }}>
          <Typography variant="h6" sx={{ fontWeight: 500, mb: 2 }}>
            Charge history
          </Typography>
          <Divider sx={{ mb: 2 }} />
          <InvoiceHistoryTable userId={user.id} />
        </CardShell>
      )}
    </Container>
  );
};

export default AccountBillingPage;
