-- Which visitor made which lab. Kept apart from runs, which anyone can read, so nobody can see who made what.
create table my_labs (
  user_id uuid not null references auth.users (id) on delete cascade,
  run_id uuid not null references runs (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (user_id, run_id)
);
create index my_labs_run on my_labs (run_id);
alter table my_labs enable row level security;
create policy "visitors see only their own labs" on my_labs for select to authenticated using ((select auth.uid()) = user_id);
revoke all on my_labs from anon, authenticated;
grant select on my_labs to authenticated;
grant all on my_labs to service_role;
