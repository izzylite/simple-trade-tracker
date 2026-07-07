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
-- Supabase grants EXECUTE on new public-schema functions directly to
-- anon/authenticated by default; REVOKE ... FROM PUBLIC does not touch those
-- grants (same pattern as 20260523120001_lock_increment_orion_tokens_exec.sql).
revoke all on function public.claim_due_renewals(int) from anon, authenticated;
grant execute on function public.claim_due_renewals(int) to service_role;
