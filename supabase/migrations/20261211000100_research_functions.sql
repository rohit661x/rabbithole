-- The only way into schema research (docs/adr/0002). Each public.rh_* function is one transaction,
-- security definer, and executable by service_role only.
--
-- Locking rules, so concurrent workers cannot deadlock or double-act:
--   1. A run row is locked before any of its job rows.
--   2. Several runs are locked in id order.
--   3. Every write to a run's jobs, ledger, sources or reports happens under that run's row lock,
--      except heartbeat (one job row) and settle (one ledger row), which never wait on a run.
--   4. Daily allowances lock the workspace row, then the settings row, after the run.
-- Locks are FOR NO KEY UPDATE: they exclude each other and every UPDATE, but not foreign-key checks.

---------------------------------------------------------------------------------------------------
-- Internal helpers (schema research, not callable through the API).

create function research.is_terminal(s text) returns boolean language sql immutable as $$
  select s in ('completed','stopped','cancelled','failed')
$$;

-- ISO 8601 in UTC with milliseconds, like Date.prototype.toISOString, whatever the session time zone.
create function research.iso(t timestamptz) returns text language sql immutable as $$
  select to_char(t at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
$$;

-- "0.50" -> 500000. Mirrors toMicros in packages/contracts/src/limits.ts.
create function research.usd_micros(usd text) returns bigint language plpgsql immutable as $$
begin
  if usd is null or usd !~ '^\d+(\.\d{1,6})?$' then
    raise exception 'not a decimal USD amount: %', usd using errcode = '22023';
  end if;
  return (usd::numeric * 1000000)::bigint;
end $$;

-- Start of the current UTC day: daily allowances reset at 00:00 UTC.
create function research.utc_day_start() returns timestamptz language sql stable as $$
  select date_trunc('day', now() at time zone 'UTC') at time zone 'UTC'
$$;

-- What one ledger row counts toward spend. Reserved and pending stay counted until settled or released.
create function research.cost(state text, reserved bigint, actual bigint) returns bigint language sql immutable as $$
  select case state when 'settled' then actual when 'released' then 0 else reserved end
$$;

create function research.run_spend(p_run uuid) returns bigint language sql stable as $$
  select coalesce(sum(research.cost(state, reserved_micros, actual_micros)), 0)::bigint from research.usage where run_id = p_run
$$;

create function research.workspace_spend_today(p_ws uuid) returns bigint language sql stable as $$
  select coalesce(sum(research.cost(state, reserved_micros, actual_micros)), 0)::bigint
  from research.usage where workspace_id = p_ws and created_at >= research.utc_day_start()
$$;

create function research.global_spend_today() returns bigint language sql stable as $$
  select coalesce(sum(research.cost(state, reserved_micros, actual_micros)), 0)::bigint
  from research.usage where created_at >= research.utc_day_start()
$$;

-- A run as the port's RunRow, with its usage rolled up from the ledger.
create function research.run_json(r research.runs) returns jsonb language sql stable as $$
  select jsonb_build_object(
    'id', r.id, 'workspace_id', r.workspace_id, 'request', r.request, 'request_hash', r.request_hash,
    'client', r.client, 'status', r.status, 'phase', r.phase, 'cycle', r.cycle,
    'research_outcome', r.research_outcome, 'report_completeness', r.report_completeness,
    'stop_reason', r.stop_reason, 'stop_requested', r.stop_requested, 'limits', r.limits,
    'visibility', r.visibility, 'summary', r.summary, 'clarification', r.clarification,
    'created_at', research.iso(r.created_at), 'started_at', research.iso(r.started_at),
    'finished_at', research.iso(r.finished_at), 'deadline_at', research.iso(r.deadline_at),
    'usage', (
      select jsonb_build_object(
        'settled_micros', coalesce(sum(actual_micros) filter (where state = 'settled'), 0),
        'reserved_micros', coalesce(sum(reserved_micros) filter (where state in ('reserved','pending')), 0),
        'input_tokens', coalesce(sum(input_tokens), 0),
        'output_tokens', coalesce(sum(output_tokens), 0),
        'model_calls', count(*) filter (where kind = 'model' and state <> 'released'),
        'searches', count(*) filter (where kind = 'search' and state <> 'released'),
        'pending', coalesce(bool_or(state in ('reserved','pending')), false))
      from research.usage u where u.run_id = r.id))
$$;

create function research.add_event(p_run uuid, p_type text, p_message text, p_data jsonb default '{}') returns void
language sql as $$
  insert into research.events (run_id, type, phase, cycle, message, data)
  select r.id, p_type, r.phase, r.cycle, left(p_message, 500), coalesce(p_data, '{}') from research.runs r where r.id = p_run
$$;

-- Enqueue one JobSpec ({key, kind, cycle, payload, gate?, then?}). An existing key is left alone.
create function research.enqueue(p_run uuid, s jsonb) returns boolean language plpgsql as $$
begin
  if s is null or jsonb_typeof(s) <> 'object' or coalesce(s->>'key', '') = '' then
    raise exception 'job spec needs a key: %', s using errcode = '22023';
  end if;
  insert into research.jobs (run_id, key, kind, cycle, payload, gate, then_spec)
  values (p_run, s->>'key', s->>'kind', coalesce((s->>'cycle')::int, 0),
          coalesce(nullif(s->'payload', 'null'::jsonb), '{}'),
          nullif(s->>'gate', ''),
          case when jsonb_typeof(s->'then') = 'object' then s->'then' end)
  on conflict (run_id, key) do nothing;
  return found;
end $$;

-- The fence. Locks the run, then the job. Returns the job only if this attempt still holds it and the
-- run is not terminal; otherwise a row of nulls (check .id).
create function research.lock_fence(p_job uuid, p_attempt int) returns research.jobs language plpgsql as $$
declare j research.jobs; rid uuid;
begin
  select run_id into rid from research.jobs where id = p_job;
  if rid is null then return null; end if;
  perform 1 from research.runs where id = rid and not research.is_terminal(status) for no key update;
  if not found then return null; end if;
  select * into j from research.jobs where id = p_job for no key update;
  if j.status <> 'running' or j.attempt is distinct from p_attempt then return null; end if;
  return j;
end $$;

-- Fan-in. Called after job j reached done or failed, under the run lock. If no sibling is still queued or
-- running, enqueue the gate's then_spec; its stable key makes this happen at most once.
-- While a run winds down only an assemble may be enqueued.
create function research.release_gate(j research.jobs, stopping boolean) returns void language plpgsql as $$
begin
  if j.gate is null or j.then_spec is null then return; end if;
  if exists (select 1 from research.jobs where run_id = j.run_id and gate = j.gate and id <> j.id
             and status in ('queued','running')) then return; end if;
  if stopping and j.then_spec->>'kind' is distinct from 'assemble' then return; end if;
  perform research.enqueue(j.run_id, j.then_spec);
end $$;

-- Ask a locked, active run to wind down: queued work is cancelled and one assemble job is enqueued.
create function research.wind_down(p_run uuid, p_reason text) returns void language plpgsql as $$
declare r research.runs;
begin
  update research.runs set
    stop_requested = p_reason,
    stop_requested_at = coalesce(stop_requested_at, now()), -- a later cancel does not extend the grace period
    status = case when p_reason = 'user_cancelled' then 'cancelling' else status end
  where id = p_run returning * into r;
  update research.jobs set status = 'cancelled', lease_until = null, finished_at = now(), updated_at = now()
  where run_id = p_run and status = 'queued' and kind <> 'assemble';
  perform research.enqueue(p_run, jsonb_build_object('key', 'assemble', 'kind', 'assemble', 'cycle', r.cycle,
    'payload', jsonb_build_object('stop_reason', p_reason)));
  update research.jobs set payload = payload || jsonb_build_object('stop_reason', p_reason), updated_at = now()
  where run_id = p_run and key = 'assemble' and status = 'queued';
end $$;

-- Terminal state for a locked run that cannot finish on its own (stuck winding down, or orphaned).
-- A cancelling run always ends cancelled. The latest published revision, if any, stays the report.
create function research.force_terminal(p_run uuid, p_reason text) returns void language plpgsql as $$
declare r research.runs; reason text; st text; has_report boolean;
begin
  select * into r from research.runs where id = p_run;
  if r.status = 'cancelling' then
    st := 'cancelled'; reason := 'user_cancelled';
  else
    reason := coalesce(p_reason, r.stop_requested, 'internal_error');
    st := case when reason in ('internal_error','provider_failure') then 'failed' else 'stopped' end;
  end if;
  has_report := exists (select 1 from research.reports where run_id = p_run);
  update research.runs set
    status = st, stop_reason = reason, stop_requested = null, stop_requested_at = null,
    research_outcome = coalesce(research_outcome, 'not_assessed'),
    report_completeness = case when has_report then 'partial' else 'none' end,
    phase = 'finished', finished_at = now(),
    summary = case st
      when 'cancelled' then 'The run was cancelled before its final report was assembled.'
      when 'failed' then 'The run failed before its final report was assembled.'
      else 'The run stopped (' || replace(reason, '_', ' ') || ') before its final report was assembled.' end
  where id = p_run;
  update research.jobs set status = 'cancelled', lease_until = null, finished_at = now(), updated_at = now()
  where run_id = p_run and status in ('queued','running');
  perform research.add_event(p_run, 'run.finished', 'The run ended without a final report.',
    jsonb_build_object('status', st, 'stop_reason', reason, 'forced', true, 'has_report', has_report));
end $$;

-- Lease one job. The caller must already hold the run lock (rule 1). Returns the ClaimedJob or null.
create function research.claim_locked(p_job uuid, p_lease_seconds int, p_max_attempts int) returns jsonb
language plpgsql as $$
declare j research.jobs; r research.runs;
begin
  update research.jobs jj set
    status = 'running', attempt = attempt + 1, lease_until = now() + make_interval(secs => p_lease_seconds),
    started_at = coalesce(started_at, now()), updated_at = now()
  where jj.id = p_job
    and ((jj.status = 'queued' and jj.available_at <= now())
      or (jj.status = 'running' and jj.lease_until < now() and jj.attempt < p_max_attempts))
    and exists (select 1 from research.runs rr where rr.id = jj.run_id
                and rr.status in ('queued','running','cancelling')
                and (rr.stop_requested is null or jj.kind = 'assemble'))
  returning * into j;
  if j.id is null then return null; end if;
  -- the first claim of any job starts the run
  update research.runs set status = 'running', started_at = now() where id = j.run_id and status = 'queued';
  if found then perform research.add_event(j.run_id, 'run.started', 'Work started.'); end if;
  select * into r from research.runs where id = j.run_id;
  return jsonb_build_object('id', j.id, 'run_id', j.run_id, 'key', j.key, 'kind', j.kind, 'cycle', j.cycle,
    'payload', j.payload, 'attempt', j.attempt, 'lease_until', research.iso(j.lease_until), 'run', research.run_json(r));
end $$;

create function research.lease_secs(p int) returns int language sql stable as $$
  select greatest(10, least(900, coalesce(p, (select lease_seconds from research.settings))))
$$;

---------------------------------------------------------------------------------------------------
-- Identity (API side).

create function public.rh_workspace_for_user(p_user_id uuid) returns uuid
language plpgsql security definer set search_path = research, public as $$
declare ws uuid;
begin
  insert into research.workspaces (kind, owner_user) values ('user', p_user_id) on conflict (owner_user) do nothing;
  select id into ws from research.workspaces where owner_user = p_user_id;
  return ws;
end $$;

create function public.rh_workspace_for_key(p_key_hash text) returns uuid
language plpgsql security definer set search_path = research, public as $$
declare ws uuid;
begin
  -- touch last_used_at at most once a minute, so every API call is not a write
  update research.api_keys set last_used_at = now()
  where hash = p_key_hash and revoked_at is null and (last_used_at is null or last_used_at < now() - interval '1 minute');
  select workspace_id into ws from research.api_keys where hash = p_key_hash and revoked_at is null;
  return ws;
end $$;

create function public.rh_create_api_key(p_workspace_id uuid, p_prefix text, p_hash text, p_name text) returns jsonb
language plpgsql security definer set search_path = research, public as $$
declare k research.api_keys;
begin
  insert into research.api_keys (workspace_id, prefix, hash, name)
  values (p_workspace_id, p_prefix, p_hash, coalesce(p_name, '')) returning * into k;
  return jsonb_build_object('id', k.id, 'prefix', k.prefix, 'name', k.name, 'created_at', research.iso(k.created_at));
end $$;

create function public.rh_list_api_keys(p_workspace_id uuid) returns jsonb
language sql stable security definer set search_path = research, public as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', id, 'prefix', prefix, 'name', name,
    'created_at', research.iso(created_at), 'last_used_at', research.iso(last_used_at),
    'revoked_at', research.iso(revoked_at)) order by created_at desc, id), '[]')
  from research.api_keys where workspace_id = p_workspace_id
$$;

create function public.rh_revoke_api_key(p_workspace_id uuid, p_key_id uuid) returns boolean
language plpgsql security definer set search_path = research, public as $$
begin
  update research.api_keys set revoked_at = now() where id = p_key_id and workspace_id = p_workspace_id and revoked_at is null;
  return found;
end $$;

---------------------------------------------------------------------------------------------------
-- Runs (API side). Every read is scoped by workspace; another workspace's run is null.

create function public.rh_create_run(p_workspace_id uuid, p_idempotency_key text, p_request jsonb,
  p_request_hash text, p_client text) returns jsonb
language plpgsql security definer set search_path = research, public as $$
declare s research.settings; w research.workspaces; i research.idempotency; r research.runs; n int; allowance bigint;
begin
  -- One creation at a time per workspace: makes the idempotency lookup and the active-run count race-free.
  select * into w from research.workspaces where id = p_workspace_id for no key update;
  if w.id is null then raise exception 'unknown workspace %', p_workspace_id using errcode = 'P0002'; end if;
  select * into s from research.settings;

  -- A retry is answered before any limit, so it never fails just because the first attempt is now running.
  if p_idempotency_key is not null then
    select * into i from research.idempotency where workspace_id = p_workspace_id and key = p_idempotency_key;
    if i.run_id is not null then
      if i.expires_at <= now() then return jsonb_build_object('kind', 'idempotency_expired'); end if;
      if i.request_hash <> p_request_hash then return jsonb_build_object('kind', 'idempotency_conflict'); end if;
      return jsonb_build_object('kind', 'existing', 'run_id', i.run_id);
    end if;
  end if;

  if not s.accepting_runs then
    return jsonb_build_object('kind', 'rate_limited', 'message', 'Rabbithole is not accepting new runs right now. Try again later.');
  end if;
  allowance := coalesce(w.daily_usd_micros, s.workspace_daily_usd_micros);
  if research.workspace_spend_today(w.id) >= allowance then
    return jsonb_build_object('kind', 'quota_exceeded', 'message', 'This workspace has used its daily research allowance. It resets at 00:00 UTC.');
  end if;
  if research.global_spend_today() >= s.global_daily_usd_micros then
    return jsonb_build_object('kind', 'quota_exceeded', 'message', 'Rabbithole has used its daily research allowance. It resets at 00:00 UTC.');
  end if;
  select count(*) into n from research.runs where workspace_id = w.id and status in ('queued','running','cancelling');
  if n >= s.max_active_runs_per_workspace then
    return jsonb_build_object('kind', 'rate_limited', 'message',
      format('This workspace already has %s active runs. Wait for one to finish or cancel one.', n));
  end if;

  insert into research.runs (workspace_id, request, request_hash, client, limits, max_cost_micros, max_searches, deadline_at)
  values (w.id, p_request, p_request_hash, p_client, p_request->'budget',
          research.usd_micros(p_request->'budget'->>'max_cost_usd'), (p_request->'budget'->>'max_searches')::int,
          now() + make_interval(secs => (p_request->'budget'->>'max_duration_seconds')::int))
  returning * into r;
  if p_idempotency_key is not null then
    insert into research.idempotency (workspace_id, key, request_hash, run_id, expires_at)
    values (w.id, p_idempotency_key, p_request_hash, r.id, now() + make_interval(hours => s.idempotency_retention_hours));
  end if;
  perform research.enqueue(r.id, jsonb_build_object('key', 'plan', 'kind', 'plan', 'cycle', 0, 'payload', '{}'::jsonb));
  perform research.add_event(r.id, 'run.accepted', 'Run accepted.', jsonb_build_object('client', p_client));
  return jsonb_build_object('kind', 'created', 'run_id', r.id);
end $$;

create function public.rh_get_run(p_workspace_id uuid, p_run_id uuid) returns jsonb
language sql stable security definer set search_path = research, public as $$
  select research.run_json(r) from research.runs r where r.id = p_run_id and r.workspace_id = p_workspace_id
$$;

-- Newest first. p_before is the run_id of the last row of the previous page.
create function public.rh_list_runs(p_workspace_id uuid, p_limit int, p_before uuid) returns jsonb
language sql stable security definer set search_path = research, public as $$
  select coalesce(jsonb_agg(research.run_json(x) order by x.created_at desc, x.id desc), '[]')
  from (
    select r.* from research.runs r
    where r.workspace_id = p_workspace_id
      and (p_before is null or (r.created_at, r.id) < (
        select b.created_at, b.id from research.runs b where b.id = p_before and b.workspace_id = p_workspace_id))
    order by r.created_at desc, r.id desc
    limit greatest(1, least(coalesce(p_limit, 20), 100))
  ) x
$$;

create function public.rh_get_report(p_workspace_id uuid, p_run_id uuid) returns jsonb
language sql stable security definer set search_path = research, public as $$
  select rep.report from research.reports rep join research.runs r on r.id = rep.run_id
  where rep.run_id = p_run_id and r.workspace_id = p_workspace_id
  order by rep.revision desc limit 1
$$;

-- Events after the cursor. Null when the run is not in this workspace.
create function public.rh_events(p_workspace_id uuid, p_run_id uuid, p_after bigint, p_limit int) returns jsonb
language sql stable security definer set search_path = research, public as $$
  select case when not exists (select 1 from research.runs where id = p_run_id and workspace_id = p_workspace_id) then null
  else (
    select coalesce(jsonb_agg(jsonb_build_object('id', e.id, 'at', research.iso(e.at), 'type', e.type, 'phase', e.phase,
      'cycle', e.cycle, 'message', e.message, 'data', e.data) order by e.id), '[]')
    from (select * from research.events where run_id = p_run_id and id > coalesce(p_after, 0)
          order by id limit greatest(1, least(coalesce(p_limit, 100), 500))) e)
  end
$$;

-- Idempotent. A terminal or already cancelling run is returned unchanged.
create function public.rh_request_cancel(p_workspace_id uuid, p_run_id uuid) returns jsonb
language plpgsql security definer set search_path = research, public as $$
declare r research.runs;
begin
  select * into r from research.runs where id = p_run_id and workspace_id = p_workspace_id for no key update;
  if r.id is null then return null; end if;
  if not research.is_terminal(r.status) and r.status <> 'cancelling' then
    perform research.wind_down(r.id, 'user_cancelled');
    perform research.add_event(r.id, 'run.cancel_requested', 'Cancellation requested. No new work will start.');
    select * into r from research.runs where id = r.id;
  end if;
  return research.run_json(r);
end $$;

---------------------------------------------------------------------------------------------------
-- Worker side.

create function public.rh_claim_jobs(p_limit int, p_lease_seconds int) returns jsonb
language plpgsql security definer set search_path = research, public as $$
declare maxa int; secs int; ids uuid[]; jid uuid; c jsonb; out jsonb := '[]';
begin
  select max_job_attempts into maxa from research.settings;
  secs := research.lease_secs(p_lease_seconds);
  select array_agg(id order by available_at, created_at) into ids from (
    select j.id, j.available_at, j.created_at from research.jobs j join research.runs r on r.id = j.run_id
    where r.status in ('queued','running','cancelling') and (r.stop_requested is null or j.kind = 'assemble')
      and ((j.status = 'queued' and j.available_at <= now())
        or (j.status = 'running' and j.lease_until < now() and j.attempt < maxa))
    order by j.available_at, j.created_at
    limit greatest(1, least(coalesce(p_limit, 1), 20))) cand;
  if ids is null then return out; end if;
  -- rules 1 and 2: lock the runs, in id order, before touching their jobs
  perform 1 from research.runs where id in (select run_id from research.jobs where id = any(ids)) order by id for no key update;
  foreach jid in array ids loop
    c := research.claim_locked(jid, secs, maxa); -- re-checks under the lock; a job another worker took is skipped
    if c is not null then out := out || jsonb_build_array(c); end if;
  end loop;
  return out;
end $$;

create function public.rh_claim_job(p_job_id uuid, p_lease_seconds int) returns jsonb
language plpgsql security definer set search_path = research, public as $$
declare rid uuid; maxa int;
begin
  select max_job_attempts into maxa from research.settings;
  select run_id into rid from research.jobs where id = p_job_id;
  if rid is null then return null; end if;
  perform 1 from research.runs where id = rid for no key update;
  return research.claim_locked(p_job_id, research.lease_secs(p_lease_seconds), maxa);
end $$;

create function public.rh_heartbeat(p_job_id uuid, p_attempt int, p_lease_seconds int) returns boolean
language plpgsql security definer set search_path = research, public as $$
begin
  update research.jobs j set lease_until = now() + make_interval(secs => research.lease_secs(p_lease_seconds)), updated_at = now()
  where j.id = p_job_id and j.attempt = p_attempt and j.status = 'running'
    and exists (select 1 from research.runs r where r.id = j.run_id and not research.is_terminal(r.status));
  return found;
end $$;

-- Budget admission. Under the run lock (and the workspace and settings locks for the daily allowances),
-- so parallel workers are admitted one at a time and admitted spend never passes a cap.
create function public.rh_reserve(p_job_id uuid, p_attempt int, p_kind text, p_micros bigint, p_model text, p_label text)
returns jsonb
language plpgsql security definer set search_path = research, public as $$
declare j research.jobs; r research.runs; s research.settings; allowance bigint; searches int; uid bigint; reason text;
begin
  if p_kind is null or p_kind not in ('model','search') then raise exception 'kind must be model or search' using errcode = '22023'; end if;
  if p_micros is null or p_micros < 0 then raise exception 'micros must be zero or more' using errcode = '22023'; end if;
  j := research.lock_fence(p_job_id, p_attempt);
  if j.id is null then return jsonb_build_object('ok', false, 'reason', 'fenced'); end if;
  select * into r from research.runs where id = j.run_id;
  if r.stop_requested is not null or r.status = 'cancelling' then return jsonb_build_object('ok', false, 'reason', 'stopping'); end if;

  if now() >= r.deadline_at then
    reason := 'deadline';
  elsif research.run_spend(r.id) + p_micros > r.max_cost_micros then
    reason := 'budget_limit';
  else
    select count(*) into searches from research.usage where run_id = r.id and kind = 'search' and state <> 'released';
    if p_kind = 'search' and searches >= r.max_searches then reason := 'budget_limit'; end if;
  end if;
  if reason is null then
    select * into s from research.settings;
    select coalesce(w.daily_usd_micros, s.workspace_daily_usd_micros) into allowance
    from research.workspaces w where w.id = r.workspace_id for no key update;
    if research.workspace_spend_today(r.workspace_id) + p_micros > allowance then reason := 'quota_exceeded'; end if;
  end if;
  if reason is null then
    select * into s from research.settings for no key update;
    if research.global_spend_today() + p_micros > s.global_daily_usd_micros then reason := 'quota_exceeded'; end if;
  end if;
  if reason is not null then
    perform research.add_event(r.id, 'budget.reserved_denied', 'A ' || p_kind || ' call was not admitted (' || replace(reason, '_', ' ') || ').',
      jsonb_build_object('reason', reason, 'kind', p_kind, 'micros', p_micros, 'job', j.key));
    return jsonb_build_object('ok', false, 'reason', reason);
  end if;

  insert into research.usage (run_id, workspace_id, job_id, attempt, kind, model, label, reserved_micros)
  values (r.id, r.workspace_id, j.id, j.attempt, p_kind, p_model, p_label, p_micros) returning id into uid;
  return jsonb_build_object('ok', true, 'reservation_id', uid);
end $$;

-- Not fenced: a late response must still be reconciled. p_outcome: settled | pending | released.
-- settled and released are final; pending (outcome unknown) stays counted at the reserved amount.
create function public.rh_settle(p_reservation_id bigint, p_outcome text, p_micros bigint, p_input_tokens int, p_output_tokens int)
returns boolean
language plpgsql security definer set search_path = research, public as $$
begin
  if p_outcome = 'settled' then
    if p_micros is null or p_micros < 0 then raise exception 'micros must be zero or more' using errcode = '22023'; end if;
    update research.usage set state = 'settled', actual_micros = p_micros, input_tokens = coalesce(p_input_tokens, 0),
      output_tokens = coalesce(p_output_tokens, 0), settled_at = now()
    where id = p_reservation_id and state in ('reserved','pending');
  elsif p_outcome = 'pending' then
    update research.usage set state = 'pending' where id = p_reservation_id and state = 'reserved';
  elsif p_outcome = 'released' then
    update research.usage set state = 'released', actual_micros = 0, settled_at = now()
    where id = p_reservation_id and state in ('reserved','pending');
  else
    raise exception 'outcome must be settled, pending or released' using errcode = '22023';
  end if;
  return found;
end $$;

-- Records one search (including failures) and its results. Each new source gets the next S# for the run;
-- a source seen before keeps its id, and is upgraded if this result shows more of it.
-- Returns the stored sources in input order, or null when fenced out.
create function public.rh_record_retrieval(p_job_id uuid, p_attempt int, p_retrieval jsonb, p_sources jsonb) returns jsonb
language plpgsql security definer set search_path = research, public as $$
declare j research.jobs; n int; src jsonb; st research.sources; seen text[] := '{}'; out jsonb := '[]';
begin
  j := research.lock_fence(p_job_id, p_attempt);
  if j.id is null then return null; end if;
  insert into research.retrievals (run_id, job_id, provider, requested_provider, query, ok, count, error, at)
  values (j.run_id, j.id, p_retrieval->>'provider', coalesce(p_retrieval->>'requested_provider', p_retrieval->>'provider'),
          coalesce(p_retrieval->>'query', ''), coalesce((p_retrieval->>'ok')::boolean, false),
          coalesce((p_retrieval->>'count')::int, 0), p_retrieval->>'error',
          coalesce((p_retrieval->>'at')::timestamptz, now()));
  select coalesce(max(seq), 0) into n from research.sources where run_id = j.run_id; -- safe: the run is locked
  for src in select value from jsonb_array_elements(coalesce(p_sources, '[]')) loop
    if src->>'key' = any(seen) then continue; end if;
    seen := seen || (src->>'key');
    select * into st from research.sources where run_id = j.run_id and key = src->>'key';
    if st.key is null then
      n := n + 1;
      insert into research.sources (run_id, key, seq, sid, title, year, url, doi, provider, kind, access, abstract, first_job)
      values (j.run_id, src->>'key', n, 'S' || n, src->>'title', (src->>'year')::int, src->>'url', src->>'doi',
              src->>'provider', coalesce(src->>'kind', 'paper'), coalesce(src->>'access', 'metadata'),
              coalesce(src->>'abstract', ''), j.id)
      returning * into st;
    elsif array_position(array['metadata','abstract','full_text'], src->>'access')
          > array_position(array['metadata','abstract','full_text'], st.access) then
      update research.sources set access = src->>'access', abstract = coalesce(src->>'abstract', '')
      where run_id = j.run_id and key = st.key returning * into st;
    end if;
    out := out || jsonb_build_array(jsonb_build_object('id', st.sid, 'key', st.key, 'title', st.title, 'year', st.year,
      'url', st.url, 'doi', st.doi, 'provider', st.provider, 'kind', st.kind, 'access', st.access, 'abstract', st.abstract));
  end loop;
  return out;
end $$;

-- Freeze the review contract. Insert once; the same hash again is a harmless retry, a different one is refused.
create function public.rh_save_contract(p_job_id uuid, p_attempt int, p_contract jsonb, p_hash text) returns boolean
language plpgsql security definer set search_path = research, public as $$
declare j research.jobs;
begin
  j := research.lock_fence(p_job_id, p_attempt);
  if j.id is null then return false; end if;
  insert into research.review_contracts (run_id, contract, hash) values (j.run_id, p_contract, p_hash) on conflict (run_id) do nothing;
  if found then return true; end if;
  return exists (select 1 from research.review_contracts where run_id = j.run_id and hash = p_hash);
end $$;

-- Append a strategy version. Re-saving the identical version is a harmless retry; changing it is refused.
create function public.rh_save_strategy(p_job_id uuid, p_attempt int, p_version int, p_strategy jsonb, p_reason text) returns boolean
language plpgsql security definer set search_path = research, public as $$
declare j research.jobs;
begin
  j := research.lock_fence(p_job_id, p_attempt);
  if j.id is null then return false; end if;
  insert into research.strategies (run_id, version, strategy, reason) values (j.run_id, p_version, p_strategy, p_reason)
  on conflict (run_id, version) do nothing;
  if found then return true; end if;
  return exists (select 1 from research.strategies where run_id = j.run_id and version = p_version and strategy = p_strategy);
end $$;

-- Proposed candidates. A retry may replace a candidate that has not been reviewed yet, never a reviewed one.
create function public.rh_save_candidates(p_job_id uuid, p_attempt int, p_candidates jsonb) returns boolean
language plpgsql security definer set search_path = research, public as $$
declare j research.jobs; c jsonb;
begin
  j := research.lock_fence(p_job_id, p_attempt);
  if j.id is null then return false; end if;
  for c in select value from jsonb_array_elements(coalesce(p_candidates, '[]')) loop
    insert into research.candidates (run_id, id, cycle, data, status)
    values (j.run_id, c->>'id', coalesce((c->>'cycle')::int, j.cycle), coalesce(c->'data', '{}'), coalesce(c->>'status', 'proposed'))
    on conflict (run_id, id) do update set cycle = excluded.cycle, data = excluded.data, status = excluded.status
    where research.candidates.status = 'proposed';
  end loop;
  return true;
end $$;

create function public.rh_update_candidate(p_job_id uuid, p_attempt int, p_candidate jsonb) returns boolean
language plpgsql security definer set search_path = research, public as $$
declare j research.jobs;
begin
  j := research.lock_fence(p_job_id, p_attempt);
  if j.id is null then return false; end if;
  insert into research.candidates (run_id, id, cycle, data, status)
  values (j.run_id, p_candidate->>'id', coalesce((p_candidate->>'cycle')::int, j.cycle), coalesce(p_candidate->'data', '{}'),
          coalesce(p_candidate->>'status', 'proposed'))
  on conflict (run_id, id) do update set cycle = excluded.cycle, data = excluded.data, status = excluded.status;
  return true;
end $$;

create function public.rh_read_state(p_run_id uuid) returns jsonb
language sql stable security definer set search_path = research, public as $$
  select jsonb_build_object(
    'run', research.run_json(r),
    'contract', (select jsonb_build_object('hash', c.hash, 'contract', c.contract) from research.review_contracts c where c.run_id = r.id),
    'strategies', (select coalesce(jsonb_agg(jsonb_build_object('version', version, 'strategy', strategy, 'reason', reason) order by version), '[]')
                   from research.strategies where run_id = r.id),
    'candidates', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'cycle', cycle, 'data', data, 'status', status) order by cycle, created_at, id), '[]')
                   from research.candidates where run_id = r.id),
    'sources', (select coalesce(jsonb_agg(jsonb_build_object('id', sid, 'key', key, 'title', title, 'year', year, 'url', url, 'doi', doi,
                  'provider', provider, 'kind', kind, 'access', access, 'abstract', abstract) order by seq), '[]')
                from research.sources where run_id = r.id),
    'retrievals', (select coalesce(jsonb_agg(jsonb_build_object('provider', provider, 'requested_provider', requested_provider,
                  'query', query, 'ok', ok, 'count', count, 'error', error, 'at', research.iso(at)) order by id), '[]')
                   from research.retrievals where run_id = r.id),
    'jobs', (select coalesce(jsonb_agg(jsonb_build_object('key', key, 'kind', kind, 'cycle', cycle, 'status', status,
               'result', result, 'error', error) order by created_at, key), '[]')
             from research.jobs where run_id = r.id),
    'latest_report_revision', (select coalesce(max(revision), 0) from research.reports where run_id = r.id))
  from research.runs r where r.id = p_run_id
$$;

-- Finish a job and, atomically, enqueue its follow-ups, release its gate, patch phase/cycle/summary and append events.
-- While the run winds down the result is still recorded, but nothing new is enqueued except an assemble.
create function public.rh_complete_job(p_job_id uuid, p_attempt int, p_result jsonb, p_enqueue jsonb,
  p_phase text, p_cycle int, p_summary text, p_events jsonb) returns boolean
language plpgsql security definer set search_path = research, public as $$
declare j research.jobs; r research.runs; stopping boolean; spec jsonb; e jsonb;
begin
  j := research.lock_fence(p_job_id, p_attempt);
  if j.id is null then return false; end if;
  select * into r from research.runs where id = j.run_id;
  stopping := r.stop_requested is not null or r.status = 'cancelling';
  update research.jobs set status = 'done', result = p_result, error = null, lease_until = null, finished_at = now(), updated_at = now()
  where id = j.id;
  if not stopping or j.kind = 'assemble' then
    update research.runs set phase = coalesce(p_phase, phase), cycle = coalesce(p_cycle, cycle), summary = coalesce(p_summary, summary)
    where id = r.id;
  end if;
  for spec in select value from jsonb_array_elements(coalesce(p_enqueue, '[]')) loop
    if not stopping or spec->>'kind' = 'assemble' then perform research.enqueue(r.id, spec); end if;
  end loop;
  perform research.release_gate(j, stopping);
  for e in select value from jsonb_array_elements(coalesce(p_events, '[]')) loop
    perform research.add_event(r.id, e->>'type', coalesce(e->>'message', ''), coalesce(nullif(e->'data', 'null'::jsonb), '{}'));
  end loop;
  return true;
end $$;

-- Bounded retry with backoff (5 s, 10 s, ... up to 60 s). A job out of attempts, or not retryable, fails,
-- which still releases its gate. A winding-down run retries only its assemble.
create function public.rh_fail_job(p_job_id uuid, p_attempt int, p_error text, p_retryable boolean) returns text
language plpgsql security definer set search_path = research, public as $$
declare j research.jobs; r research.runs; stopping boolean; maxa int;
begin
  j := research.lock_fence(p_job_id, p_attempt);
  if j.id is null then return 'fenced'; end if;
  select * into r from research.runs where id = j.run_id;
  select max_job_attempts into maxa from research.settings;
  stopping := r.stop_requested is not null or r.status = 'cancelling';
  if coalesce(p_retryable, false) and j.attempt < maxa and (not stopping or j.kind = 'assemble') then
    update research.jobs set status = 'queued', lease_until = null, error = left(p_error, 2000), updated_at = now(),
      available_at = now() + make_interval(secs => least(60, 5 * power(2, j.attempt - 1)::int))
    where id = j.id;
    perform research.add_event(r.id, 'job.retry', 'A step failed and will be retried.',
      jsonb_build_object('job', j.key, 'attempt', j.attempt, 'error', left(p_error, 300)));
    return 'retrying';
  end if;
  update research.jobs set status = 'failed', lease_until = null, error = left(p_error, 2000), finished_at = now(), updated_at = now()
  where id = j.id;
  perform research.add_event(r.id, 'job.failed', 'A step failed.',
    jsonb_build_object('job', j.key, 'attempt', j.attempt, 'error', left(p_error, 300)));
  perform research.release_gate(j, stopping);
  return 'failed';
end $$;

-- Wind a run down. No-op if it is terminal or already winding down, or if the caller's fence is stale.
create function public.rh_request_stop(p_run_id uuid, p_reason text, p_job_id uuid, p_attempt int) returns boolean
language plpgsql security definer set search_path = research, public as $$
declare j research.jobs; r research.runs;
begin
  if p_job_id is not null then
    j := research.lock_fence(p_job_id, p_attempt);
    if j.id is null or j.run_id <> p_run_id then return false; end if;
  end if;
  select * into r from research.runs where id = p_run_id for no key update;
  if r.id is null or research.is_terminal(r.status) or r.stop_requested is not null then return false; end if;
  perform research.wind_down(r.id, p_reason);
  if p_reason = 'user_cancelled' then
    perform research.add_event(r.id, 'run.cancel_requested', 'Cancellation requested. No new work will start.');
  end if;
  return true;
end $$;

-- Publish a report revision; if p_terminal is given, also end the run, in the same transaction.
-- Completion and cancellation meet on the run lock: a cancelling run always ends cancelled, and a run
-- that is already terminal refuses (the fence), so a late worker can neither revive nor overwrite it.
-- A terminal publish also finishes the publishing job, so the worker's later complete() returns false.
create function public.rh_publish_report(p_job_id uuid, p_attempt int, p_report jsonb, p_terminal jsonb) returns boolean
language plpgsql security definer set search_path = research, public as $$
declare j research.jobs; r research.runs; rev int; st text; reason text; completeness text; outcome text; rep jsonb := p_report;
begin
  j := research.lock_fence(p_job_id, p_attempt);
  if j.id is null then return false; end if;
  select * into r from research.runs where id = j.run_id;
  if rep->>'run_id' is distinct from r.id::text then
    raise exception 'report.run_id does not match the run' using errcode = '22023';
  end if;
  select coalesce(max(revision), 0) + 1 into rev from research.reports where run_id = r.id;
  rep := jsonb_set(rep, '{revision}', to_jsonb(rev));

  if p_terminal is not null and jsonb_typeof(p_terminal) = 'object' then
    st := p_terminal->>'status';
    reason := p_terminal->>'stop_reason';
    completeness := p_terminal->>'completeness';
    outcome := p_terminal->>'outcome';
    if not coalesce(research.is_terminal(st), false) then
      raise exception 'terminal status must be completed, stopped, cancelled or failed, not %', st using errcode = '22023';
    end if;
    if r.status = 'cancelling' then st := 'cancelled'; reason := 'user_cancelled'; end if;
    if st <> 'completed' and completeness = 'full' then completeness := 'partial'; end if;
    -- the report's execution block states the run's final facts
    if jsonb_typeof(rep->'execution') = 'object' then
      rep := jsonb_set(rep, '{execution}', (rep->'execution') ||
        jsonb_build_object('status', st, 'stop_reason', reason, 'completeness', completeness));
    end if;
  end if;

  insert into research.reports (run_id, revision, report) values (r.id, rev, rep);
  if st is null then return true; end if;

  update research.runs set status = st, stop_reason = reason, research_outcome = outcome, report_completeness = completeness,
    stop_requested = null, stop_requested_at = null, phase = 'finished', finished_at = now(),
    summary = coalesce(p_terminal->>'summary', summary),
    clarification = nullif(p_terminal->'clarification', 'null'::jsonb)
  where id = r.id;
  update research.jobs set status = 'done', result = jsonb_build_object('published_revision', rev), lease_until = null,
    finished_at = now(), updated_at = now()
  where id = j.id;
  update research.jobs set status = 'cancelled', lease_until = null, finished_at = now(), updated_at = now()
  where run_id = r.id and status in ('queued','running');
  perform research.add_event(r.id, 'run.finished', coalesce(p_terminal->>'summary', 'The run finished.'),
    jsonb_build_object('status', st, 'stop_reason', reason, 'outcome', outcome, 'completeness', completeness, 'revision', rev));
  return true;
end $$;

-- Recovery, run by the scheduler every 10 seconds. Skips runs another transaction holds; the next tick gets them.
create function public.rh_tick() returns jsonb
language plpgsql security definer set search_path = research, public as $$
declare s research.settings; rid uuid; r research.runs; jr research.jobs; deadlined int := 0; forced int := 0; runnable int;
begin
  select * into s from research.settings;

  -- 1. Deadlines: wind the run down (an assemble still publishes what exists).
  for rid in select id from research.runs where status in ('queued','running') and stop_requested is null and deadline_at <= now()
             order by id for no key update skip locked loop
    select * into r from research.runs where id = rid;
    if r.stop_requested is null and r.status in ('queued','running') then
      perform research.wind_down(rid, 'deadline');
      deadlined := deadlined + 1;
    end if;
  end loop;

  -- 2. Abandoned leases: out of attempts -> failed (releasing its gate); on a winding-down run -> cancelled.
  for rid in select id from research.runs rr where status in ('queued','running','cancelling') and exists (
               select 1 from research.jobs j where j.run_id = rr.id and j.status = 'running' and j.lease_until < now()
               and (j.attempt >= s.max_job_attempts or (rr.stop_requested is not null and j.kind <> 'assemble')))
             order by id for no key update skip locked loop
    select * into r from research.runs where id = rid;
    for jr in update research.jobs set
                status = case when r.stop_requested is not null and kind <> 'assemble' then 'cancelled' else 'failed' end,
                error = coalesce(error, 'The worker stopped responding.'), lease_until = null, finished_at = now(), updated_at = now()
              where run_id = rid and status = 'running' and lease_until < now()
                and (attempt >= s.max_job_attempts or (r.stop_requested is not null and kind <> 'assemble'))
              returning * loop
      if jr.status = 'failed' then
        perform research.add_event(rid, 'job.failed', 'A step stopped responding and ran out of attempts.',
          jsonb_build_object('job', jr.key, 'attempt', jr.attempt));
        perform research.release_gate(jr, r.stop_requested is not null or r.status = 'cancelling');
      end if;
    end loop;
  end loop;

  -- 3. Stuck winding down past the grace period: forced terminal.
  for rid in select id from research.runs where status in ('queued','running','cancelling')
               and stop_requested_at < now() - make_interval(secs => s.stop_grace_seconds)
             order by id for no key update skip locked loop
    perform research.force_terminal(rid, null);
    forced := forced + 1;
  end loop;

  -- 4. Orphans: active, but nothing queued or running. Re-checked under the run lock. A job that finished in
  -- the last 30 seconds gives its worker time to follow a permanent failure with requestStop(reason).
  for rid in select id from research.runs rr where status in ('queued','running','cancelling')
               and not exists (select 1 from research.jobs j where j.run_id = rr.id
                               and (j.status in ('queued','running') or j.finished_at > now() - interval '30 seconds'))
             order by id for no key update skip locked loop
    if not exists (select 1 from research.jobs where run_id = rid
                   and (status in ('queued','running') or finished_at > now() - interval '30 seconds')) then
      perform research.force_terminal(rid, 'internal_error');
      forced := forced + 1;
    end if;
  end loop;

  -- 5. Reservations whose worker is long gone: the outcome is unknown, so they stay counted as pending.
  update research.usage set state = 'pending'
  where state = 'reserved' and created_at < now() - make_interval(secs => 2 * s.lease_seconds);

  -- 6. Idempotency tombstones are kept for one more retention window after expiry.
  delete from research.idempotency where expires_at < now() - make_interval(hours => s.idempotency_retention_hours);

  select count(*) into runnable from research.jobs j join research.runs rr on rr.id = j.run_id
  where rr.status in ('queued','running','cancelling') and (rr.stop_requested is null or j.kind = 'assemble')
    and ((j.status = 'queued' and j.available_at <= now())
      or (j.status = 'running' and j.lease_until < now() and j.attempt < s.max_job_attempts));
  return jsonb_build_object('runnable', runnable, 'deadlined', deadlined, 'forced_terminal', forced);
end $$;

---------------------------------------------------------------------------------------------------
-- Privileges: service_role only. Helpers in schema research are not executable by anyone else either.

do $$
declare f regprocedure;
begin
  for f in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where (n.nspname = 'public' and p.proname like 'rh\_%') or n.nspname = 'research' loop
    execute format('revoke all on function %s from public', f);
    if exists (select 1 from pg_roles where rolname = 'anon') then
      execute format('revoke all on function %s from anon, authenticated', f);
    end if;
    if exists (select 1 from pg_roles where rolname = 'service_role') then
      execute format('grant execute on function %s to service_role', f);
    end if;
  end loop;
end $$;
