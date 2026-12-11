// End to end, with nothing faked but the model and the search providers:
// the HTTP API (pure router) -> the real rh_* SQL on PGlite (through rpc_store) -> the real stages.
// This is the seam where the separate fakes of each team could disagree, so it gets its own test.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { closeAll, freshDb } from "../execution/db.ts";
import { handle, type Deps as ApiDeps } from "../../supabase/functions/research-api/router.ts";
import { sha256Hex } from "../../supabase/functions/_shared/http/auth.ts";
import { executeJob } from "../../supabase/functions/_shared/research/run_job.ts";
import type { Deps } from "../../supabase/functions/_shared/research/types.ts";
import type { RunStore } from "../../supabase/functions/_shared/execution/port.ts";
import { reportProblems } from "../../packages/contracts/src/index.ts";
import { FakeModel, FakeSearch } from "../research/fakes.ts";
import { ADAPT, EXPLORE, PLAN, idea, judged, verdict } from "../research/scenario.ts";

after(closeAll);

const KEY = "rh_live_" + "e".repeat(64);
const OTHER = "rh_live_" + "f".repeat(64);
const QUESTION = "Why do some songs get stuck in your head for hours?";

async function world(review: (claim: string) => ReturnType<typeof verdict>) {
  const db = await freshDb();
  const store: RunStore = db.store;
  await store.createApiKey(await store.workspaceForUser(crypto.randomUUID()), { prefix: KEY.slice(0, 12), hash: await sha256Hex(KEY), name: "e2e" });
  await store.createApiKey(await store.workspaceForUser(crypto.randomUUID()), { prefix: OTHER.slice(0, 12), hash: await sha256Hex(OTHER), name: "other" });
  const api: ApiDeps = { store, verifyJwt: async () => null, wakeWorker: async () => {} };
  const call = async (method: string, path: string, body?: unknown, key = KEY) => {
    const res = await handle(new Request(`https://x.supabase.co/research-api${path}`, {
      method, headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "Idempotency-Key": "e2e-1" }, body: body === undefined ? undefined : JSON.stringify(body),
    }), api);
    const text = await res.text();
    try { return { status: res.status, body: JSON.parse(text) }; } catch { return { status: res.status, body: text }; }
  };
  const model = new FakeModel((c, n) => {
    switch (c.label) {
      case "plan": return PLAN;
      case "explore": return EXPLORE;
      case "synthesize": return { ideas: [1, 2, 3].map((i) => idea(n, i)) };
      case "review": return review(judged(c));
      case "adapt": return ADAPT;
      default: throw new Error(`unexpected ${c.label}`);
    }
  });
  const deps: Deps = { store, model, search: new FakeSearch(), now: () => new Date(), log: { info() {}, warn() {}, error() {} } };
  const drain = async (limit = 200) => {
    const ran: string[] = [];
    for (let i = 0; i < limit; i++) {
      const [job] = await store.claim(1, 150);
      if (!job) return ran;
      ran.push(job.key);
      await executeJob(job, deps);
    }
    throw new Error("did not settle");
  };
  return { db, store, call, drain, model };
}

test("a run started over HTTP adapts once, passes in cycle 2, and returns a publishable report", async () => {
  // Cycle 1: every idea fails K1. Cycle 2: idea 2.2 passes everything.
  const w = await world((claim) => verdict(claim === "2.2" ? ["pass", "pass", "pass", "pass"] : ["fail", "pass", "pass", "pass"]));
  const a = await w.call("POST", "/v1/runs", { question: QUESTION, budget: { max_cost_usd: "2.00", max_cycles: 2 } });
  assert.equal(a.status, 202, JSON.stringify(a.body));
  const id = a.body.run_id;

  // The same request with the same key returns the same run.
  const again = await w.call("POST", "/v1/runs", { question: QUESTION, budget: { max_cost_usd: "2.00", max_cycles: 2 } });
  assert.equal(again.body.run_id, id);
  assert.equal(again.body.created, false);

  const notReady = await w.call("GET", `/v1/runs/${id}/result`);
  assert.equal(notReady.status, 409);
  assert.equal(notReady.body.error.code, "not_ready");

  const ran = await w.drain();
  assert.deepEqual(ran.filter((k) => !k.includes("explore") && !k.includes("review")), ["plan", "c1-synthesize", "c1-decide", "c1-adapt", "c2-synthesize", "c2-decide", "assemble"]);

  const run = await w.call("GET", `/v1/runs/${id}`);
  assert.equal(run.body.status, "completed");
  assert.equal(run.body.research_outcome, "candidate_passed_checks");
  assert.equal(run.body.stop_reason, "objective_met");
  assert.equal(run.body.report_completeness, "full");
  assert.equal(run.body.poll_after_seconds, null);

  const res = await w.call("GET", `/v1/runs/${id}/result`);
  assert.equal(res.status, 200);
  const report = res.body.report;
  assert.deepEqual(reportProblems(report), []);
  assert.equal(report.assessment.recommended_candidate_id, "C2.2");
  assert.equal(report.candidates.filter((c: any) => c.status === "rejected").length, 5);
  assert.equal(report.strategy_history.length, 2);
  assert.equal(report.review_contract.criteria[0].id, "K1");

  const md = await w.call("GET", `/v1/runs/${id}/result?format=markdown`);
  assert.match(md.body, /Proposed test \(not run\)/);

  const events = await w.call("GET", `/v1/runs/${id}/events?after=0&limit=200`);
  const types = events.body.events.map((e: any) => e.type);
  for (const t of ["run.accepted", "run.started", "plan.ready", "candidates.proposed", "strategy.revised", "run.finished"]) assert.ok(types.includes(t), `missing event ${t}`);
  assert.equal(events.body.done, true);

  // Usage was reserved and settled for every model call.
  assert.equal(run.body.usage.model_calls, w.model.calls.length);
  assert.equal(run.body.usage.reconciliation, "settled");

  // Another workspace cannot see any of it.
  for (const path of [`/v1/runs/${id}`, `/v1/runs/${id}/result`, `/v1/runs/${id}/events`]) assert.equal((await w.call("GET", path, undefined, OTHER)).status, 404);
  assert.equal((await w.call("POST", `/v1/runs/${id}/cancel`, undefined, OTHER)).status, 404);

  // Hosted MCP returns the same run as a compact summary.
  const mcp = await w.call("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "rabbithole_get_result", arguments: { run_id: id } } });
  assert.equal(mcp.status, 200);
  assert.equal(mcp.body.result.isError ?? false, false);
  assert.match(JSON.stringify(mcp.body.result.structuredContent), /candidate_passed_checks/);
});

test("every idea failing in every cycle completes with no candidate passed and a full report", async () => {
  const w = await world(() => verdict(["fail", "pass", "pass", "pass"]));
  const id = (await w.call("POST", "/v1/runs", { question: QUESTION, budget: { max_cost_usd: "2.00", max_cycles: 2 } })).body.run_id;
  await w.drain();
  const run = (await w.call("GET", `/v1/runs/${id}`)).body;
  assert.deepEqual([run.status, run.research_outcome, run.stop_reason, run.report_completeness], ["completed", "no_candidate_passed", "cycle_limit", "full"]);
  const report = (await w.call("GET", `/v1/runs/${id}/result`)).body.report;
  assert.deepEqual(reportProblems(report), []);
  assert.equal(report.assessment.recommended_candidate_id, null);
});

test("cancelling mid-run admits no new paid work and ends cancelled with a published report", async () => {
  const w = await world(() => verdict(["pass", "pass", "pass", "pass"]));
  const id = (await w.call("POST", "/v1/runs", { question: QUESTION })).body.run_id;
  const [plan] = await w.store.claim(1, 150);
  await executeJob(plan, { store: w.store, model: w.model, search: new FakeSearch(), now: () => new Date(), log: { info() {}, warn() {}, error() {} } });
  const callsBefore = w.model.calls.length;
  const c = await w.call("POST", `/v1/runs/${id}/cancel`);
  assert.equal(c.status, 200);
  assert.equal(c.body.status, "cancelling");
  assert.equal((await w.call("POST", `/v1/runs/${id}/cancel`)).body.status, "cancelling"); // idempotent
  const ran = await w.drain();
  assert.deepEqual(ran, ["assemble"]);
  assert.equal(w.model.calls.length, callsBefore, "no model call after the cancel");
  const run = (await w.call("GET", `/v1/runs/${id}`)).body;
  assert.equal(run.status, "cancelled");
  assert.equal(run.stop_reason, "user_cancelled");
  assert.notEqual(run.report_completeness, "full");
  const res = await w.call("GET", `/v1/runs/${id}/result`);
  assert.equal(res.status, 200);
  assert.deepEqual(reportProblems(res.body.report), []);
});

test("the minimum cap stops on budget_limit, never exceeds the cap, and still publishes a valid report", async () => {
  const w = await world(() => verdict(["fail", "pass", "pass", "pass"]));
  const id = (await w.call("POST", "/v1/runs", { question: QUESTION, budget: { max_cost_usd: "0.05", max_cycles: 3 } })).body.run_id;
  await w.drain();
  const run = (await w.call("GET", `/v1/runs/${id}`)).body;
  assert.equal(run.stop_reason, "budget_limit");
  assert.equal(run.status, "stopped");
  assert.ok(Number(run.usage.estimated_cost_usd) <= 0.05, `spent ${run.usage.estimated_cost_usd}`);
  const [{ s }] = await w.db.sql<{ s: string }>("select coalesce(sum(coalesce(actual_micros, reserved_micros)), 0)::text s from research.usage where run_id = $1", [id]);
  assert.ok(Number(s) <= 50_000, `ledger total ${s} micros`);
  const res = await w.call("GET", `/v1/runs/${id}/result`);
  assert.equal(res.status, 200);
  assert.deepEqual(reportProblems(res.body.report), []);
});
