// The execution port: the only way the research worker and the API touch run state.
// Implemented by supabase_store.ts (Postgres RPCs, see docs/adr/0002) and by an in-memory fake
// for tests. Every worker write carries a Fence: if the job was re-leased to a newer attempt,
// or the run is no longer active, the write is refused and the stale worker must stop.
import type {
  EffectiveLimits,
  ExecutionStatus,
  NormalizedRequest,
  Phase,
  Report,
  ReportCompleteness,
  ResearchOutcome,
  RunEvent,
  EventType,
  SourceId,
  StopReason,
} from "../../../../packages/contracts/src/index.ts";

// deno-lint-ignore no-explicit-any
export type Json = any;

export type JobKind = "plan" | "explore" | "synthesize" | "review" | "decide" | "adapt" | "assemble";

/** A unit of work to enqueue. `key` is a stable logical id within the run ("c1-explore-2"); re-enqueueing the same key is a no-op. */
export interface JobSpec {
  key: string;
  kind: JobKind;
  cycle: number;
  payload: Json;
  /** Fan-in: jobs sharing a gate are siblings. When the last sibling reaches done or failed, `then` is enqueued exactly once. */
  gate?: string | null;
  then?: JobSpec | null;
}

export interface RunRow {
  id: string;
  workspace_id: string;
  request: NormalizedRequest;
  request_hash: string;
  client: string;
  status: ExecutionStatus;
  phase: Phase;
  cycle: number;
  research_outcome: ResearchOutcome | null;
  report_completeness: ReportCompleteness;
  stop_reason: StopReason | null;
  /** Set when a stop was requested but the run has not reached a terminal state yet. */
  stop_requested: StopReason | null;
  limits: EffectiveLimits;
  visibility: "private" | "public";
  summary: string | null;
  clarification: { questions: string[] } | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  deadline_at: string;
  usage: {
    settled_micros: number;
    reserved_micros: number;
    input_tokens: number;
    output_tokens: number;
    model_calls: number;
    searches: number;
    pending: boolean;
  };
}

export interface ClaimedJob {
  id: string;
  run_id: string;
  key: string;
  kind: JobKind;
  cycle: number;
  payload: Json;
  attempt: number; // the fencing generation; starts at 1
  lease_until: string;
  run: RunRow;
}

export interface Fence {
  job_id: string;
  attempt: number;
}

/** A normalized search result, before it gets a report id. `key` is the bibliographic identity (doi:..., arxiv:..., openalex URL). */
export interface SourceRecord {
  key: string;
  title: string;
  year: number | null;
  url: string;
  doi: string | null;
  provider: SourceId | "datacite";
  kind: "paper" | "dataset";
  access: "metadata" | "abstract" | "full_text";
  abstract: string; // empty when access is metadata
}

export interface StoredSource extends SourceRecord {
  id: string; // "S1"... assigned in first-seen order, stable for the run
}

export interface Retrieval {
  provider: SourceId | "datacite"; // the provider that actually answered (or the last one tried)
  requested_provider: SourceId | "datacite";
  query: string;
  ok: boolean; // false = provider unavailable; true with count 0 = searched, nothing matched
  count: number;
  error: string | null;
  at?: string;
}

export interface CandidateRow {
  id: string; // "C1.1"
  cycle: number;
  data: Json; // the candidate as proposed, then with review merged in (see Candidate in report.ts)
  status: "proposed" | "passed_checks" | "rejected" | "unassessed";
}

export interface RunState {
  run: RunRow;
  contract: { hash: string; contract: Json } | null;
  strategies: { version: number; strategy: Json; reason: string | null }[];
  candidates: CandidateRow[];
  sources: StoredSource[];
  retrievals: Retrieval[];
  jobs: { key: string; kind: JobKind; cycle: number; status: "queued" | "running" | "done" | "failed" | "cancelled"; result: Json; error: string | null }[];
  latest_report_revision: number;
}

export type CreateRunResult =
  | { kind: "created" | "existing"; run_id: string }
  | { kind: "idempotency_conflict" | "idempotency_expired" }
  | { kind: "quota_exceeded" | "rate_limited"; message: string };

export type Reservation =
  | { ok: true; reservation_id: number }
  | { ok: false; reason: "budget_limit" | "deadline" | "stopping" | "quota_exceeded" | "fenced" };

export interface NewEvent {
  type: EventType;
  message: string;
  data?: Json;
}

export interface RunStore {
  // ---- identity (API side) ----
  /** The personal workspace of a signed-in (possibly anonymous) website user; created on first use. */
  workspaceForUser(user_id: string): Promise<string>;
  /** Resolves a hashed API key to its workspace and touches last_used_at. Null if unknown or revoked. */
  workspaceForApiKey(key_hash: string): Promise<string | null>;
  createApiKey(workspace_id: string, key: { prefix: string; hash: string; name: string }): Promise<{ id: string; prefix: string; name: string; created_at: string }>;
  listApiKeys(workspace_id: string): Promise<{ id: string; prefix: string; name: string; created_at: string; last_used_at: string | null; revoked_at: string | null }[]>;
  revokeApiKey(workspace_id: string, key_id: string): Promise<boolean>;

  // ---- runs (API side). Every read is scoped by workspace; another workspace's run is simply not found. ----
  /** Atomic: idempotency check, allowance and concurrency check, run row, first job ("plan") and a run.accepted event. */
  createRun(input: { workspace_id: string; idempotency_key: string | null; request: NormalizedRequest; request_hash: string; client: string }): Promise<CreateRunResult>;
  getRun(workspace_id: string, run_id: string): Promise<RunRow | null>;
  listRuns(workspace_id: string, opts: { limit: number; before?: string | null }): Promise<RunRow[]>;
  getReport(workspace_id: string, run_id: string): Promise<Report | null>;
  events(workspace_id: string, run_id: string, after: number, limit: number): Promise<RunEvent[]>;
  /** Atomic and idempotent. Returns the run after the request (terminal runs are returned unchanged). */
  requestCancel(workspace_id: string, run_id: string): Promise<RunRow | null>;

  // ---- worker side ----
  /** Lease up to `limit` runnable jobs (queued, or running with an expired lease). Each claim increments attempt. */
  claim(limit: number, lease_seconds: number): Promise<ClaimedJob[]>;
  claimOne(job_id: string, lease_seconds: number): Promise<ClaimedJob | null>;
  heartbeat(f: Fence, lease_seconds: number): Promise<boolean>;
  /** Reserve before every paid call or search. Atomic across parallel workers: admitted spend never exceeds the caps. */
  reserve(f: Fence, r: { kind: "model" | "search"; micros: number; model?: string | null; label?: string }): Promise<Reservation>;
  /** Settle a reservation. If the outcome is uncertain (timeout, lost response) keep it reserved and mark it pending. */
  settle(reservation_id: number, s: { micros: number; input_tokens: number; output_tokens: number } | { uncertain: true } | { released: true }): Promise<void>;
  recordRetrieval(f: Fence, retrieval: Retrieval, sources: SourceRecord[]): Promise<StoredSource[]>;
  /** Freeze the review contract. Exactly once per run; a second call with a different hash is rejected. */
  saveContract(f: Fence, contract: Json, hash: string): Promise<boolean>;
  saveStrategy(f: Fence, version: number, strategy: Json, reason: string | null): Promise<boolean>;
  saveCandidates(f: Fence, candidates: CandidateRow[]): Promise<boolean>;
  updateCandidate(f: Fence, candidate: CandidateRow): Promise<boolean>;
  readState(run_id: string): Promise<RunState>;
  /** Finish this job and, in the same transaction, enqueue follow-ups, move the phase/cycle and append events. False = fenced out. */
  complete(f: Fence, c: { result: Json; enqueue?: JobSpec[]; phase?: Phase; cycle?: number; summary?: string | null; events?: NewEvent[] }): Promise<boolean>;
  /** Bounded retry: requeues with backoff while attempts remain, else marks failed (which still releases its gate). */
  fail(f: Fence, e: { error: string; retryable: boolean }): Promise<"retrying" | "failed" | "fenced">;
  /** Ask the run to wind down: queued work is cancelled and one "assemble" job is enqueued. Idempotent. */
  requestStop(run_id: string, reason: StopReason, f?: Fence | null): Promise<void>;
  /** Publish a report revision and, if `terminal`, move the run to its terminal state. Conditional and monotonic. */
  publish(f: Fence, p: { report: Report; terminal: { status: ExecutionStatus; outcome: ResearchOutcome; completeness: ReportCompleteness; stop_reason: StopReason; summary: string; clarification?: { questions: string[] } | null } | null }): Promise<boolean>;
  /** Recovery, run by the scheduler: deadlines, stuck cancellations, orphaned runs. Returns how much runnable work exists. */
  tick(): Promise<{ runnable: number; deadlined: number; forced_terminal: number }>;
}
