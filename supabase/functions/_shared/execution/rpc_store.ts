// RunStore over the public.rh_* Postgres functions (docs/adr/0002). Portable: no Deno or Node globals.
// The executor is `client.rpc` in production (supabase_store.ts) and a PGlite query in tests.
// Every function returns jsonb or a scalar, so rows arrive as plain JSON and only need light shaping here.
import type { Report, RunEvent, StopReason } from "../../../../packages/contracts/src/index.ts";
import type {
  CandidateRow,
  ClaimedJob,
  CreateRunResult,
  Fence,
  JobSpec,
  Json,
  Reservation,
  RunRow,
  RunState,
  RunStore,
  StoredSource,
} from "./port.ts";

/** Calls a Postgres function by name with named arguments and returns its result. Throws on a database error. */
export type Rpc = (fn: string, args: Record<string, unknown>) => Promise<unknown>;

const num = (v: unknown): number => (typeof v === "number" ? v : Number(v ?? 0));

/** Shapes a run_json() object into the port's RunRow (numbers may arrive as strings from some drivers). */
export function toRunRow(x: Json): RunRow {
  const u = x.usage ?? {};
  return {
    ...x,
    cycle: num(x.cycle),
    usage: {
      settled_micros: num(u.settled_micros),
      reserved_micros: num(u.reserved_micros),
      input_tokens: num(u.input_tokens),
      output_tokens: num(u.output_tokens),
      model_calls: num(u.model_calls),
      searches: num(u.searches),
      pending: u.pending === true,
    },
  } as RunRow;
}

const toClaimed = (x: Json): ClaimedJob => ({ ...x, cycle: num(x.cycle), attempt: num(x.attempt), run: toRunRow(x.run) });

const spec = (s: JobSpec): Json => ({
  key: s.key,
  kind: s.kind,
  cycle: s.cycle,
  payload: s.payload ?? {},
  gate: s.gate ?? null,
  then: s.then ? spec(s.then) : null,
});

export function rpcStore(rpc: Rpc): RunStore {
  const call = rpc;
  return {
    // ---- identity ----
    async workspaceForUser(user_id) {
      return (await call("rh_workspace_for_user", { p_user_id: user_id })) as string;
    },
    async workspaceForApiKey(key_hash) {
      return ((await call("rh_workspace_for_key", { p_key_hash: key_hash })) as string | null) ?? null;
    },
    async createApiKey(workspace_id, key) {
      return (await call("rh_create_api_key", { p_workspace_id: workspace_id, p_prefix: key.prefix, p_hash: key.hash, p_name: key.name })) as {
        id: string; prefix: string; name: string; created_at: string;
      };
    },
    async listApiKeys(workspace_id) {
      return ((await call("rh_list_api_keys", { p_workspace_id: workspace_id })) ?? []) as Awaited<ReturnType<RunStore["listApiKeys"]>>;
    },
    async revokeApiKey(workspace_id, key_id) {
      return (await call("rh_revoke_api_key", { p_workspace_id: workspace_id, p_key_id: key_id })) === true;
    },

    // ---- runs ----
    async createRun(input) {
      return (await call("rh_create_run", {
        p_workspace_id: input.workspace_id,
        p_idempotency_key: input.idempotency_key,
        p_request: input.request,
        p_request_hash: input.request_hash,
        p_client: input.client,
      })) as CreateRunResult;
    },
    async getRun(workspace_id, run_id) {
      const x = await call("rh_get_run", { p_workspace_id: workspace_id, p_run_id: run_id });
      return x ? toRunRow(x) : null;
    },
    async listRuns(workspace_id, opts) {
      const x = (await call("rh_list_runs", { p_workspace_id: workspace_id, p_limit: opts.limit, p_before: opts.before ?? null })) as Json[] | null;
      return (x ?? []).map(toRunRow);
    },
    async getReport(workspace_id, run_id) {
      return ((await call("rh_get_report", { p_workspace_id: workspace_id, p_run_id: run_id })) as Report | null) ?? null;
    },
    async events(workspace_id, run_id, after, limit) {
      const x = (await call("rh_events", { p_workspace_id: workspace_id, p_run_id: run_id, p_after: after, p_limit: limit })) as Json[] | null;
      return (x ?? []).map((e): RunEvent => ({ ...e, id: num(e.id), cycle: num(e.cycle) }));
    },
    async requestCancel(workspace_id, run_id) {
      const x = await call("rh_request_cancel", { p_workspace_id: workspace_id, p_run_id: run_id });
      return x ? toRunRow(x) : null;
    },

    // ---- worker ----
    async claim(limit, lease_seconds) {
      const x = (await call("rh_claim_jobs", { p_limit: limit, p_lease_seconds: lease_seconds })) as Json[] | null;
      return (x ?? []).map(toClaimed);
    },
    async claimOne(job_id, lease_seconds) {
      const x = await call("rh_claim_job", { p_job_id: job_id, p_lease_seconds: lease_seconds });
      return x ? toClaimed(x) : null;
    },
    async heartbeat(f, lease_seconds) {
      return (await call("rh_heartbeat", { p_job_id: f.job_id, p_attempt: f.attempt, p_lease_seconds: lease_seconds })) === true;
    },
    async reserve(f, r) {
      const x = (await call("rh_reserve", {
        p_job_id: f.job_id,
        p_attempt: f.attempt,
        p_kind: r.kind,
        p_micros: Math.ceil(r.micros),
        p_model: r.model ?? null,
        p_label: r.label ?? null,
      })) as Json;
      return x.ok ? { ok: true, reservation_id: num(x.reservation_id) } : ({ ok: false, reason: x.reason } as Reservation);
    },
    async settle(reservation_id, s) {
      const args = "uncertain" in s
        ? { p_outcome: "pending", p_micros: null, p_input_tokens: null, p_output_tokens: null }
        : "released" in s
        ? { p_outcome: "released", p_micros: null, p_input_tokens: null, p_output_tokens: null }
        : { p_outcome: "settled", p_micros: Math.ceil(s.micros), p_input_tokens: s.input_tokens, p_output_tokens: s.output_tokens };
      await call("rh_settle", { p_reservation_id: reservation_id, ...args });
    },
    /** Returns [] when fenced out: the stale worker must stop. */
    async recordRetrieval(f, retrieval, sources) {
      const x = (await call("rh_record_retrieval", {
        p_job_id: f.job_id,
        p_attempt: f.attempt,
        p_retrieval: { ...retrieval, at: retrieval.at ?? null },
        p_sources: sources,
      })) as Json[] | null;
      return (x ?? []).map((s): StoredSource => ({ ...s, year: s.year == null ? null : num(s.year) }));
    },
    async saveContract(f, contract, hash) {
      return (await call("rh_save_contract", { p_job_id: f.job_id, p_attempt: f.attempt, p_contract: contract, p_hash: hash })) === true;
    },
    async saveStrategy(f, version, strategy, reason) {
      return (await call("rh_save_strategy", { p_job_id: f.job_id, p_attempt: f.attempt, p_version: version, p_strategy: strategy, p_reason: reason })) === true;
    },
    async saveCandidates(f, candidates: CandidateRow[]) {
      return (await call("rh_save_candidates", { p_job_id: f.job_id, p_attempt: f.attempt, p_candidates: candidates })) === true;
    },
    async updateCandidate(f, candidate) {
      return (await call("rh_update_candidate", { p_job_id: f.job_id, p_attempt: f.attempt, p_candidate: candidate })) === true;
    },
    async readState(run_id) {
      const x = (await call("rh_read_state", { p_run_id: run_id })) as Json;
      if (!x) throw new Error(`run ${run_id} not found`);
      return {
        ...x,
        run: toRunRow(x.run),
        candidates: x.candidates.map((c: Json) => ({ ...c, cycle: num(c.cycle) })),
        strategies: x.strategies.map((s: Json) => ({ ...s, version: num(s.version) })),
        retrievals: x.retrievals.map((r: Json) => ({ ...r, count: num(r.count) })),
        latest_report_revision: num(x.latest_report_revision),
      } as RunState;
    },
    async complete(f, c) {
      return (await call("rh_complete_job", {
        p_job_id: f.job_id,
        p_attempt: f.attempt,
        p_result: c.result ?? null,
        p_enqueue: (c.enqueue ?? []).map(spec),
        p_phase: c.phase ?? null,
        p_cycle: c.cycle ?? null,
        p_summary: c.summary ?? null,
        p_events: (c.events ?? []).map((e) => ({ type: e.type, message: e.message, data: e.data ?? {} })),
      })) === true;
    },
    async fail(f, e) {
      return (await call("rh_fail_job", { p_job_id: f.job_id, p_attempt: f.attempt, p_error: e.error, p_retryable: e.retryable })) as
        "retrying" | "failed" | "fenced";
    },
    async requestStop(run_id, reason: StopReason, f?: Fence | null) {
      await call("rh_request_stop", { p_run_id: run_id, p_reason: reason, p_job_id: f?.job_id ?? null, p_attempt: f?.attempt ?? null });
    },
    /** A terminal publish also marks the publishing job done; a later complete() for it returns false. */
    async publish(f, p) {
      return (await call("rh_publish_report", { p_job_id: f.job_id, p_attempt: f.attempt, p_report: p.report, p_terminal: p.terminal ?? null })) === true;
    },
    async tick() {
      const x = (await call("rh_tick", {})) as Json;
      return { runnable: num(x.runnable), deadlined: num(x.deadlined), forced_terminal: num(x.forced_terminal) };
    },
  };
}
