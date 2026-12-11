// The report builder. Deterministic: it reads RunState and makes no model call, so the same state
// always yields the same report, and nothing a model writes at the end can drop a caveat.
// Mapping from stop reason to execution status, outcome and completeness follows
// docs/product-direction.md section 10.
import {
  type Candidate, type CandidateStatus, ENGINE_VERSION, type ExecutionStatus, fromMicros, PRICE_VERSION, type Report, REPORT_SCHEMA_VERSION,
  reportProblems, type ReportCompleteness, type ResearchOutcome, type Source, STANDARD_LIMITATIONS, type StopReason, type UsageSnapshot,
} from "../../../../packages/contracts/src/index.ts";
import type { CandidateRow, RunState } from "../execution/port.ts";
import type { ModelSize } from "./model.ts";
import { PROMPT_VERSION } from "./prompts.ts";
import { toolName } from "./sources.ts";
import { type CandidateData, type ContractDoc, K1, type Strategy } from "./types.ts";

export interface AssembleInput {
  state: RunState;
  stop_reason: StopReason;
  /** From the plan stage when it stopped early. */
  questions?: string[];
  refusal?: string | null;
  interpreted?: string | null;
  assumptions?: string[];
  models: Record<ModelSize, string>;
  now: Date;
}

export interface Terminal {
  status: ExecutionStatus;
  outcome: ResearchOutcome;
  completeness: ReportCompleteness;
  stop_reason: StopReason;
  summary: string;
  clarification: { questions: string[] } | null;
}

const PROVIDER_NAME: Record<string, string> = { ...toolName, datacite: "DataCite" };
const NOT_FROZEN = "not-frozen";

/** Execution status and completeness for a stop reason (product-direction section 10). */
export function executionFor(stop: StopReason, runStatus: ExecutionStatus, hasEvidence: boolean): { status: ExecutionStatus; completeness: ReportCompleteness } {
  const some: ReportCompleteness = hasEvidence ? "partial" : "none";
  let r: { status: ExecutionStatus; completeness: ReportCompleteness };
  switch (stop) {
    case "objective_met":
    case "cycle_limit":
    case "insufficient_evidence":
      r = { status: "completed", completeness: "full" }; break;
    case "needs_clarification":
    case "policy_refusal":
      r = { status: "stopped", completeness: "none" }; break;
    case "budget_limit":
    case "deadline":
      r = { status: "stopped", completeness: some }; break;
    case "user_cancelled":
      r = { status: "cancelled", completeness: some }; break;
    default: // provider_failure, internal_error
      r = { status: "failed", completeness: some };
  }
  // A run being cancelled always ends cancelled, and a report that did not complete is never full.
  if (runStatus === "cancelling" || runStatus === "cancelled") r = { status: "cancelled", completeness: hasEvidence ? "partial" : "none" };
  return r;
}

/** Research outcome from what the candidates show, never from the stop reason alone. */
export function outcomeFor(stop: StopReason, candidates: Candidate[]): ResearchOutcome {
  if (candidates.some((c) => c.status === "passed_checks")) return "candidate_passed_checks";
  if (stop === "insufficient_evidence") return "insufficient_evidence";
  if (candidates.some((c) => c.status === "rejected")) return "no_candidate_passed";
  if (stop === "cycle_limit") return "insufficient_evidence"; // every cycle ran, but nothing could be assessed
  return "not_assessed";
}

const order = (id: string) => id.replace(/^C/, "").split(".").map(Number);
const byCandidate = (a: CandidateRow, b: CandidateRow) => { const [x1, y1] = order(a.id), [x2, y2] = order(b.id); return x1 - x2 || y1 - y2; };
const sid = (id: string) => Number(id.replace(/^S/, "")) || 0;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function toCandidate(row: CandidateRow): Candidate {
  const d = row.data as CandidateData;
  const status: CandidateStatus = row.status === "proposed" ? "unassessed" : row.status;
  return {
    id: row.id,
    cycle: row.cycle,
    name: d.name,
    hypothesis: d.hypothesis,
    rationale: d.rationale,
    mechanism: d.mechanism ?? null,
    status,
    review: status === "unassessed" ? [] : (d.review ?? []),
    prior_work: status === "unassessed" ? null : (d.prior_work ?? null),
    counterevidence: d.counterevidence ?? [],
    supporting: d.supporting ?? [],
    proposed_test: d.proposed_test ?? null,
    review_summary: d.review_summary ?? d.unassessed_reason ?? (row.status === "proposed" ? "The run stopped before this candidate was reviewed." : null),
  };
}

function usageOf(state: RunState): UsageSnapshot {
  const u = state.run.usage;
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

function texts(stop: StopReason, outcome: ResearchOutcome, candidates: Candidate[], criteria: number, cycles: number, input: AssembleInput, status: ExecutionStatus, completeness: ReportCompleteness) {
  const passed = candidates.find((c) => c.status === "passed_checks") ?? null;
  const assessed = candidates.filter((c) => c.status !== "unassessed");
  const early = completeness === "partial"
    ? ` The run ${status === "cancelled" ? "was cancelled" : status === "failed" ? "failed" : "stopped"} early (${stop.replace(/_/g, " ")}), so this report is partial.`
    : "";
  let summary: string, next: string;
  if (outcome === "candidate_passed_checks" && passed) {
    summary = `${passed.name} (${passed.id}) passed the configured AI review checks: it cleared the ${plural(criteria, "recorded criterion", "recorded criteria")} against the evidence inspected during this run. That does not make it true, globally novel or experimentally verified.${early}`;
    next = passed.proposed_test?.summary
      ? `Consider running the proposed test for ${passed.name}: ${passed.proposed_test.summary} It is a proposal; nothing was run.`
      : `Design a test for ${passed.name} before relying on it; this run only screened it.`;
  } else if (outcome === "no_candidate_passed") {
    const best = [...assessed].sort((a, b) => b.review.filter((r) => r.result === "pass").length - a.review.filter((r) => r.result === "pass").length)[0];
    const near = best ? ` The closest was ${best.name} (${best.id}), which passed ${best.review.filter((r) => r.result === "pass").length} of ${criteria} checks.` : "";
    summary = `None of the ${plural(assessed.length, "candidate")} assessed in ${plural(cycles, "cycle")} passed every review check, so this run does not recommend one.${near}${early}`;
    next = "Read the review notes on the closest candidate. A new run with a narrower question, more context or other sources may do better.";
  } else if (outcome === "insufficient_evidence") {
    summary = `The recorded searches did not return enough relevant evidence to propose and assess a candidate. This describes these searches, not the question itself.${early}`;
    next = "Broaden or rephrase the question, add context, or allow more sources, then start a new run.";
  } else if (stop === "needs_clarification") {
    const q = input.questions ?? [];
    summary = `The question was too ambiguous to plan research for, so nothing was assessed.${q.length ? ` Questions: ${q.join(" ")}` : ""}`;
    next = "Answer the clarification questions, add the answers as context, and start a new run.";
  } else if (stop === "policy_refusal") {
    summary = `The lab will not research this request, so nothing was assessed.${input.refusal ? ` ${input.refusal}` : ""}`;
    next = "No action: this kind of request is outside what the lab researches.";
  } else {
    const what = status === "cancelled" ? "was cancelled" : status === "failed" ? "failed" : "stopped";
    summary = `The run ${what} (${stop.replace(/_/g, " ")}) before any candidate could be assessed.${completeness === "partial" ? " The evidence gathered so far is listed below." : ""}`;
    next = stop === "budget_limit" ? "Raise the cost or search cap (within the alpha limits) and start a new run, or use the partial results."
      : stop === "deadline" ? "Allow more time (within the alpha limits) and start a new run, or use the partial results."
      : stop === "user_cancelled" ? "Start a new run if you still want an assessment."
      : stop === "provider_failure" ? "Try again later: the search or model providers were unavailable."
      : "Try again: the run hit an internal error.";
  }
  return { summary, next, recommended: outcome === "candidate_passed_checks" && passed ? passed.id : null };
}

/** Build the report and the terminal transition for it. Pure. */
export function buildReport(input: AssembleInput): { report: Report; terminal: Terminal } {
  const { state, stop_reason: stop } = input;
  const run = state.run, req = run.request;
  const contract = (state.contract?.contract as ContractDoc) ?? null;
  const criteria = contract?.criteria?.length ? contract.criteria : [K1];
  const candidates = [...state.candidates].sort(byCandidate).map(toCandidate);
  const rows = state.candidates.map((c) => c.data as CandidateData);

  // Sources: everything cited, plus everything a model was shown (inspected).
  const cited = new Set<string>(), inspected = new Set<string>();
  for (const c of candidates) {
    c.supporting.forEach((l) => cited.add(l.source_id));
    c.review.forEach((r) => r.evidence.forEach((l) => cited.add(l.source_id)));
    if (c.prior_work?.closest_source_id) cited.add(c.prior_work.closest_source_id);
    c.proposed_test?.datasets.forEach((d) => cited.add(d));
  }
  for (const d of rows) [...(d.inspected ?? []), ...(d.review_inspected ?? [])].forEach((id) => inspected.add(id));
  for (const j of state.jobs) if (j.kind === "explore" && j.result) {
    ((j.result.inspected ?? []) as string[]).forEach((id) => inspected.add(id));
    ((j.result.keys ?? []) as { source_id: string }[]).forEach((k) => cited.add(k.source_id));
  }
  const stored = new Map(state.sources.map((s) => [s.id, s]));
  const sources: Source[] = [...new Set([...cited, ...inspected])].filter((id) => stored.has(id)).sort((a, b) => sid(a) - sid(b)).map((id) => {
    const s = stored.get(id)!;
    return { id: s.id, title: s.title, year: s.year, url: s.url, doi: s.doi, provider: s.provider, kind: s.kind, access: s.access };
  });

  // Coverage: every retrieval, including failures.
  const providers = new Map<string, { provider: Source["provider"]; searches: number; succeeded: number; failed: number; results: number }>();
  for (const r of state.retrievals) {
    const p = providers.get(r.provider) ?? { provider: r.provider, searches: 0, succeeded: 0, failed: 0, results: 0 };
    p.searches++; if (r.ok) p.succeeded++; else p.failed++; p.results += r.count;
    providers.set(r.provider, p);
  }

  const hasEvidence = state.sources.length > 0 || candidates.length > 0;
  const exec = executionFor(stop, run.status, hasEvidence);
  const outcome = outcomeFor(stop, candidates);
  // A cycle ran if any of its explorers started or any of its candidates exists.
  const cyclesRun = new Set([
    ...state.jobs.filter((j) => j.kind === "explore" && j.status !== "queued" && j.status !== "cancelled").map((j) => j.cycle),
    ...candidates.map((c) => c.cycle),
  ]).size;
  const t = texts(stop, outcome, candidates, criteria.length, Math.max(1, cyclesRun), input, exec.status, exec.completeness);

  // Limitations: the standard four, then what went wrong in this run.
  const limitations = [...STANDARD_LIMITATIONS];
  for (const p of providers.values()) if (p.failed) limitations.push(`${PROVIDER_NAME[p.provider] ?? p.provider} did not answer ${p.failed} of ${p.searches} searches; anything only it holds is missing from this report.`);
  if (exec.status === "cancelled") limitations.push("The run was cancelled before it finished; later stages did not run.");
  else if (stop === "budget_limit") limitations.push("The run stopped at its cost or search cap before finishing; later stages did not run.");
  else if (stop === "deadline") limitations.push("The run reached its deadline before finishing; later stages did not run.");
  else if (stop === "provider_failure") limitations.push("Search or model providers stayed unavailable, so the run could not finish.");
  else if (stop === "internal_error") limitations.push("The run hit an internal error before it finished; this report shows what was completed.");
  const unassessed = candidates.filter((c) => c.status === "unassessed").length;
  if (unassessed) limitations.push(`${plural(unassessed, "candidate was", "candidates were")} not assessed; they are listed without review results.`);
  const dropped = rows.reduce((n, d) => n + (d.dropped_citations ?? 0) + (d.review_dropped_citations ?? 0), 0)
    + state.jobs.reduce((n, j) => n + (j.kind === "explore" ? Number(j.result?.dropped_citations) || 0 : 0), 0);
  if (dropped) limitations.push(`${plural(dropped, "citation label")} produced by the models did not match a source retrieved in this run and ${dropped === 1 ? "was" : "were"} removed.`);
  if (sources.some((s) => s.kind === "dataset")) limitations.push("Dataset matches are discovery only; no dataset was downloaded or analysed.");
  if (sources.some((s) => s.access === "metadata")) limitations.push("Some sources had no abstract; they are listed from metadata only and were not read.");
  if (run.usage.pending) limitations.push("Some model calls had an uncertain outcome; their estimated cost stays reserved, so usage is not final.");
  if (!contract) limitations.push("Planning did not produce review criteria for this request; only the standing prior-work criterion is listed.");

  const report: Report = {
    schema_version: REPORT_SCHEMA_VERSION,
    run_id: run.id,
    revision: state.latest_report_revision + 1,
    generated_at: input.now.toISOString(),
    question: {
      original: req.question,
      interpreted: contract?.interpreted || input.interpreted || req.question,
      context: req.context,
      in_scope: contract?.in_scope ?? req.constraints.in_scope,
      out_of_scope: contract?.out_of_scope ?? req.constraints.out_of_scope,
      assumptions: contract?.assumptions ?? input.assumptions ?? [],
    },
    assessment: { outcome, summary: t.summary, recommended_candidate_id: t.recommended, next_action: t.next },
    review_contract: { hash: state.contract?.hash ?? NOT_FROZEN, criteria },
    candidates,
    strategy_history: state.strategies.map((s) => ({ version: s.version, team: (s.strategy as Strategy).team ?? [], lessons: (s.strategy as Strategy).lessons ?? [], reason: s.reason })),
    coverage: {
      evidence_access: "abstracts",
      providers: [...providers.values()],
      queries: state.retrievals.map((r) => ({ provider: r.provider, query: r.query, ok: r.ok, results: r.count, at: r.at ?? input.now.toISOString() })),
      sources_inspected: sources.filter((s) => inspected.has(s.id) && s.access !== "metadata").length,
    },
    sources,
    limitations,
    provenance: {
      engine: ENGINE_VERSION,
      prompt_version: PROMPT_VERSION,
      models: [
        { role: "planner, synthesizer, reviewer, strategist", model: input.models.big },
        { role: "explorer", model: input.models.small },
      ],
      contract_hash: state.contract?.hash ?? NOT_FROZEN,
      price_version: PRICE_VERSION,
    },
    execution: { status: exec.status, stop_reason: stop, completeness: exec.completeness, cycles_run: cyclesRun, usage_at_publication: usageOf(state) },
  };
  return { report, terminal: terminalOf(report, input) };
}

function terminalOf(r: Report, input: AssembleInput): Terminal {
  return {
    status: r.execution.status,
    outcome: r.assessment.outcome,
    completeness: r.execution.completeness,
    stop_reason: r.execution.stop_reason ?? input.stop_reason,
    summary: r.assessment.summary,
    clarification: input.stop_reason === "needs_clarification" ? { questions: input.questions ?? [] } : null,
  };
}

/** Remove every citation that does not resolve to a listed source. */
export function stripLinks(r: Report): Report {
  const out = structuredClone(r);
  const ids = new Set(out.sources.map((s) => s.id));
  for (const c of out.candidates) {
    c.supporting = c.supporting.filter((l) => ids.has(l.source_id));
    for (const cr of c.review) cr.evidence = cr.evidence.filter((l) => ids.has(l.source_id));
    if (c.prior_work?.closest_source_id && !ids.has(c.prior_work.closest_source_id)) c.prior_work = null;
    if (c.proposed_test) c.proposed_test.datasets = c.proposed_test.datasets.filter((d) => ids.has(d));
  }
  return out;
}

/** Last resort: make the report consistent by withdrawing anything that cannot be stood behind. */
export function degrade(r: Report, problems: string[], input: AssembleInput): Report {
  const out = stripLinks(r);
  const criteria = out.review_contract.criteria[0]?.id === "K1" ? out.review_contract.criteria : [K1, ...out.review_contract.criteria.filter((c) => c.id !== "K1")];
  out.review_contract.criteria = criteria;
  const ids = criteria.map((c) => c.id).join();
  for (const c of out.candidates) {
    const complete = c.review.map((x) => x.criterion_id).join() === ids;
    if (c.status !== "unassessed" && !complete) { c.status = "unassessed"; c.review = []; c.prior_work = null; }
    if (c.status === "passed_checks" && c.review.some((x) => x.result !== "pass")) c.status = "rejected";
    if (c.status === "rejected" && !c.review.some((x) => x.result !== "pass")) { c.status = "unassessed"; c.review = []; }
  }
  const outcome = outcomeFor(input.stop_reason, out.candidates);
  out.assessment.outcome = outcome;
  if (outcome !== "candidate_passed_checks") out.assessment.recommended_candidate_id = null;
  else if (!out.candidates.some((c) => c.status === "passed_checks" && c.id === out.assessment.recommended_candidate_id)) {
    out.assessment.recommended_candidate_id = out.candidates.find((c) => c.status === "passed_checks")!.id;
  }
  if (out.execution.completeness === "full" && out.execution.status !== "completed") out.execution.completeness = "partial";
  for (const l of STANDARD_LIMITATIONS) if (!out.limitations.includes(l)) out.limitations.unshift(l);
  out.limitations.push(`Parts of this report failed integrity checks and were removed or marked unassessed (${problems.slice(0, 3).join("; ")}).`);
  return out;
}

/**
 * Build a publishable report: check it with reportProblems(); if anything is wrong, strip the
 * offending links and check again; if still wrong, publish a degraded report that says so.
 */
export function assembleReport(input: AssembleInput, warn: (msg: string, data?: Record<string, unknown>) => void = () => {}): { report: Report; terminal: Terminal } {
  const built = buildReport(input);
  let report = built.report;
  let problems = reportProblems(report);
  if (problems.length) {
    warn("report had problems; stripping links", { problems });
    report = stripLinks(report);
    problems = reportProblems(report);
  }
  if (problems.length) {
    warn("report still had problems; publishing a degraded report", { problems });
    report = degrade(report, problems, input);
    const left = reportProblems(report);
    if (left.length) throw new Error(`report failed integrity checks: ${left.join("; ")}`);
  }
  return { report, terminal: terminalOf(report, input) };
}
