// Pure helpers that turn the store's RunRow into the public contract shapes. No I/O, no runtime globals.
import { fromMicros, isTerminal, PRICE_VERSION } from "../../../../packages/contracts/src/index.ts";
import type { ExecutionStatus, RunView, UsageSnapshot } from "../../../../packages/contracts/src/index.ts";
import type { RunRow } from "./port.ts";

/** Ledger totals as the API reports them. Estimated cost includes what is still reserved. */
export function usageSnapshot(u: RunRow["usage"]): UsageSnapshot {
  return {
    estimated_cost_usd: fromMicros(u.settled_micros + u.reserved_micros),
    reserved_cost_usd: fromMicros(u.reserved_micros),
    input_tokens: u.input_tokens,
    output_tokens: u.output_tokens,
    model_calls: u.model_calls,
    searches: u.searches,
    price_version: PRICE_VERSION,
    reconciliation: u.pending ? "pending" : "settled",
  };
}

/** Poll every 3 seconds while the run is active; nothing more to wait for once it is terminal. */
export const pollAfterSeconds = (status: ExecutionStatus): number | null => (isTerminal(status) ? null : 3);

const trim = (u: string) => u.replace(/\/+$/, "");

/** `base` is the API origin plus any function prefix (the /v1 is added here); `web` is the website origin. */
export function runLinks(run_id: string, base: string, web: string): RunView["links"] {
  const self = `${trim(base)}/v1/runs/${run_id}`;
  return {
    self,
    result: `${self}/result`,
    cancel: `${self}/cancel`,
    events: `${self}/events`,
    report_markdown: `${self}/result.md`,
    web: `${trim(web)}/runs/${run_id}`,
  };
}

const words = (s: string) => s.replace(/_/g, " ");
const PHASE_LINE: Record<RunRow["phase"], string> = {
  planning: "Planning the investigation and freezing the review criteria.",
  retrieving: "Searching the literature.",
  synthesizing: "Proposing candidate ideas from the evidence.",
  reviewing: "Reviewing candidates against the frozen criteria.",
  adapting: "Revising the research strategy for the next cycle.",
  reporting: "Assembling the report.",
  finished: "Finished.",
};

/** One plain sentence for when the worker has not written a summary. */
export function summaryFallback(r: RunRow): string {
  switch (r.status) {
    case "queued":
      return r.stop_requested ? `Stopping before it started (${words(r.stop_requested)}).` : "Waiting to start.";
    case "running": {
      if (r.stop_requested) return `Winding down (${words(r.stop_requested)}); assembling what was found so far.`;
      const line = PHASE_LINE[r.phase];
      return r.cycle > 0 && r.phase !== "planning" ? `Cycle ${r.cycle}: ${line[0].toLowerCase()}${line.slice(1)}` : line;
    }
    case "cancelling":
      return "Cancelling; assembling what was found so far.";
    case "completed":
      switch (r.research_outcome) {
        case "candidate_passed_checks": return "A candidate passed every recorded review check.";
        case "no_candidate_passed": return "No candidate passed the recorded review checks.";
        case "insufficient_evidence": return "Too little relevant evidence came back to assess candidates.";
        default: return "The run completed.";
      }
    case "stopped":
      return r.stop_reason === "needs_clarification"
        ? "The question needs clarification before it can be researched."
        : `Stopped: ${words(r.stop_reason ?? "unknown reason")}.`;
    case "cancelled":
      return "Cancelled.";
    case "failed":
      return `The run failed (${words(r.stop_reason ?? "internal_error")}).`;
  }
}

/** GET /v1/runs/{id} */
export function toRunView(r: RunRow, base: string, web: string): RunView {
  const view: RunView = {
    schema_version: "run.v1",
    run_id: r.id,
    status: r.status,
    phase: r.phase,
    cycle: r.cycle,
    research_outcome: r.research_outcome,
    report_completeness: r.report_completeness,
    stop_reason: r.stop_reason,
    visibility: r.visibility,
    question: r.request.question,
    client: r.client,
    created_at: r.created_at,
    started_at: r.started_at,
    finished_at: r.finished_at,
    deadline_at: r.deadline_at,
    limits: r.limits,
    usage: usageSnapshot(r.usage),
    summary: r.summary ?? summaryFallback(r),
    poll_after_seconds: pollAfterSeconds(r.status),
    links: runLinks(r.id, base, web),
  };
  if (r.stop_reason === "needs_clarification" && r.clarification) view.clarification = r.clarification;
  return view;
}
