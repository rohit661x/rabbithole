// Budget admission and the usage ledger. Reservations are checked and inserted under the run lock (and the
// workspace and settings locks for daily allowances). PGlite serializes the calls below; on Postgres the
// same locks serialize parallel workers, which is what keeps admitted spend under the caps.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { freshDb, closeAll, withRun, planned, shiftRun, count } from "./db.ts";

after(closeAll);

const spend = async (db: Awaited<ReturnType<typeof freshDb>>, run_id: string) =>
  Number((await db.sql<{ n: number }>("select research.run_spend($1)::bigint as n", [run_id]))[0].n);

test("parallel reservations near the cap never admit more than max_cost_usd", async () => {
  const db = await freshDb();
  const { ws, run_id } = await withRun(db, { max_cost_usd: "0.05" }); // 50,000 micros
  const fences = await planned(db, run_id, 3);
  const attempts = Array.from({ length: 12 }, (_, i) => db.store.reserve(fences[i % 3], { kind: "model", micros: 7_000, model: "small" }));
  const results = await Promise.all(attempts);
  const admitted = results.filter((r) => r.ok).length;
  assert.equal(admitted, 7); // 7 x 7,000 = 49,000; an 8th would be 56,000
  assert.ok(results.filter((r) => !r.ok).every((r) => !r.ok && r.reason === "budget_limit"));
  assert.ok((await spend(db, run_id)) <= 50_000);
  const run = (await db.store.getRun(ws, run_id))!;
  assert.equal(run.usage.reserved_micros, 49_000);
  assert.equal(run.usage.model_calls, 7);
  assert.ok((await db.store.events(ws, run_id, 0, 100)).some((e) => e.type === "budget.reserved_denied" && e.data.reason === "budget_limit"));

  // settling below the estimate frees headroom; releasing frees it all
  const ids = results.filter((r) => r.ok).map((r) => (r as { reservation_id: number }).reservation_id);
  await db.store.settle(ids[0], { micros: 1_000, input_tokens: 100, output_tokens: 20 });
  await db.store.settle(ids[1], { released: true });
  assert.equal(await spend(db, run_id), 49_000 - 6_000 - 7_000);
  assert.equal((await db.store.reserve(fences[0], { kind: "model", micros: 14_000 })).ok, true);
  assert.equal((await db.store.reserve(fences[0], { kind: "model", micros: 1_001 })).ok, false);
  const after = (await db.store.getRun(ws, run_id))!.usage;
  assert.equal(after.settled_micros, 1_000);
  assert.equal(after.input_tokens, 100);
  assert.equal(after.model_calls, 7); // the released call was never made
});

test("the search cap is enforced per run; a released search does not count", async () => {
  const db = await freshDb();
  const { ws, run_id } = await withRun(db, { max_searches: 4 });
  const [f] = await planned(db, run_id, 1);
  const ids = [];
  for (let i = 0; i < 4; i++) {
    const r = await db.store.reserve(f, { kind: "search", micros: 0, label: "openalex" });
    assert.equal(r.ok, true);
    ids.push((r as { reservation_id: number }).reservation_id);
  }
  assert.deepEqual(await db.store.reserve(f, { kind: "search", micros: 0 }), { ok: false, reason: "budget_limit" });
  assert.equal((await db.store.reserve(f, { kind: "model", micros: 10 })).ok, true); // model calls are not searches
  await db.store.settle(ids[0], { released: true });
  assert.equal((await db.store.reserve(f, { kind: "search", micros: 0 })).ok, true);
  assert.equal((await db.store.getRun(ws, run_id))!.usage.searches, 4);
});

test("an uncertain settle stays counted as pending until it is reconciled", async () => {
  const db = await freshDb();
  const { ws, run_id } = await withRun(db, { max_cost_usd: "0.05" });
  const [f] = await planned(db, run_id, 1);
  const r = await db.store.reserve(f, { kind: "model", micros: 30_000 });
  const id = (r as { reservation_id: number }).reservation_id;
  await db.store.settle(id, { uncertain: true });
  let u = (await db.store.getRun(ws, run_id))!.usage;
  assert.equal(u.reserved_micros, 30_000);
  assert.equal(u.pending, true);
  assert.equal((await db.store.reserve(f, { kind: "model", micros: 25_000 })).ok, false); // still counted against the cap
  // a late answer reconciles it, even after the job has moved on
  await db.store.complete(f, { result: {} });
  await db.store.settle(id, { micros: 12_000, input_tokens: 5, output_tokens: 5 });
  u = (await db.store.getRun(ws, run_id))!.usage;
  assert.equal(u.settled_micros, 12_000);
  assert.equal(u.reserved_micros, 0);
  assert.equal(u.pending, false);
  // settled is final
  await db.store.settle(id, { released: true });
  assert.equal((await db.store.getRun(ws, run_id))!.usage.settled_micros, 12_000);
});

test("tick marks long-abandoned reservations pending; they stay counted", async () => {
  const db = await freshDb();
  const { run_id } = await withRun(db);
  const [f] = await planned(db, run_id, 1);
  await db.store.reserve(f, { kind: "model", micros: 5_000 });
  await db.sql("update research.usage set created_at = now() - interval '10 minutes'");
  await db.store.tick();
  assert.equal(await count(db, "research.usage where state = 'pending'"), 1);
  assert.equal(await spend(db, run_id), 5_000);
});

test("no reservation once a stop is requested, the run is cancelling, or the deadline has passed", async () => {
  const db = await freshDb();
  const a = await withRun(db);
  const [fa] = await planned(db, a.run_id, 1);
  await db.store.requestStop(a.run_id, "cycle_limit");
  assert.deepEqual(await db.store.reserve(fa, { kind: "model", micros: 1 }), { ok: false, reason: "stopping" });

  const b = await withRun(db);
  const [fb] = await planned(db, b.run_id, 1);
  await db.store.requestCancel(b.ws, b.run_id);
  assert.deepEqual(await db.store.reserve(fb, { kind: "search", micros: 0 }), { ok: false, reason: "stopping" });

  const c = await withRun(db);
  const [fc] = await planned(db, c.run_id, 1);
  await shiftRun(db, c.run_id, 601);
  assert.deepEqual(await db.store.reserve(fc, { kind: "model", micros: 1 }), { ok: false, reason: "deadline" });
  assert.equal(await count(db, "research.usage"), 0);
});

test("the workspace daily allowance caps reservations across its runs", async () => {
  const db = await freshDb();
  const user = crypto.randomUUID();
  const a = await withRun(db, {}, user);
  const b = await withRun(db, {}, user);
  await db.sql("update research.workspaces set daily_usd_micros = 100000 where id = $1", [a.ws]);
  const [fa] = await planned(db, a.run_id, 1);
  const [fb] = await planned(db, b.run_id, 1);
  assert.equal((await db.store.reserve(fa, { kind: "model", micros: 60_000 })).ok, true);
  assert.deepEqual(await db.store.reserve(fb, { kind: "model", micros: 60_000 }), { ok: false, reason: "quota_exceeded" });
  assert.equal((await db.store.reserve(fb, { kind: "model", micros: 40_000 })).ok, true);
  // yesterday's spend (UTC) is not today's
  await db.sql("update research.usage set created_at = (date_trunc('day', now() at time zone 'UTC') at time zone 'UTC') - interval '1 second'");
  assert.equal((await db.store.reserve(fb, { kind: "model", micros: 90_000 })).ok, true);
});

test("the global daily allowance caps reservations across workspaces", async () => {
  const db = await freshDb();
  await db.sql("update research.settings set global_daily_usd_micros = 100000");
  const a = await withRun(db);
  const b = await withRun(db);
  const [fa] = await planned(db, a.run_id, 1);
  const [fb] = await planned(db, b.run_id, 1);
  assert.equal((await db.store.reserve(fa, { kind: "model", micros: 70_000 })).ok, true);
  assert.deepEqual(await db.store.reserve(fb, { kind: "model", micros: 40_000 }), { ok: false, reason: "quota_exceeded" });
  assert.equal((await db.store.reserve(fb, { kind: "model", micros: 30_000 })).ok, true);
});
