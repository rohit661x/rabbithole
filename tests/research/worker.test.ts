import assert from "node:assert/strict";
import { test } from "node:test";
import { createWorkerHandler, safeEqual } from "../../supabase/functions/research-worker/handler.ts";
import { request } from "./fakes.ts";
import { lab } from "./scenario.ts";

function worker() {
  const ctx = lab();
  const wakes: { url: string; secret: string | null }[] = [];
  const pending: Promise<unknown>[] = [];
  const handle = createWorkerHandler({
    deps: ctx.deps,
    secret: "s3cret",
    selfUrl: "https://x.supabase.co/functions/v1/research-worker",
    fetch: async (url, init) => { wakes.push({ url, secret: new Headers(init?.headers).get("x-worker-secret") }); return new Response("{}"); },
    waitUntil: (p) => { pending.push(p); },
    heartbeat_ms: 5,
  });
  const post = (body: unknown, secret: string | null = "s3cret") =>
    handle(new Request("https://x/research-worker", { method: "POST", headers: secret === null ? {} : { "x-worker-secret": secret }, body: JSON.stringify(body) }));
  const settle = async () => { await Promise.all(pending.splice(0)); await new Promise((ok) => setTimeout(ok, 0)); };
  return { ...ctx, wakes, post, settle, handle };
}

test("constant-time compare still compares", () => {
  assert.ok(safeEqual("abc", "abc"));
  assert.ok(!safeEqual("abc", "abd"));
  assert.ok(!safeEqual("abc", "abcd"));
  assert.ok(!safeEqual("", "x"));
});

test("refuses requests without the worker secret, and GETs", async () => {
  const w = worker();
  w.store.seedRun(request());
  assert.equal((await w.post({}, null)).status, 403);
  assert.equal((await w.post({}, "wrong")).status, 403);
  assert.equal((await w.handle(new Request("https://x/research-worker"))).status, 405);
  assert.equal(w.store.job("plan").status, "queued", "nothing was claimed");
});

test("an empty secret refuses everything", async () => {
  const ctx = lab();
  const handle = createWorkerHandler({ deps: ctx.deps, secret: "", selfUrl: "u", fetch: async () => new Response(), waitUntil: () => {} });
  assert.equal((await handle(new Request("https://x", { method: "POST", headers: { "x-worker-secret": "" }, body: "{}" }))).status, 403);
});

test("claims one job, runs it in the background, and wakes once per job it enqueued", async () => {
  const w = worker();
  w.store.seedRun(request());
  const r = await w.post({});
  assert.equal(r.status, 202);
  assert.deepEqual((await r.json()).claimed.map((j: { key: string }) => j.key), ["plan"]);
  await w.settle();
  assert.equal(w.store.job("plan").status, "done");
  assert.equal(w.wakes.length, 3, "three explorers were enqueued");
  assert.ok(w.wakes.every((x) => x.secret === "s3cret" && x.url.endsWith("/functions/v1/research-worker")));
});

test("claims the named job, and keeps a run going by waking itself", async () => {
  const w = worker();
  w.store.seedRun(request());
  const plan = w.store.job("plan");
  assert.equal((await (await w.post({ job_id: "nope" })).json()).claimed.length, 0);
  await w.post({ job_id: plan.id });
  await w.settle();
  // Drive the run by following wakes until it is terminal: the worker keeps itself going.
  for (let i = 0; i < 100 && w.store.run().status === "running"; i++) { await w.post({}); await w.settle(); }
  assert.equal(w.store.run().status, "completed");
  assert.ok(w.store.lastReport());
});

test("a job that finishes nothing new still wakes once, so a gate it opened is picked up", async () => {
  const w = worker();
  w.store.seedRun(request());
  await w.post({}); await w.settle(); // plan
  w.wakes.length = 0;
  await w.post({}); await w.settle(); // c1-explore-1, which enqueues nothing itself
  assert.equal(w.wakes.length, 1);
});
