// An in-memory RunStore with just the API-side behaviour, for router and MCP tests.
// Worker-side methods throw: the API must never call them.
import type { CreateRunResult, RunRow, RunStore } from "../../supabase/functions/_shared/execution/port.ts";
import type { Report, RunEvent } from "../../packages/contracts/src/index.ts";

export interface FakeKey { id: string; workspace_id: string; prefix: string; hash: string; name: string; created_at: string; last_used_at: string | null; revoked_at: string | null }

let seq = 0;
const uuid = () => crypto.randomUUID();
const now = () => new Date(Date.UTC(2026, 11, 10, 20, 0, seq++)).toISOString();

export class FakeStore implements RunStore {
  runs = new Map<string, RunRow>();
  reports = new Map<string, Report>();
  events_ = new Map<string, RunEvent[]>();
  keys: FakeKey[] = [];
  idem = new Map<string, { hash: string; run_id: string; expired?: boolean }>();
  userWorkspaces = new Map<string, string>();
  apiKeyWorkspaces = new Map<string, string>(); // hash -> workspace
  next: CreateRunResult | null = null; // force the next createRun outcome
  calls: string[] = [];

  async workspaceForUser(user_id: string) {
    this.calls.push(`workspaceForUser:${user_id}`);
    if (!this.userWorkspaces.has(user_id)) this.userWorkspaces.set(user_id, uuid());
    return this.userWorkspaces.get(user_id)!;
  }
  async workspaceForApiKey(hash: string) {
    this.calls.push("workspaceForApiKey");
    const direct = this.apiKeyWorkspaces.get(hash);
    if (direct) return direct;
    const k = this.keys.find((x) => x.hash === hash && !x.revoked_at);
    if (!k) return null;
    k.last_used_at = now();
    return k.workspace_id;
  }
  async createApiKey(workspace_id: string, key: { prefix: string; hash: string; name: string }) {
    const k: FakeKey = { id: uuid(), workspace_id, ...key, created_at: now(), last_used_at: null, revoked_at: null };
    this.keys.push(k);
    return { id: k.id, prefix: k.prefix, name: k.name, created_at: k.created_at };
  }
  async listApiKeys(workspace_id: string) {
    return this.keys.filter((k) => k.workspace_id === workspace_id).map(({ id, prefix, name, created_at, last_used_at, revoked_at }) => ({ id, prefix, name, created_at, last_used_at, revoked_at }));
  }
  async revokeApiKey(workspace_id: string, key_id: string) {
    const k = this.keys.find((x) => x.id === key_id && x.workspace_id === workspace_id && !x.revoked_at);
    if (!k) return false;
    k.revoked_at = now();
    return true;
  }

  async createRun(input: Parameters<RunStore["createRun"]>[0]): Promise<CreateRunResult> {
    this.calls.push(`createRun:${input.client}:${input.idempotency_key}`);
    if (this.next) { const n = this.next; this.next = null; return n; }
    if (input.idempotency_key) {
      const k = `${input.workspace_id}:${input.idempotency_key}`;
      const prev = this.idem.get(k);
      if (prev?.expired) return { kind: "idempotency_expired" };
      if (prev) return prev.hash === input.request_hash ? { kind: "existing", run_id: prev.run_id } : { kind: "idempotency_conflict" };
    }
    const id = uuid();
    this.runs.set(id, makeRow({ id, workspace_id: input.workspace_id, request: input.request, request_hash: input.request_hash, client: input.client }));
    this.events_.set(id, [{ id: 1, at: now(), type: "run.accepted", phase: "planning", cycle: 0, message: "Accepted", data: {} }]);
    if (input.idempotency_key) this.idem.set(`${input.workspace_id}:${input.idempotency_key}`, { hash: input.request_hash, run_id: id });
    return { kind: "created", run_id: id };
  }
  async getRun(workspace_id: string, run_id: string) {
    const r = this.runs.get(run_id);
    return r && r.workspace_id === workspace_id ? structuredClone(r) : null;
  }
  /** Like rh_list_runs: `before` is a run id; rows created before that run, newest first. An unknown id matches nothing. */
  async listRuns(workspace_id: string, opts: { limit: number; before?: string | null }) {
    const pivot = opts.before ? this.runs.get(opts.before) : null;
    if (opts.before && (!pivot || pivot.workspace_id !== workspace_id)) return [];
    return [...this.runs.values()]
      .filter((r) => r.workspace_id === workspace_id && (!pivot || r.created_at < pivot.created_at))
      .sort((a, b) => (a.created_at < b.created_at ? 1 : -1))
      .slice(0, opts.limit);
  }
  async getReport(workspace_id: string, run_id: string) {
    return (await this.getRun(workspace_id, run_id)) ? this.reports.get(run_id) ?? null : null;
  }
  async events(workspace_id: string, run_id: string, after: number, limit: number) {
    if (!(await this.getRun(workspace_id, run_id))) return [];
    return (this.events_.get(run_id) ?? []).filter((e) => e.id > after).slice(0, limit);
  }
  async requestCancel(workspace_id: string, run_id: string) {
    const r = this.runs.get(run_id);
    if (!r || r.workspace_id !== workspace_id) return null;
    if (!["completed", "stopped", "cancelled", "failed", "cancelling"].includes(r.status)) {
      r.status = "cancelling";
      r.stop_requested = "user_cancelled";
    }
    return structuredClone(r);
  }

  claim(): never { throw new Error("worker method"); }
  claimOne(): never { throw new Error("worker method"); }
  heartbeat(): never { throw new Error("worker method"); }
  reserve(): never { throw new Error("worker method"); }
  settle(): never { throw new Error("worker method"); }
  recordRetrieval(): never { throw new Error("worker method"); }
  saveContract(): never { throw new Error("worker method"); }
  saveStrategy(): never { throw new Error("worker method"); }
  saveCandidates(): never { throw new Error("worker method"); }
  updateCandidate(): never { throw new Error("worker method"); }
  readState(): never { throw new Error("worker method"); }
  complete(): never { throw new Error("worker method"); }
  fail(): never { throw new Error("worker method"); }
  requestStop(): never { throw new Error("worker method"); }
  publish(): never { throw new Error("worker method"); }
  tick(): never { throw new Error("worker method"); }

  /** Test helper: finish a run with a report. */
  finish(run_id: string, report: Report, patch: Partial<RunRow> = {}) {
    const r = this.runs.get(run_id)!;
    Object.assign(r, { status: "completed", phase: "finished", research_outcome: report.assessment.outcome, report_completeness: "full", stop_reason: "objective_met", finished_at: now(), summary: report.assessment.summary }, patch);
    this.reports.set(run_id, { ...report, run_id });
  }
}

export function makeRow(p: Pick<RunRow, "id" | "workspace_id" | "request" | "request_hash" | "client">): RunRow {
  const created_at = now();
  return {
    ...p,
    status: "queued",
    phase: "planning",
    cycle: 0,
    research_outcome: null,
    report_completeness: "none",
    stop_reason: null,
    stop_requested: null,
    limits: p.request.budget,
    visibility: "private",
    summary: null,
    clarification: null,
    created_at,
    started_at: null,
    finished_at: null,
    deadline_at: new Date(Date.parse(created_at) + p.request.budget.max_duration_seconds * 1000).toISOString(),
    usage: { settled_micros: 120000, reserved_micros: 30000, input_tokens: 10, output_tokens: 5, model_calls: 1, searches: 2, pending: false },
  };
}
