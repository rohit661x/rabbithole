import assert from "node:assert/strict";
import { test } from "node:test";
import { reportProblems } from "../../packages/contracts/src/index.ts";
import { assembleReport, buildReport, executionFor } from "../../supabase/functions/_shared/research/assemble.ts";
import { executeJob } from "../../supabase/functions/_shared/research/run_job.ts";
import { request } from "./fakes.ts";
import { drain, lab, verdict } from "./scenario.ts";

test("stop reasons map to execution status and completeness as in product-direction section 10", () => {
  const rows: [Parameters<typeof executionFor>, ReturnType<typeof executionFor>][] = [
    [["objective_met", "running", true], { status: "completed", completeness: "full" }],
    [["cycle_limit", "running", true], { status: "completed", completeness: "full" }],
    [["insufficient_evidence", "running", true], { status: "completed", completeness: "full" }],
    [["provider_failure", "running", false], { status: "failed", completeness: "none" }],
    [["provider_failure", "running", true], { status: "failed", completeness: "partial" }],
    [["budget_limit", "running", true], { status: "stopped", completeness: "partial" }],
    [["deadline", "queued", false], { status: "stopped", completeness: "none" }],
    [["user_cancelled", "cancelling", true], { status: "cancelled", completeness: "partial" }],
    [["user_cancelled", "cancelling", false], { status: "cancelled", completeness: "none" }],
    [["internal_error", "running", true], { status: "failed", completeness: "partial" }],
    [["objective_met", "cancelling", true], { status: "cancelled", completeness: "partial" }], // cancellation wins the race
    [["needs_clarification", "running", false], { status: "stopped", completeness: "none" }],
    [["policy_refusal", "running", false], { status: "stopped", completeness: "none" }],
  ];
  for (const [args, want] of rows) assert.deepEqual(executionFor(...args), want, args.join(" "));
});

async function finishedState() {
  const { store, deps } = lab({ review: () => verdict(["pass", "fail", "pass", "pass"]) });
  store.seedRun(request({}, { max_cycles: 1 }));
  // Stop before assemble so the state is what assemble would read.
  for (;;) {
    const [j] = await store.claim(1, 150);
    if (!j || j.kind === "assemble") break;
    await executeJob(j, deps);
  }
  return store.readState("run-1");
}

const input = (state: Awaited<ReturnType<typeof finishedState>>) => ({ state, stop_reason: "cycle_limit" as const, models: { small: "s", big: "b" }, now: new Date("2026-12-10T12:09:00Z") });

test("the report is deterministic: the same state gives the same report", async () => {
  const state = await finishedState();
  assert.deepEqual(buildReport(input(state)), buildReport(input(structuredClone(state))));
});

test("a citation to a source that is not in the run is stripped before publishing", async () => {
  const state = await finishedState();
  state.candidates[0].data.supporting.push({ source_id: "S999", stance: "supports", reason: "ghost", access: "abstract" });
  assert.ok(reportProblems(buildReport(input(state)).report).some((p) => /S999/.test(p)), "the raw build would cite a ghost");
  const warnings: string[] = [];
  const { report } = assembleReport(input(state), (m) => warnings.push(m));
  assert.deepEqual(reportProblems(report), []);
  assert.ok(!JSON.stringify(report.candidates).includes("S999"));
  assert.equal(warnings.length, 1);
});

test("an inconsistent candidate is withdrawn and the report says so", async () => {
  const state = await finishedState();
  state.candidates[0].status = "passed_checks"; // a corrupt row: marked passed with a failed check
  const { report, terminal } = assembleReport(input(state));
  assert.deepEqual(reportProblems(report), []);
  assert.equal(report.candidates[0].status, "rejected");
  assert.equal(report.assessment.outcome, "no_candidate_passed");
  assert.equal(terminal.outcome, "no_candidate_passed");
  assert.ok(report.limitations.some((l) => l.startsWith("Parts of this report failed integrity checks")));
});

test("a candidate the run never reviewed is listed as unassessed, without review results", async () => {
  const state = await finishedState();
  state.candidates[1].status = "proposed";
  const { report } = assembleReport({ ...input(state), stop_reason: "deadline" });
  const c = report.candidates[1];
  assert.equal(c.status, "unassessed");
  assert.deepEqual(c.review, []);
  assert.equal(report.execution.status, "stopped");
  assert.equal(report.execution.completeness, "partial");
  assert.equal(report.assessment.outcome, "no_candidate_passed");
  assert.deepEqual(reportProblems(report), []);
});

test("drain publishes exactly one terminal report", async () => {
  const { store, deps } = lab();
  store.seedRun(request({}, { max_cycles: 1 }));
  await drain(store, deps);
  assert.equal(store.reports.length, 1);
  assert.equal(store.reports[0].report.revision, 1);
  assert.ok(store.reports[0].terminal);
});
