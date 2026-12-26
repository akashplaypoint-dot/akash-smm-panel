-- ============================================================
-- SKY SMM — DB-backed settings + per-service price overrides
-- Run once in Supabase Dashboard > SQL Editor (project akash-smm-panel).
-- After this, EVERYTHING is changeable from the Admin Panel:
--   markup %, dollar rate, bKash number, min deposit,
--   and each service's price per 1000 (e.g. 1000 followers = ৳X),
--   enable/disable a service, custom service name.
-- Public site reads these (30s cache) — changes show within ~30 seconds.
-- ============================================================

create table if not exists public.smm_settings (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now()
);

insert into public.smm_settings (key, value) values
  ('markup_percent', '20'::jsonb),
  ('usd_bdt_rate',   '120'::jsonb),
  ('bkash_number',   '"01719411980"'::jsonb),
  ('min_deposit',    '10'::jsonb)
on conflict (key) do nothing;

create table if not exists public.smm_service_overrides (
  service_id text primary key,
  price_bdt_per_1000 numeric(14,2) check (price_bdt_per_1000 is null or price_bdt_per_1000 >= 0),
  enabled boolean not null default true,
  custom_name text,
  updated_at timestamptz not null default now()
);

-- RLS on, NO public policies: only the server (service_role) can read/write.
-- Browser/anon/authenticated get nothing — prices are served by the API.
alter table public.smm_settings enable row level security;
alter table public.smm_service_overrides enable row level security;
