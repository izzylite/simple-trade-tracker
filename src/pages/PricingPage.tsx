import React, { useEffect, useRef, useState } from 'react';
import { Box, Container, Typography, ToggleButton, ToggleButtonGroup, Grid, Button, Snackbar, Alert } from '@mui/material';
import { useNavigate } from 'react-router-dom';
import { TIERS, type BillingCycle, type Tier } from 'features/billing/pricing/tierData';
import { TierCard } from 'features/billing/pricing/TierCard';
import { ComparisonTable } from 'features/billing/pricing/ComparisonTable';
import { PricingFAQ } from 'features/billing/pricing/PricingFAQ';
import { useAuth } from 'contexts/SupabaseAuthContext';
import { startFlutterwaveCheckout } from 'features/billing/flutterwave/flutterwaveCheckout';
import { useSubscription } from 'features/billing/contexts/SubscriptionContext';
import ChangePlanDialog from 'features/billing/components/ChangePlanDialog';

const PricingPage: React.FC = () => {
  const [cycle, setCycle] = useState<BillingCycle>('monthly');
  const [ctaError, setCtaError] = useState<string | null>(null);
  const navigate = useNavigate();
  const { user } = useAuth();
  const { tier: currentTier, billingCycle, isPaid, loaded } = useSubscription();
  const [changeTarget, setChangeTarget] = useState<{
    tier: Tier;
    cycle: BillingCycle;
  } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // Guards against double-submission from rapid/duplicate CTA clicks while a
  // startFlutterwaveCheckout call is already in flight (initialize is async and
  // TierCard's button has no built-in disabled/loading prop to wire a visual
  // guard through, so this is enforced at the handler level).
  const ctaBusyRef = useRef(false);

  const handleCta = async (tierId: Tier, ctaCycle: BillingCycle = cycle) => {
    if (tierId === 'free') {
      navigate('/');
      return;
    }
    if (!user) {
      // Sign-up first; pricing CTA stores intent and redirects.
      sessionStorage.setItem(
        'pendingCheckout',
        JSON.stringify({ tier: tierId, cycle: ctaCycle }),
      );
      navigate('/?intent=signup');
      return;
    }
    if (isPaid) {
      // Card already on file — plan changes go through billing-change-tier.
      setChangeTarget({ tier: tierId, cycle: ctaCycle });
      return;
    }
    if (ctaBusyRef.current) return;
    ctaBusyRef.current = true;
    try {
      // Redirects to Flutterwave's hosted checkout on success — nothing after
      // this resolves in the happy path, and Flutterwave brings the user back
      // to /account/billing itself. Only failures return control here.
      await startFlutterwaveCheckout({ tier: tierId, cycle: ctaCycle });
    } catch {
      setCtaError('Checkout is unavailable right now. Please try again in a moment.');
      ctaBusyRef.current = false;
    }
  };

  // Pending-checkout flow: a user clicked Subscribe while logged out → we
  // stashed intent in sessionStorage and redirected to landing for sign-up.
  // After they sign in and land back on /pricing, pop the intent and open
  // checkout automatically.
  useEffect(() => {
    if (!user || !loaded) return;
    const pendingRaw = sessionStorage.getItem('pendingCheckout');
    if (!pendingRaw) return;
    try {
      const pending = JSON.parse(pendingRaw) as { tier: Tier; cycle: BillingCycle };
      sessionStorage.removeItem('pendingCheckout');
      setCycle(pending.cycle);
      handleCta(pending.tier, pending.cycle);
    } catch {
      sessionStorage.removeItem('pendingCheckout');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, loaded]);

  return (
    <Box sx={{ minHeight: '100vh', bgcolor: 'custom.pageBackground', py: { xs: 6, md: 10 } }}>
      <Container maxWidth="lg">
        <Typography variant="h2" sx={{ mb: 1, fontWeight: 600, fontSize: { xs: '2rem', sm: '3rem' } }}>Pricing</Typography>
        <Typography variant="body1" sx={{ color: 'text.secondary', mb: 4 }}>
          Free journal. Paid plans add Orion, your trading AI.
        </Typography>

        <Box sx={{ mb: 6, display: 'flex', alignItems: 'center', gap: 2 }}>
          <ToggleButtonGroup
            value={cycle}
            exclusive
            onChange={(_, v) => v && setCycle(v)}
            size="small"
          >
            <ToggleButton value="monthly">Monthly</ToggleButton>
            <ToggleButton value="annual">Annual</ToggleButton>
          </ToggleButtonGroup>
          <Typography variant="caption" sx={{ color: 'success.main' }}>
            Save 20% with annual
          </Typography>
        </Box>

        <Grid container spacing={3}>
          {TIERS.map((tier) => (
            <Grid key={tier.id} size={{ xs: 12, sm: 6, md: 3 }}>
              <TierCard
                tier={tier}
                cycle={cycle}
                ctaLabel={
                  tier.id === currentTier
                    ? 'Current plan'
                    : tier.id === 'free'
                      ? 'Start free'
                      : isPaid
                        ? 'Choose plan'
                        : 'Subscribe'
                }
                onCta={() => handleCta(tier.id)}
              />
            </Grid>
          ))}
        </Grid>

        <ComparisonTable />

        <PricingFAQ />

        <Box sx={{ mt: 10, py: 6, textAlign: 'center' }}>
          <Button variant="contained" size="large" onClick={() => navigate('/')}>
            Start free — no credit card
          </Button>
          <Typography variant="caption" sx={{ display: 'block', mt: 1.5, color: 'text.secondary' }}>
            Cancel anytime. 14-day refund.
          </Typography>
        </Box>
      </Container>
      {changeTarget && (
        <ChangePlanDialog
          open
          onClose={() => setChangeTarget(null)}
          current={{
            tier: currentTier,
            cycle: (billingCycle as BillingCycle) ?? 'monthly',
          }}
          target={changeTarget}
          onChanged={(applied) =>
            setNotice(
              applied === 'upgraded'
                ? 'Plan upgraded. The prorated difference was charged to your card.'
                : applied === 'scheduled'
                  ? 'Change scheduled for your next renewal date.'
                  : 'Scheduled change reverted.',
            )
          }
        />
      )}
      <Snackbar
        open={!!ctaError}
        autoHideDuration={6000}
        onClose={() => setCtaError(null)}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}
      >
        <Alert severity="warning" onClose={() => setCtaError(null)} variant="filled">
          {ctaError}
        </Alert>
      </Snackbar>
      <Snackbar
        open={!!notice}
        autoHideDuration={6000}
        onClose={() => setNotice(null)}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}
      >
        <Alert severity="success" onClose={() => setNotice(null)} variant="filled">
          {notice}
        </Alert>
      </Snackbar>
    </Box>
  );
};

export default PricingPage;
