// Only service_role may call rh_* or touch schema research; anon and authenticated (the website's roles) get nothing.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { freshDb, closeAll, withRun } from "./db.ts";

after(closeAll);

test("anon and authenticated cannot call rh_* functions or read schema research", async () => {
  const db = await freshDb();
  const { ws, run_id } = await withRun(db);
  for (const role of ["anon", "authenticated"]) {
    await db.pg.exec(`set role ${role}`);
    try {
      await assert.rejects(db.sql("select public.rh_get_run($1, $2)", [ws, run_id]), /permission denied/);
      await assert.rejects(db.sql("select public.rh_tick()"), /permission denied/);
      await assert.rejects(db.sql("select * from research.runs"), /permission denied/);
      await assert.rejects(db.sql("select research.run_spend($1)", [run_id]), /permission denied/);
    } finally {
      await db.pg.exec("reset role");
    }
  }
});

test("service_role can call every rh_* function", async () => {
  const db = await freshDb();
  const { ws, run_id } = await withRun(db);
  const fns = await db.sql<{ f: string }>(
    "select p.oid::regprocedure::text as f from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname like 'rh\\_%'");
  assert.equal(fns.length, 27);
  for (const { f } of fns) {
    const [r] = await db.sql<{ ok: boolean }>("select has_function_privilege('service_role', $1, 'execute') as ok", [f]);
    assert.equal(r.ok, true, f);
    const [a] = await db.sql<{ ok: boolean }>("select has_function_privilege('anon', $1, 'execute') as ok", [f]);
    assert.equal(a.ok, false, f);
  }
  await db.pg.exec("set role service_role");
  try {
    const [r] = await db.sql<{ r: { id: string } }>("select public.rh_get_run($1, $2) as r", [ws, run_id]);
    assert.equal(r.r.id, run_id);
  } finally {
    await db.pg.exec("reset role");
  }
});
