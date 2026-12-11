// Helpers every stage uses: the job's fence, metered model calls, admitted searches,
// budget stops, and the follow-up job specs from ADR 0002.
import { canonicalJson, type SourceId, type StopReason } from "../../../../../packages/contracts/src/index.ts";
import type { ClaimedJob, Fence, JobSpec, Json, Retrieval, RunState, StoredSource } from "../../execution/port.ts";
import { BudgetDenied, metered, type ModelCall, reserveSearch } from "../model.ts";
import type { SearchResult } from "../sources.ts";
import type { ContractDoc, Deps, Specialist, Strategy } from "../types.ts";

export const fenceOf = (job: ClaimedJob): Fence => ({ job_id: job.id, attempt: job.attempt });

/** A metered model call for this job. Throws BudgetDenied when the reservation is refused. */
export async function ask<T>(job: ClaimedJob, deps: Deps, call: ModelCall): Promise<T> {
  const r = await metered(deps.model, deps.store, fenceOf(job), deps.prices).call<T>(call);
  return r.output;
}

/** Result of one admitted, recorded search. `fenced` means this attempt lost its lease. */
export interface Searched {
  retrieval: Retrieval;
  sources: StoredSource[];
  fenced: boolean;
}

/**
 * Admit, run and record a batch of searches. Reservations are taken first, one by one, so a denial
 * stops the batch before any search runs; then the searches run in parallel and are recorded in order.
 */
export async function searchAll(job: ClaimedJob, deps: Deps, asks: { label: string; run: () => Promise<SearchResult>; fallback: Retrieval }[]): Promise<Searched[]> {
  const f = fenceOf(job);
  const ids: number[] = [];
  try {
    for (const a of asks) ids.push(await reserveSearch(deps.store, f, a.label));
  } catch (e) {
    for (const id of ids) await deps.store.settle(id, { released: true });
    throw e;
  }
  const results = await Promise.all(asks.map(async (a) => {
    try { return await a.run(); } catch (e) {
      return { records: [], retrieval: { ...a.fallback, ok: false, error: String(e instanceof Error ? e.message : e).slice(0, 500), at: deps.now().toISOString() } } as SearchResult;
    }
  }));
  const out: Searched[] = [];
  for (let i = 0; i < asks.length; i++) {
    await deps.store.settle(ids[i], { micros: 0, input_tokens: 0, output_tokens: 0 });
    const r = results[i];
    const sources = await deps.store.recordRetrieval(f, r.retrieval, r.records);
    out.push({ retrieval: r.retrieval, sources, fenced: r.records.length > 0 && sources.length === 0 });
  }
  return out;
}

export function paperSearch(deps: Deps, job: ClaimedJob, query: string, first: SourceId) {
  const allowed = job.run.request.constraints.allowed_sources;
  return {
    label: `search:${first}`,
    run: () => deps.search.papers(query, first, allowed),
    fallback: { provider: first, requested_provider: first, query, ok: false, count: 0, error: null } as Retrieval,
  };
}

const STOP_FOR: Record<string, StopReason | null> = { budget_limit: "budget_limit", quota_exceeded: "budget_limit", deadline: "deadline", stopping: null, fenced: null };

/**
 * A reservation was refused: ask the run to stop for that reason and finish this job without the call.
 * A fenced attempt stops quietly; a run that is already stopping just closes the job.
 */
export async function budgetStop(job: ClaimedJob, deps: Deps, e: BudgetDenied): Promise<void> {
  const f = fenceOf(job);
  if (e.reason === "fenced") return;
  const reason = STOP_FOR[e.reason];
  if (reason) await deps.store.requestStop(job.run_id, reason, f);
  await deps.store.complete(f, {
    result: { skipped: e.reason },
    events: reason ? [{ type: "budget.reserved_denied", message: reason === "deadline" ? "The run reached its deadline, so it is wrapping up." : "The run reached its cost or search cap, so it is wrapping up.", data: { reason: e.reason, job: job.key } }] : [],
  });
}

/** Run a stage body; a BudgetDenied anywhere inside becomes a budget stop. Other errors propagate. */
export async function guarded(job: ClaimedJob, deps: Deps, body: () => Promise<void>): Promise<void> {
  if (job.run.stop_requested && job.kind !== "assemble") {
    // The run is winding down: queued work was cancelled, so a job that still got here does nothing.
    await deps.store.complete(fenceOf(job), { result: { skipped: "stopping" } });
    return;
  }
  try {
    await body();
  } catch (e) {
    if (e instanceof BudgetDenied) return budgetStop(job, deps, e);
    throw e;
  }
}

export const contractOf = (s: RunState): ContractDoc | null => (s.contract?.contract as ContractDoc) ?? null;
export const latestStrategy = (s: RunState): { version: number; strategy: Strategy } | null => {
  const v = [...s.strategies].sort((a, b) => b.version - a.version)[0];
  return v ? { version: v.version, strategy: v.strategy as Strategy } : null;
};

export function assembleJob(cycle: number, stop_reason: StopReason, extra: Record<string, Json> = {}): JobSpec {
  return { key: "assemble", kind: "assemble", cycle, payload: { stop_reason, ...extra } };
}

/** ADR 0002: explore x N (gate cN-explore), then cN-synthesize. */
export function exploreJobs(cycle: number, team: Specialist[]): JobSpec[] {
  const then: JobSpec = { key: `c${cycle}-synthesize`, kind: "synthesize", cycle, payload: {} };
  return team.map((s, i) => ({ key: `c${cycle}-explore-${i + 1}`, kind: "explore", cycle, payload: { index: i + 1, specialist: s }, gate: `c${cycle}-explore`, then }));
}

/** ADR 0002: review x M (gate cN-review), then cN-decide. */
export function reviewJobs(cycle: number, candidateIds: string[]): JobSpec[] {
  const then: JobSpec = { key: `c${cycle}-decide`, kind: "decide", cycle, payload: {} };
  return candidateIds.map((id) => ({ key: `c${cycle}-review-${id}`, kind: "review", cycle, payload: { candidate_id: id }, gate: `c${cycle}-review`, then }));
}

export async function sha256Hex(v: unknown): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalJson(v)));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const clip = (s: unknown, n: number) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
