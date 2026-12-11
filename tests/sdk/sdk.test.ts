import { test } from "node:test";
import assert from "node:assert/strict";
import { Rabbithole, RabbitholeError } from "../../packages/sdk-typescript/src/index.ts";
import { handle } from "../../supabase/functions/research-api/router.ts";
import { ALICE_KEY, setup } from "../api/harness.ts";
import { QUESTION, sampleReport } from "../api/fixtures.ts";
import { serve } from "../mcp/serve.ts";

const RUN = "11111111-2222-4333-8444-555555555555";
type Seen = { method: string; url: string; headers: Record<string, string>; body: unknown };
type Step = Response | Error | ((s: Seen) => Response);

/** A fetch that answers from a script and records every request. */
function scripted(steps: Step[]) {
  const seen: Seen[] = [];
  const fetch = (async (input: string, init: RequestInit = {}) => {
    const s: Seen = { method: init.method ?? "GET", url: String(input), headers: Object.fromEntries(new Headers(init.headers)), body: init.body ? JSON.parse(String(init.body)) : undefined };
    seen.push(s);
    const step = steps.shift();
    if (!step) throw new Error(`unexpected request ${s.method} ${s.url}`);
    if (step instanceof Error) throw step;
    return typeof step === "function" ? step(s) : step;
  }) as unknown as typeof globalThis.fetch;
  return { fetch, seen };
}
const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const apiErr = (code: string, status: number, retryable: boolean, details?: unknown) => ok({ error: { code, message: `${code} happened`, retryable, ...(details ? { details } : {}) } }, status);
const accept = (created = true) => ok({ schema_version: "run.v1", run_id: RUN, status: "queued", phase: "planning", visibility: "private", created, poll_after_seconds: 3, links: {} }, 202);
const view = (status: string, poll: number | null, phase = "reviewing") => ok({ run_id: RUN, status, phase, poll_after_seconds: poll, links: {} });
const client = (fetch: typeof globalThis.fetch, extra = {}) => new Rabbithole({ apiKey: "rh_live_test", baseUrl: "https://api.test/", fetch, retryBaseDelayMs: 1, ...extra });

test("create sends credential, client and a generated Idempotency-Key", async () => {
  const { fetch, seen } = scripted([accept()]);
  const a = await client(fetch).runs.create({ question: QUESTION });
  assert.equal(a.run_id, RUN);
  assert.equal(seen[0].url, "https://api.test/v1/runs");
  assert.equal(seen[0].method, "POST");
  assert.equal(seen[0].headers.authorization, "Bearer rh_live_test");
  assert.equal(seen[0].headers["x-rabbithole-client"], "sdk");
  assert.match(seen[0].headers["idempotency-key"], /^[0-9a-f-]{36}$/);
  assert.deepEqual(seen[0].body, { question: QUESTION });
});

test("retries after network failures and retryable errors reuse the same Idempotency-Key", async () => {
  const { fetch, seen } = scripted([new TypeError("fetch failed"), apiErr("service_busy", 503, true), new Response("Bad gateway", { status: 502 }), accept(false)]);
  const a = await client(fetch).runs.create({ question: QUESTION }, { idempotencyKey: "op-42" });
  assert.equal(a.created, false);
  assert.equal(seen.length, 4);
  assert.deepEqual(seen.map((s) => s.headers["idempotency-key"]), ["op-42", "op-42", "op-42", "op-42"]);
  // Generated keys are reused too.
  const g = scripted([new TypeError("reset"), accept()]);
  await client(g.fetch).runs.create({ question: QUESTION });
  assert.equal(g.seen[0].headers["idempotency-key"], g.seen[1].headers["idempotency-key"]);
});

test("gives up after maxRetries and reports the key so the caller can retry safely", async () => {
  const { fetch, seen } = scripted([new TypeError("down"), new TypeError("down"), new TypeError("down")]);
  await assert.rejects(client(fetch, { maxRetries: 2 }).runs.create({ question: QUESTION }, { idempotencyKey: "op-7" }), (e: RabbitholeError) => {
    assert.equal(e.code, "network_error");
    assert.equal(e.retryable, true);
    assert.equal(e.status, null);
    assert.equal(e.idempotencyKey, "op-7");
    return true;
  });
  assert.equal(seen.length, 3);
});

test("non-retryable errors are thrown at once with code, status and details", async () => {
  for (const [code, status] of [["invalid_request", 400], ["idempotency_conflict", 409], ["quota_exceeded", 402], ["unsupported_constraint", 422], ["unauthorized", 401]] as const) {
    const { fetch, seen } = scripted([apiErr(code, status, false, { problems: ["x"] })]);
    await assert.rejects(client(fetch).runs.create({ question: QUESTION }), (e: unknown) => {
      assert.ok(e instanceof RabbitholeError);
      assert.equal(e.code, code);
      assert.equal(e.status, status);
      assert.equal(e.retryable, false);
      assert.deepEqual(e.details, { problems: ["x"] });
      assert.ok(e.idempotencyKey);
      return true;
    });
    assert.equal(seen.length, 1, code);
  }
});

test("rate_limited honours Retry-After before retrying", async () => {
  const limited = new Response(JSON.stringify({ error: { code: "rate_limited", message: "busy", retryable: true } }), { status: 429, headers: { "Retry-After": "0" } });
  const { fetch, seen } = scripted([limited, accept()]);
  await client(fetch).runs.create({ question: QUESTION });
  assert.equal(seen.length, 2);
});

test("result: not_ready is thrown, not retried, and carries run_id and the poll hint", async () => {
  const { fetch, seen } = scripted([apiErr("not_ready", 409, true, { status: "running", phase: "reviewing", poll_after_seconds: 5 })]);
  await assert.rejects(client(fetch).runs.result(RUN), (e: RabbitholeError) => {
    assert.equal(e.code, "not_ready");
    assert.equal(e.runId, RUN);
    assert.equal(e.details.poll_after_seconds, 5);
    return true;
  });
  assert.equal(seen.length, 1);
});

test("paths and query strings for get, result, markdown, events, list, cancel and keys", async () => {
  const { fetch, seen } = scripted([
    ok({}), ok({ report: {}, current_usage: {} }), new Response("# md"), new Response("# md2"), ok({ events: [] }), ok({ runs: [] }), ok({}),
    ok({ key: "rh_live_x" }, 201), ok({ keys: [] }), ok({ revoked: true }),
  ]);
  const rh = client(fetch);
  await rh.runs.get(RUN);
  await rh.runs.result(RUN);
  assert.equal(await rh.runs.result(RUN, { format: "markdown" }), "# md");
  assert.equal(await rh.runs.markdown(RUN), "# md2");
  await rh.runs.events(RUN, { after: 7, limit: 50 });
  await rh.runs.list({ limit: 5, cursor: "2026-12-10T20:00:00Z" });
  await rh.runs.cancel(RUN);
  await rh.keys.create({ name: "ci" });
  await rh.keys.list();
  await rh.keys.revoke("k1");
  assert.deepEqual(seen.map((s) => `${s.method} ${s.url.replace("https://api.test", "")}`), [
    `GET /v1/runs/${RUN}`,
    `GET /v1/runs/${RUN}/result`,
    `GET /v1/runs/${RUN}/result?format=markdown`,
    `GET /v1/runs/${RUN}/report.md`,
    `GET /v1/runs/${RUN}/events?after=7&limit=50`,
    "GET /v1/runs?limit=5&cursor=2026-12-10T20%3A00%3A00Z",
    `POST /v1/runs/${RUN}/cancel`,
    "POST /v1/keys",
    "GET /v1/keys",
    "DELETE /v1/keys/k1",
  ]);
});

test("keys.create is never retried: a lost response must not mint a second key", async () => {
  const { fetch, seen } = scripted([new TypeError("reset")]);
  await assert.rejects(client(fetch).keys.create({ name: "x" }), { code: "network_error" });
  assert.equal(seen.length, 1);
});

test("accessToken may be a function; a missing credential fails before any request", async () => {
  const { fetch, seen } = scripted([ok({})]);
  await new Rabbithole({ accessToken: async () => "jwt-abc", baseUrl: "https://api.test", fetch, client: "web" }).runs.get(RUN);
  assert.equal(seen[0].headers.authorization, "Bearer jwt-abc");
  assert.equal(seen[0].headers["x-rabbithole-client"], "web");
  const none = scripted([]);
  const saved = process.env.RABBITHOLE_API_KEY;
  delete process.env.RABBITHOLE_API_KEY;
  try {
    await assert.rejects(new Rabbithole({ fetch: none.fetch }).runs.get(RUN), { code: "unauthorized" });
  } finally {
    if (saved !== undefined) process.env.RABBITHOLE_API_KEY = saved;
  }
  assert.equal(none.seen.length, 0);
});

test("a hung request times out as request_timeout and is retried", async () => {
  let n = 0;
  const fetch = (async (input: string, init: RequestInit) => {
    n++;
    if (n === 1) return new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
    return ok({ run_id: RUN });
  }) as unknown as typeof globalThis.fetch;
  const v = await client(fetch, { timeoutMs: 30 }).runs.get(RUN);
  assert.equal(v.run_id, RUN);
  assert.equal(n, 2);
});

test("waitForResult polls with the server's hint, reports updates and returns the report", async () => {
  const { fetch, seen } = scripted([view("running", 1), view("completed", null, "finished"), ok({ report: { run_id: RUN }, current_usage: { estimated_cost_usd: "0.20" } })]);
  const updates: string[] = [];
  const t0 = Date.now();
  const r = await client(fetch).runs.waitForResult(RUN, { onUpdate: (v) => updates.push(v.status) });
  assert.ok(Date.now() - t0 >= 900, "waited about poll_after_seconds");
  assert.deepEqual(updates, ["running", "completed"]);
  assert.equal(r.report.run_id, RUN);
  assert.equal(r.run.status, "completed");
  assert.equal(r.current_usage.estimated_cost_usd, "0.20");
  assert.ok(seen.every((s) => s.method === "GET"), "never starts or changes a run");
});

test("waitForResult timeout keeps the run_id and never creates a run", async () => {
  const { fetch, seen } = scripted([view("running", 5), view("running", 5)]);
  await assert.rejects(client(fetch).runs.waitForResult(RUN, { timeoutMs: 40 }), (e: RabbitholeError) => {
    assert.equal(e.code, "wait_timeout");
    assert.equal(e.runId, RUN);
    assert.equal(e.details.run_id, RUN);
    assert.equal(e.details.status, "running");
    assert.match(e.message, new RegExp(RUN));
    return true;
  });
  assert.ok(seen.every((s) => s.method === "GET" && !s.url.endsWith("/v1/runs")));
});

test("waitForResult rides out transient failures but stops on real errors, keeping run_id", async () => {
  const a = scripted([new TypeError("offline"), view("completed", null), ok({ report: { run_id: RUN }, current_usage: {} })]);
  const r = await client(a.fetch, { maxRetries: 0 }).runs.waitForResult(RUN, { timeoutMs: 20_000 });
  assert.equal(r.report.run_id, RUN);
  const b = scripted([apiErr("not_found", 404, false)]);
  await assert.rejects(client(b.fetch).runs.waitForResult(RUN), (e: RabbitholeError) => e.code === "not_found" && e.runId === RUN);
});

test("waitForResult stops on abort with run_id", async () => {
  const { fetch } = scripted([view("running", 30)]);
  const ctrl = new AbortController();
  setTimeout(() => ctrl.abort(), 20);
  await assert.rejects(client(fetch).runs.waitForResult(RUN, { signal: ctrl.signal }), (e: RabbitholeError) => e.code === "aborted" && e.runId === RUN);
});

test("end to end against the real router: create, retry, wait, markdown, cancel", async () => {
  const { deps, store } = await setup();
  const srv = await serve((req) => handle(req, deps));
  try {
    const rh = new Rabbithole({ apiKey: ALICE_KEY, baseUrl: `${srv.url}/research-api` });
    const a = await rh.runs.create({ question: QUESTION, budget: { max_cycles: 1 } }, { idempotencyKey: "e2e" });
    assert.equal(a.created, true);
    assert.equal(store.runs.get(a.run_id)!.client, "sdk");
    assert.equal((await rh.runs.create({ question: QUESTION, budget: { max_cycles: 1 } }, { idempotencyKey: "e2e" })).run_id, a.run_id);
    await assert.rejects(rh.runs.create({ question: QUESTION }, { idempotencyKey: "e2e" }), { code: "idempotency_conflict", status: 409 });
    await assert.rejects(rh.runs.result(a.run_id), { code: "not_ready" });
    store.finish(a.run_id, sampleReport(a.run_id));
    const r = await rh.runs.waitForResult(a.run_id, { timeoutMs: 5_000 });
    assert.equal(r.report.assessment.outcome, "candidate_passed_checks");
    assert.match(await rh.runs.markdown(a.run_id), /Proposed test \(not run\)/);
    assert.equal((await rh.runs.cancel(a.run_id)).status, "completed");
    assert.equal((await rh.runs.list()).runs.length, 1);
    assert.equal((await rh.runs.events(a.run_id)).events[0].type, "run.accepted");
    await assert.rejects(new Rabbithole({ apiKey: "rh_live_" + "0".repeat(64), baseUrl: `${srv.url}/research-api` }).runs.get(a.run_id), { code: "unauthorized", status: 401 });
  } finally {
    await srv.close();
  }
});
