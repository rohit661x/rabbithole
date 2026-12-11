// A run's lifecycle. Execution state, research outcome, report completeness and stop reason
// are four separate facts. A completed run can have no passing candidate; a failed run can
// still carry a partial report. Never collapse them into one status.
import type { EffectiveLimits } from "./request.ts";

export const EXECUTION_STATUSES = ["queued", "running", "cancelling", "completed", "stopped", "cancelled", "failed"] as const;
export type ExecutionStatus = (typeof EXECUTION_STATUSES)[number];
export const TERMINAL_STATUSES: ReadonlySet<ExecutionStatus> = new Set(["completed", "stopped", "cancelled", "failed"]);
export const isTerminal = (s: ExecutionStatus): boolean => TERMINAL_STATUSES.has(s);

export const RESEARCH_OUTCOMES = ["candidate_passed_checks", "no_candidate_passed", "insufficient_evidence", "not_assessed"] as const;
export type ResearchOutcome = (typeof RESEARCH_OUTCOMES)[number];

export const COMPLETENESS = ["full", "partial", "none"] as const;
export type ReportCompleteness = (typeof COMPLETENESS)[number];

export const STOP_REASONS = [
  "objective_met", // a candidate passed every check
  "cycle_limit", // every planned cycle ran, nothing passed
  "budget_limit", // the cost or search cap was reached
  "deadline", // the run's deadline passed
  "user_cancelled",
  "needs_clarification", // planning found the question too ambiguous; see clarification
  "policy_refusal", // the request asks for something the lab will not research
  "insufficient_evidence", // retrieval worked, but too little relevant evidence came back
  "provider_failure", // essential search or model providers stayed unavailable
  "internal_error",
] as const;
export type StopReason = (typeof STOP_REASONS)[number];

/** Where the run is in the research loop. Purely informational. */
export const PHASES = ["planning", "retrieving", "synthesizing", "reviewing", "adapting", "reporting", "finished"] as const;
export type Phase = (typeof PHASES)[number];

export interface UsageSnapshot {
  estimated_cost_usd: string; // settled + still-reserved, under price_version
  reserved_cost_usd: string; // part of the above whose final cost is not yet known
  input_tokens: number;
  output_tokens: number;
  model_calls: number;
  searches: number;
  price_version: string;
  reconciliation: "settled" | "pending";
}

/** GET /v1/runs/{id} */
export interface RunView {
  schema_version: "run.v1";
  run_id: string;
  status: ExecutionStatus;
  phase: Phase;
  cycle: number;
  research_outcome: ResearchOutcome | null; // null while assessment is pending
  report_completeness: ReportCompleteness;
  stop_reason: StopReason | null;
  visibility: "private" | "public";
  question: string;
  client: string;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  deadline_at: string;
  limits: EffectiveLimits;
  usage: UsageSnapshot;
  /** One plain sentence about what is happening or what came out. */
  summary: string | null;
  /** Present when stop_reason is needs_clarification. */
  clarification?: { questions: string[] };
  poll_after_seconds: number | null; // null once terminal
  links: { self: string; result: string; cancel: string; events: string; report_markdown: string; web: string };
}

/** 202 from POST /v1/runs */
export interface AcceptResponse {
  schema_version: "run.v1";
  run_id: string;
  status: ExecutionStatus;
  phase: Phase;
  visibility: "private";
  created: boolean; // false when an identical retry returned the existing run
  poll_after_seconds: number;
  links: RunView["links"];
}

export const EVENT_TYPES = [
  "run.accepted",
  "run.started",
  "plan.ready", // the review contract is frozen
  "search.done",
  "search.failed",
  "explore.done",
  "candidates.proposed",
  "review.done",
  "strategy.revised",
  "budget.reserved_denied",
  "run.cancel_requested",
  "run.finished",
  "job.retry",
  "job.failed",
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

/** GET /v1/runs/{id}/events?after=<cursor> */
export interface RunEvent {
  id: number; // cursor
  at: string;
  type: EventType;
  phase: Phase;
  cycle: number;
  message: string; // short and plain
  data: Record<string, unknown>;
}
export interface EventPage {
  events: RunEvent[];
  next_cursor: number;
  done: boolean; // the run is terminal and no more events will come
}

export interface RunListItem {
  run_id: string;
  question: string;
  status: ExecutionStatus;
  research_outcome: ResearchOutcome | null;
  client: string;
  created_at: string;
  finished_at: string | null;
}
export interface RunList {
  runs: RunListItem[];
  next_cursor: string | null;
}
