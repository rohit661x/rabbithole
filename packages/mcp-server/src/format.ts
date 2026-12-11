// Tool argument parsing and result formatting for the four Rabbithole MCP tools.
// Shared verbatim by the stdio server (backed by the SDK) and the hosted /mcp endpoint
// (backed by the research service), so every host sees the same text and the same structure.
// Pure and dependency-free apart from the contracts.
import {
  type AcceptResponse,
  type ApiError,
  apiError,
  type Candidate,
  type Phase,
  renderReportMarkdown,
  type Report,
  type ResearchRequest,
  type RunView,
  type UsageSnapshot,
} from "../../contracts/src/index.ts";

export interface ToolResult {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  [key: string]: unknown;
}

export type ResultFormat = "summary" | "markdown" | "json";
type Parsed<T> = ({ ok: true } & T) | { ok: false; error: ApiError };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const plain = (s: string) => s.replace(/_/g, " ");

function onlyKnown(args: Record<string, unknown>, known: string[]): ApiError | null {
  const extra = Object.keys(args).filter((k) => !known.includes(k));
  return extra.length ? apiError("invalid_request", `unknown argument "${extra[0]}" (allowed: ${known.join(", ")})`) : null;
}

const START_ARGS = ["question", "context", "in_scope", "out_of_scope", "allowed_sources", "include_datasets", "max_cost_usd", "max_cycles", "idempotency_key"];

/** rabbithole_start_research arguments -> a ResearchRequest. Full validation happens in validateRequest on the server. */
export function parseStartArgs(args: unknown): Parsed<{ request: ResearchRequest; idempotency_key: string | null }> {
  if (!isObj(args)) return { ok: false, error: apiError("invalid_request", "arguments must be an object with at least a question.") };
  const bad = onlyKnown(args, START_ARGS);
  if (bad) return { ok: false, error: bad };
  const request: Record<string, unknown> = { question: args.question };
  if (args.context !== undefined) request.context = args.context;
  const constraints: Record<string, unknown> = {};
  for (const k of ["in_scope", "out_of_scope", "allowed_sources", "include_datasets"]) if (args[k] !== undefined) constraints[k] = args[k];
  if (Object.keys(constraints).length) request.constraints = constraints;
  const budget: Record<string, unknown> = {};
  if (args.max_cost_usd !== undefined) budget.max_cost_usd = args.max_cost_usd;
  if (args.max_cycles !== undefined) budget.max_cycles = args.max_cycles;
  if (Object.keys(budget).length) request.budget = budget;
  const key = args.idempotency_key;
  if (key !== undefined && (typeof key !== "string" || !key.trim() || key.length > 200)) {
    return { ok: false, error: apiError("invalid_request", "idempotency_key must be a non-empty string of at most 200 characters.") };
  }
  return { ok: true, request: request as unknown as ResearchRequest, idempotency_key: typeof key === "string" ? key.trim() : null };
}

export function parseRunIdArgs(args: unknown): Parsed<{ run_id: string }> {
  if (!isObj(args)) return { ok: false, error: apiError("invalid_request", "arguments must be an object with a run_id.") };
  const bad = onlyKnown(args, ["run_id"]);
  if (bad) return { ok: false, error: bad };
  if (typeof args.run_id !== "string" || !UUID_RE.test(args.run_id.trim())) {
    return { ok: false, error: apiError("invalid_request", "run_id must be the UUID returned by rabbithole_start_research.") };
  }
  return { ok: true, run_id: args.run_id.trim() };
}

export function parseResultArgs(args: unknown): Parsed<{ run_id: string; format: ResultFormat }> {
  if (!isObj(args)) return { ok: false, error: apiError("invalid_request", "arguments must be an object with a run_id.") };
  const bad = onlyKnown(args, ["run_id", "format"]);
  if (bad) return { ok: false, error: bad };
  const format = args.format ?? "summary";
  if (format !== "summary" && format !== "markdown" && format !== "json") {
    return { ok: false, error: apiError("invalid_request", "format must be \"summary\", \"markdown\" or \"json\".") };
  }
  const id = parseRunIdArgs({ run_id: args.run_id });
  return id.ok ? { ok: true, run_id: id.run_id, format } : id;
}

// ---- results ----

const result = (text: string, structuredContent: Record<string, unknown>): ToolResult => ({ content: [{ type: "text", text }], structuredContent });

export function errorResult(e: ApiError): ToolResult {
  const hint = e.retryable ? " This is temporary; retry the same call." : "";
  return { content: [{ type: "text", text: `Error ${e.code}: ${e.message}${hint}` }], structuredContent: { error: e }, isError: true };
}

export function startedResult(a: AcceptResponse, idempotency_key: string | null): ToolResult {
  const lead = a.created ? `Started research run ${a.run_id}` : `A run already exists for this idempotency_key: ${a.run_id}`;
  const text = [
    `${lead} (${a.status}, phase ${a.phase}).`,
    `It runs in the background, usually for a few minutes. Call rabbithole_get_run with this run_id in about ${a.poll_after_seconds} s, then rabbithole_get_result once it has finished.`,
    idempotency_key ? `If this call seemed to fail, retry with idempotency_key "${idempotency_key}" so no second run starts.` : "",
    `Watch it live: ${a.links.web}`,
  ].filter(Boolean).join("\n");
  return result(text, {
    run_id: a.run_id,
    created: a.created,
    status: a.status,
    phase: a.phase,
    poll_after_seconds: a.poll_after_seconds,
    idempotency_key,
    links: { web: a.links.web },
  });
}

/** Compact run status: enough to decide whether to poll, fetch the result, or answer a clarification. */
export function runResult(v: RunView, lead?: string): ToolResult {
  const terminal = v.poll_after_seconds === null;
  const lines = [
    lead ?? `Run ${v.run_id}: ${v.status}${terminal ? "" : `, phase ${v.phase}, cycle ${v.cycle} of at most ${v.limits.max_cycles}`}.`,
    v.summary ?? "",
    `Spent about $${v.usage.estimated_cost_usd} of a $${v.limits.max_cost_usd} cap (${v.usage.searches} searches, ${v.usage.model_calls} model calls).`,
  ];
  if (terminal) {
    lines.push(
      `Finished: ${v.stop_reason ? plain(v.stop_reason) : "no stop reason"}; outcome ${v.research_outcome ? plain(v.research_outcome) : "not assessed"}; ${v.report_completeness} report.`,
    );
    if (v.clarification?.questions.length) lines.push("The lab needs clarification. Ask the user, then start a new run with a sharper question:", ...v.clarification.questions.map((q) => `- ${q}`));
    else if (v.report_completeness !== "none") lines.push("Call rabbithole_get_result for the report.");
  } else {
    lines.push(`Still working. Poll again in ${v.poll_after_seconds} s.`);
  }
  lines.push(`Web view: ${v.links.web}`);
  return result(lines.filter(Boolean).join("\n"), {
    run_id: v.run_id,
    status: v.status,
    phase: v.phase,
    cycle: v.cycle,
    research_outcome: v.research_outcome,
    report_completeness: v.report_completeness,
    stop_reason: v.stop_reason,
    summary: v.summary,
    ...(v.clarification ? { clarification: v.clarification } : {}),
    usage: { estimated_cost_usd: v.usage.estimated_cost_usd, max_cost_usd: v.limits.max_cost_usd, searches: v.usage.searches, model_calls: v.usage.model_calls },
    deadline_at: v.deadline_at,
    poll_after_seconds: v.poll_after_seconds,
    links: { web: v.links.web },
  });
}

export function cancelResult(v: RunView): ToolResult {
  const lead = v.status === "cancelling"
    ? `Cancellation requested for run ${v.run_id}. No new paid work starts; calls already in flight may still be charged. It will end as cancelled shortly.`
    : v.poll_after_seconds === null
    ? `Run ${v.run_id} had already finished (${v.status}); nothing to cancel.`
    : `Run ${v.run_id} is ${v.status}.`;
  return runResult(v, lead);
}

/** Not an error: the run is simply not finished yet. */
export function notReadyResult(run_id: string, d: { status?: unknown; phase?: unknown; poll_after_seconds?: unknown }): ToolResult {
  const poll = typeof d.poll_after_seconds === "number" ? d.poll_after_seconds : 5;
  const phase = typeof d.phase === "string" ? d.phase : "unknown";
  const status = typeof d.status === "string" ? d.status : "running";
  return result(`Run ${run_id} is still ${status} (phase ${phase}). The report is not ready; poll again in ${poll} s with rabbithole_get_run or rabbithole_get_result.`, {
    run_id,
    ready: false,
    status,
    phase: phase as Phase,
    poll_after_seconds: poll,
  });
}

const OUTCOME_TEXT: Record<Report["assessment"]["outcome"], string> = {
  candidate_passed_checks: "A candidate passed every review check",
  no_candidate_passed: "No candidate passed every review check",
  insufficient_evidence: "Too little relevant evidence to judge",
  not_assessed: "Not assessed",
};

/** The passed (recommended) candidate, else the one that came closest: most passes, fewest fails, latest cycle. */
export function bestCandidate(r: Report): { candidate: Candidate; passed: boolean } | null {
  const rec = r.candidates.find((c) => c.id === r.assessment.recommended_candidate_id && c.status === "passed_checks")
    ?? r.candidates.find((c) => c.status === "passed_checks");
  if (rec) return { candidate: rec, passed: true };
  const score = (c: Candidate) => [c.review.filter((x) => x.result === "pass").length, -c.review.filter((x) => x.result === "fail").length, c.cycle];
  const assessed = r.candidates.filter((c) => c.review.length);
  if (!assessed.length) return null;
  const best = assessed.reduce((a, b) => {
    const [x, y] = [score(a), score(b)];
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return y[i] > x[i] ? b : a;
    return a;
  });
  return { candidate: best, passed: false };
}

export interface ReportSummary {
  run_id: string;
  ready: true;
  outcome: Report["assessment"]["outcome"];
  status: Report["execution"]["status"];
  stop_reason: Report["execution"]["stop_reason"];
  completeness: Report["execution"]["completeness"];
  summary: string;
  next_action: string;
  candidate: {
    id: string;
    name: string;
    passed_review: boolean;
    hypothesis: string;
    proposed_test: string | null;
    closest_prior_work: { source: { id: string; title: string; year: number | null; url: string } | null; what_it_shows: string; difference: string } | null;
  } | null;
  limitations: string[];
  counts: { candidates: number; passed: number; cycles: number; sources: number; searches: number };
  links: { web?: string; report_markdown?: string };
}

export function summarizeReport(r: Report, links: { web?: string; report_markdown?: string } = {}): ReportSummary {
  const best = bestCandidate(r);
  const src = new Map(r.sources.map((s) => [s.id, s]));
  const c = best?.candidate;
  const pw = c?.prior_work;
  const s = pw?.closest_source_id ? src.get(pw.closest_source_id) : undefined;
  return {
    run_id: r.run_id,
    ready: true,
    outcome: r.assessment.outcome,
    status: r.execution.status,
    stop_reason: r.execution.stop_reason,
    completeness: r.execution.completeness,
    summary: r.assessment.summary,
    next_action: r.assessment.next_action,
    candidate: c
      ? {
        id: c.id,
        name: c.name,
        passed_review: best!.passed,
        hypothesis: c.hypothesis,
        proposed_test: c.proposed_test?.summary ?? null,
        closest_prior_work: pw ? { source: s ? { id: s.id, title: s.title, year: s.year, url: s.url } : null, what_it_shows: pw.what_it_shows, difference: pw.difference } : null,
      }
      : null,
    limitations: r.limitations,
    counts: {
      candidates: r.candidates.length,
      passed: r.candidates.filter((x) => x.status === "passed_checks").length,
      cycles: r.execution.cycles_run,
      sources: r.sources.length,
      searches: r.coverage.providers.reduce((n, p) => n + p.searches, 0),
    },
    links,
  };
}

export function summaryText(s: ReportSummary): string {
  const L: string[] = [];
  L.push(`Outcome: ${OUTCOME_TEXT[s.outcome]}. Run ${s.status}${s.stop_reason ? ` (${plain(s.stop_reason)})` : ""}, ${s.completeness} report, ${s.counts.cycles} cycle${s.counts.cycles === 1 ? "" : "s"}.`);
  L.push(s.summary, `Next action: ${s.next_action}`);
  const c = s.candidate;
  if (c) {
    L.push("", c.passed_review
      ? `Candidate ${c.id} "${c.name}" passed review: it cleared the recorded AI review checks against the abstracts inspected. It is not proven and not certified novel.`
      : `Closest candidate ${c.id} "${c.name}" did not pass review.`);
    L.push(`Hypothesis: ${c.hypothesis}`);
    if (c.proposed_test) L.push(`Proposed test (not run): ${c.proposed_test}`);
    const pw = c.closest_prior_work;
    if (pw) {
      const src = pw.source ? `[${pw.source.id}] ${pw.source.title}${pw.source.year ? ` (${pw.source.year})` : ""} ${pw.source.url}` : "none located in our search";
      L.push(`Closest prior work: ${src}. ${pw.what_it_shows} Difference claimed: ${pw.difference}`);
    }
  } else {
    L.push("", "No candidate was assessed.");
  }
  L.push("", "Limitations:", ...s.limitations.map((x) => `- ${x}`));
  L.push("", `Counts: ${s.counts.candidates} candidate${s.counts.candidates === 1 ? "" : "s"} (${s.counts.passed} passed), ${s.counts.sources} sources, ${s.counts.searches} searches.`);
  L.push(`Full report: call rabbithole_get_result with format "markdown"${s.links.web ? `, or open ${s.links.web}` : ""}.`);
  return L.join("\n");
}

export function reportResult(r: Report, format: ResultFormat, opts: { links?: { web?: string; report_markdown?: string }; current_usage?: UsageSnapshot } = {}): ToolResult {
  if (format === "markdown") return result(renderReportMarkdown(r), { run_id: r.run_id, ready: true, format: "markdown", outcome: r.assessment.outcome });
  if (format === "json") {
    const body = { report: r, ...(opts.current_usage ? { current_usage: opts.current_usage } : {}) };
    return result(JSON.stringify(body), body as unknown as Record<string, unknown>);
  }
  const s = summarizeReport(r, opts.links ?? {});
  return result(summaryText(s), s as unknown as Record<string, unknown>);
}
