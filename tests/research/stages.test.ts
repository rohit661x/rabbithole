import assert from "node:assert/strict";
import { test } from "node:test";
import { renderReportMarkdown, reportProblems, STANDARD_LIMITATIONS, type Report } from "../../packages/contracts/src/index.ts";
import { PROMPT_VERSION } from "../../supabase/functions/_shared/research/prompts.ts";
import { ModelError } from "../../supabase/functions/_shared/research/model.ts";
import { runJob } from "../../supabase/functions/_shared/research/run_job.ts";
import { request } from "./fakes.ts";
import { ADAPT, drain, EXPLORE, idea, judged, lab, PLAN, verdict } from "./scenario.ts";

/** Every citation in a report points at a listed source. */
function assertCitationsResolve(r: Report) {
  const ids = new Set(r.sources.map((s) => s.id));
  for (const c of r.candidates) {
    for (const l of [...c.supporting, ...c.review.flatMap((x) => x.evidence)]) assert.ok(ids.has(l.source_id), `${c.id} cites ${l.source_id}`);
    if (c.prior_work?.closest_source_id) assert.ok(ids.has(c.prior_work.closest_source_id));
  }
}

test("happy path: cycle 1 fails, the lab revises its strategy, a cycle 2 candidate passes", async () => {
  const { store, deps, model } = lab({ review: (c) => verdict(judged(c) === "2.2" ? ["pass", "pass", "pass", "pass"] : ["pass", "fail", "pass", "unknown"]) });
  store.seedRun(request({}, { max_cost_usd: "2.00" }));
  const ran = await drain(store, deps);

  assert.deepEqual(ran, [
    "plan", "c1-explore-1", "c1-explore-2", "c1-explore-3", "c1-synthesize", "c1-review-C1.1", "c1-review-C1.2", "c1-review-C1.3", "c1-decide", "c1-adapt",
    "c2-explore-1", "c2-explore-2", "c2-explore-3", "c2-synthesize", "c2-review-C2.1", "c2-review-C2.2", "c2-review-C2.3", "c2-decide", "assemble",
  ]);
  const run = store.run();
  assert.equal(run.status, "completed");
  assert.equal(run.research_outcome, "candidate_passed_checks");
  assert.equal(run.report_completeness, "full");
  assert.equal(run.stop_reason, "objective_met");

  const r = store.lastReport()!.report;
  assert.deepEqual(reportProblems(r), []);
  assert.equal(r.assessment.recommended_candidate_id, "C2.2");
  assert.match(r.assessment.summary, /passed the configured AI review checks/);
  assert.doesNotMatch(JSON.stringify(r.assessment), /proven|discovery|breakthrough/i);
  assert.deepEqual(r.candidates.map((c) => [c.id, c.status]), [["C1.1", "rejected"], ["C1.2", "rejected"], ["C1.3", "rejected"], ["C2.1", "rejected"], ["C2.2", "passed_checks"], ["C2.3", "rejected"]]);
  assert.deepEqual(r.review_contract.criteria.map((c) => c.id), ["K1", "K2", "K3", "K4"]);
  assert.equal(r.review_contract.criteria[0].name, "No match in our search");
  assert.equal(r.review_contract.hash.length, 64);
  // The strategy changed; the criteria did not.
  assert.deepEqual(r.strategy_history.map((s) => s.version), [1, 2]);
  assert.match(r.strategy_history[1].reason ?? "", /No candidate in cycle 1 passed every check \(C1\.1 failed K2 and could not be judged on K4/);
  assert.deepEqual(r.strategy_history[1].lessons, ADAPT.lessons);
  assert.deepEqual(r.strategy_history[1].team.map((t) => t.title), ["Psychoacoustics", "Memory Science", "Sleep Research"]);
  assert.equal(store.contracts.size, 1);
  // A structured proposed test, provenance, coverage and usage.
  const winner = r.candidates[4];
  assert.equal(winner.proposed_test?.baseline, "Resolved endings");
  assert.deepEqual(winner.proposed_test?.missing, []);
  assert.equal(winner.prior_work?.what_it_shows, "Repetition aids recall.");
  assert.equal(r.provenance.prompt_version, PROMPT_VERSION);
  assert.equal(r.provenance.contract_hash, r.review_contract.hash);
  assert.equal(r.execution.cycles_run, 2);
  assert.ok(r.coverage.queries.length >= 6 + 18);
  assert.ok(r.sources.length > 0 && r.coverage.sources_inspected > 0);
  assertCitationsResolve(r);
  assert.deepEqual(r.limitations, [...STANDARD_LIMITATIONS]);
  assert.equal(r.execution.usage_at_publication.model_calls, model.calls.length);
  assert.ok(store.ledger.every((l) => l.state === "settled"));
  assert.ok(renderReportMarkdown(r).length > 0);
});

test("all candidates fail in every cycle: completed, full report, no_candidate_passed", async () => {
  const { store, deps } = lab({ review: () => verdict(["pass", "fail", "pass", "pass"]) });
  store.seedRun(request({}, { max_cost_usd: "2.00" }));
  await drain(store, deps);
  const run = store.run(), r = store.lastReport()!.report;
  assert.deepEqual([run.status, run.research_outcome, run.report_completeness, run.stop_reason], ["completed", "no_candidate_passed", "full", "cycle_limit"]);
  assert.deepEqual(reportProblems(r), []);
  assert.equal(r.candidates.length, 6);
  assert.ok(r.candidates.every((c) => c.status === "rejected"));
  assert.equal(r.assessment.recommended_candidate_id, null);
  assert.match(r.assessment.summary, /None of the 6 candidates assessed in 2 cycles passed every review check/);
  assert.ok(!store.keys().includes("c2-adapt"), "no adapt after the last cycle");
});

test("unknown never counts as a pass", async () => {
  const { store, deps } = lab({ review: () => verdict(["pass", "pass", "unknown", "pass"]) });
  store.seedRun(request({}, { max_cycles: 1 }));
  await drain(store, deps);
  const r = store.lastReport()!.report;
  assert.ok(r.candidates.every((c) => c.status === "rejected"));
  assert.ok(r.candidates.every((c) => c.review[2].result === "unknown"));
  assert.equal(r.assessment.outcome, "no_candidate_passed");
  assert.deepEqual(reportProblems(r), []);
});

test("a missing or malformed judgment is unknown, never a pass", async () => {
  const { store, deps } = lab({ review: () => ({ ...verdict(["pass", "pass"]), results: [{ criterion: "K1", result: "pass", note: "ok", evidence: [] }, { criterion: "K2", result: "maybe", note: "?", evidence: [] }] }) });
  store.seedRun(request({}, { max_cycles: 1 }));
  await drain(store, deps);
  const c = store.lastReport()!.report.candidates[0];
  assert.deepEqual(c.review.map((x) => x.result), ["pass", "unknown", "unknown", "unknown"]);
  assert.equal(c.review[3].note, "Not reviewed.");
  assert.equal(c.status, "rejected");
});

test("invented citation labels are dropped and counted, and the report still passes reportProblems", async () => {
  const { store, deps } = lab({
    explore: () => ({ ...EXPLORE, key_papers: [{ label: "P1", stance: "supports" }, { label: "P9", stance: "supports" }] }),
    synthesize: (_c, n) => ({ ideas: [idea(n, 1, { evidence: [{ paper: "P42", stance: "supports", adds: "made up" }, { paper: "Smith et al. 2019", stance: "supports", adds: "a title" }, { paper: "P1", stance: "supports", adds: "real" }] })] }),
    review: () => verdict(["pass", "fail", "pass", "pass"], {
      results: ["pass", "fail", "pass", "pass"].map((x, i) => ({ criterion: `K${i + 1}`, result: x, note: "n", evidence: [{ label: "P77", stance: "supports", reason: "invented" }] })),
      closest: { label: "P99", what_it_shows: "an invented paper", difference: "d" },
      datasets: ["D3"],
    }),
  });
  store.seedRun(request({}, { max_cycles: 1 }));
  await drain(store, deps);
  const r = store.lastReport()!.report;
  assert.deepEqual(reportProblems(r), []);
  assertCitationsResolve(r);
  const c = r.candidates[0];
  assert.deepEqual(c.supporting.map((l) => l.source_id).length, 1, "only the real label survives");
  assert.ok(c.review.every((x) => x.evidence.length === 0));
  assert.equal(c.prior_work, null, "an invented closest paper is not reported");
  assert.deepEqual(c.proposed_test?.datasets, []);
  // explore: 3 x P9; synth: P42 + title; review: 4 x P77 + P99 + D3
  assert.ok(r.limitations.some((l) => /^11 citation labels produced by the models did not match a source retrieved in this run and were removed\.$/.test(l)), r.limitations.join("\n"));
});

test("budget denial during review: stop with budget_limit, publish a partial report, retain unassessed candidates", async () => {
  const { store, deps, model } = lab();
  store.seedRun(request());
  store.deny = ({ kind, label }) => (kind === "model" && label === "review" ? "budget_limit" : null);
  await drain(store, deps);
  const run = store.run(), r = store.lastReport()!.report;
  assert.deepEqual([run.status, run.stop_reason, run.report_completeness, run.research_outcome], ["stopped", "budget_limit", "partial", "not_assessed"]);
  assert.equal(model.calls.filter((c) => c.label === "review").length, 0, "no call was made without a reservation");
  assert.deepEqual(r.candidates.map((c) => c.status), ["unassessed", "unassessed", "unassessed"]);
  assert.ok(r.candidates.every((c) => c.review.length === 0 && c.proposed_test));
  assert.deepEqual(reportProblems(r), []);
  assert.ok(r.limitations.includes("The run stopped at its cost or search cap before finishing; later stages did not run."));
  assert.ok(r.limitations.includes("3 candidates were not assessed; they are listed without review results."));
  assert.ok(store.eventLog.some((e) => e.type === "budget.reserved_denied"));
  assert.ok(!store.keys().includes("c1-decide"), "the review gate does not fire once the run is stopping");
});

test("the real cost cap stops a run whose reservations no longer fit", async () => {
  const { store, deps } = lab();
  store.seedRun(request({}, { max_cost_usd: "0.05" }));
  await drain(store, deps);
  const run = store.run();
  assert.equal(run.stop_reason, "budget_limit");
  assert.equal(run.status, "stopped");
  assert.ok(run.usage.settled_micros + run.usage.reserved_micros <= 50_000, "admitted spend never exceeds the cap");
  assert.deepEqual(reportProblems(store.lastReport()!.report), []);
});

test("a fenced write stops the stage quietly", async () => {
  const { store, deps } = lab();
  store.seedRun(request());
  const [planJob] = await store.claim(1, 150);
  await runJob(planJob, deps);
  // An explorer whose lease expired and was claimed again: the old attempt must change nothing.
  const [stale] = await store.claim(1, 150);
  store.expire(stale.id);
  const [fresh] = await store.claim(1, 150);
  assert.equal(fresh.attempt, stale.attempt + 1);
  const before = { retrievals: store.retrievals.length, ledger: store.ledger.length };
  await runJob(stale, deps);
  assert.equal(store.retrievals.length, before.retrievals);
  assert.equal(store.ledger.length, before.ledger);
  assert.equal(store.job("c1-explore-1").result, null);
  assert.ok(store.writes.filter((w) => w.job_id === stale.id).slice(-1).every((w) => !w.ok));
});

test("losing the lease mid-call: saveCandidates is refused and nothing is enqueued", async () => {
  let ctx: ReturnType<typeof lab>;
  ctx = lab({
    synthesize: (_c, n) => {
      const j = ctx.store.job("c1-synthesize");
      ctx.store.expire(j.id); // the lease ran out while the model was thinking
      void ctx.store.claimOne(j.id, 150);
      return { ideas: [idea(n, 1)] };
    },
  });
  const { store, deps } = ctx;
  store.seedRun(request());
  for (const key of ["plan", "c1-explore-1", "c1-explore-2", "c1-explore-3"]) { const [j] = await store.claim(1, 150); assert.equal(j.key, key); await runJob(j, deps); }
  const [synth] = await store.claim(1, 150);
  await runJob(synth, deps);
  assert.equal(store.candidates.length, 0);
  assert.ok(!store.keys().some((k) => k.includes("review")));
  assert.equal(store.writes.filter((w) => w.job_id === synth.id && w.method === "complete").length, 0, "the stale attempt never tried to complete");
});

test("clarification: the run stops with needs_clarification and the questions", async () => {
  const { store, deps } = lab({ plan: () => ({ ...PLAN, clarification: ["Do you mean songs or jingles?", "  "], team: [] }) });
  store.seedRun(request());
  const ran = await drain(store, deps);
  assert.deepEqual(ran, ["plan", "assemble"]);
  const run = store.run(), r = store.lastReport()!.report;
  assert.deepEqual([run.status, run.stop_reason, run.research_outcome, run.report_completeness], ["stopped", "needs_clarification", "not_assessed", "none"]);
  assert.deepEqual(run.clarification, { questions: ["Do you mean songs or jingles?"] });
  assert.match(r.assessment.summary, /Do you mean songs or jingles\?/);
  assert.equal(r.question.interpreted, PLAN.interpreted);
  assert.deepEqual(reportProblems(r), []);
  assert.equal(store.contracts.size, 0, "no contract is frozen for an unplanned run");
});

test("refusal: the run stops with policy_refusal and no research", async () => {
  const { store, deps, search } = lab({ plan: () => ({ ...PLAN, refusal: "The lab does not research ways to make pathogens more dangerous." }) });
  store.seedRun(request());
  assert.deepEqual(await drain(store, deps), ["plan", "assemble"]);
  const run = store.run();
  assert.deepEqual([run.status, run.stop_reason, run.research_outcome, run.report_completeness], ["stopped", "policy_refusal", "not_assessed", "none"]);
  assert.equal(search.calls.length, 0);
  assert.deepEqual(reportProblems(store.lastReport()!.report), []);
});

test("synthesis returning one candidate is not padded to three", async () => {
  const { store, deps } = lab({ synthesize: (_c, n) => ({ ideas: [idea(n, 1)] }), review: () => verdict(["pass", "pass", "pass", "pass"]) });
  store.seedRun(request());
  await drain(store, deps);
  const r = store.lastReport()!.report;
  assert.deepEqual(r.candidates.map((c) => c.id), ["C1.1"]);
  assert.deepEqual(store.keys().filter((k) => k.includes("review")), ["c1-review-C1.1"]);
  assert.equal(r.assessment.outcome, "candidate_passed_checks");
});

test("synthesis that proposes nothing is retried once, then the run ends with insufficient evidence", async () => {
  const { store, deps, model } = lab({ synthesize: () => ({ ideas: [] }) });
  store.seedRun(request());
  await drain(store, deps);
  assert.equal(model.calls.filter((c) => c.label === "synthesize").length, 2);
  const run = store.run(), r = store.lastReport()!.report;
  assert.deepEqual([run.status, run.stop_reason, run.research_outcome, run.report_completeness], ["completed", "insufficient_evidence", "insufficient_evidence", "full"]);
  assert.equal(r.candidates.length, 0);
  assert.deepEqual(reportProblems(r), []);
});

test("every search stays inside allowed_sources", async () => {
  const { store, deps, search } = lab({ plan: () => ({ ...PLAN, team: [PLAN.team[0], PLAN.team[2]].map((t) => ({ ...t, source: t.source === "openalex" ? "pubmed" : t.source })) }) });
  store.seedRun(request({ allowed_sources: ["arxiv", "pubmed"] }, { max_cycles: 1 }));
  await drain(store, deps);
  assert.ok(search.calls.length > 0);
  for (const c of search.calls) {
    assert.deepEqual(c.allowed, ["arxiv", "pubmed"]);
    assert.ok(["arxiv", "pubmed"].includes(c.first), `asked ${c.first}`);
  }
  assert.ok(store.retrievals.every((r) => ["arxiv", "pubmed"].includes(r.provider)));
});

test("a specialist with a disallowed index is dropped from the team", async () => {
  const { store, deps } = lab();
  store.seedRun(request({ allowed_sources: ["arxiv"] }, { max_cycles: 1 }));
  await drain(store, deps);
  assert.deepEqual(store.keys().filter((k) => k.startsWith("c1-explore")), ["c1-explore-1"]);
});

test("every provider down: the run fails with provider_failure and says why", async () => {
  const { store, deps, search } = lab();
  for (const s of ["arxiv", "openalex", "crossref", "pubmed"]) search.down.add(s);
  store.seedRun(request());
  await drain(store, deps);
  const run = store.run(), r = store.lastReport()!.report;
  assert.deepEqual([run.status, run.stop_reason, run.research_outcome, run.report_completeness], ["failed", "provider_failure", "not_assessed", "none"]);
  assert.ok(r.limitations.some((l) => /did not answer 1 of 1 searches/.test(l)));
  assert.deepEqual(reportProblems(r), []);
});

test("searched, nothing matched: completed with insufficient evidence", async () => {
  const { store, deps, search } = lab();
  search.empty = () => true;
  store.seedRun(request());
  await drain(store, deps);
  const run = store.run();
  assert.deepEqual([run.status, run.stop_reason, run.research_outcome, run.report_completeness], ["completed", "insufficient_evidence", "insufficient_evidence", "full"]);
});

test("cancelled during retrieval with evidence: cancelled, partial report", async () => {
  const { store, deps } = lab();
  store.seedRun(request());
  for (let i = 0; i < 2; i++) { const [j] = await store.claim(1, 150); await runJob(j, deps); } // plan, one explorer
  store.cancel();
  await drain(store, deps);
  const run = store.run(), r = store.lastReport()!.report;
  assert.deepEqual([run.status, run.stop_reason, run.research_outcome, run.report_completeness], ["cancelled", "user_cancelled", "not_assessed", "partial"]);
  assert.ok(r.sources.length > 0, "the evidence gathered so far is kept");
  assert.ok(r.limitations.includes("The run was cancelled before it finished; later stages did not run."));
  assert.deepEqual(reportProblems(r), []);
});

test("a permanently failing plan asks the run to stop, so a report is still published", async () => {
  // A clean provider error releases its reservation, so every attempt is admitted and the job fails for good.
  const { store, deps } = lab({ plan: () => { throw new ModelError("model 503", { status: 503, retryable: true, uncertain: false }); } });
  store.seedRun(request());
  await drain(store, deps);
  assert.equal(store.job("plan").status, "failed");
  assert.equal(store.job("plan").attempt, 3);
  const run = store.run();
  assert.deepEqual([run.status, run.stop_reason, run.report_completeness], ["failed", "provider_failure", "none"]);
  assert.deepEqual(reportProblems(store.lastReport()!.report), []);
});

test("a cancel that lands before assemble wins: cancelled, partial, the passed candidate still shown", async () => {
  const { store, deps } = lab({ review: () => verdict(["pass", "pass", "pass", "pass"]) });
  store.seedRun(request());
  for (;;) { const [j] = await store.claim(1, 150); if (j.key === "assemble") { store.expire(j.id); break; } await runJob(j, deps); }
  store.cancel(); // assemble is already queued (objective_met), so the cancel adds nothing new
  await drain(store, deps);
  const run = store.run(), r = store.lastReport()!.report;
  assert.deepEqual([run.status, run.stop_reason, run.research_outcome, run.report_completeness], ["cancelled", "user_cancelled", "candidate_passed_checks", "partial"]);
  assert.deepEqual(reportProblems(r), []);
});

test("a plan retried after its contract was saved keeps the frozen contract", async () => {
  let calls = 0;
  const { store, deps } = lab({ plan: () => ({ ...PLAN, criteria: PLAN.criteria.map((c) => ({ ...c, name: `${c.name} v${++calls}` })) }) });
  store.seedRun(request());
  const [first] = await store.claim(1, 150);
  const saveStrategy = store.saveStrategy.bind(store);
  store.saveStrategy = async () => false; // the lease was lost right after the contract was frozen
  await runJob(first, deps);
  store.saveStrategy = saveStrategy;
  const frozen = store.contracts.get("run-1")!;
  store.expire(first.id);
  const [second] = await store.claim(1, 150);
  await runJob(second, deps);
  assert.equal(store.contracts.get("run-1")!.hash, frozen.hash);
  assert.equal(store.job("plan").status, "done");
  assert.ok(store.keys().includes("c1-explore-1"));
});
