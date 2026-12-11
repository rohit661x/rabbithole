// Creation, idempotency, allowances, workspace isolation and API keys, through rpc_store.ts on PGlite.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { freshDb, closeAll, request, withRun, count, report, claimKey, COMPLETED, planned } from "./db.ts";

after(closeAll);

test("a workspace per user, created once", async () => {
  const { store } = await freshDb();
  const u = crypto.randomUUID();
  const a = await store.workspaceForUser(u);
  assert.equal(await store.workspaceForUser(u), a);
  assert.notEqual(await store.workspaceForUser(crypto.randomUUID()), a);
});

test("createRun commits the run, its plan job, the deadline and run.accepted together", async () => {
  const db = await freshDb();
  const ws = await db.store.workspaceForUser(crypto.randomUUID());
  const r = await request(undefined, { max_duration_seconds: 300, max_cost_usd: "0.25" });
  const res = await db.store.createRun({ workspace_id: ws, idempotency_key: "k1", client: "sdk", ...r });
  assert.equal(res.kind, "created");
  const run = (await db.store.getRun(ws, (res as { run_id: string }).run_id))!;
  assert.equal(run.status, "queued");
  assert.equal(run.phase, "planning");
  assert.equal(run.client, "sdk");
  assert.equal(run.visibility, "private");
  assert.deepEqual(run.limits, r.request.budget);
  assert.equal(Date.parse(run.deadline_at) - Date.parse(run.created_at), 300_000);
  const [job] = await db.sql<{ key: string; kind: string; cycle: number; status: string }>("select key, kind, cycle, status from research.jobs where run_id = $1", [run.id]);
  assert.deepEqual(job, { key: "plan", kind: "plan", cycle: 0, status: "queued" });
  const events = await db.store.events(ws, run.id, 0, 10);
  assert.deepEqual(events.map((e) => e.type), ["run.accepted"]);
  assert.equal(await count(db, "research.runs where workspace_id = $1 and max_cost_micros = 250000", [ws]), 1);
});

test("concurrent retries with one idempotency key create one run", async () => {
  // PGlite has one connection, so these calls are serialized in the order issued. On Postgres the workspace
  // row lock taken first in rh_create_run serializes them the same way, and the (workspace, key) primary key
  // is a second line of defence. What PGlite cannot show is two transactions actually waiting on that lock.
  const db = await freshDb();
  const ws = await db.store.workspaceForUser(crypto.randomUUID());
  const r = await request();
  const results = await Promise.all(Array.from({ length: 6 }, () => db.store.createRun({ workspace_id: ws, idempotency_key: "same", client: "api", ...r })));
  const ids = new Set(results.map((x) => (x as { run_id: string }).run_id));
  assert.equal(ids.size, 1);
  assert.deepEqual(results.map((x) => x.kind).sort(), ["created", "existing", "existing", "existing", "existing", "existing"]);
  assert.equal(await count(db, "research.runs where workspace_id = $1", [ws]), 1);
  assert.equal(await count(db, "research.jobs j join research.runs r on r.id = j.run_id where r.workspace_id = $1", [ws]), 1);
});

test("a changed request under the same key conflicts; another workspace's key is independent", async () => {
  const db = await freshDb();
  const ws = await db.store.workspaceForUser(crypto.randomUUID());
  const a = await request("Which retrieval strategies reduce unsupported claims?");
  const b = await request("Which retrieval strategies reduce unsupported claims in legal search?");
  assert.equal((await db.store.createRun({ workspace_id: ws, idempotency_key: "k", client: "api", ...a })).kind, "created");
  assert.deepEqual(await db.store.createRun({ workspace_id: ws, idempotency_key: "k", client: "api", ...b }), { kind: "idempotency_conflict" });
  const other = await db.store.workspaceForUser(crypto.randomUUID());
  assert.equal((await db.store.createRun({ workspace_id: other, idempotency_key: "k", client: "api", ...b })).kind, "created");
});

test("an expired key answers idempotency_expired instead of starting paid work, until its tombstone is cleared", async () => {
  const db = await freshDb();
  const ws = await db.store.workspaceForUser(crypto.randomUUID());
  const r = await request();
  await db.store.createRun({ workspace_id: ws, idempotency_key: "old", client: "api", ...r });
  await db.sql("update research.idempotency set created_at = now() - interval '73 hours', expires_at = now() - interval '1 hour'");
  assert.deepEqual(await db.store.createRun({ workspace_id: ws, idempotency_key: "old", client: "api", ...r }), { kind: "idempotency_expired" });
  assert.equal(await count(db, "research.runs"), 1);
  await db.store.tick(); // still inside the tombstone window
  assert.deepEqual(await db.store.createRun({ workspace_id: ws, idempotency_key: "old", client: "api", ...r }), { kind: "idempotency_expired" });
  await db.sql("update research.idempotency set expires_at = now() - interval '73 hours'");
  await db.store.tick();
  assert.equal(await count(db, "research.idempotency"), 0);
});

test("the kill switch and the active-run limit answer rate_limited; a retry of an accepted run still succeeds", async () => {
  const db = await freshDb();
  const ws = await db.store.workspaceForUser(crypto.randomUUID());
  const r1 = await request("Which retrieval strategies reduce unsupported claims?");
  const r2 = await request("How does sleep deprivation change risk taking in adolescents?");
  const r3 = await request("Do bilingual children show better executive function?");
  const first = await db.store.createRun({ workspace_id: ws, idempotency_key: "a", client: "api", ...r1 });
  await db.store.createRun({ workspace_id: ws, idempotency_key: "b", client: "api", ...r2 });
  const third = await db.store.createRun({ workspace_id: ws, idempotency_key: "c", client: "api", ...r3 });
  assert.equal(third.kind, "rate_limited");
  assert.match((third as { message: string }).message, /2 active runs/);
  assert.equal((await db.store.createRun({ workspace_id: ws, idempotency_key: "a", client: "api", ...r1 })).kind, "existing");

  // finishing one frees a slot
  const run_id = (first as { run_id: string }).run_id;
  const { f } = await claimKey(db, run_id, "plan");
  assert.equal(await db.store.publish(f, { report: report(run_id), terminal: COMPLETED }), true);
  assert.equal((await db.store.createRun({ workspace_id: ws, idempotency_key: "c", client: "api", ...r3 })).kind, "created");

  await db.sql("update research.settings set accepting_runs = false");
  const off = await db.store.createRun({ workspace_id: await db.store.workspaceForUser(crypto.randomUUID()), idempotency_key: null, client: "api", ...r1 });
  assert.equal(off.kind, "rate_limited");
  assert.match((off as { message: string }).message, /not accepting/);
});

test("daily allowances refuse creation with quota_exceeded, and reset at the UTC day boundary", async () => {
  const db = await freshDb();
  const { ws, run_id } = await withRun(db);
  const [f] = await planned(db, run_id, 1);
  // spend the whole workspace allowance (2.00 USD) on settled calls today
  const res = await db.store.reserve(f, { kind: "model", micros: 400_000 });
  assert.equal(res.ok, true);
  await db.store.settle((res as { reservation_id: number }).reservation_id, { micros: 400_000, input_tokens: 1, output_tokens: 1 });
  await db.sql("update research.workspaces set daily_usd_micros = 400000 where id = $1", [ws]);
  const r = await request("How does sleep deprivation change risk taking in adolescents?");
  const refused = await db.store.createRun({ workspace_id: ws, idempotency_key: null, client: "api", ...r });
  assert.equal(refused.kind, "quota_exceeded");
  assert.match((refused as { message: string }).message, /workspace/);

  // the same spend yesterday (UTC) does not count today
  await db.sql("update research.usage set created_at = (date_trunc('day', now() at time zone 'UTC') at time zone 'UTC') - interval '1 second'");
  assert.equal((await db.store.createRun({ workspace_id: ws, idempotency_key: null, client: "api", ...r })).kind, "created");
});

test("the global daily allowance refuses creation for every workspace", async () => {
  const db = await freshDb();
  const { run_id } = await withRun(db);
  const [f] = await planned(db, run_id, 1);
  assert.equal((await db.store.reserve(f, { kind: "model", micros: 300_000 })).ok, true);
  await db.sql("update research.settings set global_daily_usd_micros = 300000");
  const other = await db.store.workspaceForUser(crypto.randomUUID());
  const refused = await db.store.createRun({ workspace_id: other, idempotency_key: null, client: "api", ...(await request()) });
  assert.equal(refused.kind, "quota_exceeded");
  assert.match((refused as { message: string }).message, /Rabbithole has used/);
});

test("another workspace cannot read, list, follow, fetch the report of, or cancel a run", async () => {
  const db = await freshDb();
  const { ws, run_id } = await withRun(db);
  const { f } = await claimKey(db, run_id, "plan");
  await db.store.publish(f, { report: report(run_id), terminal: null });
  const intruder = await db.store.workspaceForUser(crypto.randomUUID());

  assert.equal(await db.store.getRun(intruder, run_id), null);
  assert.deepEqual(await db.store.listRuns(intruder, { limit: 10 }), []);
  assert.equal(await db.store.getReport(intruder, run_id), null);
  assert.deepEqual(await db.store.events(intruder, run_id, 0, 100), []);
  assert.equal(await db.store.requestCancel(intruder, run_id), null);
  assert.equal(await db.rpc("rh_events", { p_workspace_id: intruder, p_run_id: run_id, p_after: 0, p_limit: 10 }), null);

  // the owner still sees everything, and the run was not cancelled
  const run = (await db.store.getRun(ws, run_id))!;
  assert.equal(run.status, "running");
  assert.equal(run.stop_requested, null);
  assert.equal((await db.store.getReport(ws, run_id))!.revision, 1);
  assert.ok((await db.store.events(ws, run_id, 0, 100)).length >= 2);
});

test("listRuns pages newest first with a run_id cursor", async () => {
  const db = await freshDb();
  const ws = await db.store.workspaceForUser(crypto.randomUUID());
  await db.sql("update research.settings set max_active_runs_per_workspace = 10");
  const ids: string[] = [];
  for (const q of ["Question number one about sleep?", "Question number two about sleep?", "Question number three about sleep?"]) {
    ids.push(((await db.store.createRun({ workspace_id: ws, idempotency_key: null, client: "web", ...(await request(q)) })) as { run_id: string }).run_id);
    await db.sql("select pg_sleep(0.002)");
  }
  const page1 = await db.store.listRuns(ws, { limit: 2 });
  assert.deepEqual(page1.map((r) => r.id), [ids[2], ids[1]]);
  const page2 = await db.store.listRuns(ws, { limit: 2, before: page1[1].id });
  assert.deepEqual(page2.map((r) => r.id), [ids[0]]);
});

test("events page by cursor", async () => {
  const db = await freshDb();
  const { ws, run_id } = await withRun(db);
  const { f } = await claimKey(db, run_id, "plan");
  await db.store.complete(f, {
    result: {},
    enqueue: [],
    events: [
      { type: "plan.ready", message: "Criteria frozen." },
      { type: "search.done", message: "Found 3 papers.", data: { n: 3 } },
    ],
  });
  const all = await db.store.events(ws, run_id, 0, 100);
  assert.deepEqual(all.map((e) => e.type), ["run.accepted", "run.started", "plan.ready", "search.done"]);
  assert.ok(all.every((e, i) => i === 0 || e.id > all[i - 1].id));
  const rest = await db.store.events(ws, run_id, all[1].id, 1);
  assert.deepEqual(rest.map((e) => e.type), ["plan.ready"]);
  assert.deepEqual(all[3].data, { n: 3 });
  assert.match(all[3].at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
});

test("API keys: created, resolved, listed, revoked only by their own workspace", async () => {
  const db = await freshDb();
  const ws = await db.store.workspaceForUser(crypto.randomUUID());
  const hash = "a".repeat(64);
  const k = await db.store.createApiKey(ws, { prefix: "rh_live_abcd", hash, name: "laptop" });
  assert.equal(k.prefix, "rh_live_abcd");
  assert.equal(await db.store.workspaceForApiKey(hash), ws);
  assert.equal(await db.store.workspaceForApiKey("b".repeat(64)), null);
  const [listed] = await db.store.listApiKeys(ws);
  assert.equal(listed.id, k.id);
  assert.ok(listed.last_used_at);
  await assert.rejects(db.store.createApiKey(ws, { prefix: "rh_live_abcd", hash, name: "dup" }), /duplicate|unique/);

  const other = await db.store.workspaceForUser(crypto.randomUUID());
  assert.equal(await db.store.revokeApiKey(other, k.id), false);
  assert.equal(await db.store.workspaceForApiKey(hash), ws);
  assert.equal(await db.store.revokeApiKey(ws, k.id), true);
  assert.equal(await db.store.revokeApiKey(ws, k.id), false);
  assert.equal(await db.store.workspaceForApiKey(hash), null);
  assert.ok((await db.store.listApiKeys(ws))[0].revoked_at);
});
