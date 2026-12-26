-- Run ONCE in Supabase SQL Editor (project akash-smm-panel) for Firebase login.
-- Firebase users have no auth.users row, so profiles must stand alone.
alter table public.smm_profiles alter column id set default gen_random_uuid();
alter table public.smm_profiles drop constraint if exists smm_profiles_id_fkey;
alter table public.smm_profiles add column if not exists firebase_uid text;
create unique index if not exists smm_profiles_email_key on public.smm_profiles (lower(email));
create unique index if not exists smm_profiles_firebase_uid_key
  on public.smm_profiles (firebase_uid) where firebase_uid is not null;
