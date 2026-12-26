-- ============================================================
-- AKASH SMM Panel — Supabase setup
-- Run this whole file once in Supabase Dashboard > SQL Editor.
-- Tables are smm_ prefixed so they never clash with other apps
-- on the same Supabase project.
-- ============================================================

-- Profiles: one row per user, holds BDT balance
create table if not exists public.smm_profiles (
  id uuid primary key default gen_random_uuid(),
  email text not null,
  firebase_uid text,
  balance numeric(14,2) not null default 0 check (balance >= 0),
  is_admin boolean not null default false,
  created_at timestamptz not null default now()
);

-- Orders placed through the panel
create table if not exists public.smm_orders (
  id bigint generated always as identity primary key,
  user_id uuid not null references public.smm_profiles(id) on delete cascade,
  upstream_order_id bigint,
  service_id integer not null,
  service_name text not null default '',
  link text not null,
  quantity integer not null check (quantity > 0),
  charge_bdt numeric(14,2) not null check (charge_bdt >= 0),
  status text not null default 'Pending',
  start_count bigint,
  remains bigint,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists smm_profiles_email_key on public.smm_profiles (lower(email));
create index if not exists smm_orders_user_idx on public.smm_orders(user_id, created_at desc);

-- Manual bKash deposit requests (user sends money, submits TrxID, admin approves)
create table if not exists public.smm_deposits (
  id bigint generated always as identity primary key,
  user_id uuid not null references public.smm_profiles(id) on delete cascade,
  amount_bdt numeric(14,2) not null check (amount_bdt > 0),
  sender_number text not null,
  trx_id text not null unique,
  status text not null default 'pending' check (status in ('pending','approved','rejected')),
  reviewed_by text,
  created_at timestamptz not null default now(),
  reviewed_at timestamptz
);
create index if not exists smm_deposits_status_idx on public.smm_deposits(status, created_at desc);

-- Row Level Security: users can only read their own rows.
-- All writes go through the server (service_role), which bypasses RLS,
-- so balance can never be edited from the browser.
alter table public.smm_profiles enable row level security;
alter table public.smm_orders   enable row level security;
alter table public.smm_deposits enable row level security;

drop policy if exists "smm_profiles own read" on public.smm_profiles;
create policy "smm_profiles own read" on public.smm_profiles
  for select using (auth.uid() = id);

drop policy if exists "smm_orders own read" on public.smm_orders;
create policy "smm_orders own read" on public.smm_orders
  for select using (auth.uid() = user_id);

drop policy if exists "smm_deposits own read" on public.smm_deposits;
create policy "smm_deposits own read" on public.smm_deposits
  for select using (auth.uid() = user_id);

-- Atomic balance helpers (called by the server only)
create or replace function public.smm_deduct_balance(p_user uuid, p_amount numeric)
returns numeric
language plpgsql
security definer
set search_path = public
as $$
declare new_balance numeric;
begin
  update public.smm_profiles
     set balance = balance - p_amount
   where id = p_user and balance >= p_amount
   returning balance into new_balance;
  return new_balance; -- null if insufficient balance
end;
$$;

create or replace function public.smm_add_balance(p_user uuid, p_amount numeric)
returns numeric
language plpgsql
security definer
set search_path = public
as $$
declare new_balance numeric;
begin
  update public.smm_profiles
     set balance = balance + p_amount
   where id = p_user
   returning balance into new_balance;
  return new_balance;
end;
$$;

revoke all on function public.smm_deduct_balance(uuid, numeric) from public, anon, authenticated;
revoke all on function public.smm_add_balance(uuid, numeric) from public, anon, authenticated;
