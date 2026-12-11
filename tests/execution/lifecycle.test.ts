// Stopping, cancellation, publication, recovery, and the storage rules that keep a run honest.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { freshDb, closeAll, withRun, claimKey, planned, jobStatus, report, count, shiftRun, COMPLETED } from "./db.ts";

after(closeAll);

test("cancellation is idempotent, fences new work, cancels queued jobs and enqueues one assemble", async () => {
  const db = await freshDb();
  const { ws, run_id } = await withRun(db);
  const { f } = await claimKey(db, run_id, "plan");
  await db.store.complete(f, { result: {}, enqueue: [
    { key: "c1-explore-1", kind: "explore", cycle: 1, payload: {}, gate: "g", then: { key: "c1-synthesize", kind: "synthesize", cycle: 1, payload: {} } },
    { key: "c1-explore-2", kind: "explore", cycle: 1, payload: {}, gate: "g", then: { key: "c1-synthesize", kind: "synthesize", cycle: 1, payload: {} } },
  ], phase: "retrieving", cycle: 1 });
  const { f: running } = await claimKey(db, run_id, "c1-explore-1");

  const first = (await db.store.requestCancel(ws, run_id))!;
  const second = (await db.store.requestCancel(ws, run_id))!;
  assert.equal(first.status, "cancelling");
  assert.equal(first.stop_requested, "user_cancelled");
  assert.deepEqual(second, first);
  assert.deepEqual(await jobStatus(db, run_id), { plan: "done", "c1-explore-1": "running", "c1-explore-2": "cancelled", assemble: "queued" });
  assert.equal(await count(db, "research.events where type = 'run.cancel_requested'"), 1);

  // the running explorer may finish its current call, but gets nothing new and starts nothing
  assert.deepEqual(await db.store.reserve(running, { kind: "model", micros: 1 }), { ok: false, reason: "stopping" });
  assert.equal(await db.store.complete(running, { result: {}, enqueue: [{ key: "c1-review-1", kind: "review", cycle: 1, payload: {} }] }), true);
  assert.equal((await jobStatus(db, run_id))["c1-synthesize"], undefined);
  assert.equal((await jobStatus(db, run_id))["c1-review-1"], undefined);

  // stop requests during cancellation change nothing
  await db.store.requestStop(run_id, "budget_limit");
  assert.equal((await db.store.getRun(ws, run_id))!.stop_requested, "user_cancelled");
});

test("a cancelling run always ends cancelled, and its report says so", async () => {
  const db = await freshDb();
  const { ws, run_id } = await withRun(db);
  const [explorer] = await planned(db, run_id, 1);
  await db.store.requestCancel(ws, run_id);
  const { f } = await claimKey(db, run_id, "assemble");
  assert.equal(await db.store.publish(f, { report: report(run_id), terminal: COMPLETED }), true);
  const run = (await db.store.getRun(ws, run_id))!;
  assert.equal(run.status, "cancelled");
  assert.equal(run.stop_reason, "user_cancelled");
  assert.equal(run.report_completeness, "partial"); // "full" is only for completed runs
  assert.equal(run.stop_requested, null);
  assert.equal(run.phase, "finished");
  const rep = (await db.store.getReport(ws, run_id))!;
  assert.deepEqual([rep.revision, rep.execution.status, rep.execution.stop_reason, rep.execution.completeness], [1, "cancelled", "user_cancelled", "partial"]);
  assert.deepEqual(await jobStatus(db, run_id), { plan: "done", "c1-explore-1": "cancelled", assemble: "done" });
  // the publisher's own complete() and the late explorer are both fenced out now
  assert.equal(await db.store.complete(f, { result: {} }), false);
  assert.equal(await db.store.complete(explorer, { result: {} }), false);
  assert.equal(await db.store.publish(explorer, { report: report(run_id), terminal: null }), false);
});

test("completion and cancellation compete for one terminal state; only one wins", async () => {
  const db = await freshDb();
  // completion first: the cancel finds a terminal run and returns it unchanged
  {
    const { ws, run_id } = await withRun(db);
    const { f } = await claimKey(db, run_id, "plan");
    assert.equal(await db.store.publish(f, { report: report(run_id), terminal: COMPLETED }), true);
    const c = (await db.store.requestCancel(ws, run_id))!;
    assert.equal(c.status, "completed");
    assert.equal(c.stop_reason, "cycle_limit");
    assert.equal(await count(db, "research.events where run_id = $1 and type = 'run.cancel_requested'", [run_id]), 0);
  }
  // issued together: whichever takes the run lock first decides, and the result is one consistent terminal state
  {
    const { ws, run_id } = await withRun(db);
    const { f } = await claimKey(db, run_id, "plan");
    const [published] = await Promise.all([db.store.publish(f, { report: report(run_id), terminal: COMPLETED }), db.store.requestCancel(ws, run_id)]);
    const run = (await db.store.getRun(ws, run_id))!;
    assert.equal(published, true);
    assert.ok(run.status === "completed" || run.status === "cancelled", run.status);
    assert.equal(await count(db, "research.events where run_id = $1 and type = 'run.finished'", [run_id]), 1);
    assert.equal((await db.store.getReport(ws, run_id))!.execution.status, run.status);
  }
  // cancel first: the completion lands as cancelled
  {
    const { ws, run_id } = await withRun(db);
    const { f } = await claimKey(db, run_id, "plan");
    await db.store.requestCancel(ws, run_id);
    assert.equal(await db.store.publish(f, { report: report(run_id), terminal: COMPLETED }), true);
    assert.equal((await db.store.getRun(ws, run_id))!.status, "cancelled");
  }
});

test("a late publish cannot revive or overwrite a terminal run", async () => {
  const db = await freshDb();
  const { ws, run_id } = await withRun(db);
  const { f: stale } = await claimKey(db, run_id, "plan");
  await db.sql("update research.jobs set lease_until = now() - interval '1 second' where id = $1", [stale.job_id]);
  const { f } = await claimKey(db, run_id, "plan");
  assert.equal(await db.store.publish(f, { report: report(run_id), terminal: { ...COMPLETED, status: "stopped", stop_reason: "budget_limit", completeness: "partial" } }), true);
  const before = (await db.store.getRun(ws, run_id))!;
  assert.equal(await db.store.publish(stale, { report: report(run_id), terminal: COMPLETED }), false);
  assert.equal(await db.store.publish(f, { report: report(run_id), terminal: COMPLETED }), false);
  assert.equal(await db.store.publish(f, { report: report(run_id), terminal: null }), false);
  assert.deepEqual(await db.store.getRun(ws, run_id), before);
  assert.equal(await count(db, "research.reports where run_id = $1", [run_id]), 1);
  // the table itself refuses: terminal rows are frozen, reports are append-only
  await assert.rejects(db.sql("update research.runs set status = 'running' where id = $1", [run_id]), /terminal/);
  await assert.rejects(db.sql("update research.runs set summary = 'x' where id = $1", [run_id]), /terminal/);
  await assert.rejects(db.sql("update research.reports set report = '{}' where run_id = $1", [run_id]), /append-only/);
  await assert.rejects(db.sql("delete from research.reports where run_id = $1", [run_id]), /append-only/);
});

test("partial revisions are numbered by the store and the latest one is the report", async () => {
  const db = await freshDb();
  const { ws, run_id } = await withRun(db);
  const { f } = await claimKey(db, run_id, "plan");
  assert.equal(await db.store.publish(f, { report: report(run_id), terminal: null }), true);
  assert.equal(await db.store.publish(f, { report: report(run_id), terminal: null }), true);
  assert.equal((await db.store.getReport(ws, run_id))!.revision, 2);
  assert.equal((await db.store.readState(run_id)).latest_report_revision, 2);
  assert.equal((await db.store.getRun(ws, run_id))!.status, "running");
  await assert.rejects(db.store.publish(f, { report: report(crypto.randomUUID()), terminal: null }), /run_id/);
});

test("needs_clarification ends stopped with its questions", async () => {
  const db = await freshDb();
  const { ws, run_id } = await withRun(db);
  const { f } = await claimKey(db, run_id, "plan");
  await db.store.publish(f, { report: report(run_id), terminal: {
    status: "stopped", outcome: "not_assessed", completeness: "none", stop_reason: "needs_clarification",
    summary: "The question needs clarification.", clarification: { questions: ["Which population?"] },
  } });
  const run = (await db.store.getRun(ws, run_id))!;
  assert.deepEqual([run.status, run.stop_reason, run.research_outcome], ["stopped", "needs_clarification", "not_assessed"]);
  assert.deepEqual(run.clarification, { questions: ["Which population?"] });
});

test("requestStop winds down once and keeps the first reason", async () => {
  const db = await freshDb();
  const { ws, run_id } = await withRun(db);
  await planned(db, run_id, 2);
  await db.store.requestStop(run_id, "budget_limit");
  await db.store.requestStop(run_id, "deadline");
  const run = (await db.store.getRun(ws, run_id))!;
  assert.equal(run.status, "running");
  assert.equal(run.stop_requested, "budget_limit");
  assert.equal(await count(db, "research.jobs where run_id = $1 and kind = 'assemble'", [run_id]), 1);
  // a user cancel still overrides a stop: a cancelling run ends cancelled
  assert.equal((await db.store.requestCancel(ws, run_id))!.status, "cancelling");
  const [a] = await db.sql<{ payload: { stop_reason: string } }>("select payload from research.jobs where run_id = $1 and key = 'assemble'", [run_id]);
  assert.equal(a.payload.stop_reason, "user_cancelled");
});

test("tick: a run past its deadline is told to stop and still gets its assemble", async () => {
  const db = await freshDb();
  const { ws, run_id } = await withRun(db);
  await shiftRun(db, run_id, 601);
  const t = await db.store.tick();
  assert.equal(t.deadlined, 1);
  assert.equal(t.runnable, 1);
  assert.deepEqual(await jobStatus(db, run_id), { plan: "cancelled", assemble: "queued" });
  assert.equal((await db.store.getRun(ws, run_id))!.stop_requested, "deadline");
  assert.equal((await db.store.tick()).deadlined, 0); // once
  // the deadline expired in the queue: the assemble starts the run and closes it
  const [c] = await db.store.claim(5, 60);
  assert.equal(c.key, "assemble");
  await db.store.publish({ job_id: c.id, attempt: c.attempt }, { report: report(run_id), terminal: {
    status: "stopped", outcome: "not_assessed", completeness: "none", stop_reason: "deadline", summary: "The deadline passed before any research." } });
  assert.equal((await db.store.getRun(ws, run_id))!.status, "stopped");
});

test("tick: a run stuck cancelling past the grace period is forced cancelled, keeping its partial report", async () => {
  const db = await freshDb();
  const { ws, run_id } = await withRun(db);
  const [f] = await planned(db, run_id, 1);
  await db.store.publish(f, { report: report(run_id), terminal: null });
  await db.store.requestCancel(ws, run_id);
  await db.store.claim(5, 60); // an assemble that never comes back
  assert.equal((await db.store.tick()).forced_terminal, 0);
  await db.sql("update research.runs set stop_requested_at = now() - interval '91 seconds' where id = $1", [run_id]);
  assert.equal((await db.store.tick()).forced_terminal, 1);
  const run = (await db.store.getRun(ws, run_id))!;
  assert.deepEqual([run.status, run.stop_reason, run.report_completeness, run.research_outcome], ["cancelled", "user_cancelled", "partial", "not_assessed"]);
  assert.ok(Object.values(await jobStatus(db, run_id)).every((s) => s === "done" || s === "cancelled"));
  assert.equal((await db.store.getReport(ws, run_id))!.revision, 1);
});

test("tick: a stopping run with no report is forced stopped with completeness none", async () => {
  const db = await freshDb();
  const { ws, run_id } = await withRun(db);
  await planned(db, run_id, 1);
  await db.store.requestStop(run_id, "budget_limit");
  await db.sql("update research.runs set stop_requested_at = now() - interval '2 minutes' where id = $1", [run_id]);
  await db.store.tick();
  const run = (await db.store.getRun(ws, run_id))!;
  assert.deepEqual([run.status, run.stop_reason, run.report_completeness], ["stopped", "budget_limit", "none"]);
});

test("a permanent failure followed by requestStop ends with the worker's reason, not internal_error", async () => {
  const db = await freshDb();
  const { ws, run_id } = await withRun(db);
  const { f } = await claimKey(db, run_id, "plan");
  assert.equal(await db.store.fail(f, { error: "all providers down", retryable: false }), "failed");
  await db.store.tick(); // lands between the two calls
  await db.store.requestStop(run_id, "provider_failure");
  const run = (await db.store.getRun(ws, run_id))!;
  assert.equal(run.status, "running");
  assert.equal(run.stop_requested, "provider_failure");
  const { f: a } = await claimKey(db, run_id, "assemble");
  await db.store.publish(a, { report: report(run_id), terminal: {
    status: "failed", outcome: "not_assessed", completeness: "none", stop_reason: "provider_failure", summary: "No search provider answered." } });
  assert.deepEqual([(await db.store.getRun(ws, run_id))!.status, (await db.store.getRun(ws, run_id))!.stop_reason], ["failed", "provider_failure"]);
});

test("tick: an active run with nothing queued or running is failed with internal_error", async () => {
  const db = await freshDb();
  const { ws, run_id } = await withRun(db);
  const { f } = await claimKey(db, run_id, "plan");
  await db.store.complete(f, { result: {}, enqueue: [] }); // a worker bug: nothing follows
  assert.equal((await db.store.tick()).forced_terminal, 0); // a short grace, in case requestStop is on its way
  await db.sql("update research.jobs set finished_at = now() - interval '31 seconds' where run_id = $1", [run_id]);
  const t = await db.store.tick();
  assert.equal(t.forced_terminal, 1);
  const run = (await db.store.getRun(ws, run_id))!;
  assert.deepEqual([run.status, run.stop_reason, run.report_completeness], ["failed", "internal_error", "none"]);
  // healthy runs are left alone
  const other = await withRun(db);
  assert.equal((await db.store.tick()).forced_terminal, 0);
  assert.equal((await db.store.getRun(other.ws, other.run_id))!.status, "queued");
});

test("the review contract is frozen once and cannot change", async () => {
  const db = await freshDb();
  const { run_id } = await withRun(db);
  const { f } = await claimKey(db, run_id, "plan");
  // no verdict before the contract exists
  await assert.rejects(db.store.saveCandidates(f, [{ id: "C1.1", cycle: 1, data: {}, status: "passed_checks" }]), /review contract/);
  const contract = { criteria: [{ id: "K1", name: "Prior work", question: "No match in our search?" }] };
  assert.equal(await db.store.saveContract(f, contract, "hash-one-0000"), true);
  assert.equal(await db.store.saveContract(f, contract, "hash-one-0000"), true); // a retry of the same freeze
  assert.equal(await db.store.saveContract(f, { criteria: [] }, "hash-two-0000"), false);
  await assert.rejects(db.sql("update research.review_contracts set hash = 'x' where run_id = $1", [run_id]), /append-only/);
  await assert.rejects(db.sql("delete from research.review_contracts where run_id = $1", [run_id]), /append-only/);
  assert.equal((await db.store.readState(run_id)).contract?.hash, "hash-one-0000");
});

test("request, workspace and limits are immutable; events and strategies are append-only", async () => {
  const db = await freshDb();
  const { run_id } = await withRun(db);
  const { f } = await claimKey(db, run_id, "plan");
  await assert.rejects(db.sql("update research.runs set request = '{}' where id = $1", [run_id]), /immutable/);
  await assert.rejects(db.sql("update research.runs set workspace_id = gen_random_uuid() where id = $1", [run_id]), /immutable/);
  await assert.rejects(db.sql("update research.runs set max_cost_micros = 99999999 where id = $1", [run_id]), /immutable/);
  await assert.rejects(db.sql("delete from research.runs where id = $1", [run_id]), /append-only/);
  await assert.rejects(db.sql("update research.events set message = 'x' where run_id = $1", [run_id]), /append-only/);
  assert.equal(await db.store.saveStrategy(f, 1, { team: ["a"] }, null), true);
  assert.equal(await db.store.saveStrategy(f, 1, { team: ["a"] }, null), true);
  assert.equal(await db.store.saveStrategy(f, 1, { team: ["b"] }, "changed"), false);
  await assert.rejects(db.sql("update research.strategies set reason = 'x' where run_id = $1", [run_id]), /append-only/);
  // status only moves forward
  await assert.rejects(db.sql("update research.runs set status = 'queued' where id = $1", [run_id]), /not allowed/);
});

test("retrievals are all recorded and sources get stable S ids in first-seen order", async () => {
  const db = await freshDb();
  const { run_id } = await withRun(db);
  const [a, b] = await planned(db, run_id, 2);
  const src = (key: string, access: "metadata" | "abstract" = "abstract") =>
    ({ key, title: `T ${key}`, year: 2021, url: `https://example.org/${key}`, doi: null, provider: "openalex" as const, kind: "paper" as const, access, abstract: access === "abstract" ? "Abstract." : "" });
  const r1 = await db.store.recordRetrieval(a, { provider: "openalex", requested_provider: "openalex", query: "q1", ok: true, count: 3, error: null },
    [src("doi:a"), src("doi:b", "metadata"), src("doi:a")]);
  assert.deepEqual(r1.map((s) => s.id), ["S1", "S2"]);
  const r2 = await db.store.recordRetrieval(b, { provider: "crossref", requested_provider: "openalex", query: "q2", ok: true, count: 2, error: null },
    [src("doi:c"), src("doi:b", "abstract")]);
  assert.deepEqual(r2.map((s) => [s.id, s.access]), [["S3", "abstract"], ["S2", "abstract"]]); // S2 upgraded, same id
  await db.store.recordRetrieval(b, { provider: "pubmed", requested_provider: "pubmed", query: "q3", ok: false, count: 0, error: "503" }, []);
  const state = await db.store.readState(run_id);
  assert.deepEqual(state.sources.map((s) => s.id), ["S1", "S2", "S3"]);
  assert.deepEqual(state.retrievals.map((r) => [r.provider, r.requested_provider, r.ok, r.count]), [["openalex", "openalex", true, 3], ["crossref", "openalex", true, 2], ["pubmed", "pubmed", false, 0]]);
});

test("candidates: a retry may replace a proposal, never a reviewed candidate", async () => {
  const db = await freshDb();
  const { run_id } = await withRun(db);
  const { f } = await claimKey(db, run_id, "plan");
  await db.store.saveContract(f, { criteria: [] }, "contract-hash");
  await db.store.saveCandidates(f, [{ id: "C1.1", cycle: 1, data: { v: 1 }, status: "proposed" }, { id: "C1.2", cycle: 1, data: { v: 1 }, status: "proposed" }]);
  assert.equal(await db.store.updateCandidate(f, { id: "C1.1", cycle: 1, data: { v: 1, review: [] }, status: "rejected" }), true);
  await db.store.saveCandidates(f, [{ id: "C1.1", cycle: 1, data: { v: 2 }, status: "proposed" }, { id: "C1.2", cycle: 1, data: { v: 2 }, status: "proposed" }]);
  const cs = (await db.store.readState(run_id)).candidates;
  assert.deepEqual(cs.map((c) => [c.id, c.status, c.data.v]), [["C1.1", "rejected", 1], ["C1.2", "proposed", 2]]);
});
