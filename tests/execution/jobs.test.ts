// Leasing, fencing, gates and retries. PGlite runs one statement at a time, so "concurrent" here means
// interleaved calls issued together; the row locks that make this safe across real connections are
// exercised for their logic (re-checks under the lock), not for actual waiting.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { freshDb, closeAll, withRun, claimKey, jobStatus, jobId, expireLease, count, report, planned, explore, COMPLETED } from "./db.ts";

after(closeAll);

test("the first claim starts the run; the job gets attempt 1 and a lease", async () => {
  const db = await freshDb();
  const { ws, run_id } = await withRun(db);
  const [c] = await db.store.claim(5, 60);
  assert.equal(c.key, "plan");
  assert.equal(c.attempt, 1);
  assert.equal(c.run.status, "running");
  assert.ok(c.run.started_at);
  assert.ok(Date.parse(c.lease_until) > Date.now() + 50_000);
  const types = (await db.store.events(ws, run_id, 0, 10)).map((e) => e.type);
  assert.deepEqual(types, ["run.accepted", "run.started"]);
  assert.deepEqual(await db.store.claim(5, 60), []); // nothing else runnable
});

test("a job is leased once, however many workers ask at the same moment", async () => {
  const db = await freshDb();
  const { run_id } = await withRun(db);
  const id = await jobId(db, run_id, "plan");
  const claims = await Promise.all([db.store.claim(1, 60), db.store.claim(1, 60), db.store.claimOne(id, 60), db.store.claimOne(id, 60)]);
  assert.equal(claims.flat().filter(Boolean).length, 1);
  assert.equal(await count(db, "research.events where type = 'run.started'"), 1);
});

test("a stale attempt, after its lease expired and the job was reclaimed, cannot write anything", async () => {
  const db = await freshDb();
  const { ws, run_id } = await withRun(db);
  const { f: stale } = await claimKey(db, run_id, "plan");
  await expireLease(db, stale.job_id);
  const { c, f: fresh } = await claimKey(db, run_id, "plan");
  assert.equal(c.attempt, 2);

  const before = await db.sql("select (select count(*) from research.usage) u, (select count(*) from research.sources) s, (select count(*) from research.retrievals) rt, (select count(*) from research.review_contracts) rc, (select count(*) from research.strategies) st, (select count(*) from research.candidates) ca, (select count(*) from research.reports) rp, (select count(*) from research.jobs) j, (select count(*) from research.events) e");
  assert.equal(await db.store.heartbeat(stale, 60), false);
  assert.deepEqual(await db.store.reserve(stale, { kind: "model", micros: 1000 }), { ok: false, reason: "fenced" });
  assert.deepEqual(await db.store.recordRetrieval(stale, { provider: "arxiv", requested_provider: "arxiv", query: "q", ok: true, count: 1, error: null }, [
    { key: "doi:1", title: "T", year: 2020, url: "https://x", doi: "1", provider: "arxiv", kind: "paper", access: "abstract", abstract: "A" },
  ]), []);
  assert.equal(await db.store.saveContract(stale, { criteria: [] }, "h".repeat(16)), false);
  assert.equal(await db.store.saveStrategy(stale, 1, { team: [] }, null), false);
  assert.equal(await db.store.saveCandidates(stale, [{ id: "C1.1", cycle: 1, data: {}, status: "proposed" }]), false);
  assert.equal(await db.store.updateCandidate(stale, { id: "C1.1", cycle: 1, data: {}, status: "unassessed" }), false);
  assert.equal(await db.store.complete(stale, { result: {}, enqueue: explore(1, 2), phase: "retrieving", cycle: 1, events: [{ type: "plan.ready", message: "x" }] }), false);
  assert.equal(await db.store.fail(stale, { error: "boom", retryable: true }), "fenced");
  assert.equal(await db.store.publish(stale, { report: report(run_id), terminal: COMPLETED }), false);
  await db.store.requestStop(run_id, "budget_limit", stale);
  const afterRows = await db.sql("select (select count(*) from research.usage) u, (select count(*) from research.sources) s, (select count(*) from research.retrievals) rt, (select count(*) from research.review_contracts) rc, (select count(*) from research.strategies) st, (select count(*) from research.candidates) ca, (select count(*) from research.reports) rp, (select count(*) from research.jobs) j, (select count(*) from research.events) e");
  assert.deepEqual(afterRows, before);
  const run = (await db.store.getRun(ws, run_id))!;
  assert.equal(run.status, "running");
  assert.equal(run.stop_requested, null);
  assert.equal(run.phase, "planning");
  assert.deepEqual(await jobStatus(db, run_id), { plan: "running" });

  // the current attempt works normally
  assert.equal(await db.store.heartbeat(fresh, 60), true);
  assert.equal(await db.store.complete(fresh, { result: { ok: 1 }, enqueue: explore(1, 2), phase: "retrieving", cycle: 1 }), true);
  assert.deepEqual(await jobStatus(db, run_id), { plan: "done", "c1-explore-1": "queued", "c1-explore-2": "queued" });
});

test("complete enqueues follow-ups, patches phase, cycle and summary, and appends events in one step", async () => {
  const db = await freshDb();
  const { ws, run_id } = await withRun(db);
  const { f } = await claimKey(db, run_id, "plan");
  assert.equal(await db.store.complete(f, {
    result: { criteria: 4 },
    enqueue: [...explore(1, 2), ...explore(1, 2)], // a repeated key is a no-op, never a duplicate
    phase: "retrieving",
    cycle: 1,
    summary: "Searching the literature.",
    events: [{ type: "plan.ready", message: "Review criteria frozen." }],
  }), true);
  const run = (await db.store.getRun(ws, run_id))!;
  assert.equal(run.phase, "retrieving");
  assert.equal(run.cycle, 1);
  assert.equal(run.summary, "Searching the literature.");
  assert.equal(await count(db, "research.jobs where run_id = $1", [run_id]), 3);
  const [e] = (await db.store.events(ws, run_id, 0, 10)).filter((x) => x.type === "plan.ready");
  assert.equal(e.phase, "retrieving");
  assert.equal(e.cycle, 1);
  const state = await db.store.readState(run_id);
  assert.deepEqual(state.jobs.find((j) => j.key === "plan")?.result, { criteria: 4 });
  // a completed job cannot be completed again
  assert.equal(await db.store.complete(f, { result: {} }), false);
});

test("a gate fires its then job exactly once, only after the last sibling finishes", async () => {
  const db = await freshDb();
  const { run_id } = await withRun(db);
  const [a, b, c] = await planned(db, run_id, 3);
  assert.equal(await db.store.complete(a, { result: {} }), true);
  assert.equal((await jobStatus(db, run_id))["c1-synthesize"], undefined);
  // the last two finish "together"; both see the gate, only one insert can win
  const done = await Promise.all([db.store.complete(b, { result: {} }), db.store.complete(c, { result: {} })]);
  assert.deepEqual(done, [true, true]);
  assert.equal(await count(db, "research.jobs where run_id = $1 and kind = 'synthesize'", [run_id]), 1);
  assert.equal((await jobStatus(db, run_id))["c1-synthesize"], "queued");
  // Even if two transactions both judged themselves last (the run lock prevents it, PGlite cannot race it),
  // the second release finds the key taken and inserts nothing.
  await db.sql("select research.release_gate(j, false) from research.jobs j where j.run_id = $1 and j.gate = 'c1-explore'", [run_id]);
  assert.equal(await count(db, "research.jobs where run_id = $1 and kind = 'synthesize'", [run_id]), 1);
});

test("failed siblings release the gate instead of blocking it", async () => {
  const db = await freshDb();
  const { run_id } = await withRun(db);
  const [a, b, c] = await planned(db, run_id, 3);
  assert.equal(await db.store.fail(a, { error: "provider down", retryable: false }), "failed");
  assert.equal(await db.store.complete(b, { result: {} }), true);
  assert.equal((await jobStatus(db, run_id))["c1-synthesize"], undefined);
  assert.equal(await db.store.fail(c, { error: "provider down", retryable: false }), "failed");
  assert.equal((await jobStatus(db, run_id))["c1-synthesize"], "queued");
  assert.equal(await count(db, "research.jobs where run_id = $1 and kind = 'synthesize'", [run_id]), 1);
});

test("a gate whose siblings all fail still moves the run on", async () => {
  const db = await freshDb();
  const { run_id } = await withRun(db);
  const fences = await planned(db, run_id, 2);
  for (const f of fences) assert.equal(await db.store.fail(f, { error: "x", retryable: false }), "failed");
  assert.equal((await jobStatus(db, run_id))["c1-synthesize"], "queued");
});

test("retryable failures requeue with backoff and stop at max_job_attempts", async () => {
  const db = await freshDb();
  const { ws, run_id } = await withRun(db);
  let { f } = await claimKey(db, run_id, "plan");
  assert.equal(await db.store.fail(f, { error: "timeout", retryable: true }), "retrying");
  const [row] = await db.sql<{ status: string; wait: number }>("select status, extract(epoch from available_at - now())::int as wait from research.jobs where id = $1", [f.job_id]);
  assert.equal(row.status, "queued");
  assert.ok(row.wait >= 4 && row.wait <= 5, `backoff ${row.wait}`);
  assert.deepEqual(await db.store.claim(5, 60), []); // not yet available
  await db.sql("update research.jobs set available_at = now() where id = $1", [f.job_id]);
  ({ f } = await claimKey(db, run_id, "plan"));
  assert.equal(f.attempt, 2);
  assert.equal(await db.store.fail(f, { error: "timeout", retryable: true }), "retrying");
  await db.sql("update research.jobs set available_at = now() where id = $1", [f.job_id]);
  ({ f } = await claimKey(db, run_id, "plan"));
  assert.equal(f.attempt, 3);
  assert.equal(await db.store.fail(f, { error: "timeout", retryable: true }), "failed");
  const types = (await db.store.events(ws, run_id, 0, 20)).map((e) => e.type);
  assert.deepEqual(types.filter((t) => t.startsWith("job.")), ["job.retry", "job.retry", "job.failed"]);
});

test("tick fails a job abandoned on its last attempt, which releases its gate", async () => {
  const db = await freshDb();
  const { run_id } = await withRun(db);
  const [a, b] = await planned(db, run_id, 2);
  await db.store.complete(a, { result: {} });
  await db.sql("update research.jobs set attempt = 3, lease_until = now() - interval '1 second' where id = $1", [b.job_id]);
  assert.deepEqual(await db.store.claim(5, 60), []); // out of attempts: not claimable
  await db.store.tick();
  const s = await jobStatus(db, run_id);
  assert.equal(s["c1-explore-2"], "failed");
  assert.equal(s["c1-synthesize"], "queued");
});

test("heartbeat extends the lease of the current attempt only", async () => {
  const db = await freshDb();
  const { run_id } = await withRun(db);
  const { f } = await claimKey(db, run_id, "plan", 30);
  assert.equal(await db.store.heartbeat(f, 300), true);
  const [r] = await db.sql<{ left: number }>("select extract(epoch from lease_until - now())::int as left from research.jobs where id = $1", [f.job_id]);
  assert.ok(r.left > 250);
  assert.equal(await db.store.heartbeat({ ...f, attempt: 2 }, 300), false);
});

test("while a run winds down, finishing jobs record results but enqueue nothing except assemble", async () => {
  const db = await freshDb();
  const { ws, run_id } = await withRun(db);
  const [a, b] = await planned(db, run_id, 2);
  await db.store.requestStop(run_id, "budget_limit");
  assert.equal(await db.store.complete(a, { result: { papers: 3 }, enqueue: [{ key: "x", kind: "review", cycle: 1, payload: {} }], phase: "synthesizing" }), true);
  assert.equal(await db.store.complete(b, { result: { papers: 1 } }), true);
  const s = await jobStatus(db, run_id);
  assert.equal(s["x"], undefined);
  assert.equal(s["c1-synthesize"], undefined); // the gate did not fire
  assert.equal(s["c1-explore-1"], "done");
  assert.equal(s["assemble"], "queued");
  assert.equal((await db.store.getRun(ws, run_id))!.phase, "retrieving"); // no phase patch from a winding-down stage
  // only the assemble can be claimed now
  const claimed = await db.store.claim(5, 60);
  assert.deepEqual(claimed.map((c) => c.key), ["assemble"]);
  assert.deepEqual(claimed[0].payload, { stop_reason: "budget_limit" });
});
