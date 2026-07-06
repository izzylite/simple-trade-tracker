# Paystack Billing Integration — Design

**Date:** 2026-07-07
**Status:** Approved (brainstormed + user-validated in session)
**Replaces:** Paddle integration (denied 2026-06-02; code removed by this work)

## 1. Summary

Retarget JournoTrades billing from the dead Paddle integration to **Paystack roll-our-own
recurring billing on stored card authorization codes**. The existing subscription foundation
(`subscriptions` table, `SubscriptionContext`, tier enforcement, `orion_usage_periods`) is kept;
only the payment rails underneath change.

Core decisions (locked with user):

| Decision | Choice |
|---|---|
| Billing model | Roll-our-own recurring on Paystack `charge_authorization` (NOT native Plans/Subscriptions) |
| Tier change | Upgrade now with prorated delta charge, same renewal date; downgrade scheduled at period end |
| Dunning | On failed renewal: `past_due` + keep access; retries day 1/3/5/7; downgrade to Free after 4th failure |
| Currency | USD (amounts in cents; currency is config, never hardcoded) |
| Trials | None in v1 (`trialing` status stays in enum, unused) |
| Paddle | Fully removed (package, dir, edge fns, env vars, DB columns) |
| Account | Dedicated JournoTrades Paystack account (test mode now → verify for live after CAC). The user's other account is in active use by another project ("icosmos") and its single test-webhook slot cannot be shared. |

Why roll-our-own instead of Paystack native Subscriptions:
- Native subscriptions cannot change plan in place (no upgrade/downgrade, no proration; cancel + recreate only) — bad fit for a 4-tier × 2-cycle matrix.
- We own dunning and grace behavior instead of inheriting Paystack's weaker defaults.
- No Paystack Plan objects at all → nothing to recreate at account-swap time; the swap is purely env vars.

## 2. Payment flows

### 2.1 First subscribe (card capture)
1. Frontend calls `paystack-initialize` (user JWT) with `{tier, cycle}`.
2. Edge fn computes amount **server-side** from the tier map (client-sent amounts are never trusted), calls Paystack `POST /transaction/initialize` with `email`, `amount`, `currency`, `metadata: {user_id, tier, cycle, kind: 'initial'}`, and `channels: ['card']`.
3. Returns `access_code` → frontend opens **Paystack Inline popup** (`@paystack/inline-js`) with it.
4. User completes payment → Paystack fires `charge.success` webhook.
5. `paystack-webhook` verifies signature, checks `data.authorization.reusable === true`, stores the FULL authorization object + `customer_code` + `billing_email`, upserts the subscription row (`tier`, `status='active'`, period start/end, `next_charge_at = period_end`), writes a `billing_charges` row.
6. Frontend does NOT poll — it waits for `SubscriptionContext`'s existing realtime channel to reflect the upserted row.

Edge case: `reusable === false` (some cards). Subscription still activates for the paid period, but `paystack_authorization_code` is left NULL and the renewal cron treats it as a failed charge path at renewal time (user is notified to re-enter card). v1 keeps this simple.

### 2.2 Renewal (cron, no user action)
1. `pg_cron` invokes `paystack-renew` daily (service secret header, `--no-verify-jwt`).
2. Function claims due rows atomically (RPC with `FOR UPDATE SKIP LOCKED`, `next_charge_at <= now()`, `status in ('active','past_due')`, `cancel_at_period_end = false`).
3. If a `pending_change` (downgrade / cycle change) is due, it is applied FIRST — the renewal charges the NEW tier's amount.
4. Charges via `POST /transaction/charge_authorization` (`authorization_code`, `billing_email`, amount, currency, `metadata: {user_id, tier, cycle, kind: 'renewal'}`).
5. **Success** (synchronous response `data.status === 'success'`): extend `current_period_start/end`, set `next_charge_at`, reset `failed_charge_count = 0`, status `active`, write ledger row.
6. **Failure**: increment `failed_charge_count`, set status `past_due` (access retained — SubscriptionContext already treats `past_due` as paid), set `next_charge_at` per retry schedule (offsets `+1d, +2d, +2d, +2d` → attempts on days 0/1/3/5/7), insert in-app notification. After the **5th** consecutive failure (day 7): downgrade row to `tier='free', status='active'`, keep the stored authorization (card may recover for a future resubscribe), clear scheduling fields (`next_charge_at = null`, `pending_change = null`), notify.
7. The webhook also receives `charge.success` for these charges; idempotency (§4.2) makes double-processing harmless.

### 2.3 Upgrade (immediate, prorated)
1. Frontend calls `paystack-change-tier` with target `{tier, cycle}` where target price > current price.
2. Edge fn computes prorated delta server-side: `delta = (new_price - old_price) * remaining_ms / period_ms`, floor to cents, minimum charge threshold 50¢ (below that, apply free).
3. Charges delta via `charge_authorization` (kind `upgrade_proration`). On success: update `tier` immediately, keep `current_period_end` and `next_charge_at` unchanged, write ledger row, clear any `pending_change`.
4. On charge failure: no tier change; error surfaced to the UI ("card declined").
5. If the user has no reusable authorization on file (edge case), the endpoint returns a typed error and the UI routes them through the §2.1 popup flow with the new tier instead.

### 2.4 Downgrade / cycle change (scheduled)
1. `paystack-change-tier` with target price ≤ current price → writes `pending_change = {tier, cycle}` on the row. No charge now.
2. UI shows "Changes to <tier> on <date>". A pending change can be replaced or cleared (revert) any time before period end.
3. Applied by the renewal cron at period end (§2.2 step 3).

### 2.5 Cancel
1. `paystack-cancel` sets `cancel_at_period_end = true`, clears `pending_change`. No Paystack API call needed (WE own the schedule; not charging = cancelled).
2. At period end the cron (which skips `cancel_at_period_end` rows for charging) runs a sweep that flips expired cancelled rows to `tier='free', status='cancelled'`, `next_charge_at = null`.
3. Un-cancel before period end: `cancel_at_period_end = false` restores normal renewal. (Existing `SubscriptionContext` grace logic already renders this state correctly.)

### 2.6 Update card
1. Billing page "Update card" → `paystack-initialize` with `kind: 'card_update'` → charges a **minimal tokenization amount** via the popup (target USD 0.50; confirm Paystack's actual USD minimum at implementation and adjust the constant).
2. Webhook stores the new authorization object over the old one. v1 does NOT auto-refund the tokenization charge (documented in UI copy as "a small one-time charge to verify your card"). Refund automation is a fast-follow.

## 3. Data model

### 3.1 `subscriptions` (ALTER)
Drop: `paddle_subscription_id`, `paddle_customer_id` (+ their index).

Add:
```sql
paystack_customer_code    text,
paystack_authorization_code text,
paystack_authorization    jsonb,          -- FULL authorization object (audit, last4/brand for UI)
billing_email             text,           -- auth codes are bound to merchant + email; must persist
currency                  text not null default 'USD',
next_charge_at            timestamptz,    -- renewal cron picks up rows where <= now()
failed_charge_count       int not null default 0,
last_charge_at            timestamptz,
last_charge_reference     text,
pending_change            jsonb           -- {tier, cycle} applied at period end
```
Index: `idx_subscriptions_next_charge on subscriptions(next_charge_at) where next_charge_at is not null`.

Keep: `tier`, `status`, `billing_cycle`, `current_period_start/end`, `cancel_at_period_end`, `last_event_occurred_at`, timestamps, existing RLS (user SELECT own; all writes via service role only).

### 3.2 `billing_charges` (NEW) — ledger + idempotency
```sql
create table public.billing_charges (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  reference text not null unique,   -- Paystack transaction reference = idempotency key
  kind text not null check (kind in ('initial','renewal','upgrade_proration','card_update')),
  tier text not null,
  billing_cycle text,
  amount integer not null,          -- smallest currency unit (cents)
  currency text not null,
  status text not null check (status in ('success','failed')),
  gateway_response text,
  paystack_id bigint,
  created_at timestamptz not null default now()
);
```
RLS: user SELECT own rows. Powers the billing-page invoice history and future refund/chargeback tooling (we are the legal seller; PSP not MoR).

### 3.3 Server-side tier price map
`supabase/functions/_shared/billing/tierAmounts.ts` — the ONLY authoritative amount source:
```
lite:  monthly 1900,  annual 18000
pro:   monthly 2900,  annual 27600
elite: monthly 4900,  annual 46800
```
A frontend test asserts `tierData.ts` display prices × 100 === this map (drift guard; values duplicated intentionally because edge fns can't import from `src/`).

## 4. Edge functions

All new functions live under `supabase/functions/`; shared logic in `_shared/billing/`
(`paystackClient.ts`, `signature.ts`, `tierAmounts.ts`, `proration.ts`, `periods.ts`).
Deploy notes: `paystack-webhook` and `paystack-renew` MUST deploy `--no-verify-jwt`
(memory: verify_jwt resets on deploy — bake into deploy script/docs).

### 4.1 `paystack-initialize` (user JWT)
Input `{tier, cycle, kind?: 'initial'|'card_update'}`. Validates tier ≠ free, resolves amount server-side, calls `/transaction/initialize`, returns `{access_code, reference}`. Rejects if user already has an active paid sub and `kind='initial'` (must use change-tier).

### 4.2 `paystack-webhook` (`--no-verify-jwt`)
- **Signature:** HMAC-SHA512 of the RAW request body with `PAYSTACK_SECRET_KEY`, timing-safe compare vs `x-paystack-signature`. (Paystack has no separate webhook secret — the API secret key signs webhooks.)
- **Source IP allowlist is NOT used** (Paystack publishes IPs but they change; signature is the defense).
- **Idempotency:** insert into `billing_charges` with `on conflict (reference) do nothing`; if the row already existed, return 200 without re-applying side effects. This makes Paystack retries and cron/webhook double-delivery harmless.
- **Events handled:** `charge.success` only in v1 (dispatch on `metadata.kind`):
  - `initial` → activate subscription (§2.1 step 5)
  - `renewal` / `upgrade_proration` → ledger row only (cron/change-tier already applied state synchronously; webhook is reconciliation)
  - `card_update` → replace stored authorization
- **Stale-event guard:** reuse the `last_event_occurred_at` pattern from the Paddle webhook for the `initial` path.
- Unknown events → 200 `{applied: false}` (never 4xx/5xx an event we simply don't handle — avoids retry storms).

### 4.3 `paystack-change-tier` (user JWT)
Input `{tier, cycle}`. Branches upgrade (§2.3) vs downgrade/schedule (§2.4) by comparing effective price. Clearing a pending change: `{tier: current, cycle: current}` → `pending_change = null`.

### 4.4 `paystack-cancel` (user JWT)
Input `{cancel: boolean}` (true = cancel at period end, false = un-cancel).

### 4.5 `paystack-renew` (cron, `--no-verify-jwt` + `X-Process-Secret` header check)
§2.2. Row claiming via SECURITY DEFINER RPC `claim_due_renewals(p_limit int)` using `FOR UPDATE SKIP LOCKED` so overlapping cron runs never double-charge. Per-row try/catch — one failing charge never aborts the batch. Also runs the expired-cancellation sweep (§2.5 step 2). Retry offsets from `failed_charge_count`: `[1d, 2d, 2d, 2d]` (attempts days 0/1/3/5/7), downgrade after the 5th failure.

## 5. Frontend

### 5.1 New: `src/features/billing/paystack/usePaystack.ts`
Replaces `paddle/usePaddle.ts`. Loads `@paystack/inline-js` (npm package, not CDN script). Exposes `startCheckout({tier, cycle, kind?})`: calls `paystack-initialize` via authed fetch → `popup.resumeTransaction(access_code)`. On popup success: show "Activating…" state; the UI flips when `SubscriptionContext` realtime delivers the webhook-upserted row (no polling). Timeout fallback after ~30s: "Payment received — your plan will activate shortly" + manual `refresh()`.

### 5.2 `tierData.ts`
Remove `resolvePaddlePriceId`. Add `amountCents(tier, cycle)` for display/tests. Prices unchanged.

### 5.3 `PricingPage.tsx`
Swap Paddle checkout wiring for `usePaystack().startCheckout`. Signed-in paid users changing tier route through `paystack-change-tier` (with a proration-preview confirm dialog for upgrades; "changes at period end" note for downgrades).

### 5.4 `AccountBillingPage.tsx`
Becomes a real self-managed surface (no Paddle portal): current plan + renewal date, card on file (brand + last4 from `paystack_authorization`), Change plan, Cancel/Resume, Update card, invoice history table from `billing_charges`. Trust copy near the card block ("Payments processed by Paystack" + PCI note) — Paystack is unfamiliar to non-African users; pricing page gets the same one-liner.

### 5.5 `SubscriptionContext.tsx`
Logic unchanged (status semantics already match). Update comments (Paddle → Paystack), optionally expose `cardLast4`/`cardBrand`.

### 5.6 Removals
- `npm uninstall @paddle/paddle-js`
- Delete `src/features/billing/paddle/`, `supabase/functions/paddle-webhook/`, `supabase/functions/paddle-portal-session/`
- Remove `REACT_APP_PADDLE_*` from `.env` and Vercel; remove Paddle Supabase secrets
- Migration drops Paddle columns (§3.1)

## 6. Security

- Amounts computed server-side only; client sends `{tier, cycle}` identifiers.
- Webhook: HMAC-SHA512 raw-body verification, timing-safe compare; idempotent by `reference`; stale-event guard.
- `metadata.user_id` is set by OUR server in initialize (from verified JWT) — never client-supplied.
- Secret key only in Supabase secrets / server env (`PAYSTACK_SECRET_KEY`); public key in `REACT_APP_PAYSTACK_PUBLIC_KEY`. No secrets in code or git.
- Cron endpoint gated by `X-Process-Secret` shared secret (existing pattern).
- RLS: all subscription/ledger writes via service role; users read own rows only.
- PSP-not-MoR: no UI/legal copy may imply taxes are handled by the gateway.

## 7. Testing & verification

- **Unit (Deno):** proration math (incl. boundary days, cycle changes, min-charge floor), retry scheduling, period arithmetic, signature verification (valid/invalid/missing), tier amount map.
- **Unit (Jest):** `tierData` ↔ `tierAmounts` drift test, `usePaystack` init guard.
- **Integration (test mode, dedicated account):** full popup subscribe with Paystack test card → webhook → row active; simulated renewal (set `next_charge_at` in the past, invoke cron); failed-charge path via Paystack test decline card; upgrade proration; downgrade schedule + apply; cancel + grace + sweep.
- **Idempotency:** replay the same webhook body twice → single ledger row, no state change.
- Existing suite: `npm run test:ci` stays green.

## 8. Ops prerequisites (user actions)

1. **Create dedicated JournoTrades Paystack account** (test mode is immediate; live verification later needs CAC registration). The currently-shared account stays untouched — its webhook slot belongs to the icosmos project.
2. Put its **test secret key** in `.env` (`PAYSTACK_SECRET_KEY=`) and Supabase secrets (`supabase secrets set PAYSTACK_SECRET_KEY=...`). Public key → `.env` + Vercel (`REACT_APP_PAYSTACK_PUBLIC_KEY=`).
3. After `paystack-webhook` deploys: set dashboard test webhook URL to `https://<project-ref>.supabase.co/functions/v1/paystack-webhook`.
4. Confirm USD is enabled on the new account (it is on the current one).
5. Schedule `paystack-renew` via pg_cron (daily; exact SQL provided in implementation).
6. Later (pre-launch, unchanged from memory): CAC registration → verify the SAME account for live mode → swap keys → re-point webhook to live URL — config-only cutover, no plan recreation, no customer migration (test-mode authorizations are throwaway).

## 9. Out of scope (v1)

- Free trials, coupons/promo codes, usage-based tiers.
- Automated refunds (manual via dashboard; internal tooling is a fast-follow).
- Tax calculation/collection (tracked separately; migration triggers per memory: EU+UK > $500/mo or ~500 paying users → Anrok/Stripe Tax or MoR).
- Email receipts (Paystack sends its own transactional receipt; custom emails later).
- Multi-currency display pricing.
