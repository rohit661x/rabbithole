// rh_cron: tick, then wake the worker through pg_net with the Vault secrets. PGlite has neither pg_cron,
// pg_net nor Vault, so the function is loaded on its own against small stand-ins for vault.decrypted_secrets
// and net.http_post. The extension setup and cron.schedule call are not exercised here.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { freshDb, closeAll, withRun, shiftRun, CRON_SQL } from "./db.ts";

after(closeAll);

const fn = CRON_SQL.match(/create or replace function public\.rh_cron\(\)[\s\S]*?end \$\$;/)?.[0];

async function cronDb(opts: { secrets?: boolean; failingNet?: boolean } = {}) {
  const db = await freshDb();
  await db.pg.exec(`
    create schema vault;
    create table vault.decrypted_secrets (name text primary key, decrypted_secret text);
    create schema net;
    create table net.calls (url text, body jsonb, headers jsonb, timeout_milliseconds int);
    create function net.http_post(url text, body jsonb default '{}', params jsonb default '{}', headers jsonb default '{}', timeout_milliseconds int default 5000)
    returns bigint language plpgsql as $$
    begin
      ${opts.failingNet ? "raise exception 'network is down';" : ""}
      insert into net.calls values (url, body, headers, timeout_milliseconds);
      return 1;
    end $$;`);
  if (opts.secrets) {
    await db.pg.exec("insert into vault.decrypted_secrets values ('rh_worker_url', 'https://w.example/functions/v1/research-worker'), ('rh_worker_secret', 's3cret')");
  }
  await db.pg.exec(fn!);
  return db;
}
const cron = async (db: Awaited<ReturnType<typeof freshDb>>) => (await db.sql<{ r: Record<string, unknown> }>("select public.rh_cron() as r"))[0].r;
const calls = async (db: Awaited<ReturnType<typeof freshDb>>) => db.sql<{ url: string; headers: Record<string, string> }>("select * from net.calls");

test("the cron migration defines rh_cron and schedules rh-tick every 10 seconds, idempotently", () => {
  assert.ok(fn);
  assert.match(CRON_SQL, /cron\.unschedule\('rh-tick'\)/);
  assert.match(CRON_SQL, /cron\.schedule\('rh-tick', '10 seconds', 'select public\.rh_cron\(\)'\)/);
});

test("no runnable work: tick only, nobody is woken", async () => {
  const db = await cronDb({ secrets: true });
  const r = await cron(db);
  assert.equal(r.runnable, 0);
  assert.equal(r.woke, undefined);
  assert.equal((await calls(db)).length, 0);
});

test("runnable work wakes the worker once, with the secret header", async () => {
  const db = await cronDb({ secrets: true });
  await withRun(db);
  const r = await cron(db);
  assert.equal(r.runnable, 1);
  assert.equal(r.woke, true);
  const [c] = await calls(db);
  assert.equal(c.url, "https://w.example/functions/v1/research-worker");
  assert.equal(c.headers["x-worker-secret"], "s3cret");
});

test("missing Vault secrets: recovery still runs, nothing is sent, nothing fails", async () => {
  const db = await cronDb();
  const { ws, run_id } = await withRun(db);
  await shiftRun(db, run_id, 601);
  const r = await cron(db);
  assert.equal(r.woke, false);
  assert.match(String(r.warning), /not set/);
  assert.equal((await calls(db)).length, 0);
  assert.equal((await db.store.getRun(ws, run_id))!.stop_requested, "deadline"); // the tick's work was kept
});

test("a failing wake-up does not undo the tick", async () => {
  const db = await cronDb({ secrets: true, failingNet: true });
  const { ws, run_id } = await withRun(db);
  await shiftRun(db, run_id, 601);
  const r = await cron(db);
  assert.equal(r.woke, false);
  assert.match(String(r.warning), /network is down/);
  assert.equal((await db.store.getRun(ws, run_id))!.stop_requested, "deadline");
});
