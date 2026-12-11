// In-memory fakes for the research core: a RunStore that honours fences, gates, stops and budgets
// closely enough to drive the stages end to end, a scripted ModelClient and a SearchClient.
import { LIMITS, toMicros, type NormalizedRequest, type Report, type StopReason } from "../../packages/contracts/src/index.ts";
import type {
  CandidateRow, ClaimedJob, Fence, JobSpec, Json, NewEvent, Reservation, Retrieval, RunRow, RunState, RunStore, SourceRecord, StoredSource,
} from "../../supabase/functions/_shared/execution/port.ts";
import type { ModelCall, ModelClient, ModelResult } from "../../supabase/functions/_shared/research/model.ts";
import type { SearchClient, SearchResult } from "../../supabase/functions/_shared/research/sources.ts";
import type { Source } from "../../supabase/functions/_shared/research/sources.ts";

type JobRow = Omit<ClaimedJob, "run"> & {
  status: "queued" | "running" | "done" | "failed" | "cancelled";
  gate: string | null;
  then: JobSpec | null;
  result: Json;
  error: string | null;
};

export function request(over: Partial<NormalizedRequest["constraints"]> = {}, budget: Partial<NormalizedRequest["budget"]> = {}): NormalizedRequest {
  return {
    question: "Why do some songs get stuck in your head?",
    context: null,
    constraints: { in_scope: [], out_of_scope: [], allowed_sources: ["arxiv", "openalex", "crossref", "pubmed"], evidence_access: "abstracts", include_datasets: false, ...over },
    budget: { max_cost_usd: LIMITS.max_cost_usd.default, max_duration_seconds: 600, max_cycles: 2, max_searches: 40, ...budget },
    metadata: {},
  };
}

export class FakeStore implements RunStore {
  runs = new Map<string, RunRow>();
  jobs: JobRow[] = [];
  contracts = new Map<string, { hash: string; contract: Json }>();
  strategies: { run_id: string; version: number; strategy: Json; reason: string | null }[] = [];
  candidates: (CandidateRow & { run_id: string })[] = [];
  sources: (StoredSource & { run_id: string })[] = [];
  retrievals: (Retrieval & { run_id: string })[] = [];
  reports: { run_id: string; report: Report; terminal: Json }[] = [];
  eventLog: (NewEvent & { run_id: string })[] = [];
  ledger: { id: number; run_id: string; kind: string; micros: number; state: string; label?: string }[] = [];
  writes: { method: string; job_id: string; ok: boolean }[] = [];
  maxAttempts = 3;
  /** Test hook: return a reason to deny a reservation. */
  deny: ((r: { kind: string; label?: string; run: RunRow }) => Extract<Reservation, { ok: false }>["reason"] | null) | null = null;
  private seq = 0;

  seedRun(req: NormalizedRequest, id = "run-1"): string {
    this.runs.set(id, {
      id, workspace_id: "ws-1", request: req, request_hash: "h", client: "api", status: "running", phase: "planning", cycle: 0,
      research_outcome: null, report_completeness: "none", stop_reason: null, stop_requested: null, limits: req.budget,
      visibility: "private", summary: null, clarification: null, created_at: "2026-12-10T12:00:00Z", started_at: "2026-12-10T12:00:00Z",
      finished_at: null, deadline_at: "2026-12-10T12:10:00Z",
      usage: { settled_micros: 0, reserved_micros: 0, input_tokens: 0, output_tokens: 0, model_calls: 0, searches: 0, pending: false },
    });
    this.enqueue(id, { key: "plan", kind: "plan", cycle: 0, payload: {} });
    return id;
  }

  run(id = "run-1"): RunRow { return this.runs.get(id)!; }
  keys(id = "run-1"): string[] { return this.jobs.filter((j) => j.run_id === id).map((j) => j.key); }
  job(key: string, id = "run-1"): JobRow { return this.jobs.find((j) => j.run_id === id && j.key === key)!; }
  lastReport(id = "run-1") { return this.reports.filter((r) => r.run_id === id).at(-1); }

  private terminal(r: RunRow) { return ["completed", "stopped", "cancelled", "failed"].includes(r.status); }
  private enqueue(run_id: string, s: JobSpec) {
    if (this.jobs.some((j) => j.run_id === run_id && j.key === s.key)) return;
    this.jobs.push({ id: `job-${++this.seq}`, run_id, key: s.key, kind: s.kind, cycle: s.cycle, payload: s.payload, attempt: 0, lease_until: "", status: "queued", gate: s.gate ?? null, then: s.then ?? null, result: null, error: null });
  }
  private fence(f: Fence, method: string): JobRow | null {
    const j = this.jobs.find((x) => x.id === f.job_id);
    const ok = !!j && j.status === "running" && j.attempt === f.attempt && !this.terminal(this.runs.get(j.run_id)!);
    this.writes.push({ method, job_id: f.job_id, ok });
    return ok ? j! : null;
  }
  private claimed(j: JobRow, lease: number): ClaimedJob {
    j.status = "running";
    j.attempt += 1;
    j.lease_until = new Date(Date.parse("2026-12-10T12:00:00Z") + lease * 1000).toISOString();
    const run = this.runs.get(j.run_id)!;
    if (run.status === "queued") run.status = "running";
    const { status: _s, gate: _g, then: _t, result: _r, error: _e, ...rest } = j;
    return structuredClone({ ...rest, run });
  }
  private closeGate(j: JobRow) {
    if (!j.gate || !j.then) return;
    const sibs = this.jobs.filter((x) => x.run_id === j.run_id && x.gate === j.gate);
    if (sibs.every((x) => x.status === "done" || x.status === "failed" || x.status === "cancelled")) {
      const run = this.runs.get(j.run_id)!;
      if (!run.stop_requested) this.enqueue(j.run_id, j.then);
    }
  }

  /** Simulate an expired lease: the job may be claimed again by a newer attempt. */
  expire(job_id: string) { const j = this.jobs.find((x) => x.id === job_id)!; j.status = "queued"; }

  async claim(limit: number, lease: number): Promise<ClaimedJob[]> {
    return this.jobs.filter((j) => j.status === "queued" && !this.terminal(this.runs.get(j.run_id)!)).slice(0, limit).map((j) => this.claimed(j, lease));
  }
  async claimOne(job_id: string, lease: number): Promise<ClaimedJob | null> {
    const j = this.jobs.find((x) => x.id === job_id && x.status === "queued");
    return j ? this.claimed(j, lease) : null;
  }
  async heartbeat(f: Fence): Promise<boolean> { return !!this.fence(f, "heartbeat"); }

  async reserve(f: Fence, r: { kind: "model" | "search"; micros: number; model?: string | null; label?: string }): Promise<Reservation> {
    const j = this.fence(f, "reserve");
    if (!j) return { ok: false, reason: "fenced" };
    const run = this.runs.get(j.run_id)!;
    if (run.stop_requested) return { ok: false, reason: "stopping" };
    const denied = this.deny?.({ kind: r.kind, label: r.label, run });
    if (denied) return { ok: false, reason: denied };
    const u = run.usage;
    if (u.settled_micros + u.reserved_micros + r.micros > toMicros(run.limits.max_cost_usd)) return { ok: false, reason: "budget_limit" };
    if (r.kind === "search" && u.searches >= run.limits.max_searches) return { ok: false, reason: "budget_limit" };
    const id = this.ledger.length + 1;
    this.ledger.push({ id, run_id: run.id, kind: r.kind, micros: r.micros, state: "reserved", label: r.label });
    u.reserved_micros += r.micros;
    if (r.kind === "search") u.searches += 1; else u.model_calls += 1;
    return { ok: true, reservation_id: id };
  }
  async settle(id: number, s: { micros: number; input_tokens: number; output_tokens: number } | { uncertain: true } | { released: true }) {
    const l = this.ledger.find((x) => x.id === id)!;
    const u = this.runs.get(l.run_id)!.usage;
    if ("uncertain" in s) { l.state = "pending"; u.pending = true; return; }
    u.reserved_micros -= l.micros;
    if ("released" in s) { l.state = "released"; return; }
    l.state = "settled";
    u.settled_micros += s.micros;
    u.input_tokens += s.input_tokens;
    u.output_tokens += s.output_tokens;
  }

  async recordRetrieval(f: Fence, retrieval: Retrieval, records: SourceRecord[]): Promise<StoredSource[]> {
    const j = this.fence(f, "recordRetrieval");
    if (!j) return [];
    this.retrievals.push({ ...retrieval, run_id: j.run_id });
    return records.map((rec) => {
      let s = this.sources.find((x) => x.run_id === j.run_id && x.key === rec.key);
      if (!s) {
        s = { ...rec, id: `S${this.sources.filter((x) => x.run_id === j.run_id).length + 1}`, run_id: j.run_id };
        this.sources.push(s);
      }
      const { run_id: _r, ...out } = s;
      return out;
    });
  }
  async saveContract(f: Fence, contract: Json, hash: string) {
    const j = this.fence(f, "saveContract");
    if (!j) return false;
    const prev = this.contracts.get(j.run_id);
    if (prev) return prev.hash === hash;
    this.contracts.set(j.run_id, { hash, contract: structuredClone(contract) });
    return true;
  }
  async saveStrategy(f: Fence, version: number, strategy: Json, reason: string | null) {
    const j = this.fence(f, "saveStrategy");
    if (!j) return false;
    if (!this.strategies.some((s) => s.run_id === j.run_id && s.version === version)) this.strategies.push({ run_id: j.run_id, version, strategy: structuredClone(strategy), reason });
    return true;
  }
  async saveCandidates(f: Fence, rows: CandidateRow[]) {
    const j = this.fence(f, "saveCandidates");
    if (!j) return false;
    for (const c of rows) {
      this.candidates = this.candidates.filter((x) => !(x.run_id === j.run_id && x.id === c.id));
      this.candidates.push({ ...structuredClone(c), run_id: j.run_id });
    }
    return true;
  }
  async updateCandidate(f: Fence, c: CandidateRow) { return this.saveCandidates(f, [c]); }

  async readState(run_id: string): Promise<RunState> {
    const strip = <T extends { run_id: string }>(x: T) => { const { run_id: _r, ...rest } = x; return rest; };
    return structuredClone({
      run: this.runs.get(run_id)!,
      contract: this.contracts.get(run_id) ?? null,
      strategies: this.strategies.filter((s) => s.run_id === run_id).map(strip).sort((a, b) => a.version - b.version),
      candidates: this.candidates.filter((c) => c.run_id === run_id).map(strip),
      sources: this.sources.filter((s) => s.run_id === run_id).map(strip),
      retrievals: this.retrievals.filter((r) => r.run_id === run_id).map(strip),
      jobs: this.jobs.filter((j) => j.run_id === run_id).map((j) => ({ key: j.key, kind: j.kind, cycle: j.cycle, status: j.status, result: j.result, error: j.error })),
      latest_report_revision: this.reports.filter((r) => r.run_id === run_id).length,
    });
  }

  async complete(f: Fence, c: { result: Json; enqueue?: JobSpec[]; phase?: RunRow["phase"]; cycle?: number; summary?: string | null; events?: NewEvent[] }) {
    const j = this.fence(f, "complete");
    if (!j) return false;
    const run = this.runs.get(j.run_id)!;
    j.status = "done";
    j.result = structuredClone(c.result);
    for (const s of c.enqueue ?? []) if (!run.stop_requested || s.kind === "assemble") this.enqueue(j.run_id, s);
    if (c.phase) run.phase = c.phase;
    if (c.cycle !== undefined) run.cycle = c.cycle;
    if (c.summary !== undefined) run.summary = c.summary;
    for (const e of c.events ?? []) this.eventLog.push({ ...e, run_id: j.run_id });
    this.closeGate(j);
    return true;
  }
  async fail(f: Fence, e: { error: string; retryable: boolean }) {
    const j = this.fence(f, "fail");
    if (!j) return "fenced" as const;
    j.error = e.error;
    if (e.retryable && j.attempt < this.maxAttempts) { j.status = "queued"; return "retrying" as const; }
    j.status = "failed";
    this.closeGate(j);
    return "failed" as const;
  }
  async requestStop(run_id: string, reason: StopReason) {
    const run = this.runs.get(run_id)!;
    if (this.terminal(run) || run.stop_requested) return;
    run.stop_requested = reason;
    // A queued assemble is kept: it is the job that will publish the report (see the integration notes).
    for (const j of this.jobs) if (j.run_id === run_id && j.status === "queued" && j.kind !== "assemble") j.status = "cancelled";
    this.enqueue(run_id, { key: "assemble", kind: "assemble", cycle: run.cycle, payload: { stop_reason: reason } });
  }
  /** Simulate a user cancel arriving from the API. */
  cancel(run_id = "run-1") {
    const run = this.runs.get(run_id)!;
    if (this.terminal(run)) return;
    run.status = "cancelling";
    run.stop_requested = null;
    void this.requestStop(run_id, "user_cancelled");
  }
  async publish(f: Fence, p: { report: Report; terminal: Json }) {
    const j = this.fence(f, "publish");
    if (!j) return false;
    const run = this.runs.get(j.run_id)!;
    this.reports.push({ run_id: j.run_id, report: structuredClone(p.report), terminal: structuredClone(p.terminal) });
    if (p.terminal) {
      run.status = run.status === "cancelling" ? "cancelled" : p.terminal.status;
      run.research_outcome = p.terminal.outcome;
      run.report_completeness = p.terminal.completeness;
      run.stop_reason = p.terminal.stop_reason;
      run.summary = p.terminal.summary;
      run.clarification = p.terminal.clarification ?? null;
      run.phase = "finished";
      j.status = "done"; // assumption: a terminal publish also closes the publishing job (rh_publish_report)
    }
    return true;
  }
  async tick() { return { runnable: this.jobs.filter((j) => j.status === "queued").length, deadlined: 0, forced_terminal: 0 }; }

  // API side: not used by the research core.
  workspaceForUser(): Promise<string> { throw new Error("not in fake"); }
  workspaceForApiKey(): Promise<string | null> { throw new Error("not in fake"); }
  createApiKey(): Promise<never> { throw new Error("not in fake"); }
  listApiKeys(): Promise<never> { throw new Error("not in fake"); }
  revokeApiKey(): Promise<boolean> { throw new Error("not in fake"); }
  createRun(): Promise<never> { throw new Error("not in fake"); }
  getRun(): Promise<RunRow | null> { throw new Error("not in fake"); }
  listRuns(): Promise<RunRow[]> { throw new Error("not in fake"); }
  getReport(): Promise<Report | null> { throw new Error("not in fake"); }
  events(): Promise<never> { throw new Error("not in fake"); }
  requestCancel(): Promise<RunRow | null> { throw new Error("not in fake"); }
}

/** A scripted model: `script` answers each call (by label) or throws. Every call reports fixed usage. */
export class FakeModel implements ModelClient {
  models = { small: "fake-small", big: "fake-big" };
  calls: ModelCall[] = [];
  script: (c: ModelCall, n: number) => Json;
  constructor(script: (c: ModelCall, n: number) => Json) { this.script = script; }
  async call<T = Json>(c: ModelCall): Promise<ModelResult<T>> {
    this.calls.push(c);
    const n = this.calls.filter((x) => x.label === c.label).length;
    const output = this.script(c, n);
    if (output instanceof Error) throw output;
    return { output: structuredClone(output) as T, usage: { input_tokens: 1000, output_tokens: 200, total_tokens: 1200 }, model: this.models[c.size] };
  }
}

/** Three papers per query, with stable keys; `down` providers fail, `empty` queries match nothing. */
export class FakeSearch implements SearchClient {
  calls: { query: string; first: Source; allowed: readonly Source[] }[] = [];
  down = new Set<string>();
  empty: (q: string) => boolean = () => false;
  async papers(query: string, first: Source, allowed: readonly Source[]): Promise<SearchResult> {
    this.calls.push({ query, first, allowed });
    const usable = [first, ...allowed].filter((s) => allowed.includes(s) && !this.down.has(s));
    const provider = usable[0] ?? first;
    const at = "2026-12-10T12:01:00Z";
    if (!usable.length) return { records: [], retrieval: { provider, requested_provider: first, query, ok: false, count: 0, error: `${first} 503`, at } };
    if (this.empty(query)) return { records: [], retrieval: { provider, requested_provider: first, query, ok: true, count: 0, error: null, at } };
    const slug = query.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const records: SourceRecord[] = [1, 2, 3].map((i) => ({
      key: `doi:10.1/${slug}-${i}`, title: `${query} study ${i}`, year: 2020 + i, url: `https://doi.org/10.1/${slug}-${i}`, doi: `10.1/${slug}-${i}`,
      provider, kind: "paper", access: "abstract", abstract: `Abstract about ${query}, finding ${i}.`,
    }));
    return { records, retrieval: { provider, requested_provider: first, query, ok: true, count: 3, error: null, at } };
  }
  async datasets(query: string): Promise<SearchResult> {
    const at = "2026-12-10T12:01:00Z";
    const records: SourceRecord[] = [{ key: `doi:10.5/${query.replace(/\W+/g, "-")}`, title: `${query} dataset`, year: 2022, url: "https://doi.org/10.5/x", doi: "10.5/x", provider: "datacite", kind: "dataset", access: "abstract", abstract: "A dataset." }];
    return { records, retrieval: { provider: "datacite", requested_provider: "datacite", query, ok: true, count: 1, error: null, at } };
  }
}
