-- A lab now starts life as a spec: drafted from the conversation, read by a person, then opened.
alter table runs drop constraint runs_status_check;
alter table runs add constraint runs_status_check check (status in ('draft','running','survived','exhausted','failed'));
alter table runs add column started_at timestamptz;

-- Daily ceilings for the calls that happen before a lab exists.
create table usage_today (day date not null default current_date, kind text not null, n int not null default 0, primary key (day, kind));
alter table usage_today enable row level security;
grant all on usage_today to service_role;

create function take_call(k text, ceiling int) returns boolean language sql as $$
  with t as (
    insert into usage_today (kind, n) values (k, 1)
    on conflict (day, kind) do update set n = usage_today.n + 1
    returning n
  ) select n <= ceiling from t;
$$;

-- Open a drafted lab, once, inside the same global limits as before.
create function open_lab(rid uuid) returns nodes language plpgsql as $$
declare r runs; n nodes;
begin
  perform pg_advisory_xact_lock(42);
  update runs set status = 'failed', error = 'This lab went quiet.', finished_at = now()
    where status = 'running' and created_at < now() - interval '5 minutes'
      and coalesce(started_at, created_at) < now() - interval '5 minutes'
      and not exists (select 1 from nodes where run_id = runs.id and greatest(nodes.created_at, nodes.finished_at) > now() - interval '5 minutes');
  if (select count(*) from runs where status = 'running') >= 10 then raise exception 'BUSY'; end if;
  if (select count(*) from runs where status <> 'draft' and created_at > now() - interval '1 day') >= 250 then raise exception 'DAILY_LIMIT'; end if;
  update runs set status = 'running', started_at = now() where id = rid and status = 'draft' returning * into r;
  if r.id is null then raise exception 'ALREADY_OPEN'; end if;
  insert into nodes (run_id, role, title, brief, state) values (r.id, 'director', 'Architect', r.question, '{"stage":"ready","round":1}') returning * into n;
  return n;
end $$;

revoke execute on function take_call(text, int), open_lab(uuid) from public, anon, authenticated;
grant execute on function take_call(text, int), open_lab(uuid) to service_role;
