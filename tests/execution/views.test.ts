import { test } from "node:test";
import assert from "node:assert/strict";
import { PRICE_VERSION } from "../../packages/contracts/src/index.ts";
import { toRunView, usageSnapshot, pollAfterSeconds, summaryFallback, runLinks } from "../../supabase/functions/_shared/execution/views.ts";
import type { RunRow } from "../../supabase/functions/_shared/execution/port.ts";

const row = (over: Partial<RunRow> = {}): RunRow => ({
  id: "r1",
  workspace_id: "w1",
  request: { question: "Why do songs get stuck?", context: null, constraints: { in_scope: [], out_of_scope: [], allowed_sources: ["arxiv"], evidence_access: "abstracts", include_datasets: false }, budget: { max_cost_usd: "0.50", max_duration_seconds: 600, max_cycles: 2, max_searches: 24 }, metadata: {} },
  request_hash: "h",
  client: "mcp",
  status: "running",
  phase: "reviewing",
  cycle: 2,
  research_outcome: null,
  report_completeness: "none",
  stop_reason: null,
  stop_requested: null,
  limits: { max_cost_usd: "0.50", max_duration_seconds: 600, max_cycles: 2, max_searches: 24 },
  visibility: "private",
  summary: null,
  clarification: null,
  created_at: "2026-12-10T00:00:00.000Z",
  started_at: "2026-12-10T00:00:01.000Z",
  finished_at: null,
  deadline_at: "2026-12-10T00:10:00.000Z",
  usage: { settled_micros: 120_000, reserved_micros: 40_000, input_tokens: 10, output_tokens: 5, model_calls: 3, searches: 7, pending: true },
  ...over,
});

test("usage: estimated cost includes what is still reserved, in dollars under PRICE_VERSION", () => {
  assert.deepEqual(usageSnapshot(row().usage), {
    estimated_cost_usd: "0.16", reserved_cost_usd: "0.04", input_tokens: 10, output_tokens: 5, model_calls: 3, searches: 7,
    price_version: PRICE_VERSION, reconciliation: "pending",
  });
  assert.equal(usageSnapshot({ ...row().usage, reserved_micros: 0, pending: false }).reconciliation, "settled");
});

test("a run view polls while active, stops polling when terminal, and links to itself", () => {
  const v = toRunView(row(), "https://api.example/functions/v1/research-api/", "https://rabbithole.example");
  assert.equal(v.schema_version, "run.v1");
  assert.equal(v.question, "Why do songs get stuck?");
  assert.equal(v.poll_after_seconds, 3);
  assert.equal(v.links.self, "https://api.example/functions/v1/research-api/v1/runs/r1");
  assert.equal(v.links.web, "https://rabbithole.example/runs/r1");
  assert.equal(v.summary, "Cycle 2: reviewing candidates against the frozen criteria.");
  assert.equal("clarification" in v, false);
  assert.equal(pollAfterSeconds("cancelling"), 3);
  assert.equal(pollAfterSeconds("failed"), null);
  assert.deepEqual(Object.keys(runLinks("x", "b", "w")).sort(), ["cancel", "events", "report_markdown", "result", "self", "web"]);
});

test("summary: the worker's own sentence wins; otherwise a plain fallback", () => {
  assert.equal(toRunView(row({ summary: "Reviewing C2.1." }), "b", "w").summary, "Reviewing C2.1.");
  assert.equal(summaryFallback(row({ status: "queued", phase: "planning", cycle: 0 })), "Waiting to start.");
  assert.equal(summaryFallback(row({ stop_requested: "budget_limit" })), "Winding down (budget limit); assembling what was found so far.");
  assert.equal(summaryFallback(row({ status: "completed", research_outcome: "no_candidate_passed" })), "No candidate passed the recorded review checks.");
  assert.equal(summaryFallback(row({ status: "failed", stop_reason: "provider_failure" })), "The run failed (provider failure).");
});

test("clarification appears only for needs_clarification", () => {
  const v = toRunView(row({ status: "stopped", stop_reason: "needs_clarification", clarification: { questions: ["Which genre?"] }, finished_at: "2026-12-10T00:01:00.000Z" }), "b", "w");
  assert.deepEqual(v.clarification, { questions: ["Which genre?"] });
  assert.equal(v.poll_after_seconds, null);
});
