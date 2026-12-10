-- Bring back agents whose worker died or whose wake-up call was lost.
alter table nodes add column claimed_at timestamptz, add column rescues int not null default 0;

create or replace function claim_node(nid uuid) returns setof nodes language sql as $$
  update nodes set status = 'running', claimed_at = clock_timestamp()
  where id = nid and (status = 'queued' or (status = 'waiting' and pending = 0))
    and exists (select 1 from runs where id = nodes.run_id and status = 'running')
  returning *;
$$;

create function rescue() returns setof uuid language sql as $$
  update nodes n set status = case when n.status = 'running' then 'queued' else n.status end, rescues = n.rescues + 1
  from runs r where r.id = n.run_id and r.status = 'running' and n.rescues < 6 and n.role not in ('tool', 'learner')
    and ((n.status = 'running' and n.claimed_at < now() - interval '3 minutes')
      or (n.status = 'queued' and n.created_at < now() - interval '1 minute')
      or (n.status = 'waiting' and n.pending = 0 and n.claimed_at < now() - interval '30 seconds'))
  returning n.id;
$$;
revoke execute on function rescue() from public, anon, authenticated;
grant execute on function rescue() to service_role;
