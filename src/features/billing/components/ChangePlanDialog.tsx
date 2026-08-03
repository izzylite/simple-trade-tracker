import React, { useState } from 'react';
import {
  Alert,
  Button,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
} from '@mui/material';
import {
  SAFE_AREA_BOTTOM,
  useFullScreenDialog,
} from 'components/common/useFullScreenDialog';
import { supabase } from 'config/supabase';
import {
  amountCents,
  type BillingCycle,
  type Tier,
} from 'features/billing/pricing/tierData';

interface ChangePlanDialogProps {
  open: boolean;
  onClose: () => void;
  /** Called after the change is accepted by the backend. */
  onChanged: (applied: 'upgraded' | 'scheduled' | 'reverted') => void;
  current: { tier: Tier; cycle: BillingCycle };
  target: { tier: Tier; cycle: BillingCycle };
}

/**
 * Confirms a plan change for an already-subscribed user. Same-cycle price
 * increases charge a prorated difference today; everything else applies at
 * the next renewal (mirrors billing-change-tier's branching).
 */
export const ChangePlanDialog: React.FC<ChangePlanDialogProps> = ({
  open,
  onClose,
  onChanged,
  current,
  target,
}) => {
  const { fullScreen, fullScreenPaperSx } = useFullScreenDialog();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isImmediateUpgrade =
    target.cycle === current.cycle &&
    amountCents(target.tier, target.cycle) >
      amountCents(current.tier, current.cycle);

  const handleConfirm = async () => {
    setSubmitting(true);
    setError(null);
    try {
      const { data, error: invokeError } = await supabase.functions.invoke(
        'billing-change-tier',
        { body: { tier: target.tier, cycle: target.cycle } },
      );
      const applied = data?.data?.applied as
        | 'upgraded'
        | 'scheduled'
        | 'reverted'
        | undefined;
      if (invokeError || !applied) {
        let errorMessage = 'Could not change plan. Please try again.';
        try {
          const ctx = (invokeError as { context?: Response } | null)?.context;
          if (ctx && typeof ctx.json === 'function') {
            const body = await ctx.json();
            if (typeof body?.error === 'string') errorMessage = body.error;
          }
        } catch {
          /* non-JSON body or consumed stream — keep the message above */
        }
        // Machine-readable codes from billing-change-tier get human copy here.
        // A Flutterwave token can need fresh 3DS or be past its one-year life;
        // either way retrying the same saved card can't fix it, so point the
        // user at Update card instead of implying the charge might work later.
        if (errorMessage === 'card_reauth_required') {
          errorMessage =
            'Your saved card needs to be re-authorised before we can charge ' +
            'it. Use "Update card" in Billing, then try changing plan again.';
        } else if (errorMessage === 'no_card_on_file') {
          errorMessage =
            'We don\'t have a card on file for you. Add one from Billing to ' +
            'change your plan.';
        }
        setError(errorMessage);
        return;
      }
      onChanged(applied);
      onClose();
    } finally {
      setSubmitting(false);
    }
  };

  const tierName = (t: Tier) => t.charAt(0).toUpperCase() + t.slice(1);

  return (
    <Dialog
      open={open}
      onClose={submitting ? undefined : onClose}
      maxWidth="xs"
      fullWidth
      fullScreen={fullScreen}
      PaperProps={{ sx: { ...fullScreenPaperSx } }}
    >
      <DialogTitle>
        {isImmediateUpgrade
          ? `Upgrade to ${tierName(target.tier)}`
          : `Switch to ${tierName(target.tier)} (${target.cycle})`}
      </DialogTitle>
      <DialogContent>
        <DialogContentText>
          {isImmediateUpgrade
            ? 'Your plan changes now. You pay the prorated difference for ' +
              'the rest of this billing period; your renewal date stays ' +
              'the same.'
            : 'Your current plan stays active until the end of this ' +
              'billing period. The new plan takes effect on your next ' +
              'renewal date.'}
        </DialogContentText>
        {error && (
          <Alert severity="error" sx={{ mt: 2 }} onClose={() => setError(null)}>
            {error}
          </Alert>
        )}
      </DialogContent>
      <DialogActions sx={{ pb: fullScreen ? SAFE_AREA_BOTTOM : undefined }}>
        <Button onClick={onClose} disabled={submitting}>
          Keep current plan
        </Button>
        <Button
          variant="contained"
          onClick={handleConfirm}
          disabled={submitting}
          startIcon={submitting ? <CircularProgress size={16} /> : undefined}
        >
          {isImmediateUpgrade ? 'Upgrade now' : 'Schedule change'}
        </Button>
      </DialogActions>
    </Dialog>
  );
};

export default ChangePlanDialog;
