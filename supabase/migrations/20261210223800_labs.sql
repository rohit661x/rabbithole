-- A run is now a lab: a bespoke environment for one research area that rewrites itself between cycles.
alter table runs drop constraint runs_question_check;
alter table runs add constraint runs_question_check check (char_length(question) between 3 and 240);
alter table runs add column lab jsonb, add column version int not null default 1,
  add column max_cycles int not null default 3, add column tokens bigint not null default 0;

alter table nodes drop constraint nodes_role_check;
alter table nodes add constraint nodes_role_check check (role in ('director','explorer','synthesizer','skeptic','learner','tool'));

-- Every version of every lab, so you can see what it learned and when.
create table lab_versions (
  run_id uuid not null references runs on delete cascade,
  version int not null,
  config jsonb not null,
  created_at timestamptz not null default now(),
  primary key (run_id, version)
);
alter table lab_versions enable row level security;
create policy "anyone can read lab versions" on lab_versions for select using (true);
grant select on lab_versions to anon, authenticated;
grant all on lab_versions to service_role;

create function add_tokens(rid uuid, n bigint) returns void language sql as $$
  update runs set tokens = tokens + n where id = rid;
$$;

drop function launch_run(text);
create function launch_run(q text, cycles int default 3) returns nodes language plpgsql as $$
declare r runs; n nodes;
begin
  perform pg_advisory_xact_lock(42);
  -- Labs may run for hours, so only give up on one that has gone quiet.
  update runs set status = 'failed', error = 'This lab went quiet.', finished_at = now()
    where status = 'running' and created_at < now() - interval '5 minutes'
      and not exists (select 1 from nodes where run_id = runs.id and greatest(nodes.created_at, nodes.finished_at) > now() - interval '5 minutes');
  if (select count(*) from runs where status = 'running') >= 10 then raise exception 'BUSY'; end if;
  if (select count(*) from runs where created_at > now() - interval '1 day') >= 250 then raise exception 'DAILY_LIMIT'; end if;
  insert into runs (question, max_cycles) values (q, cycles) returning * into r;
  insert into nodes (run_id, role, title, brief) values (r.id, 'director', 'Architect', q) returning * into n;
  return n;
end $$;

-- The spawn budget is now per role and per cycle, so a long-running lab never runs dry.
create or replace function spawn_nodes(pid uuid, kids jsonb, max_agents int) returns setof nodes language plpgsql as $$
declare p nodes; room int; made int; rnd int;
begin
  select * into p from nodes where id = pid;
  rnd := coalesce((kids->0->>'round')::int, p.round);
  perform 1 from runs where id = p.run_id for update;
  select greatest(0, max_agents - count(*)) into room from nodes
    where run_id = p.run_id and round = rnd and role = kids->0->>'role';
  return query
    insert into nodes (run_id, parent_id, role, depth, round, title, brief, state)
    select p.run_id, pid, k->>'role', p.depth + 1, rnd, k->>'title', k->>'brief', coalesce(k->'state', '{}')
    from jsonb_array_elements(kids) with ordinality as t(k, i)
    where i <= room order by i
    returning *;
  get diagnostics made = row_count;
  if made > 0 then update nodes set status = 'waiting', pending = made where id = pid; end if;
end $$;

revoke execute on function launch_run(text, int), add_tokens(uuid, bigint) from public, anon, authenticated;
grant execute on function launch_run(text, int), add_tokens(uuid, bigint) to service_role;
