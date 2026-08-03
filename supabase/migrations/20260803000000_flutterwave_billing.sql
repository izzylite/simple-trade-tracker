-- Retarget billing rails from Paystack to Flutterwave.
--
-- Column names go gateway-neutral so a future processor swap is a code change,
-- not a schema change. JournoTrades has changed processor twice in three months
-- (Paddle -> Paystack -> Flutterwave); the ledger now records which one took
-- each charge.
--
-- Written to be safe whether or not 20260707000000_paystack_billing.sql was
-- ever applied to this database: that migration had to be run by hand through
-- the dashboard SQL editor because of migration-history drift, so its presence
-- cannot be assumed. Every step is existence-guarded and re-runnable.

-- 1) subscriptions: paystack_* -> gateway_*, plus token-expiry tracking.
do $$
begin
  -- Rename when the Paystack-era column is present; otherwise create fresh.
  if exists (select 1 from information_schema.columns
              where table_schema = 'public' and table_name = 'subscriptions'
                and column_name = 'paystack_customer_code') then
    alter table public.subscriptions
      rename column paystack_customer_code to gateway_customer_code;
  elsif not exists (select 1 from information_schema.columns
                     where table_schema = 'public' and table_name = 'subscriptions'
                       and column_name = 'gateway_customer_code') then
    alter table public.subscriptions add column gateway_customer_code text;
  end if;

  if exists (select 1 from information_schema.columns
              where table_schema = 'public' and table_name = 'subscriptions'
                and column_name = 'paystack_authorization_code') then
    alter table public.subscriptions
      rename column paystack_authorization_code to gateway_card_token;
  elsif not exists (select 1 from information_schema.columns
                     where table_schema = 'public' and table_name = 'subscriptions'
                       and column_name = 'gateway_card_token') then
    alter table public.subscriptions add column gateway_card_token text;
  end if;

  if exists (select 1 from information_schema.columns
              where table_schema = 'public' and table_name = 'subscriptions'
                and column_name = 'paystack_authorization') then
    alter table public.subscriptions
      rename column paystack_authorization to gateway_card_details;
  elsif not exists (select 1 from information_schema.columns
                     where table_schema = 'public' and table_name = 'subscriptions'
                       and column_name = 'gateway_card_details') then
    alter table public.subscriptions add column gateway_card_details jsonb;
  end if;
end $$;

-- Flutterwave card tokens expire one year after capture (Paystack
-- authorizations did not expire). Annual subscribers therefore hit expiry
-- almost exactly when they renew, so we track capture time and re-tokenize
-- before it lapses rather than discovering it as a failed renewal.
alter table public.subscriptions
  add column if not exists gateway_token_captured_at timestamptz;

-- Backfill so pre-existing rows (if any) are not treated as "unknown age",
-- which would otherwise read as already-expired on the first renewal sweep.
update public.subscriptions
   set gateway_token_captured_at = coalesce(current_period_start, now())
 where gateway_card_token is not null
   and gateway_token_captured_at is null;

-- Find tokens approaching expiry without scanning the whole table.
create index if not exists idx_subscriptions_token_captured
  on public.subscriptions(gateway_token_captured_at)
  where gateway_card_token is not null;

-- 2) billing_charges: paystack_id -> gateway_txn_id, and record the processor.
do $$
begin
  if exists (select 1 from information_schema.columns
              where table_schema = 'public' and table_name = 'billing_charges'
                and column_name = 'paystack_id') then
    alter table public.billing_charges rename column paystack_id to gateway_txn_id;
  elsif not exists (select 1 from information_schema.columns
                     where table_schema = 'public' and table_name = 'billing_charges'
                       and column_name = 'gateway_txn_id') then
    alter table public.billing_charges add column gateway_txn_id bigint;
  end if;
end $$;

alter table public.billing_charges
  add column if not exists gateway text not null default 'flutterwave';

-- 3) Renewal claim RPC: unchanged logic, but it returns `setof
-- public.subscriptions`, so it is recreated here to pick up the renamed
-- columns in its result type rather than caching the old row shape.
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
revoke all on function public.claim_due_renewals(int) from anon, authenticated;
grant execute on function public.claim_due_renewals(int) to service_role;
