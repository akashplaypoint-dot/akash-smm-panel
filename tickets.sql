-- ============================================================
-- SKY SMM — Support tickets + per-user API keys
-- Run once in Supabase Dashboard > SQL Editor (project akash-smm-panel).
-- Enables: Support page (ticket create/list/reply) and the
-- reseller API page (own API key + POST /api/v2).
-- ============================================================

create table if not exists public.smm_tickets (
  id bigint generated always as identity primary key,
  user_id uuid not null references public.smm_profiles(id) on delete cascade,
  subject text not null,
  message text not null,
  status text not null default 'open' check (status in ('open','answered','closed')),
  replies jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists smm_tickets_user_idx
  on public.smm_tickets(user_id, created_at desc);
create index if not exists smm_tickets_status_idx
  on public.smm_tickets(status, updated_at desc);

-- One API key per user. Only the SHA-256 hash is stored;
-- the plain key is shown to the user once at generation.
create table if not exists public.smm_api_keys (
  user_id uuid primary key references public.smm_profiles(id) on delete cascade,
  key_hash text not null unique,
  key_prefix text,
  created_at timestamptz not null default now(),
  last_used_at timestamptz
);

-- RLS on, NO public policies: only the server (service_role)
-- can read/write. Browser/anon get nothing.
alter table public.smm_tickets  enable row level security;
alter table public.smm_api_keys enable row level security;
