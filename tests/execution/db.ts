// Test harness: a fresh PGlite database with the research migrations, and a RunStore driven through
// rpc_store.ts exactly as the Edge Functions drive it, with `select public.<fn>(k => $1, ...)` standing in for
// PostgREST. PGlite is one connection: calls run one after another, never truly in parallel.
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { rpcStore, type Rpc } from "../../supabase/functions/_shared/execution/rpc_store.ts";
import type { RunStore } from "../../supabase/functions/_shared/execution/port.ts";
import { validateRequest, requestHash, type NormalizedRequest } from "../../packages/contracts/src/index.ts";

const migration = (name: string) => readFileSync(new URL(`../../supabase/migrations/${name}`, import.meta.url), "utf8");
export const SCHEMA_SQL = migration("20261211000000_research_schema.sql");
export const FUNCTIONS_SQL = migration("20261211000100_research_functions.sql");
export const CRON_SQL = migration("20261211000200_research_cron.sql");

export interface TestDb {
  pg: PGlite;
  rpc: Rpc;
  store: RunStore;
  /** Run raw SQL as the test superuser, to age rows or inspect state. */
  sql: <T = Record<string, unknown>>(q: string, params?: unknown[]) => Promise<T[]>;
}

// Migrations load once per test file; each test gets its own clone. Call closeAll() in after(),
// or the PGlite instances keep the test process alive.
let template: Promise<PGlite> | null = null;
const open: PGlite[] = [];
export async function closeAll() {
  for (const pg of open.splice(0)) await pg.close();
  if (template) await (await template).close();
  template = null;
}
async function migrated(): Promise<PGlite> {
  const pg = new PGlite();
  await pg.exec("create role anon nologin; create role authenticated nologin; create role service_role nologin;");
  await pg.exec(SCHEMA_SQL);
  await pg.exec(FUNCTIONS_SQL);
  return pg;
}

export async function freshDb(): Promise<TestDb> {
  template ??= migrated();
  const pg = (await (await template).clone()) as PGlite;
  open.push(pg);
  const rpc: Rpc = async (fn, args) => {
    const keys = Object.keys(args);
    const params = keys.map((k) => {
      const v = args[k];
      return v !== null && typeof v === "object" ? JSON.stringify(v) : v;
    });
    const call = `select public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(", ")}) as r`;
    const res = await pg.query<{ r: unknown }>(call, params);
    return res.rows[0]?.r ?? null;
  };
  const sql = async <T,>(q: string, params: unknown[] = []) => (await pg.query<T>(q, params)).rows;
  return { pg, rpc, store: rpcStore(rpc), sql };
}

export async function request(question = "Which retrieval strategies reduce unsupported claims?", budget: Record<string, unknown> = {}): Promise<{ request: NormalizedRequest; request_hash: string }> {
  const v = validateRequest({ question, budget });
  if (!v.ok) throw new Error(v.error.message);
  return { request: v.request, request_hash: await requestHash(v.request) };
}

/** A workspace with one accepted run, ready for a worker. */
export async function withRun(db: TestDb, budget: Record<string, unknown> = {}, user = crypto.randomUUID()) {
  const ws = await db.store.workspaceForUser(user);
  const r = await request(undefined, budget);
  const res = await db.store.createRun({ workspace_id: ws, idempotency_key: null, client: "api", ...r });
  if (res.kind !== "created") throw new Error(`createRun: ${JSON.stringify(res)}`);
  return { ws, run_id: res.run_id };
}

/** Make a leased job look abandoned, as if its worker died. */
export const expireLease = (db: TestDb, job_id: string) =>
  db.sql("update research.jobs set lease_until = now() - interval '1 second' where id = $1", [job_id]);

export async function jobId(db: TestDb, run_id: string, key: string): Promise<string> {
  const [r] = await db.sql<{ id: string }>("select id from research.jobs where run_id = $1 and key = $2", [run_id, key]);
  if (!r) throw new Error(`no job ${key}`);
  return r.id;
}

/** Claim one job by its logical key, as a worker woken for it would. Returns the claim and its fence. */
export async function claimKey(db: TestDb, run_id: string, key: string, lease = 60) {
  const c = await db.store.claimOne(await jobId(db, run_id, key), lease);
  if (!c) throw new Error(`could not claim ${key}`);
  return { c, f: { job_id: c.id, attempt: c.attempt } };
}

export async function jobStatus(db: TestDb, run_id: string): Promise<Record<string, string>> {
  const rows = await db.sql<{ key: string; status: string }>("select key, status from research.jobs where run_id = $1", [run_id]);
  return Object.fromEntries(rows.map((r) => [r.key, r.status]));
}

export const count = async (db: TestDb, q: string, params: unknown[] = []) =>
  Number((await db.sql<{ n: number }>(`select count(*)::int as n from ${q}`, params))[0].n);

/** Move a run back in time. created_at and deadline_at are immutable, so the guard is lifted for the test only. */
export async function shiftRun(db: TestDb, run_id: string, seconds: number) {
  await db.pg.exec("alter table research.runs disable trigger guard_run");
  await db.sql(
    "update research.runs set created_at = created_at - make_interval(secs => $2), deadline_at = deadline_at - make_interval(secs => $2) where id = $1",
    [run_id, seconds],
  );
  await db.pg.exec("alter table research.runs enable trigger guard_run");
}

/** A minimal report.v1 object: the store only checks run_id and stamps revision and the execution block. */
// deno-lint-ignore no-explicit-any
export const report = (run_id: string): any => ({
  schema_version: "report.v1",
  run_id,
  revision: 0,
  generated_at: new Date().toISOString(),
  assessment: { outcome: "no_candidate_passed", summary: "Nothing passed.", recommended_candidate_id: null, next_action: "Refine the question." },
  candidates: [],
  sources: [],
  execution: { status: "completed", stop_reason: "cycle_limit", completeness: "full", cycles_run: 1, usage_at_publication: {} },
});

export const COMPLETED = {
  status: "completed" as const,
  outcome: "no_candidate_passed" as const,
  completeness: "full" as const,
  stop_reason: "cycle_limit" as const,
  summary: "No candidate passed the recorded review checks.",
};

/** n explore siblings behind one gate whose `then` is the cycle's synthesize job. */
export const explore = (cycle: number, n: number) =>
  Array.from({ length: n }, (_, i) => ({
    key: `c${cycle}-explore-${i + 1}`,
    kind: "explore" as const,
    cycle,
    payload: { i },
    gate: `c${cycle}-explore`,
    then: { key: `c${cycle}-synthesize`, kind: "synthesize" as const, cycle, payload: {} },
  }));

/** Claim and complete the plan job, fanning out n explorers for cycle 1. Returns their fences. */
export async function planned(db: TestDb, run_id: string, n = 3) {
  const { f } = await claimKey(db, run_id, "plan");
  if (!(await db.store.complete(f, { result: { ok: true }, enqueue: explore(1, n), phase: "retrieving", cycle: 1 }))) throw new Error("plan fenced");
  const fences = [];
  for (let i = 1; i <= n; i++) fences.push((await claimKey(db, run_id, `c1-explore-${i}`)).f);
  return fences;
}
