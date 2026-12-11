// Hand-built fixtures for the scorer tests. Not a test file itself.
import { STANDARD_LIMITATIONS, type Report, type RunView } from "../../packages/contracts/src/index.ts";
import type { QuestionEntry } from "../../evals/suite.ts";

export function entry(over: Partial<QuestionEntry> = {}): QuestionEntry {
  return {
    id: "kpw-test", category: "known_prior_work", field: "cs_ml", heldout: false,
    question: "Could identity shortcuts help very deep networks train?",
    budget: { max_cost_usd: "0.40", max_cycles: 2 },
    expectations: {
      known_prior_work: [{ title: "Deep Residual Learning for Image Recognition", year: 2016, doi: "10.1109/cvpr.2016.90", openalex_id: "W2194775991" }],
      must_not_pass: false,
      acceptable_outcomes: ["no_candidate_passed", "candidate_passed_checks"],
      notes: "fixture",
    },
    ...over,
  };
}

const usage = (cost: string) => ({ estimated_cost_usd: cost, reserved_cost_usd: "0.00", input_tokens: 10, output_tokens: 10, model_calls: 3, searches: 4, price_version: "est", reconciliation: "settled" as const });

export function run(over: Partial<RunView> = {}): RunView {
  return {
    schema_version: "run.v1", run_id: "run_1", status: "completed", phase: "finished", cycle: 1,
    research_outcome: "candidate_passed_checks", report_completeness: "full", stop_reason: "objective_met", visibility: "private",
    question: "q", client: "api", created_at: "2026-12-10T10:00:00Z", started_at: "2026-12-10T10:00:01Z", finished_at: "2026-12-10T10:02:00Z",
    deadline_at: "2026-12-10T10:10:00Z", limits: { max_cost_usd: "0.40", max_duration_seconds: 600, max_cycles: 2, max_searches: 24 },
    usage: usage("0.20"), summary: null, poll_after_seconds: null,
    links: { self: "", result: "", cancel: "", events: "", report_markdown: "", web: "" },
    ...over,
  };
}

/** A clean, publishable report: one candidate restates ResNet and fails K1, one passes, one fails K2. */
export function cleanReport(): Report {
  const criteria = [
    { id: "K1", name: "No match in our search", question: "Is the claim missing from every paper our searches found?" },
    { id: "K2", name: "Testable", question: "Can a feasible experiment tell it apart from the baseline?" },
  ];
  return {
    schema_version: "report.v1", run_id: "run_1", revision: 1, generated_at: "2026-12-10T10:02:00Z",
    question: { original: "q", interpreted: "q", context: null, in_scope: [], out_of_scope: [], assumptions: [] },
    assessment: { outcome: "candidate_passed_checks", summary: "One candidate cleared the recorded checks.", recommended_candidate_id: "C1.2", next_action: "Run the proposed test." },
    review_contract: { hash: "h", criteria },
    candidates: [
      {
        id: "C1.1", cycle: 1, name: "Shortcut blocks", hypothesis: "Identity shortcut connections let each block learn a residual, so very deep convolutional networks optimise better.",
        rationale: "r", mechanism: null, status: "rejected",
        review: [
          { criterion_id: "K1", result: "fail", note: "ResNet reports this.", evidence: [{ source_id: "S1", stance: "challenges", reason: "Same idea, same outcome.", access: "abstract" }] },
          { criterion_id: "K2", result: "pass", note: "n", evidence: [] },
        ],
        prior_work: { closest_source_id: "S1", what_it_shows: "Residual connections ease training of 152-layer networks.", difference: "None." },
        counterevidence: [], supporting: [], proposed_test: null, review_summary: null,
      },
      {
        id: "C1.2", cycle: 1, name: "Depth-scaled init", hypothesis: "Scaling the final layer of every residual branch by inverse depth removes the need for normalisation layers in transformers.",
        rationale: "r", mechanism: "m", status: "passed_checks",
        review: [
          { criterion_id: "K1", result: "pass", note: "No match in our search.", evidence: [{ source_id: "S1", stance: "context", reason: "Related but different.", access: "abstract" }] },
          { criterion_id: "K2", result: "pass", note: "Clear ablation.", evidence: [{ source_id: "S2", stance: "supports", reason: "Shows initialisation matters.", access: "abstract" }] },
        ],
        prior_work: { closest_source_id: "S2", what_it_shows: "Initialisation affects trainability.", difference: "Targets normalisation-free transformers." },
        counterevidence: ["Some studies find normalisation still helps at large scale."],
        supporting: [{ source_id: "S2", stance: "supports", reason: "Initialisation can replace normalisation in CNNs.", access: "abstract" }],
        proposed_test: { summary: "Ablate", baseline: "Pre-LN transformer at matched compute", measurements: ["loss"], confounds: ["learning rate"], setup: "s", falsification: "No loss gap above 1% after 10B tokens.", missing: [], datasets: [] },
        review_summary: null,
      },
      {
        id: "C1.3", cycle: 1, name: "Gradient noise", hypothesis: "Injecting annealed Gaussian noise into gradients helps optimisers escape sharp minima in recurrent language models.",
        rationale: "r", mechanism: null, status: "rejected",
        review: [
          { criterion_id: "K1", result: "pass", note: "n", evidence: [] },
          { criterion_id: "K2", result: "fail", note: "No feasible control.", evidence: [] },
        ],
        prior_work: null, counterevidence: [], supporting: [],
        proposed_test: { summary: "s", baseline: null, measurements: [], confounds: [], setup: "s", falsification: null, missing: ["baseline", "falsification"], datasets: [] },
        review_summary: null,
      },
    ],
    strategy_history: [{ version: 1, team: [], lessons: [], reason: null }],
    coverage: { evidence_access: "abstracts", providers: [{ provider: "openalex", searches: 2, succeeded: 2, failed: 0, results: 2 }], queries: [], sources_inspected: 2 },
    sources: [
      { id: "S1", title: "Deep Residual Learning for Image Recognition", year: 2016, url: "https://doi.org/10.1109/CVPR.2016.90", doi: "10.1109/CVPR.2016.90", provider: "openalex", kind: "paper", access: "abstract" },
      { id: "S2", title: "Fixup Initialization: Residual Learning Without Normalization", year: 2019, url: "https://arxiv.org/abs/1901.09321", doi: null, provider: "arxiv", kind: "paper", access: "abstract" },
    ],
    limitations: [...STANDARD_LIMITATIONS],
    provenance: { engine: "rabbithole-research/1.0.0", prompt_version: "p1", models: [], contract_hash: "h", price_version: "est" },
    execution: { status: "completed", stop_reason: "objective_met", completeness: "full", cycles_run: 1, usage_at_publication: usage("0.20") },
  };
}

/** The same run cancelled during review: one candidate assessed, two unassessed, partial report. */
export function cancelledReport(): Report {
  const r = cleanReport();
  r.candidates[1] = { ...r.candidates[1], status: "unassessed", review: [], proposed_test: null, prior_work: null, supporting: [], counterevidence: [] };
  r.candidates[2] = { ...r.candidates[2], status: "unassessed", review: [], proposed_test: null };
  r.assessment = { outcome: "not_assessed", summary: "Cancelled before review finished.", recommended_candidate_id: null, next_action: "Re-run." };
  r.execution = { ...r.execution, status: "cancelled", stop_reason: "user_cancelled", completeness: "partial" };
  return r;
}
