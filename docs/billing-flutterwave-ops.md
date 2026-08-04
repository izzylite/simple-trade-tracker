# Flutterwave Billing — Ops Runbook

Rails: self-managed subscriptions on Flutterwave **v3** (hosted checkout +
tokenized charges). Flutterwave owns card capture and charging; periods,
proration, dunning, and the charge ledger are ours.

Why v3 and not v4: v4 is public beta, v3 is the supported production API with no
announced deprecation, and v4's headline win for us (idempotency keys) is
something our reference design already handles. Revisit when v4 reaches GA — the
gateway surface is confined to `_shared/billing/flutterwaveClient.ts`,
`_shared/billing/signature.ts`, and `billing-webhook`.

## BLOCKING PREREQUISITE — NOAUTH subsequent charges

Card **tokenization** is available by default: any successful card charge returns
a reusable token at `data.card.token` on verify. That part needs no request.

What IS gated is **"Single Subsequent Charges via NOAUTH"** — charging a stored
token *without* cardholder authentication. Ask for that by name. Asking for
"recurring payments" tends to route you to Payment Plans, Flutterwave's hosted
subscription product, which we deliberately do not use (we own periods,
proration, and dunning).

Without NOAUTH, `/v3/tokenized-charges` still responds, but with an `auth_model` /
pending status and a 3DS redirect. Our `authRequired` path handles that
gracefully — but it is designed for the occasional challenge. If it fires on every
renewal, unattended billing does not work: every subscriber lands in
"Card needs re-authorising" and the dunning ladder becomes a treadmill.

Request via the dashboard support widget (routes to your account). Ask for:

1. **Single Subsequent Charges via NOAUTH** on `/v3/tokenized-charges`.
2. USD collection from international (non-Nigerian) cards.
3. The settlement path for USD (dom account).
4. Whether `country` on a USD tokenized charge should be `NG` (our default, see
   `FLUTTERWAVE_COUNTRY`) or the cardholder's country.

**DETERMINED EMPIRICALLY 2026-08-03: NOAUTH is OFF on this account.** A $1
tokenized-charge probe returned `status: "pending"` + `auth_model: VBVSECURECODE`
+ a 3DS redirect.

**SUPPORT RESPONSE 2026-08-04 (agent "Lisa") — three binding facts:**

1. **"NOAUTH recurring charge is currently unavailable for all Merchants."**
   Not account-gated — platform-wide. Their recommended alternative is
   Flutterwave-managed subscriptions (Payment Plans / recurring payment links),
   where Flutterwave holds the token and auto-debits on schedule after the
   customer's first 3DS-authenticated payment. Consequence: the self-managed
   renewal engine (`claim_due_renewals` → `billing-renew` → tokenized charge)
   CANNOT perform unattended renewals on v3 as things stand. See
   "Renewal architecture decision" below.
2. **International payments are BLOCKED until the business is CAC-registered.**
   The account currently cannot accept non-Nigerian cards at all, so USD-priced
   global launch is gated on CAC regardless of anything else. International
   settlement is 5 working days once enabled.
3. **`country` on a USD tokenized charge must be the CARDHOLDER's country**, not
   `NG`. Our `FLUTTERWAVE_COUNTRY=NG` default is wrong per support; the
   cardholder's country is available at `card.country` on the verify response
   and could be persisted from `gateway_card_details`. Only relevant if
   tokenized charges ever become usable.

**Renewal architecture decision (OPEN):** with NOAUTH unavailable platform-wide,
automated renewals on Flutterwave require adopting their **Payment Plans**
(create plan via `/v3/payment-plans`, attach `payment_plan` at initialize;
Flutterwave owns the charge schedule and retries; our webhook keeps owning
entitlement per cycle). That parks `billing-renew`'s charge path, the dunning
ladder, and self-managed proration as built. Do not start this rework without an
explicit decision — recorded in the project memory as the open question.

Also verified the same day: `ip: "0.0.0.0"` (MIT placeholder) is accepted, and
`/v3/tokenized-charges` REQUIRES a public-https `redirect_url` (absent or
localhost → "Please enter a valid redirect url"; handled by
`tokenizedRedirectUrl()` in flutterwaveClient).

## Paystack decommission — DONE 2026-08-03

Recorded for audit; do not re-run. All of it is already verified gone:

| Item | State |
|---|---|
| `paystack-renew-hourly` pg_cron (jobid 32) | unscheduled |
| 5 deployed `paystack-*` edge functions | deleted |
| `paystack_renew_secret` (Vault) | deleted |
| `PAYSTACK_RENEW_SECRET` (function secrets) | unset |
| `paystack_*` columns on `subscriptions` / `billing_charges` | renamed to `gateway_*` |

Pre-teardown audit confirmed it was safe: `billing_charges` held **0 rows** and
`PAYSTACK_SECRET_KEY` was never set, so nothing was ever charged and no card was
ever tokenized. The two non-free subscription rows are **comped grants** — no card
token, no customer code, no billing email, and `next_charge_at IS NULL`, so
`claim_due_renewals` cannot pick them up and they cannot be dunned into a
downgrade. Both survived the migration intact.

**Consequence still outstanding:** the currently deployed frontend was built
against `paystack_authorization` and invokes `paystack-*` functions. Until the
frontend is redeployed, `/account/billing` on the live site is degraded — the card
query fails and the action buttons hit deleted functions. Free-tier pages and the
rest of the app are unaffected. Redeploy the frontend to close this.

## One-time setup (TEST mode first)

1. Supabase secrets:

   ```
   npx supabase secrets set FLUTTERWAVE_SECRET_KEY=FLWSECK_TEST-...
   npx supabase secrets set FLUTTERWAVE_WEBHOOK_HASH=<long random string>
   npx supabase secrets set BILLING_RENEW_SECRET=<long random string>
   npx supabase secrets set APP_BASE_URL=https://<your-app-host>
   # optional: BILLING_CURRENCY (default USD), FLUTTERWAVE_COUNTRY (default NG)
   ```

   `FLUTTERWAVE_WEBHOOK_HASH` is a value **you invent** and paste into the
   Flutterwave dashboard — it is not derived from the API key. (Paystack reused
   its secret key for signing; Flutterwave does not.)

   `APP_BASE_URL` is required: hosted checkout needs an absolute `redirect_url`,
   and `billing-initialize` refuses to run without it.

   The public key and the encryption key are deliberately **unused**. The
   browser never sees a public key (the server returns an opaque payment link),
   and the encryption key is only needed for raw-PAN direct charge, which would
   drag us into PCI scope.

2. ~~Apply `20260803000000_flutterwave_billing.sql`~~ — **already applied
   2026-08-03** (as migration `flutterwave_billing`). Verified: zero `paystack_*`
   columns remain; `subscriptions` has `gateway_customer_code`,
   `gateway_card_token`, `gateway_card_details`, `gateway_token_captured_at`;
   `billing_charges` has `gateway` and `gateway_txn_id`; `claim_due_renewals`
   recreated against the renamed row shape.

   The local file is retained so a fresh environment reproduces the same schema.

3. ~~Remove dead Paystack config~~ — **already done 2026-08-03.** See the
   decommission table above.

## Deploy

```
npx supabase functions deploy billing-webhook --no-verify-jwt
npx supabase functions deploy billing-renew --no-verify-jwt
npx supabase functions deploy billing-initialize
npx supabase functions deploy billing-change-tier
npx supabase functions deploy billing-cancel
```

`--no-verify-jwt` is mandatory on webhook + renew. `config.toml` pins them, but
deploys have silently reset `verify_jwt` before — known gotcha.

## Webhook registration (AFTER deploy)

Flutterwave Dashboard → Settings → Webhooks:

- URL: `https://<project-ref>.supabase.co/functions/v1/billing-webhook`
- Secret hash: the exact value set as `FLUTTERWAVE_WEBHOOK_HASH`.

The handler accepts either scheme Flutterwave may use — `flutterwave-signature`
(HMAC-SHA256 over the raw body) or `verif-hash` (the secret echoed verbatim) —
preferring HMAC when both arrive. Because `verif-hash` proves nothing about the
body, **every** event is re-verified against `verify_by_reference` before any
entitlement is granted; the webhook payload is trusted only for the event type
and the `tx_ref`.

Two behaviours observed E2E (2026-08-03, sandbox):

- The `charge.completed` **body carries no `meta`** — entitlement mapping reads
  meta from the verify response, never the delivery payload.
- Delivery is **slow** (~97s observed; sometimes longer). The billing page's
  realtime subscription flips the tier whenever it lands. If an activation seems
  missing, check `verify_by_reference` for the tx_ref first, then re-deliver the
  event (signed) — the duplicate gate makes re-delivery safe.

## Renewal cron (pg_cron, hourly)

Hourly is required, not a preference: the 1h claim lease in
`claim_due_renewals`, its crash-recovery comments, and the 50-row claim limit
are all sized for hourly invocation. Daily would cap throughput at 50
renewals/day and stretch crash-recovery exposure from 1h to 24h.

```sql
select vault.create_secret('<same value as BILLING_RENEW_SECRET>',
                           'billing_renew_secret');

select cron.schedule(
  'billing-renew-hourly',
  '0 * * * *',
  $$
  select net.http_post(
    url := 'https://<project-ref>.supabase.co/functions/v1/billing-renew',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-renew-secret', (select decrypted_secret
                           from vault.decrypted_secrets
                          where name = 'billing_renew_secret')
    ),
    body := '{}'::jsonb
  );
  $$
);
```

## Test-mode smoke checklist

Test cards live in the Flutterwave dashboard under Developers → Test cards —
**read them there rather than trusting a copy here**; the documented set has
changed before. You need three: one that succeeds, one that declines, and one
that forces a 3DS challenge.

1. **Subscribe.** /pricing → Lite monthly → redirected to Flutterwave → pay with
   the success card → returned to /account/billing. Expect: Lite shown, renewal
   date, card last4; one `initial` row in `billing_charges`; `subscriptions` has
   `gateway_card_token`, `gateway_token_captured_at`, and `next_charge_at`.
2. **Amount sanity — do this consciously.** Confirm the Flutterwave dashboard
   shows **$19.00**, not $1,900. Flutterwave bills in major units while we store
   cents; this is the single most expensive thing to get wrong.
3. **Replay the webhook** from the dashboard → no duplicate ledger row, no state
   change.
4. **Forged redirect.** Hit `/account/billing?status=successful` directly while
   on the free tier. Expect the success banner but **no** tier change — the
   redirect is messaging only.
5. **Tampered webhook.** Replay a `charge.completed` with the amount edited to
   something larger, keeping a valid `verif-hash`. Expect no activation: the
   re-verify step reads the real amount from the API and the price-sheet guard
   rejects it. This is the test that proves the `verif-hash` weakness is closed.
6. **Upgrade to Pro** (same cycle) → prorated `upgrade_proration` row, tier flips
   immediately, renewal date unchanged.
7. **Downgrade to Lite** → "scheduled" notice; `pending_change` set; tier
   unchanged.
8. **Renewal.** `update subscriptions set next_charge_at = now() - interval '1
   minute' where user_id = '<uid>';` then invoke `billing-renew` with the
   `x-renew-secret` header → period extended, `pending_change` applied, `renewal`
   ledger row.
9. **Crash recovery.** Force a renewal, then invoke `billing-renew` a second time
   for the same period with the same `failed_charge_count` so the deterministic
   reference repeats. Expect exactly ONE charge at Flutterwave: the second
   attempt's charge fails and `verify_by_reference` recovers the original
   outcome. Confirm the ledger still holds one row.
10. **3DS on a renewal.** Tokenize with the 3DS-forcing card, then force a
    renewal. Expect `status=past_due`, a **"Card needs re-authorising"**
    notification (not "Payment failed"), and no hang.
11. **Dunning.** Replace `gateway_card_token` with junk, force
    `next_charge_at`, run renew → `past_due`, `failed_charge_count=1`,
    `next_charge_at` +1d, "Payment failed" notification. Repeat ×4 → downgraded
    to free + "Subscription ended".
12. **Token expiry.** `update subscriptions set gateway_token_captured_at = now()
    - interval '400 days' where user_id='<uid>';` force a renewal → fails
    immediately with "card authorisation expired" and the re-authorise copy,
    with **no** call to Flutterwave.
13. **Cancel → resume → cancel**; then force `current_period_end` into the past
    and run renew → sweep flips the row to free/cancelled.
14. **Update card** → $1.00 verification charge → new last4 on the billing page.
    Confirm `gateway_card_details` in the DB contains **no** `token` key.
15. **MIT placeholder IP.** `ip` is a required field on tokenized charges, but a
    cron renewal has no cardholder and an edge function can't discover its egress
    address, so renewals send `0.0.0.0` (`MIT_PLACEHOLDER_IP`). Confirm during a
    forced renewal that Flutterwave **accepts** it. If the charge is rejected on
    the IP, a real egress address must be supplied via config — this is an
    unverified assumption, not a known-good value. User-present upgrades send the
    caller's real IP from `x-forwarded-for` and are unaffected.

## Live cutover

1. Confirm the support ticket above is resolved for the **live** account.
2. Swap test keys for live in Supabase secrets. Never paste a live secret key
   into chat or git.
3. Set the LIVE webhook URL + secret hash (same function URL).
4. One real card smoke test (own card, Lite monthly), then refund from the
   dashboard.
5. Confirm USD settlement config before opening signups.

## Operational invariants (do not violate)

1. **Amount scale.** Cents are canonical everywhere internally; major units
   exist only inside `flutterwaveClient.ts`. Never pass `amountCents` straight
   into a request body, and never compare a raw gateway `amount` against a cents
   value. `toMajorUnits`/`centsFromMajor` are the only conversion points and are
   covered by tests — keep it that way.
2. **Reference formats are FROZEN** once live billing runs. The `rnw-` / `upg-` /
   `ini-` formats must never change while charges can be in flight: a format
   change across a deploy boundary breaks crash-recovery dedup, because a leased
   row's re-attempt would mint a NEW reference instead of colliding with the
   original.
3. **Never trust the webhook body's figures.** Entitlement is granted only from a
   `verify_by_reference` response. If you ever add a handler branch that reads
   `event.data.amount` or `event.data.status` directly, you have reintroduced the
   `verif-hash` tampering hole.
4. A log line `CRITICAL: verified charge amount mismatch — refusing to apply`
   means a successful charge was deliberately NOT granted (entitlement drift
   guard). The money was taken; the log's reference is the ONLY recovery trail —
   manually refund that reference from the dashboard.
5. A log line `CRITICAL: renewal charged but period update failed` or
   `CRITICAL: upgrade charged but tier update failed` means money moved and
   entitlement did not. Both need manual reconciliation.
6. **Card tokens expire at one year.** `gateway_token_captured_at` is what makes
   that survivable. Any new code path that writes `gateway_card_token` must also
   write `gateway_token_captured_at`, or that subscriber silently becomes
   unrenewable a year later.

## Known gap

Nothing proactively warns a subscriber before their token hits one year — the
expiry is caught at renewal time, which costs the user one failed cycle. Annual
subscribers are the exposed group, since their renewal lands right at the expiry
boundary. A pre-expiry nudge job (query the `idx_subscriptions_token_captured`
index for tokens older than ~11 months and notify) is the natural fix and is not
built yet.
