// RunRow (storage) -> RunView / AcceptResponse / RunListItem (public contract).
// Database rows are never the public contract; this is the one place that maps them.
// If _shared/execution/views.ts lands with toRunView(row, { apiBase, webBase }), this module can
// delegate to it; the shapes are the same.
import {
  type AcceptResponse,
  type ExecutionStatus,
  fromMicros,
  isTerminal,
  PRICE_VERSION,
  type RunListItem,
  type RunView,
  type UsageSnapshot,
} from "../../../packages/contracts/src/index.ts";
import type { RunRow } from "../_shared/execution/port.ts";

export const DEFAULT_WEB_URL = "https://rabbithole-psi-ten.vercel.app";

export interface LinkBases {
  /** Public base of this API, without a trailing slash, e.g. https://x.supabase.co/functions/v1/research-api */
  apiBase: string;
  /** Website origin, without a trailing slash. */
  webBase: string;
}

/** How long a client should wait before polling again. Null once terminal. */
export function pollAfter(status: ExecutionStatus): number | null {
  if (isTerminal(status)) return null;
  return status === "queued" ? 3 : status === "cancelling" ? 2 : 5;
}

export function runLinks(run_id: string, b: LinkBases): RunView["links"] {
  const self = `${b.apiBase}/v1/runs/${run_id}`;
  return {
    self,
    result: `${self}/result`,
    cancel: `${self}/cancel`,
    events: `${self}/events`,
    report_markdown: `${self}/report.md`,
    web: `${b.webBase}/?run=${encodeURIComponent(run_id)}`,
  };
}

export function usageSnapshot(row: RunRow): UsageSnapshot {
  const u = row.usage;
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

export function toRunView(row: RunRow, b: LinkBases): RunView {
  return {
    schema_version: "run.v1",
    run_id: row.id,
    status: row.status,
    phase: row.phase,
    cycle: row.cycle,
    research_outcome: row.research_outcome,
    report_completeness: row.report_completeness,
    stop_reason: row.stop_reason,
    visibility: row.visibility,
    question: row.request.question,
    client: row.client,
    created_at: row.created_at,
    started_at: row.started_at,
    finished_at: row.finished_at,
    deadline_at: row.deadline_at,
    limits: row.limits,
    usage: usageSnapshot(row),
    summary: row.summary,
    ...(row.clarification ? { clarification: row.clarification } : {}),
    poll_after_seconds: pollAfter(row.status),
    links: runLinks(row.id, b),
  };
}

/** The 202 body. `row` may be null if the read-back after commit failed; the run still exists. */
export function toAccept(run_id: string, row: RunRow | null, created: boolean, b: LinkBases): AcceptResponse {
  const status = row?.status ?? "queued";
  return {
    schema_version: "run.v1",
    run_id,
    status,
    phase: row?.phase ?? "planning",
    visibility: "private",
    created,
    poll_after_seconds: pollAfter(status) ?? 3,
    links: runLinks(run_id, b),
  };
}

export function toListItem(row: RunRow): RunListItem {
  return {
    run_id: row.id,
    question: row.request.question,
    status: row.status,
    research_outcome: row.research_outcome,
    client: row.client,
    created_at: row.created_at,
    finished_at: row.finished_at,
  };
}
