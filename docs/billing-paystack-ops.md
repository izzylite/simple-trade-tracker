# Paystack Billing — Ops Runbook

Spec: docs/superpowers/specs/2026-07-07-paystack-billing-design.md

## One-time setup (dedicated JournoTrades Paystack account, TEST mode)

1. Create the dedicated Paystack account (test mode works pre-CAC).
   Do NOT reuse the shared account — its webhook slot belongs to another
   project and authorization codes are merchant-bound.
2. Supabase secrets:
   npx supabase secrets set PAYSTACK_SECRET_KEY=sk_test_...
   npx supabase secrets set PAYSTACK_RENEW_SECRET=<long random string>
   # optional: npx supabase secrets set PAYSTACK_CURRENCY=USD
3. Remove dead Paddle config: REACT_APP_PADDLE_* from .env/Vercel;
   PADDLE_API_KEY, PADDLE_WEBHOOK_SECRET, PADDLE_PRICE_ID_* from
   Supabase secrets.
4. Apply the billing migration: `npx supabase db push` currently refuses
   due to pre-existing remote migration-history drift (~120 remote-tracked
   timestamps with no local files). Either reconcile with
   `npx supabase migration repair` first, or apply
   `supabase/migrations/20260707000000_paystack_billing.sql` directly via
   the Supabase dashboard SQL editor (it is self-contained and
   idempotent-safe to run once). The migration MUST be applied before
   deploying the edge functions.

## Deploy

npx supabase functions deploy paystack-webhook --no-verify-jwt
npx supabase functions deploy paystack-renew --no-verify-jwt
npx supabase functions deploy paystack-initialize
npx supabase functions deploy paystack-change-tier
npx supabase functions deploy paystack-cancel

(--no-verify-jwt flags are mandatory on webhook + renew; config.toml pins
them but deploys have reset verify_jwt before — known gotcha.)

## Webhook registration (AFTER deploy)

Paystack Dashboard → Settings → API Keys & Webhooks → Test Webhook URL:
https://<project-ref>.supabase.co/functions/v1/paystack-webhook

## Renewal cron (pg_cron, hourly)

Mirror the existing dispatch-orion-tasks cron pattern (pg_cron + pg_net,
secret from Vault):

Hourly is a documented deviation from the spec's original daily cadence: the
1h claim lease, the crash-recovery comments in `claim_due_renewals`, and the
50-row claim limit were all designed for hourly invocation — running this
daily would cap throughput at 50 renewals/day and stretch crash-recovery
exposure from 1h to 24h.

select cron.schedule(
  'paystack-renew-hourly',
  '0 * * * *',
  $$
  select net.http_post(
    url := 'https://<project-ref>.supabase.co/functions/v1/paystack-renew',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-renew-secret', (select decrypted_secret
                           from vault.decrypted_secrets
                          where name = 'paystack_renew_secret')
    ),
    body := '{}'::jsonb
  );
  $$
);

(First: select vault.create_secret('<same value as PAYSTACK_RENEW_SECRET>',
'paystack_renew_secret');)

## Test-mode smoke checklist

Card numbers: Paystack test cards — success 4084 0840 8408 4081 (PIN 0000,
OTP 123456); decline 4084 0800 0000 5408.

1. Subscribe (Lite monthly) from /pricing → popup → success card →
   /account/billing shows Lite, renewal date, card last4; billing_charges
   has one `initial` row; subscriptions has authorization + next_charge_at.
2. Replay webhook: resend the same event from the Paystack dashboard →
   no duplicate ledger row, no state change.
3. Upgrade to Pro (same cycle) → confirm dialog → prorated charge row
   (`upgrade_proration`), tier flips immediately, renewal date unchanged.
4. Downgrade to Lite → "scheduled" notice; subscriptions.pending_change
   set; tier unchanged.
5. Renewal: UPDATE subscriptions SET next_charge_at = now() - interval
   '1 minute' WHERE user_id = '<uid>'; invoke paystack-renew with the
   x-renew-secret header → period extended, pending_change applied,
   `renewal` ledger row.
6. Dunning: swap authorization_code for a junk value, force
   next_charge_at, run renew → status past_due, failed_charge_count=1,
   next_charge_at +1d, 'Payment failed' notification. Repeat ×4 →
   downgraded to free + 'Subscription ended' notification.
7. Cancel → resume → cancel; then force current_period_end into the past
   and run renew → sweep flips row to free/cancelled.
8. Update card → small verification charge → new last4 on billing page.
9. Legal/pricing copy still references Paddle (PricingFAQ, Terms, Privacy,
   Refund pages) — must be updated to Paystack before ANY real customer
   sees checkout (separate task, flagged).

## Live cutover (post-CAC, same account test → live)

1. Verify the dedicated account for live mode (CAC docs).
2. Swap pk_test_/sk_test_ for pk_live_/sk_live_ in Vercel env + Supabase
   secrets. NEVER paste the live secret key into chat/git.
3. Set the LIVE webhook URL (same function URL).
4. One real card smoke test (own card, Lite monthly), then refund from
   the dashboard.
5. Confirm USD settlement config (Zenith/GTB dom account) before opening
   signups.

## Operational invariants (do not violate)

1. Reference format is FROZEN once live billing runs. The rnw-/upg-
   reference formats must never change while charges can be in flight —
   a format change across a deploy boundary breaks crash-recovery dedup
   and can double-charge (a leased row's re-attempt would mint a NEW
   reference instead of hitting Paystack's duplicate rejection).
2. A log line `CRITICAL: verified charge amount mismatch — refusing to
   apply` means a successful Paystack charge was deliberately NOT granted
   (entitlement drift guard). The money was taken; the log's reference is
   the ONLY recovery trail — manually refund that reference from the
   Paystack dashboard.
3. First sandbox smoke test must ALSO confirm: (a) a reused reference on
   charge_authorization is rejected with a message matching /duplicate/i
   (the crash-recovery path depends on this exact match); (b) the whole
   charge→duplicate→verify recovery loop behaves as designed against the
   real API.
