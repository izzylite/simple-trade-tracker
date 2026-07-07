# Paystack Billing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the dead Paddle integration with Paystack roll-our-own recurring billing on stored card authorization codes, per `docs/superpowers/specs/2026-07-07-paystack-billing-design.md`.

**Architecture:** First charge captures a reusable card authorization via Paystack Inline popup (server-initialized, amounts computed server-side only). A daily cron charges renewals via `charge_authorization` with lease-based row claiming and deterministic per-attempt references. Upgrades charge a prorated delta immediately; downgrades and cycle changes are scheduled via `pending_change` and applied at period end. `charge.success` webhook (HMAC-SHA512 raw-body verified, idempotent on unique `reference`) activates subscriptions and reconciles the `billing_charges` ledger.

**Tech Stack:** Supabase Edge Functions (Deno), Postgres (existing `subscriptions` table + new `billing_charges`), `@paystack/inline-js` (frontend popup), React 19 + MUI v7, Jest (frontend), `deno test` (edge).

## Global Constraints

- Amounts are integers in the **smallest currency unit** (USD cents: $19 = `1900`). Currency default `USD`, read from `PAYSTACK_CURRENCY` env (never hardcoded in logic).
- Amounts are computed **server-side only**; the client sends `{tier, cycle}` identifiers.
- Env vars: `PAYSTACK_SECRET_KEY` (server; also signs webhooks), `REACT_APP_PAYSTACK_PUBLIC_KEY` (frontend), `PAYSTACK_RENEW_SECRET` (cron gate). **No secrets in code or git, ever.**
- `paystack-webhook` and `paystack-renew` deploy with `--no-verify-jwt` and MUST be pinned in `supabase/config.toml` (deploys reset verify_jwt otherwise — known project gotcha).
- Tiers: `free | lite | pro | elite`; cycles: `monthly | annual`. Prices: lite 1900/18000, pro 2900/27600, elite 4900/46800 (monthly/annual cents).
- Dunning: retry offsets `[1d, 2d, 2d, 2d]` (attempts days 0/1/3/5/7); keep access while `past_due`; downgrade to Free after the 5th consecutive failure.
- No UI/legal copy may imply taxes are handled by the gateway (Paystack is a PSP, not MoR).
- Files < 500 lines; functions < 50 lines; line length ≤ 100 chars. TypeScript strict.
- Existing edge-fn helpers in `supabase/functions/_shared/supabase.ts`: `handleCors`, `createAuthenticatedClient`, `createServiceClient`, `successResponse` (wraps as `{success, data}` — frontends must read `data.data.*`), `errorResponse`, `parseJsonBody`, `log`. `constantTimeEquals` lives in `supabase/functions/_shared/crypto.ts`.
- Deno tests run: `deno test --allow-env supabase/functions/_shared/billing/`. Jest: `npm run test:ci`.

---

### Task 1: Database migration — Paystack columns, billing_charges ledger, claim RPC

**Files:**
- Create: `supabase/migrations/20260707000000_paystack_billing.sql`

**Interfaces:**
- Produces: `subscriptions` columns `paystack_customer_code text`, `paystack_authorization_code text`, `paystack_authorization jsonb`, `billing_email text`, `currency text default 'USD'`, `next_charge_at timestamptz`, `failed_charge_count int default 0`, `last_charge_at timestamptz`, `last_charge_reference text`, `pending_change jsonb`. Table `billing_charges` (unique `reference`). RPC `claim_due_renewals(p_limit int) returns setof subscriptions` (lease-based).

- [ ] **Step 1: Write the migration**

```sql
-- Paystack roll-our-own billing.
-- Spec: docs/superpowers/specs/2026-07-07-paystack-billing-design.md

-- 1) subscriptions: drop Paddle rails, add Paystack + scheduling columns
drop index if exists idx_subscriptions_paddle_sub;
alter table public.subscriptions
  drop column if exists paddle_subscription_id,
  drop column if exists paddle_customer_id,
  add column paystack_customer_code text,
  add column paystack_authorization_code text,
  add column paystack_authorization jsonb,
  add column billing_email text,
  add column currency text not null default 'USD',
  add column next_charge_at timestamptz,
  add column failed_charge_count int not null default 0,
  add column last_charge_at timestamptz,
  add column last_charge_reference text,
  add column pending_change jsonb;

create index idx_subscriptions_next_charge
  on public.subscriptions(next_charge_at)
  where next_charge_at is not null;

-- 2) billing_charges: charge ledger + webhook idempotency (unique reference)
create table public.billing_charges (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  reference text not null unique,
  kind text not null
    check (kind in ('initial', 'renewal', 'upgrade_proration', 'card_update')),
  tier text not null,
  billing_cycle text,
  amount integer not null,
  currency text not null,
  status text not null check (status in ('success', 'failed')),
  gateway_response text,
  paystack_id bigint,
  created_at timestamptz not null default now()
);

create index idx_billing_charges_user
  on public.billing_charges(user_id, created_at desc);

alter table public.billing_charges enable row level security;
create policy billing_charges_user_select on public.billing_charges
  for select using (auth.uid() = user_id);
-- No insert/update/delete policies: all writes go through the service role.

-- 3) claim_due_renewals: lease-based claim so overlapping cron runs never
-- double-charge. FOR UPDATE SKIP LOCKED alone is not enough — locks release
-- when the RPC returns. Bumping next_charge_at 1h forward acts as a lease;
-- paystack-renew writes the real value after the charge attempt. If the
-- function crashes mid-batch, leased rows retry in 1h (charge dedup is
-- handled by deterministic per-attempt references + verifyTransaction).
create or replace function public.claim_due_renewals(p_limit int default 50)
returns setof public.subscriptions
language sql
security definer
set search_path = public
as $$
  with due as (
    select user_id
      from public.subscriptions
     where next_charge_at is not null
       and next_charge_at <= now()
       and status in ('active', 'past_due')
       and tier != 'free'
       and cancel_at_period_end = false
     order by next_charge_at
     limit p_limit
       for update skip locked
  )
  update public.subscriptions s
     set next_charge_at = now() + interval '1 hour'
    from due
   where s.user_id = due.user_id
  returning s.*;
$$;

revoke all on function public.claim_due_renewals(int) from public;
grant execute on function public.claim_due_renewals(int) to service_role;
```

- [ ] **Step 2: Apply the migration**

Apply via the Supabase MCP `apply_migration` tool (name `paystack_billing`), or `npx supabase db push`.
Expected: success; verify with a quick query that `billing_charges` exists and `subscriptions` has `next_charge_at`.

- [ ] **Step 3: Commit**

```bash
git add supabase/migrations/20260707000000_paystack_billing.sql
git commit -m "feat(billing): paystack columns, billing_charges ledger, claim_due_renewals RPC"
```

---

### Task 2: Shared billing module — tier amounts

**Files:**
- Create: `supabase/functions/_shared/billing/tierAmounts.ts`
- Test: `supabase/functions/_shared/billing/tierAmounts.test.ts`

**Interfaces:**
- Produces: `PaidTier`, `BillingCycle` types; `TIER_AMOUNTS_CENTS`; `isPaidTier(t): t is PaidTier`; `isBillingCycle(c): c is BillingCycle`; `amountFor(tier, cycle): number`; `billingCurrency(): string`; `CARD_UPDATE_AMOUNT_CENTS = 50`.

- [ ] **Step 1: Write the failing test**

```ts
// supabase/functions/_shared/billing/tierAmounts.test.ts
import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import {
  amountFor,
  billingCurrency,
  isBillingCycle,
  isPaidTier,
} from './tierAmounts.ts';

Deno.test('amountFor matches the price sheet', () => {
  assertEquals(amountFor('lite', 'monthly'), 1900);
  assertEquals(amountFor('lite', 'annual'), 18000);
  assertEquals(amountFor('pro', 'monthly'), 2900);
  assertEquals(amountFor('pro', 'annual'), 27600);
  assertEquals(amountFor('elite', 'monthly'), 4900);
  assertEquals(amountFor('elite', 'annual'), 46800);
});

Deno.test('isPaidTier rejects free and junk', () => {
  assertEquals(isPaidTier('lite'), true);
  assertEquals(isPaidTier('free'), false);
  assertEquals(isPaidTier('platinum'), false);
  assertEquals(isPaidTier(undefined), false);
});

Deno.test('isBillingCycle accepts only monthly/annual', () => {
  assertEquals(isBillingCycle('monthly'), true);
  assertEquals(isBillingCycle('annual'), true);
  assertEquals(isBillingCycle('weekly'), false);
});

Deno.test('billingCurrency defaults to USD', () => {
  Deno.env.delete('PAYSTACK_CURRENCY');
  assertEquals(billingCurrency(), 'USD');
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `deno test --allow-env supabase/functions/_shared/billing/tierAmounts.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Write the implementation**

```ts
// supabase/functions/_shared/billing/tierAmounts.ts
export type PaidTier = 'lite' | 'pro' | 'elite';
export type BillingCycle = 'monthly' | 'annual';

/**
 * SINGLE SOURCE OF TRUTH for charge amounts (smallest currency unit — USD
 * cents). The display prices in src/features/billing/pricing/tierData.ts
 * must equal these /100; enforced by the Jest drift test
 * src/features/billing/pricing/__tests__/tierAmounts.drift.test.ts
 * (values duplicated intentionally — edge fns can't import from src/).
 */
export const TIER_AMOUNTS_CENTS: Record<PaidTier, Record<BillingCycle, number>> = {
  lite: { monthly: 1900, annual: 18000 },
  pro: { monthly: 2900, annual: 27600 },
  elite: { monthly: 4900, annual: 46800 },
};

/** Minimal card-tokenization charge for the "update card" flow. */
export const CARD_UPDATE_AMOUNT_CENTS = 50;

export function isPaidTier(t: unknown): t is PaidTier {
  return t === 'lite' || t === 'pro' || t === 'elite';
}

export function isBillingCycle(c: unknown): c is BillingCycle {
  return c === 'monthly' || c === 'annual';
}

export function amountFor(tier: PaidTier, cycle: BillingCycle): number {
  return TIER_AMOUNTS_CENTS[tier][cycle];
}

export function billingCurrency(): string {
  return Deno.env.get('PAYSTACK_CURRENCY') ?? 'USD';
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `deno test --allow-env supabase/functions/_shared/billing/tierAmounts.test.ts`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add supabase/functions/_shared/billing/tierAmounts.ts \
        supabase/functions/_shared/billing/tierAmounts.test.ts
git commit -m "feat(billing): server-side tier amount map"
```

---

### Task 3: Shared billing module — period arithmetic & dunning schedule

**Files:**
- Create: `supabase/functions/_shared/billing/periods.ts`
- Test: `supabase/functions/_shared/billing/periods.test.ts`

**Interfaces:**
- Consumes: `BillingCycle` from `./tierAmounts.ts`.
- Produces: `addCycle(from: Date, cycle: BillingCycle): Date` (UTC, clamps to month end); `retryDelayDays(failedChargeCount: number): number | null` (null = retries exhausted → downgrade).

- [ ] **Step 1: Write the failing test**

```ts
// supabase/functions/_shared/billing/periods.test.ts
import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { addCycle, retryDelayDays } from './periods.ts';

Deno.test('addCycle monthly adds one month', () => {
  const d = addCycle(new Date('2026-07-07T10:00:00Z'), 'monthly');
  assertEquals(d.toISOString(), '2026-08-07T10:00:00.000Z');
});

Deno.test('addCycle clamps Jan 31 to Feb 28', () => {
  const d = addCycle(new Date('2026-01-31T00:00:00Z'), 'monthly');
  assertEquals(d.toISOString(), '2026-02-28T00:00:00.000Z');
});

Deno.test('addCycle clamps to Feb 29 in leap years', () => {
  const d = addCycle(new Date('2028-01-31T00:00:00Z'), 'monthly');
  assertEquals(d.toISOString(), '2028-02-29T00:00:00.000Z');
});

Deno.test('addCycle annual adds one year', () => {
  const d = addCycle(new Date('2026-07-07T10:00:00Z'), 'annual');
  assertEquals(d.toISOString(), '2027-07-07T10:00:00.000Z');
});

Deno.test('addCycle annual clamps Feb 29 to Feb 28', () => {
  const d = addCycle(new Date('2028-02-29T00:00:00Z'), 'annual');
  assertEquals(d.toISOString(), '2029-02-28T00:00:00.000Z');
});

Deno.test('retryDelayDays follows the 1/3/5/7 dunning ladder', () => {
  assertEquals(retryDelayDays(1), 1); // day 1
  assertEquals(retryDelayDays(2), 2); // day 3
  assertEquals(retryDelayDays(3), 2); // day 5
  assertEquals(retryDelayDays(4), 2); // day 7
  assertEquals(retryDelayDays(5), null); // exhausted → downgrade
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `deno test --allow-env supabase/functions/_shared/billing/periods.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Write the implementation**

```ts
// supabase/functions/_shared/billing/periods.ts
import type { BillingCycle } from './tierAmounts.ts';

/**
 * Add one billing cycle in UTC, clamping to the last day of the target
 * month (Jan 31 + 1 month = Feb 28/29; Feb 29 + 1 year = Feb 28).
 */
export function addCycle(from: Date, cycle: BillingCycle): Date {
  const months = cycle === 'monthly' ? 1 : 12;
  const target = new Date(Date.UTC(
    from.getUTCFullYear(),
    from.getUTCMonth() + months,
    1,
    from.getUTCHours(),
    from.getUTCMinutes(),
    from.getUTCSeconds(),
    from.getUTCMilliseconds(),
  ));
  const daysInTarget = new Date(
    Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
  ).getUTCDate();
  target.setUTCDate(Math.min(from.getUTCDate(), daysInTarget));
  return target;
}

/**
 * Dunning schedule. The renewal itself is attempt day 0; retries land on
 * days 1/3/5/7 (offsets +1d, +2d, +2d, +2d). Returns days until the next
 * retry for the given consecutive-failure count, or null when retries are
 * exhausted (caller downgrades to Free).
 */
const RETRY_OFFSETS_DAYS = [1, 2, 2, 2];

export function retryDelayDays(failedChargeCount: number): number | null {
  return RETRY_OFFSETS_DAYS[failedChargeCount - 1] ?? null;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `deno test --allow-env supabase/functions/_shared/billing/periods.test.ts`
Expected: PASS (6 tests).

- [ ] **Step 5: Commit**

```bash
git add supabase/functions/_shared/billing/periods.ts \
        supabase/functions/_shared/billing/periods.test.ts
git commit -m "feat(billing): period arithmetic and dunning schedule"
```

---

### Task 4: Shared billing module — upgrade proration

**Files:**
- Create: `supabase/functions/_shared/billing/proration.ts`
- Test: `supabase/functions/_shared/billing/proration.test.ts`

**Interfaces:**
- Produces: `MIN_CHARGE_CENTS = 50`; `prorateUpgradeCents(input: ProrationInput): number` where `ProrationInput = { oldAmountCents, newAmountCents, periodStart: Date, periodEnd: Date, now: Date }`.

- [ ] **Step 1: Write the failing test**

```ts
// supabase/functions/_shared/billing/proration.test.ts
import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { prorateUpgradeCents } from './proration.ts';

const start = new Date('2026-07-01T00:00:00Z');
const end = new Date('2026-07-31T00:00:00Z'); // 30-day period

Deno.test('half the period remaining charges half the delta', () => {
  // lite→pro monthly: delta 1000; 15 of 30 days left → 500
  const cents = prorateUpgradeCents({
    oldAmountCents: 1900,
    newAmountCents: 2900,
    periodStart: start,
    periodEnd: end,
    now: new Date('2026-07-16T00:00:00Z'),
  });
  assertEquals(cents, 500);
});

Deno.test('full period remaining charges the full delta', () => {
  const cents = prorateUpgradeCents({
    oldAmountCents: 1900,
    newAmountCents: 4900,
    periodStart: start,
    periodEnd: end,
    now: start,
  });
  assertEquals(cents, 3000);
});

Deno.test('below the minimum charge returns 0 (apply free)', () => {
  // 1 hour left of a 30-day period on a 1000-cent delta ≈ 1 cent
  const cents = prorateUpgradeCents({
    oldAmountCents: 1900,
    newAmountCents: 2900,
    periodStart: start,
    periodEnd: end,
    now: new Date('2026-07-30T23:00:00Z'),
  });
  assertEquals(cents, 0);
});

Deno.test('now past periodEnd returns 0', () => {
  const cents = prorateUpgradeCents({
    oldAmountCents: 1900,
    newAmountCents: 2900,
    periodStart: start,
    periodEnd: end,
    now: new Date('2026-08-02T00:00:00Z'),
  });
  assertEquals(cents, 0);
});

Deno.test('degenerate period returns 0', () => {
  const cents = prorateUpgradeCents({
    oldAmountCents: 1900,
    newAmountCents: 2900,
    periodStart: end,
    periodEnd: start,
    now: start,
  });
  assertEquals(cents, 0);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `deno test --allow-env supabase/functions/_shared/billing/proration.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Write the implementation**

```ts
// supabase/functions/_shared/billing/proration.ts

/** Below this, apply the upgrade free rather than nickel-and-diming. */
export const MIN_CHARGE_CENTS = 50;

export interface ProrationInput {
  oldAmountCents: number;
  newAmountCents: number;
  periodStart: Date;
  periodEnd: Date;
  now: Date;
}

/**
 * Prorated upgrade delta: (new - old) scaled by the remaining fraction of
 * the current period, floored to whole cents. Returns 0 when the result is
 * below MIN_CHARGE_CENTS or the period is degenerate/elapsed.
 */
export function prorateUpgradeCents(input: ProrationInput): number {
  const { oldAmountCents, newAmountCents, periodStart, periodEnd, now } = input;
  const periodMs = periodEnd.getTime() - periodStart.getTime();
  if (periodMs <= 0) return 0;
  const remainingMs = Math.max(
    0,
    Math.min(periodEnd.getTime() - now.getTime(), periodMs),
  );
  const delta = Math.floor(
    (newAmountCents - oldAmountCents) * (remainingMs / periodMs),
  );
  return delta < MIN_CHARGE_CENTS ? 0 : delta;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `deno test --allow-env supabase/functions/_shared/billing/proration.test.ts`
Expected: PASS (5 tests).

- [ ] **Step 5: Commit**

```bash
git add supabase/functions/_shared/billing/proration.ts \
        supabase/functions/_shared/billing/proration.test.ts
git commit -m "feat(billing): upgrade proration math"
```

---

### Task 5: Shared billing module — webhook signature verification

**Files:**
- Create: `supabase/functions/_shared/billing/signature.ts`
- Test: `supabase/functions/_shared/billing/signature.test.ts`

**Interfaces:**
- Consumes: `constantTimeEquals(a: string, b: string): boolean` from `../crypto.ts`.
- Produces: `hmacSha512Hex(secret: string, payload: string): Promise<string>`; `verifyPaystackSignature(rawBody: string, signatureHeader: string | null, secret: string): Promise<boolean>`.

- [ ] **Step 1: Write the failing test**

```ts
// supabase/functions/_shared/billing/signature.test.ts
import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { hmacSha512Hex, verifyPaystackSignature } from './signature.ts';

Deno.test('verify accepts a correctly signed body', async () => {
  const secret = 'sk_test_dummy';
  const body = '{"event":"charge.success","data":{"reference":"r1"}}';
  const sig = await hmacSha512Hex(secret, body);
  assertEquals(await verifyPaystackSignature(body, sig, secret), true);
});

Deno.test('verify accepts uppercase-hex header', async () => {
  const secret = 'sk_test_dummy';
  const body = '{"a":1}';
  const sig = (await hmacSha512Hex(secret, body)).toUpperCase();
  assertEquals(await verifyPaystackSignature(body, sig, secret), true);
});

Deno.test('verify rejects a tampered body', async () => {
  const secret = 'sk_test_dummy';
  const sig = await hmacSha512Hex(secret, '{"a":1}');
  assertEquals(await verifyPaystackSignature('{"a":2}', sig, secret), false);
});

Deno.test('verify rejects a missing header', async () => {
  assertEquals(await verifyPaystackSignature('{"a":1}', null, 'sk'), false);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `deno test --allow-env supabase/functions/_shared/billing/signature.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Write the implementation**

```ts
// supabase/functions/_shared/billing/signature.ts
import { constantTimeEquals } from '../crypto.ts';

export async function hmacSha512Hex(
  secret: string,
  payload: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-512' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(payload),
  );
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Paystack signs webhooks with HMAC-SHA512 of the RAW request body using
 * the API secret key (there is no separate webhook secret); the hex digest
 * arrives in the `x-paystack-signature` header.
 */
export async function verifyPaystackSignature(
  rawBody: string,
  signatureHeader: string | null,
  secret: string,
): Promise<boolean> {
  if (!signatureHeader) return false;
  const expected = await hmacSha512Hex(secret, rawBody);
  return constantTimeEquals(expected, signatureHeader.toLowerCase());
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `deno test --allow-env supabase/functions/_shared/billing/signature.test.ts`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add supabase/functions/_shared/billing/signature.ts \
        supabase/functions/_shared/billing/signature.test.ts
git commit -m "feat(billing): paystack HMAC-SHA512 webhook signature verification"
```

---

### Task 6: Shared billing module — Paystack API client

**Files:**
- Create: `supabase/functions/_shared/billing/paystackClient.ts`
- Test: `supabase/functions/_shared/billing/paystackClient.test.ts`

**Interfaces:**
- Produces:
  - `PaystackMetadata = { user_id: string; tier: string; cycle: string; kind: 'initial'|'renewal'|'upgrade_proration'|'card_update' }`
  - `initializeTransaction(args: { email; amountCents; currency; metadata: PaystackMetadata; fetchFn? }): Promise<{ authorization_url; access_code; reference }>` — throws on failure.
  - `chargeAuthorization(args: { authorizationCode; email; amountCents; currency; reference; metadata; fetchFn? }): Promise<ChargeResult>` — declined charges resolve `success: false`; only config/network errors throw.
  - `verifyTransaction(reference: string, fetchFn?): Promise<ChargeResult>` — for duplicate-reference recovery.
  - `ChargeResult = { success: boolean; reference: string | null; gatewayResponse: string | null; paystackId: number | null; authorization: Record<string, unknown> | null }`

- [ ] **Step 1: Write the failing test** (uses injected `fetchFn` — no network)

```ts
// supabase/functions/_shared/billing/paystackClient.test.ts
import {
  assertEquals,
  assertRejects,
} from 'https://deno.land/std@0.224.0/assert/mod.ts';
import {
  chargeAuthorization,
  initializeTransaction,
} from './paystackClient.ts';

function fakeFetch(body: unknown, status = 200): typeof fetch {
  return (() =>
    Promise.resolve(
      new Response(JSON.stringify(body), { status }),
    )) as typeof fetch;
}

const META = {
  user_id: 'u1',
  tier: 'lite',
  cycle: 'monthly',
  kind: 'initial' as const,
};

Deno.test('initializeTransaction returns access code on success', async () => {
  Deno.env.set('PAYSTACK_SECRET_KEY', 'sk_test_dummy');
  const result = await initializeTransaction({
    email: 'a@b.c',
    amountCents: 1900,
    currency: 'USD',
    metadata: META,
    fetchFn: fakeFetch({
      status: true,
      message: 'Authorization URL created',
      data: {
        authorization_url: 'https://checkout.paystack.com/x',
        access_code: 'ac_1',
        reference: 'ref_1',
      },
    }),
  });
  assertEquals(result.access_code, 'ac_1');
  assertEquals(result.reference, 'ref_1');
});

Deno.test('initializeTransaction throws on gateway failure', async () => {
  Deno.env.set('PAYSTACK_SECRET_KEY', 'sk_test_dummy');
  await assertRejects(() =>
    initializeTransaction({
      email: 'a@b.c',
      amountCents: 1900,
      currency: 'USD',
      metadata: META,
      fetchFn: fakeFetch({ status: false, message: 'Invalid key' }, 401),
    })
  );
});

Deno.test('chargeAuthorization maps a declined charge to success=false', async () => {
  Deno.env.set('PAYSTACK_SECRET_KEY', 'sk_test_dummy');
  const result = await chargeAuthorization({
    authorizationCode: 'AUTH_x',
    email: 'a@b.c',
    amountCents: 1900,
    currency: 'USD',
    reference: 'rnw_u1_2026-08-07_a0',
    metadata: { ...META, kind: 'renewal' },
    fetchFn: fakeFetch({
      status: true,
      message: 'Charge attempted',
      data: {
        status: 'failed',
        reference: 'rnw_u1_2026-08-07_a0',
        gateway_response: 'Insufficient Funds',
        id: 42,
      },
    }),
  });
  assertEquals(result.success, false);
  assertEquals(result.gatewayResponse, 'Insufficient Funds');
  assertEquals(result.paystackId, 42);
});

Deno.test('chargeAuthorization maps a successful charge', async () => {
  Deno.env.set('PAYSTACK_SECRET_KEY', 'sk_test_dummy');
  const result = await chargeAuthorization({
    authorizationCode: 'AUTH_x',
    email: 'a@b.c',
    amountCents: 2900,
    currency: 'USD',
    reference: 'rnw_u1_2026-08-07_a0',
    metadata: { ...META, kind: 'renewal' },
    fetchFn: fakeFetch({
      status: true,
      message: 'Charge attempted',
      data: {
        status: 'success',
        reference: 'rnw_u1_2026-08-07_a0',
        gateway_response: 'Approved',
        id: 43,
        authorization: { authorization_code: 'AUTH_x', reusable: true },
      },
    }),
  });
  assertEquals(result.success, true);
  assertEquals(result.authorization?.reusable, true);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `deno test --allow-env supabase/functions/_shared/billing/paystackClient.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Write the implementation**

```ts
// supabase/functions/_shared/billing/paystackClient.ts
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
```

- [ ] **Step 4: Run test to verify it passes**

Run: `deno test --allow-env supabase/functions/_shared/billing/paystackClient.test.ts`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add supabase/functions/_shared/billing/paystackClient.ts \
        supabase/functions/_shared/billing/paystackClient.test.ts
git commit -m "feat(billing): paystack API client (initialize, charge_authorization, verify)"
```

---

### Task 7: `paystack-webhook` edge function

**Files:**
- Create: `supabase/functions/paystack-webhook/index.ts`
- Modify: `supabase/config.toml` (add verify_jwt=false pin)

**Interfaces:**
- Consumes: `verifyPaystackSignature` (Task 5), `amountFor/isPaidTier/isBillingCycle` (Task 2), `addCycle` (Task 3), shared `handleCors/log/createServiceClient/successResponse/errorResponse`.
- Produces: HTTP endpoint; on `charge.success` inserts `billing_charges` (idempotent) and, for `kind='initial'`, activates the subscription; for `kind='card_update'`, replaces the stored authorization. Later tasks (initialize/renew/change-tier) rely on the ledger `reference` dedup this function shares.

- [ ] **Step 1: Write the function**

```ts
// supabase/functions/paystack-webhook/index.ts
import {
  createServiceClient,
  errorResponse,
  handleCors,
  log,
  successResponse,
} from '../_shared/supabase.ts';
import { verifyPaystackSignature } from '../_shared/billing/signature.ts';
import {
  amountFor,
  isBillingCycle,
  isPaidTier,
} from '../_shared/billing/tierAmounts.ts';
import { addCycle } from '../_shared/billing/periods.ts';

type ServiceClient = ReturnType<typeof createServiceClient>;

Deno.serve(async (req) => {
  const cors = handleCors(req);
  if (cors) return cors;
  if (req.method !== 'POST') return errorResponse('Method not allowed', 405);

  const secret = Deno.env.get('PAYSTACK_SECRET_KEY');
  if (!secret) {
    log('PAYSTACK_SECRET_KEY not configured', 'error');
    return errorResponse('Webhook not configured', 500);
  }

  const rawBody = await req.text();
  const valid = await verifyPaystackSignature(
    rawBody,
    req.headers.get('x-paystack-signature'),
    secret,
  );
  if (!valid) {
    log('Paystack signature verification failed', 'warn');
    return errorResponse('Invalid signature', 401);
  }

  // deno-lint-ignore no-explicit-any
  let event: any;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return errorResponse('Invalid JSON', 400);
  }

  // Only charge.success drives state in v1. Everything else is acknowledged
  // with 200 so Paystack never retry-storms events we don't handle.
  if (event?.event !== 'charge.success') {
    return successResponse(
      { event: event?.event ?? 'unknown', applied: false },
      'Event ignored',
    );
  }

  const data = event.data ?? {};
  const meta = data.metadata ?? {};
  const reference: string | undefined = data.reference;
  if (!reference) return errorResponse('Missing reference', 400);
  if (!meta.user_id || !meta.kind) {
    // A charge we didn't initiate (e.g. dashboard test) — nothing to apply.
    log('charge.success without our metadata — ignored', 'warn', { reference });
    return successResponse({ applied: false }, 'No metadata');
  }

  const service = createServiceClient();

  // Idempotency gate: unique(reference) — first writer wins. Duplicate
  // deliveries (Paystack retries) and cron-recorded charges no-op here.
  const { data: inserted, error: ledgerErr } = await service
    .from('billing_charges')
    .upsert(
      {
        user_id: meta.user_id,
        reference,
        kind: meta.kind,
        tier: meta.tier ?? 'free',
        billing_cycle: meta.cycle ?? null,
        amount: data.amount ?? 0,
        currency: data.currency ?? 'USD',
        status: 'success',
        gateway_response: data.gateway_response ?? null,
        paystack_id: data.id ?? null,
      },
      { onConflict: 'reference', ignoreDuplicates: true },
    )
    .select('id')
    .maybeSingle();
  if (ledgerErr) {
    log('Ledger insert failed', 'error', ledgerErr);
    return errorResponse('Ledger write failed', 500);
  }
  if (!inserted) {
    return successResponse({ applied: false }, 'Duplicate reference');
  }

  if (meta.kind === 'initial') {
    const result = await applyInitial(service, data, meta);
    if (!result.ok) return errorResponse(result.reason ?? 'activation failed', 500);
  } else if (meta.kind === 'card_update') {
    await applyCardUpdate(service, data, meta.user_id);
  }
  // kind renewal / upgrade_proration: paystack-renew / paystack-change-tier
  // already applied state synchronously; the ledger row above reconciles.

  return successResponse({ applied: true, kind: meta.kind });
});

async function applyInitial(
  service: ServiceClient,
  // deno-lint-ignore no-explicit-any
  data: any,
  // deno-lint-ignore no-explicit-any
  meta: any,
): Promise<{ ok: boolean; reason?: string }> {
  const { tier, cycle } = meta;
  if (!isPaidTier(tier) || !isBillingCycle(cycle)) {
    log('initial charge with invalid tier/cycle metadata', 'error', meta);
    return { ok: true }; // our bug, not Paystack's — don't trigger retries
  }

  // Amount defense: what was paid must match the current price sheet.
  const expected = amountFor(tier, cycle);
  if (data.amount !== expected) {
    log('initial charge amount mismatch — NOT activating', 'error', {
      paid: data.amount,
      expected,
      userId: meta.user_id,
    });
    return { ok: true }; // ledger row records the anomaly for manual review
  }

  // Stale-delivery guard: never let an older event overwrite newer state.
  const { data: existing } = await service
    .from('subscriptions')
    .select('last_event_occurred_at')
    .eq('user_id', meta.user_id)
    .maybeSingle();
  const existingAt = (existing as { last_event_occurred_at?: string } | null)
    ?.last_event_occurred_at;
  if (existingAt && data.paid_at &&
    new Date(data.paid_at).getTime() < new Date(existingAt).getTime()) {
    log('Skipping stale initial event', 'info', { userId: meta.user_id });
    return { ok: true };
  }

  const auth = data.authorization ?? null;
  const reusable = auth?.reusable === true;
  if (!reusable) {
    log('authorization not reusable — renewal will need card re-entry', 'warn', {
      userId: meta.user_id,
    });
  }

  const paidAt = data.paid_at ? new Date(data.paid_at) : new Date();
  const periodEnd = addCycle(paidAt, cycle);

  const { error } = await service.from('subscriptions').upsert(
    {
      user_id: meta.user_id,
      tier,
      status: 'active',
      billing_cycle: cycle,
      paystack_customer_code: data.customer?.customer_code ?? null,
      paystack_authorization_code: reusable ? auth.authorization_code : null,
      paystack_authorization: auth,
      billing_email: data.customer?.email ?? null,
      currency: data.currency ?? 'USD',
      current_period_start: paidAt.toISOString(),
      current_period_end: periodEnd.toISOString(),
      next_charge_at: periodEnd.toISOString(),
      failed_charge_count: 0,
      cancel_at_period_end: false,
      pending_change: null,
      last_charge_at: paidAt.toISOString(),
      last_charge_reference: data.reference,
      last_event_occurred_at: data.paid_at ?? new Date().toISOString(),
    },
    { onConflict: 'user_id' },
  );
  if (error) {
    log('Failed to activate subscription', 'error', error);
    return { ok: false, reason: error.message };
  }
  log('Subscription activated', 'info', { userId: meta.user_id, tier, cycle });
  return { ok: true };
}

async function applyCardUpdate(
  service: ServiceClient,
  // deno-lint-ignore no-explicit-any
  data: any,
  userId: string,
): Promise<void> {
  const auth = data.authorization ?? null;
  if (auth?.reusable !== true) {
    log('card_update authorization not reusable — keeping old card', 'warn', {
      userId,
    });
    return;
  }
  const { error } = await service
    .from('subscriptions')
    .update({
      paystack_authorization_code: auth.authorization_code,
      paystack_authorization: auth,
      billing_email: data.customer?.email ?? null,
      paystack_customer_code: data.customer?.customer_code ?? null,
    })
    .eq('user_id', userId);
  if (error) log('Card update write failed', 'error', error);
  else log('Card on file updated', 'info', { userId });
}
```

- [ ] **Step 2: Pin verify_jwt in config.toml**

In `supabase/config.toml`, replace the `[functions.paddle-webhook]` block with:

```toml
# Paystack calls this with x-paystack-signature (HMAC-SHA512) — no JWT.
# Must stay verify_jwt=false or the gateway 401s every webhook delivery.
[functions.paystack-webhook]
verify_jwt = false
```

- [ ] **Step 3: Type-check the function**

Run: `deno check supabase/functions/paystack-webhook/index.ts`
Expected: no errors. Also grep the handler for duplicate `const` names (known Deno boot gotcha): `grep -n "const " supabase/functions/paystack-webhook/index.ts` — eyeball for repeats in the same scope.

- [ ] **Step 4: Commit**

```bash
git add supabase/functions/paystack-webhook/index.ts supabase/config.toml
git commit -m "feat(billing): paystack-webhook — signed, idempotent charge.success handler"
```

---

### Task 8: `paystack-initialize` edge function

**Files:**
- Create: `supabase/functions/paystack-initialize/index.ts`

**Interfaces:**
- Consumes: `createAuthenticatedClient`, `createServiceClient`, `parseJsonBody`; `amountFor/isPaidTier/isBillingCycle/billingCurrency/CARD_UPDATE_AMOUNT_CENTS` (Task 2); `initializeTransaction` (Task 6).
- Produces: `POST {tier, cycle, kind?}` → `{success, data: {access_code, reference}}`. Frontend (Task 12) opens the popup with `access_code`. `kind='card_update'` ignores tier/cycle in the body and charges `CARD_UPDATE_AMOUNT_CENTS` against the caller's existing paid sub.

- [ ] **Step 1: Write the function**

```ts
// supabase/functions/paystack-initialize/index.ts
import {
  createAuthenticatedClient,
  createServiceClient,
  errorResponse,
  handleCors,
  log,
  parseJsonBody,
  successResponse,
} from '../_shared/supabase.ts';
import {
  amountFor,
  billingCurrency,
  CARD_UPDATE_AMOUNT_CENTS,
  isBillingCycle,
  isPaidTier,
} from '../_shared/billing/tierAmounts.ts';
import {
  initializeTransaction,
  type PaystackMetadata,
} from '../_shared/billing/paystackClient.ts';

Deno.serve(async (req) => {
  const cors = handleCors(req);
  if (cors) return cors;
  if (req.method !== 'POST') return errorResponse('Method not allowed', 405);

  const authed = await createAuthenticatedClient(req);
  if (!authed) return errorResponse('Unauthorized', 401);
  const email = authed.user.email;
  if (!email) return errorResponse('Account has no email on file', 400);

  const body = await parseJsonBody<{
    tier?: string;
    cycle?: string;
    kind?: string;
  }>(req);
  const kind: PaystackMetadata['kind'] =
    body?.kind === 'card_update' ? 'card_update' : 'initial';

  const service = createServiceClient();
  const { data: sub } = await service
    .from('subscriptions')
    .select('tier, status, billing_cycle')
    .eq('user_id', authed.user.id)
    .maybeSingle();
  const subRow = sub as {
    tier: string;
    status: string;
    billing_cycle: string | null;
  } | null;

  let tier: string;
  let cycle: string;
  let amountCents: number;

  if (kind === 'card_update') {
    if (!subRow || subRow.tier === 'free') {
      return errorResponse('No paid subscription on file', 400);
    }
    tier = subRow.tier;
    cycle = subRow.billing_cycle ?? 'monthly';
    amountCents = CARD_UPDATE_AMOUNT_CENTS;
  } else {
    if (!isPaidTier(body?.tier) || !isBillingCycle(body?.cycle)) {
      return errorResponse('Invalid tier or cycle', 400);
    }
    // Users with a live paid sub change plans via paystack-change-tier
    // (card already on file) — a second checkout would double-bill.
    const hasLivePaidSub = !!subRow && subRow.tier !== 'free' &&
      ['active', 'trialing', 'past_due'].includes(subRow.status);
    if (hasLivePaidSub) {
      return errorResponse('Already subscribed — use change plan instead', 409);
    }
    tier = body.tier;
    cycle = body.cycle;
    amountCents = amountFor(body.tier, body.cycle);
  }

  try {
    const result = await initializeTransaction({
      email,
      amountCents,
      currency: billingCurrency(),
      metadata: { user_id: authed.user.id, tier, cycle, kind },
    });
    return successResponse({
      access_code: result.access_code,
      reference: result.reference,
    });
  } catch (err) {
    log('Paystack initialize failed', 'error', err);
    return errorResponse('Could not start checkout', 502);
  }
});
```

- [ ] **Step 2: Type-check**

Run: `deno check supabase/functions/paystack-initialize/index.ts`
Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add supabase/functions/paystack-initialize/index.ts
git commit -m "feat(billing): paystack-initialize — server-priced checkout bootstrap"
```

---

### Task 9: `paystack-change-tier` edge function

**Files:**
- Create: `supabase/functions/paystack-change-tier/index.ts`

**Interfaces:**
- Consumes: Tasks 2/4/6 modules + shared helpers.
- Produces: `POST {tier, cycle}` →
  - same tier+cycle as current → clears `pending_change`, returns `{applied: 'reverted'}`
  - same-cycle price increase → immediate prorated charge, `{applied: 'upgraded', charged_cents}`
  - anything else (price decrease OR any cycle change) → `{applied: 'scheduled', effective_at}`
  - errors: 402 `Card declined: <reason>`, 409 `no_card_on_file`, 400 invalid input.

- [ ] **Step 1: Write the function**

```ts
// supabase/functions/paystack-change-tier/index.ts
import {
  createAuthenticatedClient,
  createServiceClient,
  errorResponse,
  handleCors,
  log,
  parseJsonBody,
  successResponse,
} from '../_shared/supabase.ts';
import {
  amountFor,
  billingCurrency,
  isBillingCycle,
  isPaidTier,
} from '../_shared/billing/tierAmounts.ts';
import { prorateUpgradeCents } from '../_shared/billing/proration.ts';
import { chargeAuthorization } from '../_shared/billing/paystackClient.ts';

interface SubRow {
  tier: string;
  status: string;
  billing_cycle: string | null;
  current_period_start: string | null;
  current_period_end: string | null;
  paystack_authorization_code: string | null;
  billing_email: string | null;
  currency: string | null;
}

Deno.serve(async (req) => {
  const cors = handleCors(req);
  if (cors) return cors;
  if (req.method !== 'POST') return errorResponse('Method not allowed', 405);

  const authed = await createAuthenticatedClient(req);
  if (!authed) return errorResponse('Unauthorized', 401);

  const body = await parseJsonBody<{ tier?: string; cycle?: string }>(req);
  if (!isPaidTier(body?.tier) || !isBillingCycle(body?.cycle)) {
    return errorResponse('Invalid tier or cycle', 400);
  }
  const targetTier = body.tier;
  const targetCycle = body.cycle;

  const service = createServiceClient();
  const { data } = await service
    .from('subscriptions')
    .select(
      'tier, status, billing_cycle, current_period_start, current_period_end, ' +
        'paystack_authorization_code, billing_email, currency',
    )
    .eq('user_id', authed.user.id)
    .maybeSingle();
  const sub = data as SubRow | null;

  if (!sub || sub.tier === 'free' ||
    !['active', 'past_due'].includes(sub.status)) {
    return errorResponse('No changeable subscription — subscribe first', 409);
  }
  if (!isPaidTier(sub.tier) || !sub.current_period_end) {
    return errorResponse('Subscription state is incomplete', 500);
  }
  const currentCycle = isBillingCycle(sub.billing_cycle)
    ? sub.billing_cycle
    : 'monthly';

  // Selecting the current plan reverts any scheduled change.
  if (targetTier === sub.tier && targetCycle === currentCycle) {
    await service
      .from('subscriptions')
      .update({ pending_change: null })
      .eq('user_id', authed.user.id);
    return successResponse({ applied: 'reverted' });
  }

  const oldAmount = amountFor(sub.tier, currentCycle);
  const newAmount = amountFor(targetTier, targetCycle);
  const immediateUpgrade = targetCycle === currentCycle && newAmount > oldAmount;

  if (!immediateUpgrade) {
    // Downgrades and any billing-cycle change apply at period end.
    await service
      .from('subscriptions')
      .update({ pending_change: { tier: targetTier, cycle: targetCycle } })
      .eq('user_id', authed.user.id);
    return successResponse({
      applied: 'scheduled',
      effective_at: sub.current_period_end,
    });
  }

  if (!sub.paystack_authorization_code || !sub.billing_email) {
    return errorResponse('no_card_on_file', 409);
  }

  const delta = prorateUpgradeCents({
    oldAmountCents: oldAmount,
    newAmountCents: newAmount,
    periodStart: new Date(sub.current_period_start ?? sub.current_period_end),
    periodEnd: new Date(sub.current_period_end),
    now: new Date(),
  });

  if (delta > 0) {
    // Time-scoped reference: retries after a decline mint a new reference.
    const reference =
      `upg_${authed.user.id}_${targetTier}_${targetCycle}_${Date.now()}`;
    const charge = await chargeAuthorization({
      authorizationCode: sub.paystack_authorization_code,
      email: sub.billing_email,
      amountCents: delta,
      currency: sub.currency ?? billingCurrency(),
      reference,
      metadata: {
        user_id: authed.user.id,
        tier: targetTier,
        cycle: targetCycle,
        kind: 'upgrade_proration',
      },
    });
    await service.from('billing_charges').upsert(
      {
        user_id: authed.user.id,
        reference: charge.reference ?? reference,
        kind: 'upgrade_proration',
        tier: targetTier,
        billing_cycle: targetCycle,
        amount: delta,
        currency: sub.currency ?? billingCurrency(),
        status: charge.success ? 'success' : 'failed',
        gateway_response: charge.gatewayResponse,
        paystack_id: charge.paystackId,
      },
      { onConflict: 'reference', ignoreDuplicates: true },
    );
    if (!charge.success) {
      log('Upgrade proration charge declined', 'warn', {
        userId: authed.user.id,
        reason: charge.gatewayResponse,
      });
      return errorResponse(
        `Card declined: ${charge.gatewayResponse ?? 'charge failed'}`,
        402,
      );
    }
  }

  const { error } = await service
    .from('subscriptions')
    .update({
      tier: targetTier,
      pending_change: null,
      last_charge_at: delta > 0 ? new Date().toISOString() : undefined,
    })
    .eq('user_id', authed.user.id);
  if (error) {
    // Charge went through but the tier write failed — surface loudly.
    log('CRITICAL: upgrade charged but tier update failed', 'error', {
      userId: authed.user.id,
      error: error.message,
    });
    return errorResponse('Charged but plan update failed — contact support', 500);
  }

  log('Tier upgraded', 'info', {
    userId: authed.user.id,
    tier: targetTier,
    chargedCents: delta,
  });
  return successResponse({ applied: 'upgraded', charged_cents: delta });
});
```

- [ ] **Step 2: Type-check**

Run: `deno check supabase/functions/paystack-change-tier/index.ts`
Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add supabase/functions/paystack-change-tier/index.ts
git commit -m "feat(billing): paystack-change-tier — prorated upgrades, scheduled downgrades"
```

---

### Task 10: `paystack-cancel` edge function

**Files:**
- Create: `supabase/functions/paystack-cancel/index.ts`

**Interfaces:**
- Produces: `POST {cancel: boolean}` → sets/clears `cancel_at_period_end` (cancel also clears `pending_change`). Access through period end is already handled by `SubscriptionContext` grace logic; the period-end sweep in `paystack-renew` (Task 11) flips expired rows to free.

- [ ] **Step 1: Write the function**

```ts
// supabase/functions/paystack-cancel/index.ts
import {
  createAuthenticatedClient,
  createServiceClient,
  errorResponse,
  handleCors,
  log,
  parseJsonBody,
  successResponse,
} from '../_shared/supabase.ts';

Deno.serve(async (req) => {
  const cors = handleCors(req);
  if (cors) return cors;
  if (req.method !== 'POST') return errorResponse('Method not allowed', 405);

  const authed = await createAuthenticatedClient(req);
  if (!authed) return errorResponse('Unauthorized', 401);

  const body = await parseJsonBody<{ cancel?: boolean }>(req);
  if (typeof body?.cancel !== 'boolean') {
    return errorResponse('Missing cancel flag', 400);
  }

  const service = createServiceClient();
  const { data } = await service
    .from('subscriptions')
    .select('tier, status')
    .eq('user_id', authed.user.id)
    .maybeSingle();
  const sub = data as { tier: string; status: string } | null;
  if (!sub || sub.tier === 'free') {
    return errorResponse('No paid subscription on file', 400);
  }

  const update = body.cancel
    ? { cancel_at_period_end: true, pending_change: null }
    : { cancel_at_period_end: false };
  const { error } = await service
    .from('subscriptions')
    .update(update)
    .eq('user_id', authed.user.id);
  if (error) {
    log('Cancel update failed', 'error', error);
    return errorResponse('Could not update subscription', 500);
  }

  log(body.cancel ? 'Cancellation scheduled' : 'Cancellation reverted', 'info', {
    userId: authed.user.id,
  });
  return successResponse({ cancel_at_period_end: body.cancel });
});
```

- [ ] **Step 2: Type-check**

Run: `deno check supabase/functions/paystack-cancel/index.ts`
Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add supabase/functions/paystack-cancel/index.ts
git commit -m "feat(billing): paystack-cancel — schedule/revert cancel at period end"
```

---

### Task 11: `paystack-renew` edge function (cron)

**Files:**
- Create: `supabase/functions/paystack-renew/index.ts`
- Modify: `supabase/config.toml` (verify_jwt=false pin)

**Interfaces:**
- Consumes: `claim_due_renewals` RPC (Task 1); Tasks 2/3/6 modules; `constantTimeEquals` from `_shared/crypto.ts`; notifications insert pattern `{user_id, type, title, payload}`.
- Produces: `POST` gated by `x-renew-secret` header vs `PAYSTACK_RENEW_SECRET`. Renews due subscriptions, applies pending changes, runs the dunning ladder, sweeps expired cancellations. Returns `{processed, renewed, failed}`.

- [ ] **Step 1: Write the function**

```ts
// supabase/functions/paystack-renew/index.ts
import {
  createServiceClient,
  errorResponse,
  handleCors,
  log,
  successResponse,
} from '../_shared/supabase.ts';
import { constantTimeEquals } from '../_shared/crypto.ts';
import {
  amountFor,
  billingCurrency,
  isBillingCycle,
  isPaidTier,
  type BillingCycle,
  type PaidTier,
} from '../_shared/billing/tierAmounts.ts';
import { addCycle, retryDelayDays } from '../_shared/billing/periods.ts';
import {
  chargeAuthorization,
  verifyTransaction,
  type ChargeResult,
} from '../_shared/billing/paystackClient.ts';

type ServiceClient = ReturnType<typeof createServiceClient>;

interface SubRow {
  user_id: string;
  tier: string;
  billing_cycle: string | null;
  current_period_end: string | null;
  paystack_authorization_code: string | null;
  billing_email: string | null;
  currency: string | null;
  failed_charge_count: number;
  pending_change: { tier?: string; cycle?: string } | null;
}

Deno.serve(async (req) => {
  const cors = handleCors(req);
  if (cors) return cors;
  if (req.method !== 'POST') return errorResponse('Method not allowed', 405);

  const expected = Deno.env.get('PAYSTACK_RENEW_SECRET');
  if (!expected) {
    log('PAYSTACK_RENEW_SECRET not configured', 'error');
    return errorResponse('Not configured', 500);
  }
  if (!constantTimeEquals(req.headers.get('x-renew-secret') ?? '', expected)) {
    log('Rejected renew call: bad x-renew-secret', 'warn');
    return errorResponse('Unauthorized', 401);
  }

  const service = createServiceClient();

  // Sweep: cancelled subs whose paid period has lapsed drop to free.
  const { error: sweepErr } = await service
    .from('subscriptions')
    .update({
      tier: 'free',
      status: 'cancelled',
      next_charge_at: null,
      pending_change: null,
    })
    .eq('cancel_at_period_end', true)
    .neq('tier', 'free')
    .lte('current_period_end', new Date().toISOString());
  if (sweepErr) log('Cancellation sweep failed', 'error', sweepErr);

  const { data: due, error: claimErr } = await service.rpc(
    'claim_due_renewals',
    { p_limit: 50 },
  );
  if (claimErr) {
    log('claim_due_renewals failed', 'error', claimErr);
    return errorResponse('Claim failed', 500);
  }

  let renewed = 0;
  let failed = 0;
  for (const row of (due ?? []) as SubRow[]) {
    try {
      const ok = await renewOne(service, row);
      if (ok) renewed++;
      else failed++;
    } catch (err) {
      failed++;
      log('renewOne threw — row left on 1h lease', 'error', {
        userId: row.user_id,
        err: String(err),
      });
    }
  }

  return successResponse({ processed: (due ?? []).length, renewed, failed });
});

async function renewOne(service: ServiceClient, sub: SubRow): Promise<boolean> {
  // Apply a due pending change first — the renewal charges the NEW plan.
  let tier = sub.tier;
  let cycle: string | null = sub.billing_cycle;
  const pc = sub.pending_change;
  if (pc && isPaidTier(pc.tier) && isBillingCycle(pc.cycle)) {
    tier = pc.tier;
    cycle = pc.cycle;
  }
  if (!isPaidTier(tier) || !isBillingCycle(cycle)) {
    log('Unrenewable row — bad tier/cycle', 'error', { userId: sub.user_id });
    return false;
  }

  if (!sub.paystack_authorization_code || !sub.billing_email) {
    // No reusable card (reusable=false at capture, or data loss).
    await handleFailure(service, sub, tier, cycle, 'No reusable card on file');
    return false;
  }

  const amountCents = amountFor(tier, cycle);
  const currency = sub.currency ?? billingCurrency();
  const periodEndDate = (sub.current_period_end ?? new Date().toISOString())
    .slice(0, 10);
  // Deterministic per-attempt reference: same attempt re-run (lease expiry
  // after a crash) reuses the reference; Paystack rejects the duplicate and
  // verifyTransaction recovers the true outcome instead of double-charging.
  const reference =
    `rnw_${sub.user_id}_${periodEndDate}_a${sub.failed_charge_count}`;

  let charge = await chargeAuthorization({
    authorizationCode: sub.paystack_authorization_code,
    email: sub.billing_email,
    amountCents,
    currency,
    reference,
    metadata: { user_id: sub.user_id, tier, cycle, kind: 'renewal' },
  });
  if (!charge.success && /duplicate/i.test(charge.gatewayResponse ?? '')) {
    charge = await verifyTransaction(reference);
  }

  await service.from('billing_charges').upsert(
    {
      user_id: sub.user_id,
      reference: charge.reference ?? reference,
      kind: 'renewal',
      tier,
      billing_cycle: cycle,
      amount: amountCents,
      currency,
      status: charge.success ? 'success' : 'failed',
      gateway_response: charge.gatewayResponse,
      paystack_id: charge.paystackId,
    },
    { onConflict: 'reference', ignoreDuplicates: true },
  );

  if (charge.success) {
    await applySuccess(service, sub, tier, cycle, charge);
    return true;
  }
  await handleFailure(
    service,
    sub,
    tier,
    cycle,
    charge.gatewayResponse ?? 'charge failed',
  );
  return false;
}

async function applySuccess(
  service: ServiceClient,
  sub: SubRow,
  tier: PaidTier,
  cycle: BillingCycle,
  charge: ChargeResult,
): Promise<void> {
  const newStart = sub.current_period_end
    ? new Date(sub.current_period_end)
    : new Date();
  const newEnd = addCycle(newStart, cycle);
  const { error } = await service
    .from('subscriptions')
    .update({
      tier,
      billing_cycle: cycle,
      status: 'active',
      current_period_start: newStart.toISOString(),
      current_period_end: newEnd.toISOString(),
      next_charge_at: newEnd.toISOString(),
      failed_charge_count: 0,
      pending_change: null,
      last_charge_at: new Date().toISOString(),
      last_charge_reference: charge.reference,
    })
    .eq('user_id', sub.user_id);
  if (error) {
    log('CRITICAL: renewal charged but period update failed', 'error', {
      userId: sub.user_id,
      error: error.message,
    });
  } else {
    log('Renewal succeeded', 'info', { userId: sub.user_id, tier, cycle });
  }
}

async function handleFailure(
  service: ServiceClient,
  sub: SubRow,
  tier: PaidTier,
  cycle: BillingCycle,
  reason: string,
): Promise<void> {
  const failedCount = (sub.failed_charge_count ?? 0) + 1;
  const delayDays = retryDelayDays(failedCount);

  if (delayDays === null) {
    // Dunning exhausted — drop to free.
    const { error } = await service
      .from('subscriptions')
      .update({
        tier: 'free',
        status: 'active',
        next_charge_at: null,
        pending_change: null,
        failed_charge_count: failedCount,
        cancel_at_period_end: false,
      })
      .eq('user_id', sub.user_id);
    if (error) log('Downgrade write failed', 'error', error);
    await notify(
      service,
      sub.user_id,
      'Subscription ended',
      `We couldn't renew your ${tier} plan after several attempts. ` +
        `Your account is now on the Free plan. Resubscribe from Pricing ` +
        `whenever you're ready.`,
    );
    log('Dunning exhausted — downgraded to free', 'warn', {
      userId: sub.user_id,
      reason,
    });
    return;
  }

  const nextAttempt = new Date(Date.now() + delayDays * 24 * 60 * 60 * 1000);
  const { error } = await service
    .from('subscriptions')
    .update({
      status: 'past_due',
      failed_charge_count: failedCount,
      next_charge_at: nextAttempt.toISOString(),
    })
    .eq('user_id', sub.user_id);
  if (error) log('past_due write failed', 'error', error);
  await notify(
    service,
    sub.user_id,
    'Payment failed',
    `We couldn't charge your card for the ${tier} plan (${reason}). ` +
      `We'll retry in ${delayDays} day${delayDays === 1 ? '' : 's'}. ` +
      `You can update your card in Billing.`,
  );
  log('Renewal failed — retry scheduled', 'warn', {
    userId: sub.user_id,
    failedCount,
    nextAttempt: nextAttempt.toISOString(),
  });
}

async function notify(
  service: ServiceClient,
  userId: string,
  title: string,
  preview: string,
): Promise<void> {
  const { error } = await service.from('notifications').insert({
    user_id: userId,
    type: 'billing',
    title,
    payload: { preview },
  });
  if (error) log('Billing notification insert failed', 'warn', error);
}
```

- [ ] **Step 2: Pin verify_jwt in config.toml**

Add to `supabase/config.toml` (next to the paystack-webhook block):

```toml
# Called by pg_cron with the x-renew-secret shared secret — no JWT.
# Must stay verify_jwt=false or every cron invocation 401s at the gateway.
[functions.paystack-renew]
verify_jwt = false
```

- [ ] **Step 3: Type-check + const-collision scan**

Run: `deno check supabase/functions/paystack-renew/index.ts`
Expected: no errors. Then eyeball `grep -n "const " supabase/functions/paystack-renew/index.ts` for same-scope redeclarations.

- [ ] **Step 4: Commit**

```bash
git add supabase/functions/paystack-renew/index.ts supabase/config.toml
git commit -m "feat(billing): paystack-renew — lease-claimed renewals, dunning ladder, cancel sweep"
```

---

### Task 12: Frontend checkout service + tier data + drift test

**Files:**
- Create: `src/features/billing/paystack/paystackCheckout.ts`
- Create: `src/types/paystack-inline-js.d.ts`
- Modify: `src/features/billing/pricing/tierData.ts` (remove `resolvePaddlePriceId`, add `amountCents`)
- Test: `src/features/billing/pricing/__tests__/tierData.amounts.test.ts`

**Interfaces:**
- Consumes: `supabase.functions.invoke('paystack-initialize', { body })` (Task 8). NOTE: edge `successResponse` wraps payloads — invoke `data` is `{success, data: {access_code, reference}}`; read `data.data.access_code`.
- Produces: `startPaystackCheckout(args: { tier: Tier; cycle: BillingCycle; kind?: 'initial'|'card_update' }): Promise<{ status: 'success'|'cancelled'; reference?: string }>`; `amountCents(tier: Tier, cycle: BillingCycle): number`.

- [ ] **Step 1: Install the popup library**

Run: `npm install @paystack/inline-js`
Expected: added to `package.json` dependencies.

- [ ] **Step 2: Write the failing drift test**

```ts
// src/features/billing/pricing/__tests__/tierData.amounts.test.ts
import { amountCents, TIERS } from '../tierData';

// Mirror of supabase/functions/_shared/billing/tierAmounts.ts —
// intentionally duplicated (edge fns can't import from src/). If this test
// fails, the price sheets have drifted: fix BOTH files together.
const SERVER_AMOUNTS_CENTS = {
  lite: { monthly: 1900, annual: 18000 },
  pro: { monthly: 2900, annual: 27600 },
  elite: { monthly: 4900, annual: 46800 },
} as const;

describe('tier amounts stay in sync with the server price sheet', () => {
  (['lite', 'pro', 'elite'] as const).forEach((tier) => {
    it(`${tier} monthly and annual match`, () => {
      expect(amountCents(tier, 'monthly')).toBe(
        SERVER_AMOUNTS_CENTS[tier].monthly,
      );
      expect(amountCents(tier, 'annual')).toBe(
        SERVER_AMOUNTS_CENTS[tier].annual,
      );
    });
  });

  it('free is always zero', () => {
    expect(amountCents('free', 'monthly')).toBe(0);
    expect(amountCents('free', 'annual')).toBe(0);
  });

  it('display prices equal cents / 100', () => {
    TIERS.filter((t) => t.id !== 'free').forEach((t) => {
      expect(t.monthlyPrice * 100).toBe(amountCents(t.id, 'monthly'));
      expect(t.annualPriceTotal * 100).toBe(amountCents(t.id, 'annual'));
    });
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `npx cross-env CI=true react-scripts test --watchAll=false src/features/billing/pricing/__tests__/tierData.amounts.test.ts`
Expected: FAIL — `amountCents` is not exported.

- [ ] **Step 4: Update tierData.ts**

In `src/features/billing/pricing/tierData.ts`, DELETE the `resolvePaddlePriceId` function (lines 77-87) and add:

```ts
/**
 * Display-price → cents helper. The authoritative charge amounts live
 * server-side in supabase/functions/_shared/billing/tierAmounts.ts; the
 * drift test in __tests__/tierData.amounts.test.ts keeps them in sync.
 */
export function amountCents(tier: Tier, cycle: BillingCycle): number {
  if (tier === 'free') return 0;
  const def = TIERS.find((t) => t.id === tier);
  if (!def) return 0;
  return (cycle === 'monthly' ? def.monthlyPrice : def.annualPriceTotal) * 100;
}
```

- [ ] **Step 5: Run test to verify it passes**

Run: `npx cross-env CI=true react-scripts test --watchAll=false src/features/billing/pricing/__tests__/tierData.amounts.test.ts`
Expected: PASS (5 tests).

- [ ] **Step 6: Add the module declaration**

```ts
// src/types/paystack-inline-js.d.ts
declare module '@paystack/inline-js' {
  export interface PaystackTransaction {
    reference: string;
  }
  export interface ResumeCallbacks {
    onSuccess?: (transaction: PaystackTransaction) => void;
    onCancel?: () => void;
    onError?: (error: unknown) => void;
  }
  export default class PaystackPop {
    resumeTransaction(accessCode: string, callbacks?: ResumeCallbacks): void;
  }
}
```

(If `@paystack/inline-js` ships its own types and this conflicts, delete this file — `npx tsc --noEmit` in Step 8 is the arbiter.)

- [ ] **Step 7: Write the checkout service**

```ts
// src/features/billing/paystack/paystackCheckout.ts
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
```

- [ ] **Step 8: Type-check**

Run: `npx tsc --noEmit`
Expected: PricingPage errors about `resolvePaddlePriceId` (fixed in Task 13); NO errors in the new files. If PricingPage is the only failure, proceed — Task 13 resolves it. (Alternatively defer this step's clean pass to Task 13.)

- [ ] **Step 9: Commit**

```bash
git add src/features/billing/paystack/paystackCheckout.ts \
        src/types/paystack-inline-js.d.ts \
        src/features/billing/pricing/tierData.ts \
        src/features/billing/pricing/__tests__/tierData.amounts.test.ts \
        package.json package-lock.json
git commit -m "feat(billing): paystack inline checkout service + price drift test"
```

---

### Task 13: PricingPage rewire + ChangePlanDialog

**Files:**
- Create: `src/features/billing/components/ChangePlanDialog.tsx`
- Modify: `src/pages/PricingPage.tsx`

**Interfaces:**
- Consumes: `startPaystackCheckout` (Task 12), `useSubscription()` from `features/billing/contexts/SubscriptionContext`, `amountCents` (Task 12), `supabase.functions.invoke('paystack-change-tier', { body: { tier, cycle } })` (Task 9 — response `data.data.applied` ∈ `'upgraded' | 'scheduled' | 'reverted'`).
- Produces: working Subscribe / Change-plan CTAs on `/pricing`.

- [ ] **Step 1: Write ChangePlanDialog** (mirrors CalendarLimitDialog's structure: plain MUI Dialog + `useFullScreenDialog`)

```tsx
// src/features/billing/components/ChangePlanDialog.tsx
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
 * the next renewal (mirrors paystack-change-tier's branching).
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
        'paystack-change-tier',
        { body: { tier: target.tier, cycle: target.cycle } },
      );
      const applied = data?.data?.applied as
        | 'upgraded'
        | 'scheduled'
        | 'reverted'
        | undefined;
      if (invokeError || !applied) {
        setError(
          (data?.error as string | undefined) ??
            'Could not change plan. Please try again.',
        );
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
```

- [ ] **Step 2: Rewire PricingPage**

Replace the Paddle imports/wiring in `src/pages/PricingPage.tsx`. Changed parts (the page's layout JSX — heading, toggle, Grid of TierCards, ComparisonTable, PricingFAQ, footer CTA, error Snackbar — is unchanged):

```tsx
// imports: REMOVE usePaddle + resolvePaddlePriceId; ADD:
import { TIERS, type BillingCycle, type Tier } from 'features/billing/pricing/tierData';
import { startPaystackCheckout } from 'features/billing/paystack/paystackCheckout';
import { useSubscription } from 'features/billing/contexts/SubscriptionContext';
import ChangePlanDialog from 'features/billing/components/ChangePlanDialog';
```

```tsx
// inside the component: REMOVE `const paddle = usePaddle();` and ADD:
const { tier: currentTier, billingCycle, isPaid } = useSubscription();
const [changeTarget, setChangeTarget] = useState<{
  tier: Tier;
  cycle: BillingCycle;
} | null>(null);
const [notice, setNotice] = useState<string | null>(null);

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
    // Card already on file — plan changes go through paystack-change-tier.
    setChangeTarget({ tier: tierId, cycle: ctaCycle });
    return;
  }
  try {
    const result = await startPaystackCheckout({ tier: tierId, cycle: ctaCycle });
    if (result.status === 'success') {
      navigate('/account/billing?status=success');
    }
  } catch {
    setCtaError('Checkout is unavailable right now. Please try again in a moment.');
  }
};
```

```tsx
// pendingCheckout effect: drop the paddle dependency
useEffect(() => {
  if (!user) return;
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
}, [user]);
```

```tsx
// before the closing </Box>, next to the existing error Snackbar, ADD:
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
  open={!!notice}
  autoHideDuration={6000}
  onClose={() => setNotice(null)}
  anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}
>
  <Alert severity="success" onClose={() => setNotice(null)} variant="filled">
    {notice}
  </Alert>
</Snackbar>
```

Also update `TierCard` CTA labels: for signed-in paid users, pass
`ctaLabel={tier.id === currentTier ? 'Current plan' : tier.id === 'free' ? 'Start free' : 'Choose plan'}`.

- [ ] **Step 3: Type-check and run frontend tests**

Run: `npx tsc --noEmit` — Expected: clean.
Run: `npm run test:ci` — Expected: PASS (including the Task 12 drift test).

- [ ] **Step 4: Commit**

```bash
git add src/pages/PricingPage.tsx src/features/billing/components/ChangePlanDialog.tsx
git commit -m "feat(billing): pricing page on paystack checkout + change-plan dialog"
```

---

### Task 14: AccountBillingPage rebuild + invoice history

**Files:**
- Create: `src/features/billing/components/InvoiceHistoryTable.tsx`
- Rewrite: `src/pages/AccountBillingPage.tsx`

**Interfaces:**
- Consumes: `startPaystackCheckout` (Task 12, `kind: 'card_update'`), `supabase.functions.invoke('paystack-cancel', { body: { cancel } })` (Task 10), `billing_charges` RLS SELECT (Task 1), `subscriptions` columns incl. `paystack_authorization`, `pending_change`, `next_charge_at`.
- Produces: self-managed billing surface (plan, card on file, cancel/resume, update card, invoices).

- [ ] **Step 1: Write InvoiceHistoryTable**

```tsx
// src/features/billing/components/InvoiceHistoryTable.tsx
import React, { useEffect, useState } from 'react';
import {
  Box,
  Chip,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  Typography,
} from '@mui/material';
import { supabase } from 'config/supabase';

interface ChargeRow {
  id: string;
  reference: string;
  kind: string;
  tier: string;
  amount: number;
  currency: string;
  status: 'success' | 'failed';
  created_at: string;
}

const KIND_LABELS: Record<string, string> = {
  initial: 'Subscription',
  renewal: 'Renewal',
  upgrade_proration: 'Upgrade (prorated)',
  card_update: 'Card verification',
};

/** Read-only charge history from billing_charges (user-scoped via RLS). */
export const InvoiceHistoryTable: React.FC<{ userId: string }> = ({ userId }) => {
  const [rows, setRows] = useState<ChargeRow[]>([]);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const { data } = await supabase
        .from('billing_charges')
        .select('id, reference, kind, tier, amount, currency, status, created_at')
        .eq('user_id', userId)
        .order('created_at', { ascending: false })
        .limit(24);
      if (!cancelled) {
        setRows((data as ChargeRow[]) ?? []);
        setLoaded(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [userId]);

  if (!loaded) return null;
  if (rows.length === 0) {
    return (
      <Typography variant="body2" sx={{ color: 'text.secondary' }}>
        No charges yet.
      </Typography>
    );
  }

  return (
    <Box sx={{ overflowX: 'auto' }}>
      <Table size="small">
        <TableHead>
          <TableRow>
            <TableCell>Date</TableCell>
            <TableCell>Description</TableCell>
            <TableCell align="right">Amount</TableCell>
            <TableCell>Status</TableCell>
          </TableRow>
        </TableHead>
        <TableBody>
          {rows.map((r) => (
            <TableRow key={r.id}>
              <TableCell>{new Date(r.created_at).toLocaleDateString()}</TableCell>
              <TableCell>
                {KIND_LABELS[r.kind] ?? r.kind} — {r.tier}
              </TableCell>
              <TableCell align="right" sx={{ fontVariantNumeric: 'tabular-nums' }}>
                {(r.amount / 100).toLocaleString(undefined, {
                  style: 'currency',
                  currency: r.currency || 'USD',
                })}
              </TableCell>
              <TableCell>
                <Chip
                  size="small"
                  label={r.status}
                  color={r.status === 'success' ? 'default' : 'error'}
                  variant="outlined"
                />
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </Box>
  );
};

export default InvoiceHistoryTable;
```

- [ ] **Step 2: Rewrite AccountBillingPage**

```tsx
// src/pages/AccountBillingPage.tsx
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
        setError('Could not update your subscription. Please try again.');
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
    } catch {
      setError('Could not start the card update. Please try again.');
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
```

- [ ] **Step 3: Type-check and test**

Run: `npx tsc --noEmit` — Expected: clean.
Run: `npm run test:ci` — Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add src/pages/AccountBillingPage.tsx \
        src/features/billing/components/InvoiceHistoryTable.tsx
git commit -m "feat(billing): self-managed billing page — card on file, cancel, invoices"
```

---

### Task 15: Paddle removal sweep

**Files:**
- Delete: `src/features/billing/paddle/` (whole dir), `supabase/functions/paddle-webhook/` (whole dir), `supabase/functions/paddle-portal-session/` (whole dir)
- Modify: `package.json` (remove `@paddle/paddle-js`), `src/features/billing/contexts/SubscriptionContext.tsx` (comments only)

**Interfaces:**
- Consumes: nothing — pure deletion. Tasks 13/14 already removed the imports.

- [ ] **Step 1: Uninstall and delete**

```bash
npm uninstall @paddle/paddle-js
rm -rf src/features/billing/paddle
rm -rf supabase/functions/paddle-webhook
rm -rf supabase/functions/paddle-portal-session
```

- [ ] **Step 2: Update SubscriptionContext comments**

In `src/features/billing/contexts/SubscriptionContext.tsx`, replace the two Paddle mentions (comments only — logic is unchanged and already correct for Paystack):
- Header doc line `// row fresh — so a Paddle webhook upsert (e.g. upgrade from Checkout)` → `// row fresh — so a Paystack webhook upsert (e.g. activation after Checkout)`
- Realtime effect comment `// Realtime channel — Paddle webhook upserts the row → Postgres CDC →` → `// Realtime channel — Paystack webhook upserts the row → Postgres CDC →`

- [ ] **Step 3: Verify nothing references Paddle anymore**

Run: `grep -rin "paddle" src supabase/functions supabase/config.toml package.json`
Expected: ZERO hits. (Historical migrations and docs/ may still mention Paddle — that's fine; the Task 1 migration removed the live columns.)

Note: also remove `REACT_APP_PADDLE_CLIENT_TOKEN` / `REACT_APP_PADDLE_ENVIRONMENT` from local `.env` and Vercel env, and `PADDLE_API_KEY` / `PADDLE_WEBHOOK_SECRET` / `PADDLE_PRICE_ID_*` from Supabase secrets — user-actioned, listed in the ops doc (Task 16).

- [ ] **Step 4: Type-check, test, commit**

Run: `npx tsc --noEmit` — Expected: clean.
Run: `npm run test:ci` — Expected: PASS.

```bash
git add -A
git commit -m "chore(billing): remove paddle integration (package, dirs, edge fns)"
```

---

### Task 16: Full verification + ops runbook

**Files:**
- Create: `docs/billing-paystack-ops.md`

**Interfaces:**
- Consumes: everything above.
- Produces: green build + the deploy/cutover runbook for the user.

- [ ] **Step 1: Run the full verification suite**

```bash
npx tsc --noEmit
npm run test:ci
deno test --allow-env supabase/functions/_shared/billing/
deno check supabase/functions/paystack-webhook/index.ts \
           supabase/functions/paystack-initialize/index.ts \
           supabase/functions/paystack-change-tier/index.ts \
           supabase/functions/paystack-cancel/index.ts \
           supabase/functions/paystack-renew/index.ts
```
Expected: all clean/passing.

- [ ] **Step 2: Write the ops runbook**

```markdown
# Paystack Billing — Ops Runbook

Spec: docs/superpowers/specs/2026-07-07-paystack-billing-design.md

## One-time setup (dedicated JournoTrades Paystack account, TEST mode)

1. Create the dedicated Paystack account (test mode works pre-CAC).
   Do NOT reuse the shared account — its webhook slot belongs to another
   project and authorization codes are merchant-bound.
2. Local `.env` (gitignored):
   REACT_APP_PAYSTACK_PUBLIC_KEY=pk_test_...
3. Vercel env (Production + Preview): REACT_APP_PAYSTACK_PUBLIC_KEY
4. Supabase secrets:
   npx supabase secrets set PAYSTACK_SECRET_KEY=sk_test_...
   npx supabase secrets set PAYSTACK_RENEW_SECRET=<long random string>
   # optional: npx supabase secrets set PAYSTACK_CURRENCY=USD
5. Remove dead Paddle config: REACT_APP_PADDLE_* from .env/Vercel;
   PADDLE_API_KEY, PADDLE_WEBHOOK_SECRET, PADDLE_PRICE_ID_* from
   Supabase secrets.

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

## Renewal cron (pg_cron, daily 06:00 UTC)

Mirror the existing dispatch-orion-tasks cron pattern (pg_cron + pg_net,
secret from Vault):

select cron.schedule(
  'paystack-renew-daily',
  '0 6 * * *',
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

## Live cutover (post-CAC, same account test → live)

1. Verify the dedicated account for live mode (CAC docs).
2. Swap pk_test_/sk_test_ for pk_live_/sk_live_ in Vercel env + Supabase
   secrets. NEVER paste the live secret key into chat/git.
3. Set the LIVE webhook URL (same function URL).
4. One real card smoke test (own card, Lite monthly), then refund from
   the dashboard.
5. Confirm USD settlement config (Zenith/GTB dom account) before opening
   signups.
```

- [ ] **Step 3: Commit**

```bash
git add -f docs/billing-paystack-ops.md
git commit -m "docs(billing): paystack ops runbook — deploy, cron, smoke tests, cutover"
```

---

## Self-review notes (already applied)

- **Spec coverage:** §2.1→T7/T8/T12, §2.2→T11, §2.3/2.4→T9/T13, §2.5→T10/T11, §2.6→T8/T14, §3→T1/T2, §4→T7-T11, §5→T12-T15, §6 (security) →T5/T7/T8/T11, §7→tests throughout + T16 smoke, §8→T16 runbook, §9 out-of-scope respected.
- **Deviation from spec:** upgrade-proration references are time-scoped (not deterministic) because Paystack rejects reused references even after a *declined* attempt, which would block retry-after-decline. Renewal references stay deterministic per attempt (`_a<failedCount>`) with `verifyTransaction` recovery for the crash-after-success window.
- **Type consistency check:** `startPaystackCheckout`/`amountCents` (T12) match usage in T13/T14; `applied` union matches T9's responses; `SubRow` fields match T1 columns; `retryDelayDays(5) === null` matches the 5th-failure downgrade in T11.
