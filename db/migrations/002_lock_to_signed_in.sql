-- SNS pricing tool: only signed-in users can read or change data.
-- Run in Supabase > SQL Editor AFTER the new login version is live and both
-- people have signed in. All or nothing: if any line fails, nothing changes.
begin;
do $$
declare t text; p record;
begin
  foreach t in array array['parts','jobs','templates','suppliers','stock_units'] loop
    for p in select policyname from pg_policies
             where schemaname='public' and tablename=t loop
      execute format('drop policy %I on public.%I', p.policyname, t);
    end loop;
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
    execute format('create policy "signed in only" on public.%I for all to authenticated using (true) with check (true)', t);
  end loop;
end $$;
commit;

-- Check: every row should show rls_on = true and anon_can_read = false.
select c.relname as table_name, c.relrowsecurity as rls_on,
       has_table_privilege('anon', c.oid, 'select') as anon_can_read,
       has_table_privilege('authenticated', c.oid, 'select') as signed_in_can_read
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind = 'r'
order by 1;
