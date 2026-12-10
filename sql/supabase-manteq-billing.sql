-- Manteq billing state for Supabase row-level security.
--
-- A read model of each user's subscriptions and current entitlements, written
-- only by the service role from verified Manteq webhooks (see
-- supabaseBillingProjection in @manteq/sdk/supabase). Signed-in users can read
-- their own rows, and your own policies can call manteq.has_feature().
-- Orders, invoices and balances stay in Manteq.
--
-- Run once in the SQL editor or as a migration. Safe to run again.

create schema if not exists manteq;

create table if not exists manteq.customers (
  user_id uuid primary key references auth.users (id) on delete cascade,
  customer_id text not null unique,
  synced_at timestamptz not null
);

create table if not exists manteq.subscriptions (
  id text primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  status text not null,
  price_id text,
  quantity integer not null default 1,
  current_period_end timestamptz,
  cancel_at_period_end boolean not null default false
);
create index if not exists subscriptions_user_id on manteq.subscriptions (user_id);

create table if not exists manteq.entitlements (
  user_id uuid not null references auth.users (id) on delete cascade,
  feature text not null,
  source text not null,
  subscription_id text,
  expires_at timestamptz,
  "limit" numeric,
  primary key (user_id, feature)
);

alter table manteq.customers enable row level security;
alter table manteq.subscriptions enable row level security;
alter table manteq.entitlements enable row level security;

-- Reads: each signed-in user sees only their own rows. There are no write
-- policies, so only the service role (which bypasses RLS) can change them.
drop policy if exists "own customer" on manteq.customers;
create policy "own customer" on manteq.customers for select to authenticated using (user_id = (select auth.uid()));
drop policy if exists "own subscriptions" on manteq.subscriptions;
create policy "own subscriptions" on manteq.subscriptions for select to authenticated using (user_id = (select auth.uid()));
drop policy if exists "own entitlements" on manteq.entitlements;
create policy "own entitlements" on manteq.entitlements for select to authenticated using (user_id = (select auth.uid()));

grant usage on schema manteq to authenticated, service_role;
grant select on manteq.customers, manteq.subscriptions, manteq.entitlements to authenticated;
grant select, insert, update, delete on manteq.customers, manteq.subscriptions, manteq.entitlements to service_role;

-- For your own policies, for example:
--   create policy "exports for subscribers" on public.exports for select to authenticated
--     using (manteq.has_feature('exports'));
-- Fails closed: no row, or an expired grant, is false.
create or replace function manteq.has_feature(p_feature text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from manteq.entitlements e
    where e.user_id = (select auth.uid())
      and e.feature = p_feature
      and (e.expires_at is null or e.expires_at > now())
  );
$$;
revoke all on function manteq.has_feature(text) from public;
grant execute on function manteq.has_feature(text) to authenticated;

-- Replaces one user's state in one transaction. An older read never
-- overwrites a newer one. Called by the projection with the service role.
create or replace function manteq.apply_snapshot(p_user_id uuid, p_customer_id text, p_synced_at timestamptz, p_subscriptions jsonb, p_entitlements jsonb)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_synced timestamptz;
begin
  if jsonb_array_length(p_subscriptions) > 100 or jsonb_array_length(p_entitlements) > 500 then
    raise exception 'snapshot is larger than the API returns';
  end if;
  select synced_at into current_synced from manteq.customers where user_id = p_user_id for update;
  if current_synced is not null and current_synced > p_synced_at then
    return false;
  end if;
  insert into manteq.customers (user_id, customer_id, synced_at) values (p_user_id, p_customer_id, p_synced_at)
    on conflict (user_id) do update set customer_id = excluded.customer_id, synced_at = excluded.synced_at;
  delete from manteq.subscriptions where user_id = p_user_id;
  insert into manteq.subscriptions (id, user_id, status, price_id, quantity, current_period_end, cancel_at_period_end)
    select s->>'id', p_user_id, s->>'status', s->>'price_id', coalesce((s->>'quantity')::integer, 1), (s->>'current_period_end')::timestamptz, coalesce((s->>'cancel_at_period_end')::boolean, false)
    from jsonb_array_elements(p_subscriptions) s
    on conflict (id) do update set user_id = excluded.user_id, status = excluded.status, price_id = excluded.price_id, quantity = excluded.quantity,
      current_period_end = excluded.current_period_end, cancel_at_period_end = excluded.cancel_at_period_end;
  delete from manteq.entitlements where user_id = p_user_id;
  insert into manteq.entitlements (user_id, feature, source, subscription_id, expires_at, "limit")
    select distinct on (e->>'feature') p_user_id, e->>'feature', e->>'source', e->>'subscription_id', (e->>'expires_at')::timestamptz, (e->>'limit')::numeric
    from jsonb_array_elements(p_entitlements) e
    order by e->>'feature', (e->>'expires_at') desc nulls first;
  return true;
end;
$$;
revoke all on function manteq.apply_snapshot(uuid, text, timestamptz, jsonb, jsonb) from public;
grant execute on function manteq.apply_snapshot(uuid, text, timestamptz, jsonb, jsonb) to service_role;

-- Called when the seller deleted the Manteq customer: removes the rows that
-- pointed at it. The user keeps their account; they simply have no plan.
create or replace function manteq.forget_customer(p_customer_id text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  owner_id uuid;
begin
  delete from manteq.customers where customer_id = p_customer_id returning user_id into owner_id;
  if owner_id is null then
    return false;
  end if;
  delete from manteq.subscriptions where user_id = owner_id;
  delete from manteq.entitlements where user_id = owner_id;
  return true;
end;
$$;
revoke all on function manteq.forget_customer(text) from public;
grant execute on function manteq.forget_customer(text) to service_role;
