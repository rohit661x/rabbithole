import { test } from "node:test";
import assert from "node:assert/strict";
import { renderReportMarkdown, reportProblems, STANDARD_LIMITATIONS, type Report } from "../../packages/contracts/src/index.ts";

export function sampleReport(): Report {
  const criteria = [{ id: "K1", name: "No match in our search", question: "Is the claim missing from every paper our searches found?" }, { id: "K2", name: "Onset Versus Duration", question: "Can the study tell onset from duration?" }];
  return {
    schema_version: "report.v1", run_id: "r1", revision: 1, generated_at: "2026-12-10T23:00:00Z",
    question: { original: "Why do songs get stuck?", interpreted: "Why do some songs loop involuntarily?", context: null, in_scope: [], out_of_scope: [], assumptions: [] },
    assessment: { outcome: "candidate_passed_checks", summary: "One candidate cleared the recorded checks.", recommended_candidate_id: "C2.2", next_action: "Run the proposed diary study." },
    review_contract: { hash: "abc123abc123abc", criteria },
    candidates: [
      { id: "C1.1", cycle: 1, name: "Seam Lock", hypothesis: "h", rationale: "r", mechanism: null, status: "rejected", review: [{ criterion_id: "K1", result: "pass", note: "n", evidence: [] }, { criterion_id: "K2", result: "fail", note: "n", evidence: [{ source_id: "S1", stance: "challenges", reason: "x", access: "abstract" }] }], prior_work: null, counterevidence: [], supporting: [], proposed_test: null, review_summary: null },
      { id: "C2.2", cycle: 2, name: "Inner Voice Fit", hypothesis: "h2", rationale: "r2", mechanism: "m", status: "passed_checks", review: [{ criterion_id: "K1", result: "pass", note: "n", evidence: [] }, { criterion_id: "K2", result: "pass", note: "n", evidence: [] }], prior_work: { closest_source_id: "S1", what_it_shows: "w", difference: "d" }, counterevidence: [], supporting: [{ source_id: "S1", stance: "supports", reason: "y", access: "abstract" }], proposed_test: { summary: "s", baseline: "b", measurements: ["m"], confounds: [], setup: "x", falsification: "f", missing: [], datasets: [] }, review_summary: null },
    ],
    strategy_history: [{ version: 1, team: [], lessons: [], reason: null }],
    coverage: { evidence_access: "abstracts", providers: [{ provider: "openalex", searches: 1, succeeded: 1, failed: 0, results: 1 }], queries: [], sources_inspected: 1 },
    sources: [{ id: "S1", title: "Singing in the Brain", year: 2021, url: "https://doi.org/10.1/x", doi: "10.1/x", provider: "openalex", kind: "paper", access: "abstract" }],
    limitations: [...STANDARD_LIMITATIONS],
    provenance: { engine: "rabbithole-research/1.0.0", prompt_version: "p1", models: [], contract_hash: "abc123abc123abc", price_version: "est" },
    execution: { status: "completed", stop_reason: "objective_met", completeness: "full", cycles_run: 2, usage_at_publication: { estimated_cost_usd: "0.21", reserved_cost_usd: "0.00", input_tokens: 1, output_tokens: 1, model_calls: 1, searches: 1, price_version: "est", reconciliation: "settled" } },
  };
}

test("a well-formed report has no problems", () => assert.deepEqual(reportProblems(sampleReport()), []));

test("an invented citation is caught", () => {
  const r = sampleReport();
  r.candidates[1].supporting.push({ source_id: "S99", stance: "supports", reason: "made up", access: "abstract" });
  assert.match(reportProblems(r).join(), /unknown source S99/);
});

test("unknown never counts as a pass", () => {
  const r = sampleReport();
  r.candidates[1].review[1].result = "unknown";
  assert.match(reportProblems(r).join(), /marked passed but has a fail or unknown/);
});

test("a failed run cannot claim a full report, and limitations cannot be dropped", () => {
  const r = sampleReport();
  r.execution.status = "failed";
  r.limitations = r.limitations.slice(1);
  const p = reportProblems(r).join();
  assert.match(p, /only a completed run/);
  assert.match(p, /standard limitation is missing/);
});

test("markdown keeps the caveats and labels the test as not run", () => {
  const md = renderReportMarkdown(sampleReport());
  assert.match(md, /Proposed test \(not run\)/);
  for (const l of STANDARD_LIMITATIONS) assert.ok(md.includes(l));
  assert.match(md, /\[S1\] Singing in the Brain \(2021\)/);
});
