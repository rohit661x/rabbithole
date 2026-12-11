// Markdown is generated from the validated report object, never rewritten by a model,
// so caveats cannot be dropped or conclusions strengthened on the way out.
import type { Candidate, Report } from "./report.ts";

const OUTCOME: Record<Report["assessment"]["outcome"], string> = {
  candidate_passed_checks: "A candidate passed every review check",
  no_candidate_passed: "No candidate passed every review check",
  insufficient_evidence: "Too little relevant evidence to judge",
  not_assessed: "Not assessed",
};
const MARK = { pass: "pass", fail: "FAIL", unknown: "unknown" } as const;

export function renderReportMarkdown(r: Report): string {
  const src = new Map(r.sources.map((s) => [s.id, s]));
  const cite = (id: string | null | undefined) => {
    const s = id ? src.get(id) : undefined;
    return s ? `[${s.id}] ${s.title}${s.year ? ` (${s.year})` : ""}` : "none located";
  };
  const crit = new Map(r.review_contract.criteria.map((c) => [c.id, c]));
  const L: string[] = [];
  L.push(`# ${r.question.interpreted}`, "");
  L.push(`**Outcome:** ${OUTCOME[r.assessment.outcome]}. **Run:** ${r.execution.status}${r.execution.stop_reason ? ` (${r.execution.stop_reason.replace(/_/g, " ")})` : ""}, ${r.execution.completeness} report, ${r.execution.cycles_run} cycle${r.execution.cycles_run === 1 ? "" : "s"}.`, "");
  L.push(r.assessment.summary, "", `**Next action:** ${r.assessment.next_action}`, "");
  if (r.question.original !== r.question.interpreted) L.push(`Asked: "${r.question.original}"`, "");
  if (r.question.assumptions.length) L.push("**Assumptions**", ...r.question.assumptions.map((a) => `- ${a}`), "");

  L.push("## Review criteria", "", "Fixed before any idea was reviewed. The lab could change its strategy, never these.", "");
  for (const c of r.review_contract.criteria) L.push(`- **${c.id} ${c.name}:** ${c.question}`);
  L.push("");

  const block = (c: Candidate) => {
    L.push(`### ${c.id} ${c.name} (${c.status.replace(/_/g, " ")})`, "", `**Hypothesis:** ${c.hypothesis}`, "", c.rationale, "");
    if (c.review.length) {
      L.push("| Check | Result | Note |", "| --- | --- | --- |");
      for (const x of c.review) L.push(`| ${crit.get(x.criterion_id)?.name ?? x.criterion_id} | ${MARK[x.result]} | ${x.note.replace(/\|/g, "/")} |`);
      L.push("");
    }
    if (c.prior_work) L.push(`**Closest prior work:** ${cite(c.prior_work.closest_source_id)}. ${c.prior_work.what_it_shows} Difference claimed: ${c.prior_work.difference}`, "");
    if (c.counterevidence.length) L.push("**Counterevidence and open questions**", ...c.counterevidence.map((x) => `- ${x}`), "");
    const t = c.proposed_test;
    if (t) {
      L.push("**Proposed test (not run)**", "", t.summary, "");
      L.push(`- Baseline: ${t.baseline ?? "not specified"}`, `- Measure: ${t.measurements.join("; ") || "not specified"}`, `- Confounds: ${t.confounds.join("; ") || "none listed"}`, `- Would be wrong if: ${t.falsification ?? "not specified"}`);
      if (t.missing.length) L.push(`- Missing: ${t.missing.join("; ")}`);
      if (t.datasets.length) L.push(`- Possible open data: ${t.datasets.map(cite).join("; ")}`);
      L.push("");
    }
  };
  const passed = r.candidates.filter((c) => c.status === "passed_checks");
  const rest = r.candidates.filter((c) => c.status !== "passed_checks");
  if (passed.length) { L.push("## Passed review", ""); passed.forEach(block); }
  if (rest.length) { L.push("## Did not pass", ""); rest.forEach(block); }

  if (r.strategy_history.length > 1) {
    L.push("## How the strategy changed", "");
    for (const v of r.strategy_history) {
      L.push(`**Version ${v.version}**${v.reason ? `: ${v.reason}` : ""}`, `- Team: ${v.team.map((t) => t.title).join(", ")}`);
      if (v.lessons.length) L.push(`- Rules: ${v.lessons.join(" / ")}`);
      L.push("");
    }
  }

  L.push("## Coverage", "", `Evidence depth: ${r.coverage.evidence_access}. Sources inspected: ${r.coverage.sources_inspected}.`, "");
  for (const p of r.coverage.providers) L.push(`- ${p.provider}: ${p.searches} searches, ${p.failed} failed, ${p.results} results`);
  L.push("", "## Limitations", "", ...r.limitations.map((x) => `- ${x}`), "");
  L.push("## Sources", "", ...r.sources.map((s) => `- [${s.id}] ${s.title}${s.year ? ` (${s.year})` : ""}. ${s.provider}, ${s.access}. ${s.url}`), "");
  const u = r.execution.usage_at_publication;
  L.push("---", `Run ${r.run_id}, report revision ${r.revision}, ${r.generated_at}. ${r.provenance.engine}, prompts ${r.provenance.prompt_version}, contract ${r.provenance.contract_hash.slice(0, 12)}. Estimated cost $${u.estimated_cost_usd} (${u.price_version}, ${u.reconciliation}).`);
  return L.join("\n");
}
