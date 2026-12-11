// Fixture runs for ?run=fixture, ?run=fixture-running and ?run=fixture-cancelled.
// FIXTURE DATA, derived from a legacy public demo lab (see scripts/make-fixture.mjs). No network.
import { LIMITS, type Report, type RunEvent, type RunView } from "../packages/contracts/src/index.ts";
import { FIXTURE_EVENTS, FIXTURE_REPORT, FIXTURE_STARTED_AT } from "./fixture-data.ts";

export const FIXTURE_IDS = ["fixture", "fixture-running", "fixture-cancelled"] as const;
export type FixtureId = (typeof FIXTURE_IDS)[number];
export const isFixture = (id: string): id is FixtureId => (FIXTURE_IDS as readonly string[]).includes(id);

export type Fixture = { run: RunView; report: Report | null; events: RunEvent[] };

const clone = <T,>(x: T): T => JSON.parse(JSON.stringify(x));
const links = (id: string) => ({
  self: `/v1/runs/${id}`, result: `/v1/runs/${id}/result`, cancel: `/v1/runs/${id}/cancel`, events: `/v1/runs/${id}/events`,
  report_markdown: `/v1/runs/${id}/result?format=markdown`, web: `/?run=${id}`,
});

function view(id: string, over: Partial<RunView>): RunView {
  const r = FIXTURE_REPORT;
  return {
    schema_version: "run.v1", run_id: id, status: "completed", phase: "finished", cycle: 2,
    research_outcome: r.assessment.outcome, report_completeness: "full", stop_reason: "objective_met", visibility: "private",
    question: r.question.original, client: "web", created_at: FIXTURE_STARTED_AT, started_at: FIXTURE_STARTED_AT, finished_at: r.generated_at,
    deadline_at: new Date(Date.parse(FIXTURE_STARTED_AT) + LIMITS.max_duration_seconds.default * 1000).toISOString(),
    limits: { max_cost_usd: "0.50", max_duration_seconds: LIMITS.max_duration_seconds.default, max_cycles: 3, max_searches: LIMITS.max_searches.default },
    usage: r.execution.usage_at_publication, summary: r.assessment.summary, poll_after_seconds: null, links: links(id), ...over,
  };
}

// The real run, cut off part-way through cycle 2's review.
const CUT = FIXTURE_EVENTS.findIndex((e) => e.type === "review.done" && e.cycle === 2);

export function fixture(id: FixtureId): Fixture {
  if (id === "fixture") return { run: view(id, {}), report: { ...clone(FIXTURE_REPORT), run_id: id }, events: clone(FIXTURE_EVENTS) };

  const events = clone(FIXTURE_EVENTS.slice(0, CUT));
  const usage = { ...FIXTURE_REPORT.execution.usage_at_publication, estimated_cost_usd: "0.15", reserved_cost_usd: "0.02", searches: 19, model_calls: 12, reconciliation: "pending" as const };
  if (id === "fixture-running") {
    return {
      run: view(id, { status: "running", phase: "reviewing", research_outcome: null, report_completeness: "none", stop_reason: null, finished_at: null, usage, summary: "Reviewing three cycle 2 candidates after every cycle 1 candidate failed.", poll_after_seconds: 3 }),
      report: null, events,
    };
  }

  // Cancelled during cycle 2's review: cycle 1 stays rejected, cycle 2 is kept but marked not reviewed.
  const at = events.at(-1)!.at;
  const report = clone(FIXTURE_REPORT);
  report.run_id = id;
  report.generated_at = at;
  report.candidates = report.candidates.map((c) => c.cycle === 2 ? { ...c, status: "unassessed", review: [], prior_work: null, counterevidence: [], proposed_test: null, review_summary: null } : c);
  report.assessment = {
    outcome: "not_assessed", recommended_candidate_id: null,
    summary: "The run was cancelled during cycle 2. All three cycle 1 candidates failed review; the three cycle 2 candidates were proposed but not reviewed.",
    next_action: "Start a new run if you want the cycle 2 candidates reviewed.",
  };
  // An arXiv timeout, so the fixture shows how a failed search is reported.
  report.coverage.queries.push({ provider: "arxiv", query: "involuntary musical imagery vocal range", ok: false, results: 0, at });
  const ax = report.coverage.providers.find((p) => p.provider === "arxiv");
  if (ax) { ax.searches += 1; ax.failed += 1; }
  report.execution = { status: "cancelled", stop_reason: "user_cancelled", completeness: "partial", cycles_run: 2, usage_at_publication: usage };
  const tail: RunEvent[] = [
    { id: CUT + 1, at, type: "search.failed", phase: "reviewing", cycle: 2, message: "arXiv: \"involuntary musical imagery vocal range\" timed out.", data: { provider: "arxiv" } },
    { id: CUT + 2, at, type: "run.cancel_requested", phase: "reviewing", cycle: 2, message: "Cancellation requested. No new paid work will start.", data: {} },
    { id: CUT + 3, at, type: "run.finished", phase: "finished", cycle: 2, message: "Cancelled. A partial report was kept.", data: { status: "cancelled" } },
  ];
  return {
    run: view(id, { status: "cancelled", phase: "finished", research_outcome: "not_assessed", report_completeness: "partial", stop_reason: "user_cancelled", finished_at: at, usage, summary: report.assessment.summary }),
    report, events: [...events, ...tail],
  };
}
