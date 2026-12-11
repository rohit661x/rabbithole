-- The private research service (docs/adr/0002). Nothing here is readable by anon or authenticated,
-- and nothing here is ever written to the legacy public tables. All writes go through public.rh_* functions.
-- Enum strings match packages/contracts exactly. Money is integer micro-dollars.

create schema if not exists research;

-- Blocks updates and deletes on append-only and insert-once tables.
create function research.append_only() returns trigger language plpgsql as $$
begin
  raise exception 'research.%: rows are append-only', tg_table_name using errcode = 'P0001';
end $$;

-- One row of live service limits. The seed matches SERVICE_DEFAULTS in packages/contracts/src/limits.ts.
create table research.settings (
  id boolean primary key default true check (id),
  accepting_runs boolean not null default true, -- kill switch for new runs
  workspace_daily_usd_micros bigint not null default 2000000 check (workspace_daily_usd_micros >= 0),
  global_daily_usd_micros bigint not null default 15000000 check (global_daily_usd_micros >= 0),
  max_active_runs_per_workspace int not null default 2 check (max_active_runs_per_workspace >= 0),
  idempotency_retention_hours int not null default 72 check (idempotency_retention_hours > 0),
  max_job_attempts int not null default 3 check (max_job_attempts >= 1),
  lease_seconds int not null default 150 check (lease_seconds > 0),
  stop_grace_seconds int not null default 90 check (stop_grace_seconds > 0), -- then tick forces a stopping run terminal
  updated_at timestamptz not null default now()
);
insert into research.settings default values;

create table research.workspaces (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('user','api')),
  owner_user uuid unique, -- auth.users id; no foreign key, so the schema loads without Supabase auth
  daily_usd_micros bigint check (daily_usd_micros >= 0), -- null = settings.workspace_daily_usd_micros
  created_at timestamptz not null default now()
);

create table research.api_keys (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references research.workspaces,
  prefix text not null check (char_length(prefix) between 4 and 16),
  hash text not null unique check (hash ~ '^[0-9a-f]{64}$'), -- sha-256 hex; the raw key is never stored
  name text not null default '' check (char_length(name) <= 80),
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
create index on research.api_keys (workspace_id, created_at);

create table research.runs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references research.workspaces,
  request jsonb not null,
  request_hash text not null check (request_hash ~ '^[0-9a-f]{64}$'),
  client text not null check (client in ('web','api','sdk','mcp')),
  status text not null default 'queued'
    check (status in ('queued','running','cancelling','completed','stopped','cancelled','failed')),
  phase text not null default 'planning'
    check (phase in ('planning','retrieving','synthesizing','reviewing','adapting','reporting','finished')),
  cycle int not null default 0 check (cycle >= 0),
  research_outcome text
    check (research_outcome in ('candidate_passed_checks','no_candidate_passed','insufficient_evidence','not_assessed')),
  report_completeness text not null default 'none' check (report_completeness in ('full','partial','none')),
  stop_reason text check (stop_reason in ('objective_met','cycle_limit','budget_limit','deadline','user_cancelled',
    'needs_clarification','policy_refusal','insufficient_evidence','provider_failure','internal_error')),
  stop_requested text check (stop_requested in ('objective_met','cycle_limit','budget_limit','deadline','user_cancelled',
    'needs_clarification','policy_refusal','insufficient_evidence','provider_failure','internal_error')),
  stop_requested_at timestamptz,
  limits jsonb not null check (
    jsonb_typeof(limits->'max_cost_usd') = 'string' and jsonb_typeof(limits->'max_duration_seconds') = 'number'
    and jsonb_typeof(limits->'max_cycles') = 'number' and jsonb_typeof(limits->'max_searches') = 'number'),
  max_cost_micros bigint not null check (max_cost_micros > 0), -- limits.max_cost_usd, for the budget check
  max_searches int not null check (max_searches > 0),
  visibility text not null default 'private' check (visibility in ('private','public')),
  summary text,
  clarification jsonb,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  deadline_at timestamptz not null,
  updated_at timestamptz not null default now(),
  -- terminal <=> finished, with a stop reason and an outcome
  check ((status in ('completed','stopped','cancelled','failed')) = (finished_at is not null)),
  check (status not in ('completed','stopped','cancelled','failed') or (stop_reason is not null and research_outcome is not null)),
  check (status <> 'cancelling' or stop_requested = 'user_cancelled'),
  check ((stop_requested is null) = (stop_requested_at is null))
);
create index on research.runs (workspace_id, created_at desc, id desc);
create index runs_active on research.runs (deadline_at) where status in ('queued','running','cancelling');

-- Immutable request, workspace and caps; status only moves forward; a terminal run never changes.
create function research.guard_run() returns trigger language plpgsql as $$
begin
  if new.id <> old.id or new.workspace_id <> old.workspace_id or new.request <> old.request
     or new.request_hash <> old.request_hash or new.limits <> old.limits or new.client <> old.client
     or new.max_cost_micros <> old.max_cost_micros or new.max_searches <> old.max_searches
     or new.created_at <> old.created_at or new.deadline_at <> old.deadline_at then
    raise exception 'research.runs: request, workspace and limits are immutable' using errcode = 'P0001';
  end if;
  if old.status in ('completed','stopped','cancelled','failed') then
    if row(new.status, new.phase, new.cycle, new.research_outcome, new.report_completeness, new.stop_reason,
           new.stop_requested, new.summary, new.clarification, new.finished_at, new.started_at)
       is distinct from
       row(old.status, old.phase, old.cycle, old.research_outcome, old.report_completeness, old.stop_reason,
           old.stop_requested, old.summary, old.clarification, old.finished_at, old.started_at) then
      raise exception 'research.runs: run % is terminal', old.id using errcode = 'P0001';
    end if;
  elsif new.status <> old.status and not (
       (old.status = 'queued' and new.status in ('running','cancelling','completed','stopped','failed'))
    or (old.status = 'running' and new.status in ('cancelling','completed','stopped','failed'))
    or (old.status = 'cancelling' and new.status = 'cancelled')) then
    raise exception 'research.runs: % -> % is not allowed', old.status, new.status using errcode = 'P0001';
  end if;
  new.updated_at := now();
  return new;
end $$;
create trigger guard_run before update on research.runs for each row execute function research.guard_run();
create trigger no_delete before delete on research.runs for each row execute function research.append_only();

create table research.idempotency (
  workspace_id uuid not null references research.workspaces,
  key text not null check (char_length(key) between 1 and 255),
  request_hash text not null,
  run_id uuid not null references research.runs,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null, -- after this the key answers idempotency_expired until tick deletes it
  primary key (workspace_id, key)
);
create index on research.idempotency (expires_at);

create table research.review_contracts (
  run_id uuid primary key references research.runs,
  contract jsonb not null,
  hash text not null check (char_length(hash) between 8 and 128),
  frozen_at timestamptz not null default now()
);

create table research.strategies (
  run_id uuid not null references research.runs,
  version int not null check (version >= 1),
  strategy jsonb not null,
  reason text,
  created_at timestamptz not null default now(),
  primary key (run_id, version)
);

create table research.jobs (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references research.runs,
  key text not null check (char_length(key) between 1 and 120),
  kind text not null check (kind in ('plan','explore','synthesize','review','decide','adapt','assemble')),
  cycle int not null default 0 check (cycle >= 0),
  payload jsonb not null default '{}',
  status text not null default 'queued' check (status in ('queued','running','done','failed','cancelled')),
  attempt int not null default 0 check (attempt >= 0), -- the fencing generation; the first claim makes it 1
  lease_until timestamptz,
  available_at timestamptz not null default now(),
  gate text, -- siblings share a gate; the last one to finish enqueues then_spec
  then_spec jsonb,
  result jsonb,
  error text,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  updated_at timestamptz not null default now(),
  unique (run_id, key),
  check (status <> 'running' or lease_until is not null)
);
create index jobs_queued on research.jobs (available_at) where status = 'queued';
create index jobs_leased on research.jobs (lease_until) where status = 'running';
create index on research.jobs (run_id, gate) where gate is not null;

create table research.events (
  id bigserial primary key, -- the cursor
  run_id uuid not null references research.runs,
  at timestamptz not null default clock_timestamp(),
  type text not null check (type in ('run.accepted','run.started','plan.ready','search.done','search.failed',
    'explore.done','candidates.proposed','review.done','strategy.revised','budget.reserved_denied',
    'run.cancel_requested','run.finished','job.retry','job.failed')),
  phase text not null check (phase in ('planning','retrieving','synthesizing','reviewing','adapting','reporting','finished')),
  cycle int not null default 0,
  message text not null check (char_length(message) <= 500),
  data jsonb not null default '{}' check (jsonb_typeof(data) = 'object')
);
create index on research.events (run_id, id);

create table research.sources (
  run_id uuid not null references research.runs,
  key text not null, -- bibliographic identity: doi:..., arxiv:..., an OpenAlex URL
  seq int not null check (seq >= 1),
  sid text not null, -- "S" || seq, assigned in first-seen order
  title text not null,
  year int,
  url text not null,
  doi text,
  provider text not null check (provider in ('arxiv','openalex','crossref','pubmed','datacite')),
  kind text not null check (kind in ('paper','dataset')),
  access text not null check (access in ('metadata','abstract','full_text')),
  abstract text not null default '',
  first_job uuid references research.jobs,
  created_at timestamptz not null default now(),
  primary key (run_id, key),
  unique (run_id, seq),
  unique (run_id, sid),
  check (sid = 'S' || seq)
);

create table research.retrievals (
  id bigserial primary key,
  run_id uuid not null references research.runs,
  job_id uuid references research.jobs,
  provider text not null check (provider in ('arxiv','openalex','crossref','pubmed','datacite')),
  requested_provider text not null check (requested_provider in ('arxiv','openalex','crossref','pubmed','datacite')),
  query text not null,
  ok boolean not null,
  count int not null default 0 check (count >= 0),
  error text,
  at timestamptz not null default now()
);
create index on research.retrievals (run_id, id);

create table research.candidates (
  run_id uuid not null references research.runs,
  id text not null check (char_length(id) between 1 and 40), -- "C1.1"
  cycle int not null check (cycle >= 0),
  data jsonb not null,
  status text not null default 'proposed' check (status in ('proposed','passed_checks','rejected','unassessed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (run_id, id)
);

-- A candidate can only be judged against a frozen review contract.
create function research.guard_candidate() returns trigger language plpgsql as $$
begin
  if new.status in ('passed_checks','rejected')
     and not exists (select 1 from research.review_contracts where run_id = new.run_id) then
    raise exception 'research.candidates: no frozen review contract for run %', new.run_id using errcode = 'P0001';
  end if;
  new.updated_at := now();
  return new;
end $$;
create trigger guard_candidate before insert or update on research.candidates
  for each row execute function research.guard_candidate();

create table research.reports (
  run_id uuid not null references research.runs,
  revision int not null check (revision >= 1),
  report jsonb not null,
  published_at timestamptz not null default now(),
  primary key (run_id, revision)
);

create table research.usage (
  id bigserial primary key,
  run_id uuid not null references research.runs,
  workspace_id uuid not null references research.workspaces,
  job_id uuid references research.jobs,
  attempt int,
  kind text not null check (kind in ('model','search')),
  model text,
  label text,
  state text not null default 'reserved' check (state in ('reserved','settled','pending','released')),
  reserved_micros bigint not null check (reserved_micros >= 0),
  actual_micros bigint check (actual_micros >= 0),
  input_tokens int not null default 0 check (input_tokens >= 0),
  output_tokens int not null default 0 check (output_tokens >= 0),
  created_at timestamptz not null default now(), -- the UTC day a cost belongs to
  settled_at timestamptz,
  check (state <> 'settled' or actual_micros is not null)
);
create index on research.usage (run_id);
create index on research.usage (workspace_id, created_at);
create index on research.usage (created_at);

-- Insert once (review contracts) or append only (the rest).
create trigger append_only before update or delete on research.review_contracts
  for each row execute function research.append_only();
create trigger append_only before update or delete on research.strategies
  for each row execute function research.append_only();
create trigger append_only before update or delete on research.reports
  for each row execute function research.append_only();
create trigger append_only before update or delete on research.events
  for each row execute function research.append_only();

-- Defence in depth: RLS on with no policies. The rh_* functions run as the table owner and are not affected.
alter table research.settings enable row level security;
alter table research.workspaces enable row level security;
alter table research.api_keys enable row level security;
alter table research.runs enable row level security;
alter table research.idempotency enable row level security;
alter table research.review_contracts enable row level security;
alter table research.strategies enable row level security;
alter table research.jobs enable row level security;
alter table research.events enable row level security;
alter table research.sources enable row level security;
alter table research.retrievals enable row level security;
alter table research.candidates enable row level security;
alter table research.reports enable row level security;
alter table research.usage enable row level security;

-- Only service_role may touch the schema. Guarded so the file also loads where these roles do not exist.
revoke all on schema research from public;
revoke all on all tables in schema research from public;
revoke all on all sequences in schema research from public;
revoke all on all functions in schema research from public;
do $$
declare r text;
begin
  foreach r in array array['anon','authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on schema research from %I', r);
      execute format('revoke all on all tables in schema research from %I', r);
      execute format('revoke all on all sequences in schema research from %I', r);
      execute format('revoke all on all functions in schema research from %I', r);
      execute format('alter default privileges in schema research revoke all on tables from %I', r);
      execute format('alter default privileges in schema research revoke all on sequences from %I', r);
      execute format('alter default privileges in schema research revoke all on functions from %I', r);
    end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant usage on schema research to service_role;
    grant all on all tables in schema research to service_role;
    grant all on all sequences in schema research to service_role;
  end if;
end $$;
