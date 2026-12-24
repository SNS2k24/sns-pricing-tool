-- Backup status row, written nightly by the sns-backup worker and read by the app
-- to show a warning banner. Run once in the Supabase SQL editor.
create table if not exists public.backup_status (
  id text primary key,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

-- The app reads with the anon key (the worker uses the service key, which bypasses RLS).
-- If your other tables have RLS on, uncomment so the app can read this one:
-- alter table public.backup_status enable row level security;
-- create policy "anon read" on public.backup_status for select using (true);
