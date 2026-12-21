-- Inventory step 1: per-unit stock records.
-- NOT applied automatically. The owner runs this in the Supabase SQL editor
-- (see docs/INVENTORY_BASELINE_RUNBOOK.md). Safe to re-run.
--
-- Follows the existing pattern (id + JSON `data`), with a few real columns
-- so the worker and dashboard can filter without parsing JSON.
-- parts.serialised and jobs.parts_used live inside the existing JSON `data`
-- blobs, so they need no schema change.

create table if not exists public.stock_units (
  id              bigint primary key,
  sns_pn          text    not null,
  serial          text,
  qty             integer not null default 1 check (qty >= 0),
  status          text    not null default 'in_stock'
                  check (status in ('in_stock', 'allocated')),
  job_id          bigint,
  data            jsonb   not null default '{}'::jsonb,
  -- data holds: supplier, invoice_no, invoice_date, cost_ex_gst,
  -- received_date, source ('invoice'|'label'|'manual'), allocated_date, notes
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

-- A serial may only exist once per part number (allocated units keep theirs).
create unique index if not exists stock_units_pn_serial_uq
  on public.stock_units (sns_pn, serial) where serial is not null;

create index if not exists stock_units_pn_status_idx
  on public.stock_units (sns_pn, status);
create index if not exists stock_units_job_idx
  on public.stock_units (job_id) where job_id is not null;

-- Serialised units must have qty 1.
alter table public.stock_units drop constraint if exists stock_units_serial_qty_chk;
alter table public.stock_units add constraint stock_units_serial_qty_chk
  check (serial is null or qty = 1);

create or replace function public.stock_units_touch() returns trigger as $$
begin new.updated_at = now(); return new; end;
$$ language plpgsql;

drop trigger if exists stock_units_touch_trg on public.stock_units;
create trigger stock_units_touch_trg before update on public.stock_units
  for each row execute function public.stock_units_touch();

-- Row level security: the app talks to Supabase with the anon key, like the
-- parts/jobs tables. Check how those tables are set up in the dashboard and
-- mirror it here. If they have RLS on with an anon policy, uncomment:
--
-- alter table public.stock_units enable row level security;
-- create policy "anon all" on public.stock_units
--   for all to anon using (true) with check (true);
