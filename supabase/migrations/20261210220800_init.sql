create table runs (
  id uuid primary key default gen_random_uuid(),
  question text not null check (char_length(question) between 8 and 240),
  status text not null default 'running' check (status in ('running','survived','exhausted','failed')),
  round int not null default 1,
  finding jsonb,
  error text,
  featured boolean not null default false,
  created_at timestamptz not null default now(),
  finished_at timestamptz
);

create table nodes (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references runs on delete cascade,
  parent_id uuid references nodes on delete cascade,
  role text not null check (role in ('director','explorer','synthesizer','skeptic','tool')),
  depth int not null default 0,
  round int not null default 1,
  title text not null,
  brief text,
  status text not null default 'queued' check (status in ('queued','running','waiting','done','killed','failed')),
  pending int not null default 0,
  state jsonb not null default '{}',
  output jsonb,
  created_at timestamptz not null default clock_timestamp(),
  finished_at timestamptz
);
create index on nodes (run_id, created_at);
create index on nodes (parent_id);

create table papers (
  id bigint generated always as identity primary key,
  run_id uuid not null references runs on delete cascade,
  key text not null,
  title text not null,
  year int,
  url text not null,
  source text not null,
  abstract text,
  unique (run_id, key)
);

-- Everyone can watch. Nobody but the Edge Function can write.
alter table runs enable row level security;
alter table nodes enable row level security;
alter table papers enable row level security;
create policy "anyone can watch runs" on runs for select using (true);
create policy "anyone can watch nodes" on nodes for select using (true);
create policy "anyone can read papers" on papers for select using (true);
grant select on runs, nodes, papers to anon, authenticated;
grant all on runs, nodes, papers to service_role;

alter publication supabase_realtime add table runs, nodes;

-- Start a run, with global limits so a busy room cannot drain the budget.
create function launch_run(q text) returns nodes language plpgsql as $$
declare r runs; n nodes;
begin
  perform pg_advisory_xact_lock(42);
  update runs set status = 'failed', error = 'Timed out', finished_at = now()
    where status = 'running' and created_at < now() - interval '8 minutes';
  if (select count(*) from runs where status = 'running') >= 10 then
    raise exception 'BUSY';
  end if;
  if (select count(*) from runs where created_at > now() - interval '1 day') >= 250 then
    raise exception 'DAILY_LIMIT';
  end if;
  insert into runs (question) values (q) returning * into r;
  insert into nodes (run_id, role, title, brief) values (r.id, 'director', 'Director', q) returning * into n;
  return n;
end $$;

-- Exactly one worker may pick a node up: when queued, or when all its children have reported back.
create function claim_node(nid uuid) returns setof nodes language sql as $$
  update nodes set status = 'running'
  where id = nid and (status = 'queued' or (status = 'waiting' and pending = 0))
  returning *;
$$;

-- An agent spawns child agents, inside the run's agent budget, then waits for them.
create function spawn_nodes(pid uuid, kids jsonb, max_agents int) returns setof nodes language plpgsql as $$
declare p nodes; room int; made int;
begin
  select * into p from nodes where id = pid;
  perform 1 from runs where id = p.run_id for update;
  select greatest(0, max_agents - count(*)) into room from nodes where run_id = p.run_id and role <> 'tool';
  return query
    insert into nodes (run_id, parent_id, role, depth, round, title, brief, state)
    select p.run_id, pid, k->>'role', p.depth + 1, coalesce((k->>'round')::int, p.round),
           k->>'title', k->>'brief', coalesce(k->'state', '{}')
    from jsonb_array_elements(kids) with ordinality as t(k, i)
    where i <= room order by i
    returning *;
  get diagnostics made = row_count;
  if made > 0 then
    update nodes set status = 'waiting', pending = made where id = pid;
  end if;
end $$;

-- Finish a node. Returns the parent when this was the last child it was waiting for.
create function finish_node(nid uuid, st text, out_ jsonb) returns uuid language plpgsql as $$
declare p uuid; ready uuid;
begin
  update nodes set status = st, output = out_, finished_at = clock_timestamp()
    where id = nid and finished_at is null returning parent_id into p;
  if p is null then return null; end if;
  update nodes set pending = pending - 1 where id = p and status = 'waiting' and pending > 0
    returning case when pending = 0 then id end into ready;
  return ready;
end $$;

revoke execute on function launch_run(text), claim_node(uuid), spawn_nodes(uuid, jsonb, int), finish_node(uuid, text, jsonb) from public, anon, authenticated;
grant execute on function launch_run(text), claim_node(uuid), spawn_nodes(uuid, jsonb, int), finish_node(uuid, text, jsonb) to service_role;
