# ADR 0002: Durable execution in Postgres

Status: accepted, 10 December 2026.

## Decision

Postgres (Supabase) is the single source of truth. Run state lives in a private schema, `research`, that the public API roles cannot see. All state changes go through `public.rh_*` SQL functions. Each one runs in a single transaction and is executable by `service_role` only; `anon` and `authenticated` get no grants. The research worker and the API reach them through `supabase/functions/_shared/execution/supabase_store.ts`, which implements the `RunStore` port (`port.ts`).

A scheduled tick (pg_cron, every 10 seconds) runs recovery and, through pg_net, wakes the worker whenever runnable work exists. Workers also wake each other after they enqueue work. A run never depends on a browser being open.

## Tables (schema `research`)

| Table | Purpose | Notes |
| --- | --- | --- |
| `settings` | Live service limits: global and workspace daily USD, active runs per workspace, idempotency retention, max attempts, lease seconds, kill switch `accepting_runs` | One row |
| `workspaces` | `id`, `kind` (user, api), `owner_user` (unique, nullable), `daily_usd_micros` override, `created_at` | A website guest gets a personal workspace |
| `api_keys` | `id`, `workspace_id`, `prefix` (first 12 characters, shown), `hash` (sha-256 hex, unique), `name`, `created_at`, `last_used_at`, `revoked_at` | The raw key is shown once and never stored |
| `runs` | `id`, `workspace_id`, `request` jsonb, `request_hash`, `client`, `status`, `phase`, `cycle`, `research_outcome`, `report_completeness`, `stop_reason`, `stop_requested`, `limits` jsonb, `visibility` (default private), `summary`, `clarification` jsonb, timestamps, `deadline_at` | `request` is immutable (trigger). Check constraints on every enum |
| `idempotency` | `(workspace_id, key)` primary key, `request_hash`, `run_id`, `created_at`, `expires_at` | Expired rows stay as tombstones for one more retention window |
| `review_contracts` | `run_id` primary key, `contract` jsonb, `hash`, `frozen_at` | Insert once; updates and deletes blocked by trigger |
| `strategies` | `(run_id, version)` primary key, `strategy` jsonb, `reason` | Append-only |
| `jobs` | `id`, `run_id`, `key` (unique per run), `kind`, `cycle`, `payload`, `status` (queued, running, done, failed, cancelled), `attempt`, `lease_until`, `available_at`, `gate`, `then_spec` jsonb, `result`, `error`, timestamps | Index on runnable jobs |
| `events` | `id` bigserial, `run_id`, `at`, `type`, `phase`, `cycle`, `message`, `data` | Append-only; the cursor is `id` |
| `sources` | `(run_id, key)` primary key, `sid` ("S1"...), `title`, `year`, `url`, `doi`, `provider`, `kind`, `access`, `abstract`, `first_job` | `sid` assigned in first-seen order per run |
| `retrievals` | `id`, `run_id`, `job_id`, `provider`, `requested_provider`, `query`, `ok`, `count`, `error`, `at` | Every search, including failures |
| `candidates` | `(run_id, id)` primary key, `cycle`, `data` jsonb, `status` | |
| `reports` | `(run_id, revision)` primary key, `report` jsonb, `published_at` | Append-only revisions |
| `usage` | `id` bigserial, `run_id`, `workspace_id`, `job_id`, `kind` (model, search), `model`, `label`, `state` (reserved, settled, pending, released), `reserved_micros`, `actual_micros`, `input_tokens`, `output_tokens`, timestamps | The ledger. Spend = settled actual + reserved + pending |

Legacy public tables (`runs`, `nodes`, `papers`, `lab_versions`, `my_labs` in `public`) are untouched. Nothing in `research` is ever written to them, so private runs cannot leak into the public feed, replay or Realtime channel.

## Job state machine

A run is a set of jobs. The worker decides what comes next; the database makes each step atomic.

```
plan (cycle 0)
  -> explore x N (gate cN-explore)          one per specialist in the current strategy
       then -> synthesize (cN)
            -> review x M (gate cN-review)  one per candidate, M <= 3
                 then -> decide (cN)        no paid call
                      -> assemble           a candidate passed, or out of cycles or budget
                      -> adapt (cN)         new strategy version, then explore x N for cycle N+1
assemble                                     deterministic report, publish, terminal
```

- **Gates.** Jobs that share a `gate` are siblings. When the last sibling reaches `done` or `failed` (in `rh_complete_job` or `rh_fail_job`), the gate's `then_spec` is inserted exactly once (`on conflict (run_id, key) do nothing`). A failed explorer does not block synthesis.
- **Logical keys.** Every job has a stable key (`c2-review-C2.3`). Retries reuse it; enqueueing an existing key does nothing. Work is never blindly duplicated.
- **Leases and fencing.** Claiming sets `status = running`, increments `attempt` and sets `lease_until`. A job whose lease expired can be claimed again, which increments `attempt` again. Every worker write passes `(job_id, attempt)`. If the attempt is stale, the job is not `running`, or the run is terminal, the write is refused and returns false. The worker must then stop without side effects.
- **Retries.** `rh_fail_job` requeues with backoff while `attempt < max_job_attempts` and the error is retryable. Otherwise the job is `failed` (and releases its gate).

## Budget admission

`rh_reserve(job, attempt, kind, micros, ...)` locks the run row, then admits the reservation only if all of these hold:

- the fence is valid and the run is not stopping, cancelling or terminal,
- `now() < deadline_at`,
- run spend (settled + reserved + pending) + micros <= the run's `max_cost_usd`,
- for searches: the run's search count < `max_searches`,
- workspace spend today + micros <= the workspace daily allowance, and the same for the global daily allowance.

If not, it returns the reason. The worker then calls `requestStop` with `budget_limit` (or `deadline`) and finishes its job without the call. `rh_settle` turns a reservation into actual cost, releases it, or marks it pending when the outcome is unknown. Pending stays counted.

## Stopping, cancellation and deadlines

- `rh_request_stop(run, reason)`: if the run is terminal or already stopping, nothing happens. Otherwise it sets `stop_requested`, cancels queued jobs and enqueues `assemble` (key `assemble`, payload `{stop_reason}`). Running jobs may finish their current call; `rh_reserve` refuses them anything new.
- `rh_request_cancel(workspace, run)` does the same with `user_cancelled` and sets `status = cancelling`. Idempotent.
- `assemble` is deterministic and makes no paid calls, so it may run while a run is stopping or cancelling.
- `rh_publish_report(job, attempt, report, terminal)` inserts a report revision and, if terminal, moves the run to its final state only if it is not terminal yet. A cancelling run always ends `cancelled`. Completion and cancellation compete for the same row lock; only one wins.
- `rh_tick()` handles the rest:
  - runs past `deadline_at` get `requestStop(deadline)`;
  - runs stopping or cancelling for more than 90 seconds without a published report are forced terminal, with `report_completeness = none` and the latest partial report if one exists;
  - active runs with no queued or running jobs are failed with `internal_error`.

  It returns the count of runnable jobs.

## Identity and privacy

- The API authenticates either an API key (`Authorization: Bearer rh_live_...`, hashed and looked up) or a Supabase user JWT from the website, verified with `auth.getUser`. The workspace always comes from the verified credential, never from the request.
- Every read, event page, report, cancel and list is filtered by workspace. Another workspace's run returns `not_found`.
- Neither the internal `DIG_SECRET` nor the new `RH_WORKER_SECRET` is ever a customer credential.

## Where things run

| Piece | Runtime |
| --- | --- |
| `research-api` | Edge Function, `verify_jwt = false` (it does its own auth) |
| `research-worker` | Edge Function, `verify_jwt = false`, requires `x-worker-secret` |
| Scheduler | `pg_cron` every 10 seconds runs `select public.rh_cron()`, which runs `rh_tick()` and, if work is runnable, `net.http_post` to the worker with the secret from Vault (`rh_worker_url`, `rh_worker_secret`) |

Each worker invocation runs one job within its lease. If a stage cannot fit, it is split, not stretched.
