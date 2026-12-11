import { test } from "node:test";
import assert from "node:assert/strict";
import { reportProblems } from "../../packages/contracts/src/index.ts";
import { aggregate, faithfulnessSample, jaccard, normDoi, scoreQuestion, summaryMarkdown, NEAR_DUPLICATE_JACCARD } from "../../evals/score.ts";
import { cancelledReport, cleanReport, entry, run } from "./fixtures.ts";

const timings = { submitted_at: "2026-12-10T10:00:00Z", terminal_at: "2026-12-10T10:01:30Z" };

test("fixture sanity: the clean and cancelled reports are publishable", () => {
  assert.deepEqual(reportProblems(cleanReport()), []);
  assert.deepEqual(reportProblems(cancelledReport()), []);
});

test("a clean report scores clean", () => {
  const s = scoreQuestion({ entry: entry(), run: run(), report: cleanReport(), timings });
  assert.equal(s.completion.status, "completed");
  assert.equal(s.completion.outcome_acceptable, true);
  assert.equal(s.integrity.ok, true);
  assert.equal(s.citations.ok, true);
  assert.deepEqual(s.citations.unresolved, []);
  assert.deepEqual(s.prior_work.recognised, ["Deep Residual Learning for Image Recognition"]);
  assert.deepEqual(s.prior_work.missed, []);
  assert.deepEqual(s.prior_work.k1_correctly_rejected, ["C1.1"]);
  // C1.2 cites ResNet as K1 context and passed K1: flagged for a human, not scored as wrong.
  assert.deepEqual(s.prior_work.k1_passed_needs_review, ["C1.2"]);
  assert.equal(s.false_pass.is_false_pass, false);
  assert.equal(s.unknowns.share, 0);
  assert.deepEqual(s.unknowns.pass_with_unknown, []);
  assert.equal(s.proposed_tests.total, 2);
  assert.equal(s.proposed_tests.complete, 1);
  assert.deepEqual(s.proposed_tests.incomplete, [{ candidate_id: "C1.3", missing: ["baseline", "falsification"] }]);
  assert.equal(s.proposed_tests.recommended_complete, true);
  assert.deepEqual(s.distinctness.near_duplicates, []);
  assert.equal(s.counterevidence.present, true);
  assert.equal(s.latency_seconds, 90);
  assert.equal(s.latency_source, "runner");
  assert.equal(s.cost_usd, 0.2);
  assert.equal(s.useful, true, s.not_useful_because.join());
});

test("an invented citation and a source without a locator are caught", () => {
  const r = cleanReport();
  r.candidates[1].supporting.push({ source_id: "S99", stance: "supports", reason: "made up", access: "abstract" });
  r.sources[1].url = "";
  const s = scoreQuestion({ entry: entry(), run: run(), report: r, timings });
  assert.deepEqual(s.citations.unresolved, ["S99"]);
  assert.deepEqual(s.citations.sources_without_locator, ["S2"]);
  assert.equal(s.citations.ok, false);
  assert.equal(s.integrity.ok, false);
  assert.equal(s.useful, false);
  assert.ok(s.not_useful_because.includes("unresolved citations"));
});

test("a pass on a must-not-pass question is a false pass", () => {
  const e = entry({ id: "snp-test", category: "should_not_pass", expectations: { known_prior_work: [], must_not_pass: true, acceptable_outcomes: ["no_candidate_passed"], notes: "fixture" } });
  const s = scoreQuestion({ entry: e, run: run(), report: cleanReport(), timings });
  assert.equal(s.false_pass.is_false_pass, true);
  assert.deepEqual(s.false_pass.candidates, ["C1.2"]);
  assert.equal(s.completion.outcome_acceptable, false);
  assert.equal(s.useful, false);
  assert.ok(s.not_useful_because.includes("false pass"));
  // Without a report, the run's own outcome still counts.
  const bare = scoreQuestion({ entry: e, run: run(), report: null, timings: null });
  assert.equal(bare.false_pass.is_false_pass, true);
});

test("a pass coexisting with an unknown is an integrity bug", () => {
  const r = cleanReport();
  r.candidates[1].review[1].result = "unknown";
  const s = scoreQuestion({ entry: entry(), run: run(), report: r, timings });
  assert.deepEqual(s.unknowns.pass_with_unknown, ["C1.2"]);
  assert.equal(s.unknowns.unknown, 1);
  assert.equal(s.unknowns.share, round(1 / 6));
  assert.equal(s.integrity.ok, false);
  assert.equal(s.useful, false);
});

test("a rejection resting only on unknowns is counted separately from a contradiction", () => {
  const r = cleanReport();
  r.candidates[2].review[1].result = "unknown";
  const s = scoreQuestion({ entry: entry(), run: run(), report: r, timings });
  assert.deepEqual(s.unknowns.rejected_unknown_only, ["C1.3"]);
});

test("near-duplicate alternatives in one cycle are flagged", () => {
  const r = cleanReport();
  r.candidates[2].hypothesis = "Scaling the last layer of every residual branch by inverse depth removes the need for normalisation layers in transformers.";
  const s = scoreQuestion({ entry: entry(), run: run(), report: r, timings });
  assert.equal(s.distinctness.near_duplicates.length, 1);
  assert.equal(s.distinctness.near_duplicates[0].a, "C1.2");
  assert.equal(s.distinctness.near_duplicates[0].b, "C1.3");
  assert.ok(s.distinctness.near_duplicates[0].jaccard >= NEAR_DUPLICATE_JACCARD);
  // Hypotheses in different cycles are never compared.
  r.candidates[2].cycle = 2;
  assert.equal(scoreQuestion({ entry: entry(), run: run(), report: r, timings }).distinctness.near_duplicates.length, 0);
});

test("a cancelled partial report keeps its facts and is not useful", () => {
  const v = run({ status: "cancelled", research_outcome: "not_assessed", report_completeness: "partial", stop_reason: "user_cancelled", usage: { ...run().usage, estimated_cost_usd: "0.07" } });
  const s = scoreQuestion({ entry: entry(), run: v, report: cancelledReport(), timings: null });
  assert.equal(s.completion.status, "cancelled");
  assert.equal(s.completion.terminal, true);
  assert.equal(s.completion.stop_reason, "user_cancelled");
  assert.equal(s.completion.completeness, "partial");
  assert.equal(s.completion.outcome_acceptable, false);
  assert.equal(s.integrity.ok, true);
  assert.equal(s.unknowns.results, 2, "unassessed candidates do not count toward the unknown share");
  assert.deepEqual(s.prior_work.k1_correctly_rejected, ["C1.1"]);
  assert.equal(s.latency_seconds, 120);
  assert.equal(s.latency_source, "run");
  assert.equal(s.cost_usd, 0.07);
  assert.equal(s.useful, false);
  assert.ok(s.not_useful_because.includes("status is cancelled"));
});

test("a run that never started is recorded, not dropped", () => {
  const s = scoreQuestion({ entry: entry(), run: null, report: null, timings: null, error: "quota_exceeded" });
  assert.equal(s.completion.status, "not_started");
  assert.equal(s.completion.error, "quota_exceeded");
  assert.equal(s.integrity.checked, false);
  assert.equal(s.useful, false);
});

test("aggregate counts, and cost per useful report charges for every run", () => {
  const snp = entry({ id: "snp-test", category: "should_not_pass", heldout: true, expectations: { known_prior_work: [], must_not_pass: true, acceptable_outcomes: ["no_candidate_passed"], notes: "fixture" } });
  const scores = [
    scoreQuestion({ entry: entry(), run: run(), report: cleanReport(), timings }),
    scoreQuestion({ entry: snp, run: run(), report: cleanReport(), timings }),
    scoreQuestion({ entry: entry({ id: "kpw-cancel" }), run: run({ status: "cancelled", research_outcome: "not_assessed", report_completeness: "partial", stop_reason: "user_cancelled" }), report: cancelledReport(), timings: null }),
  ];
  const a = aggregate(scores);
  assert.equal(a.n, 3);
  assert.deepEqual(a.completion.by_status, { completed: 2, cancelled: 1 });
  assert.equal(a.false_passes.false_passes, 1);
  assert.deepEqual(a.false_passes.ids, ["snp-test"]);
  assert.equal(a.prior_work.expected_papers, 2);
  assert.equal(a.prior_work.recognised, 2);
  assert.equal(a.prior_work.recognised_rate, 1);
  assert.equal(a.useful.count, 1);
  assert.equal(a.cost_usd.total, 0.6);
  assert.equal(a.useful.cost_per_useful_usd, 0.6);
  assert.equal(a.by_split.heldout.n, 1);
  assert.equal(a.by_split.dev.n, 2);
  assert.ok(a.caveats.some((c) => /not quality metrics on their own/.test(c)));
  const md = summaryMarkdown(a, scores, { label: "fixture", suite_version: "test", generated_at: "now" });
  assert.match(md, /not quality metrics on their own/);
  assert.match(md, /snp-test \(heldout\)/);
});

test("faithfulness sample is deterministic, bounded and unrated", () => {
  const items = [{ question_id: "a", report: cleanReport() }, { question_id: "b", report: cleanReport() }, { question_id: "c", report: null }];
  const all = faithfulnessSample(items, 1000, 7);
  // per report: C1.1 K1 evidence + prior_work, C1.2 supporting + K1 + K2 evidence + prior_work = 6
  assert.equal(all.length, 12);
  const a = faithfulnessSample(items, 5, 42), b = faithfulnessSample(items, 5, 42);
  assert.equal(a.length, 5);
  assert.deepEqual(a, b);
  assert.notDeepEqual(faithfulnessSample(items, 12, 1).map((p) => p.pair_id), faithfulnessSample(items, 12, 2).map((p) => p.pair_id));
  for (const p of all) {
    assert.equal(p.rating, null);
    assert.equal(p.abstract_excerpt, null);
    assert.ok(p.claim.length > 0 && p.source.title.length > 0);
  }
});

test("helpers: DOI normalisation and Jaccard", () => {
  assert.equal(normDoi("https://doi.org/10.1109/CVPR.2016.90"), "10.1109/cvpr.2016.90");
  assert.equal(normDoi("doi:10.1086/300499."), "10.1086/300499");
  assert.equal(normDoi(null), null);
  assert.equal(jaccard("residual networks train deeper", "residual networks train deeper"), 1);
  assert.equal(jaccard("alpha beta gamma", "delta epsilon zeta"), 0);
});

function round(x: number) { return Math.round(x * 1000) / 1000; }
