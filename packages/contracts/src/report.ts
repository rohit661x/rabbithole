// The report: the product. JSON, Markdown and the website all render this one object.
// It must carry its own meaning, because the person reading it may never see Rabbithole.
//
// Words matter here:
// - A candidate that passed review "cleared the recorded screening criteria against the evidence
//   inspected during this run". It is not true, not globally novel, not experimentally verified.
// - "unknown" means a check could not be assessed. It never counts as a pass.
// - A proposed test is a proposal. Nothing in v1 runs experiments.
import type { SourceId } from "./request.ts";
import type { ExecutionStatus, ReportCompleteness, ResearchOutcome, StopReason, UsageSnapshot } from "./run.ts";

export const REPORT_SCHEMA_VERSION = "report.v1";

export type Access = "metadata" | "abstract" | "full_text";

export interface Source {
  id: string; // "S1", "S2"... stable within the report
  title: string;
  year: number | null;
  url: string;
  doi: string | null;
  provider: SourceId | "datacite";
  kind: "paper" | "dataset";
  /** How much of it was actually inspected. Metadata-only records are never presented as read. */
  access: Access;
}

export interface EvidenceLink {
  source_id: string; // must exist in report.sources
  stance: "supports" | "challenges" | "context";
  reason: string;
  access: Access;
}

export interface Criterion {
  id: string; // "K1".."K4"; K1 is always the prior-work check
  name: string;
  question: string; // yes means pass
}

export interface CriterionResult {
  criterion_id: string;
  result: "pass" | "fail" | "unknown";
  note: string;
  evidence: EvidenceLink[];
}

export interface ProposedTest {
  summary: string;
  baseline: string | null; // null when one could not be specified; say so in missing
  measurements: string[];
  confounds: string[];
  setup: string;
  falsification: string | null;
  missing: string[]; // parts of a proper test that could not be specified
  datasets: string[]; // source ids of kind "dataset" that might be used; discovery only
}

export type CandidateStatus = "passed_checks" | "rejected" | "unassessed";

export interface Candidate {
  id: string; // "C1.1" = cycle 1, idea 1
  cycle: number;
  name: string;
  hypothesis: string;
  rationale: string;
  mechanism: string | null;
  status: CandidateStatus;
  review: CriterionResult[]; // one per criterion, in contract order; empty if unassessed
  prior_work: { closest_source_id: string | null; what_it_shows: string; difference: string } | null;
  counterevidence: string[];
  supporting: EvidenceLink[];
  proposed_test: ProposedTest | null;
  review_summary: string | null;
}

export interface StrategyVersion {
  version: number;
  team: { title: string; brief: string; source: SourceId; query: string }[];
  lessons: string[]; // cumulative rules the lab wrote for itself
  reason: string | null; // why this version exists (null for version 1)
}

export interface Report {
  schema_version: typeof REPORT_SCHEMA_VERSION;
  run_id: string;
  revision: number;
  generated_at: string;
  question: {
    original: string;
    interpreted: string;
    context: string | null;
    in_scope: string[];
    out_of_scope: string[];
    assumptions: string[];
  };
  assessment: {
    outcome: ResearchOutcome;
    /** Plain statement of what this run supports recommending, or why it recommends nothing. */
    summary: string;
    recommended_candidate_id: string | null;
    next_action: string;
  };
  review_contract: { hash: string; criteria: Criterion[] };
  candidates: Candidate[]; // every cycle, including rejected ones
  strategy_history: StrategyVersion[];
  coverage: {
    evidence_access: "abstracts";
    providers: { provider: SourceId | "datacite"; searches: number; succeeded: number; failed: number; results: number }[];
    queries: { provider: SourceId | "datacite"; query: string; ok: boolean; results: number; at: string }[];
    sources_inspected: number;
  };
  sources: Source[];
  limitations: string[];
  provenance: {
    engine: string; // e.g. "rabbithole-research/1.0.0"
    prompt_version: string;
    models: { role: string; model: string }[];
    contract_hash: string;
    price_version: string;
  };
  execution: {
    status: ExecutionStatus;
    stop_reason: StopReason | null;
    completeness: ReportCompleteness;
    cycles_run: number;
    usage_at_publication: UsageSnapshot;
  };
}

/** Limitations every v1 report carries, whatever happened. */
export const STANDARD_LIMITATIONS = [
  "Evidence is limited to titles and abstracts returned by the recorded searches; full texts were not read.",
  "Review judgments were made by AI models against the recorded criteria; no human expert reviewed them.",
  "\"No match in our search\" means no matching work was located in these searches. It does not certify novelty.",
  "No experiment was run. Proposed tests are proposals.",
];

/**
 * Integrity rules a report must satisfy before it can be published. Returns the problems found;
 * an empty list means the report is publishable. Run this in the worker and in tests.
 */
export function reportProblems(r: Report): string[] {
  const out: string[] = [];
  const ids = new Set(r.sources.map((s) => s.id));
  const criteria = r.review_contract.criteria.map((c) => c.id);
  const link = (where: string, l: EvidenceLink) => {
    if (!ids.has(l.source_id)) out.push(`${where} cites unknown source ${l.source_id}`);
  };
  if (r.schema_version !== REPORT_SCHEMA_VERSION) out.push("wrong schema_version");
  if (!criteria.length || criteria[0] !== "K1") out.push("review contract must start with K1, the prior-work check");
  for (const c of r.candidates) {
    c.supporting.forEach((l) => link(`${c.id}.supporting`, l));
    c.review.forEach((cr) => cr.evidence.forEach((l) => link(`${c.id}.${cr.criterion_id}`, l)));
    if (c.prior_work?.closest_source_id && !ids.has(c.prior_work.closest_source_id)) out.push(`${c.id}.prior_work cites unknown source`);
    c.proposed_test?.datasets.forEach((d) => { if (!ids.has(d)) out.push(`${c.id}.proposed_test cites unknown dataset ${d}`); });
    if (c.status !== "unassessed") {
      if (c.review.map((x) => x.criterion_id).join() !== criteria.join()) out.push(`${c.id} must have one result per criterion, in order`);
    }
    if (c.status === "passed_checks" && c.review.some((x) => x.result !== "pass")) out.push(`${c.id} is marked passed but has a fail or unknown`);
    if (c.status === "rejected" && !c.review.some((x) => x.result !== "pass")) out.push(`${c.id} is marked rejected but every check passed`);
  }
  const passed = r.candidates.filter((c) => c.status === "passed_checks");
  const rec = r.assessment.recommended_candidate_id;
  if (r.assessment.outcome === "candidate_passed_checks" && !passed.length) out.push("outcome says a candidate passed, but none did");
  if (r.assessment.outcome !== "candidate_passed_checks" && passed.length) out.push("a candidate passed, but the outcome says otherwise");
  if (rec && !passed.some((c) => c.id === rec)) out.push("recommended candidate must be one that passed");
  if (r.execution.completeness === "full" && r.execution.status !== "completed") out.push("only a completed run can have a full report");
  for (const l of STANDARD_LIMITATIONS) if (!r.limitations.includes(l)) out.push("a standard limitation is missing");
  return [...new Set(out)];
}
