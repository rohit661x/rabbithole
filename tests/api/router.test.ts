import { test } from "node:test";
import assert from "node:assert/strict";
import { sha256Hex } from "../../supabase/functions/_shared/http/auth.ts";
import { publicBase, splitPath } from "../../supabase/functions/research-api/router.ts";
import { STANDARD_LIMITATIONS } from "../../packages/contracts/src/index.ts";
import { ALICE_KEY, BOB_KEY, setup } from "./harness.ts";
import { QUESTION, sampleReport } from "./fixtures.ts";

const P = "/research-api";
const start = (call: Awaited<ReturnType<typeof setup>>["call"], o: { key?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
  call("POST", `${P}/v1/runs`, { token: o.token, body: o.body ?? { question: QUESTION }, headers: { ...(o.key ? { "Idempotency-Key": o.key } : {}), ...o.headers } });

// ---- paths ----

test("strips the function prefix in every form we may be reached by", () => {
  assert.deepEqual(splitPath("/research-api/v1/runs"), { route: "/v1/runs", prefix: "/research-api" });
  assert.deepEqual(splitPath("/functions/v1/research-api/v1/runs/"), { route: "/v1/runs", prefix: "/functions/v1/research-api" });
  assert.deepEqual(splitPath("/api/v1/runs"), { route: "/v1/runs", prefix: "/api" });
  assert.deepEqual(splitPath("/v1/runs"), { route: "/v1/runs", prefix: "" });
  assert.deepEqual(splitPath("/research-api/mcp"), { route: "/mcp", prefix: "/research-api" });
  assert.deepEqual(splitPath("/research-api"), { route: "/", prefix: "/research-api" });
  // Defensive: a proxy that keeps its /api segment when forwarding to the function.
  assert.deepEqual(splitPath("/research-api/api/v1/runs"), { route: "/v1/runs", prefix: "/research-api/api" });
  assert.deepEqual(splitPath("/functions/v1/research-api/api/mcp"), { route: "/mcp", prefix: "/functions/v1/research-api/api" });
});

test("a request forwarded as /research-api/api/v1/... is served, with Supabase public links", async () => {
  const { call } = await setup();
  const a = await call("POST", "/research-api/api/v1/runs", { body: { question: QUESTION } });
  assert.equal(a.status, 202);
  assert.equal(a.body.links.self, `https://vkgwylcynvnntirqfdbr.supabase.co/functions/v1/research-api/v1/runs/${a.body.run_id}`);
  assert.equal((await call("GET", `/research-api/api/v1/runs/${a.body.run_id}`)).status, 200);
});

test("public links use the Supabase public URL, or the proxy's host", () => {
  const sb = new Request("http://vkgwylcynvnntirqfdbr.supabase.co/research-api/v1/runs");
  assert.equal(publicBase(sb, "/research-api", {}), "https://vkgwylcynvnntirqfdbr.supabase.co/functions/v1/research-api");
  const proxied = new Request("http://internal/api/v1/runs", { headers: { "x-forwarded-host": "rabbithole.example", "x-forwarded-proto": "https" } });
  assert.equal(publicBase(proxied, "/api", {}), "https://rabbithole.example/api");
  assert.equal(publicBase(sb, "/research-api", { apiBaseUrl: "https://api.example/" }), "https://api.example");
});

test("/api/v1/... works like /research-api/v1/... and links follow the caller", async () => {
  const { call } = await setup();
  const a = await call("POST", "/api/v1/runs", { body: { question: QUESTION } });
  assert.equal(a.status, 202);
  assert.equal(a.body.links.self, `https://vkgwylcynvnntirqfdbr.supabase.co/functions/v1/research-api/v1/runs/${a.body.run_id}`);
  assert.equal((await call("GET", `/api/v1/runs/${a.body.run_id}`)).status, 200);
});

// ---- CORS, meta ----

test("CORS preflight allows the headers clients send", async () => {
  const { call } = await setup();
  const r = await call("OPTIONS", `${P}/v1/runs`, { token: null });
  assert.equal(r.status, 204);
  assert.equal(r.headers.get("access-control-allow-origin"), "*");
  const allowed = r.headers.get("access-control-allow-headers")!;
  for (const h of ["authorization", "content-type", "idempotency-key", "x-rabbithole-client"]) assert.match(allowed, new RegExp(h));
  assert.doesNotMatch(r.headers.get("access-control-expose-headers") ?? "", /authorization|set-cookie/i);
  // Errors carry CORS too, so browsers can read them.
  const e = await call("GET", `${P}/v1/runs`, { token: null });
  assert.equal(e.headers.get("access-control-allow-origin"), "*");
});

test("health and openapi need no credential", async () => {
  const { call } = await setup();
  const h = await call("GET", `${P}/v1/health`, { token: null });
  assert.equal(h.status, 200);
  assert.equal(h.body.ok, true);
  const o = await call("GET", `${P}/openapi.json`, { token: null });
  assert.equal(o.status, 200);
  assert.equal(o.body.openapi, "3.1.0");
  assert.equal(o.body.servers[0].url, "https://vkgwylcynvnntirqfdbr.supabase.co/functions/v1/research-api");
});

test("unknown routes are not_found and wrong methods are 405", async () => {
  const { call } = await setup();
  const r = await call("GET", `${P}/v1/nope`);
  assert.equal(r.status, 404);
  assert.equal(r.body.error.code, "not_found");
  const m = await call("DELETE", `${P}/v1/runs`);
  assert.equal(m.status, 405);
  assert.match(m.headers.get("allow")!, /POST/);
});

// ---- auth ----

test("missing, malformed and unknown credentials are 401 unauthorized", async () => {
  const { call } = await setup();
  for (const token of [null, "rh_live_short", "rh_live_" + "c".repeat(64), "not-a-jwt"]) {
    const r = await call("GET", `${P}/v1/runs`, { token });
    assert.equal(r.status, 401, String(token));
    assert.equal(r.body.error.code, "unauthorized");
    assert.equal(r.body.error.retryable, false);
    assert.match(r.headers.get("www-authenticate")!, /Bearer/);
  }
});

test("a JWT is verified and mapped to the user's workspace; auth outage is retryable", async () => {
  const { call, store } = await setup();
  const r = await start(call, { token: "jwt-carol" });
  assert.equal(r.status, 202);
  assert.equal(store.runs.get(r.body.run_id)!.workspace_id, store.userWorkspaces.get("carol"));
  const down = await call("GET", `${P}/v1/runs`, { token: "jwt-down" });
  assert.equal(down.status, 503);
  assert.equal(down.body.error.code, "service_busy");
  assert.equal(down.body.error.retryable, true);
});

test("the workspace comes only from the credential; another workspace's run is 404 everywhere", async () => {
  const { call, store } = await setup();
  const a = await start(call, { body: { question: QUESTION, metadata: { workspace_id: "bob" } } });
  const id = a.body.run_id;
  store.finish(id, sampleReport(id));
  for (const [m, path] of [["GET", ""], ["GET", "/result"], ["GET", "/report.md"], ["GET", "/events"], ["POST", "/cancel"]] as const) {
    const r = await call(m, `${P}/v1/runs/${id}${path}`, { token: BOB_KEY });
    assert.equal(r.status, 404, path);
    assert.equal(r.body.error.code, "not_found");
  }
  assert.deepEqual((await call("GET", `${P}/v1/runs`, { token: BOB_KEY })).body.runs, []);
  assert.equal((await call("GET", `${P}/v1/runs/${id}`, { token: ALICE_KEY })).status, 200);
});

// ---- creation ----

test("creates a run: 202, AcceptResponse, client from header, worker woken", async () => {
  const { call, store, wakes } = await setup();
  const r = await start(call, { key: "op-1", headers: { "X-Rabbithole-Client": "sdk" } });
  assert.equal(r.status, 202);
  assert.equal(r.body.schema_version, "run.v1");
  assert.equal(r.body.created, true);
  assert.equal(r.body.status, "queued");
  assert.equal(r.body.visibility, "private");
  assert.equal(r.body.poll_after_seconds, 3);
  assert.equal(r.body.links.web, `https://rabbithole-psi-ten.vercel.app/?run=${r.body.run_id}`);
  assert.equal(store.runs.get(r.body.run_id)!.client, "sdk");
  assert.equal(wakes(), 1);
  const dflt = await start(call);
  assert.equal(store.runs.get(dflt.body.run_id)!.client, "api");
  assert.equal((await start(call, { headers: { "X-Rabbithole-Client": "robot" } })).status, 400);
});

test("RH_WEB_URL changes links.web", async () => {
  const { call } = await setup({ webUrl: "https://lab.example/" });
  const r = await start(call);
  assert.equal(r.body.links.web, `https://lab.example/?run=${r.body.run_id}`);
});

test("validation errors keep their codes and statuses", async () => {
  const { call } = await setup();
  const bad = await start(call, { body: { question: "short" } });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error.code, "invalid_request");
  assert.ok(Array.isArray(bad.body.error.details.problems));
  const uns = await start(call, { body: { question: QUESTION, constraints: { evidence_access: "full_text" } } });
  assert.equal(uns.status, 422);
  assert.equal(uns.body.error.code, "unsupported_constraint");
  const notJson = await call("POST", `${P}/v1/runs`, { raw: "{nope" });
  assert.equal(notJson.status, 400);
  const longKey = await start(call, { key: "k".repeat(201) });
  assert.equal(longKey.status, 400);
  assert.match(longKey.body.error.message, /Idempotency-Key/);
});

test("idempotency outcomes: same request returns the run, different request conflicts", async () => {
  const { call, store, wakes } = await setup();
  const a = await start(call, { key: "same" });
  const b = await start(call, { key: "same" });
  assert.equal(b.status, 202);
  assert.equal(b.body.created, false);
  assert.equal(b.body.run_id, a.body.run_id);
  assert.equal(store.runs.size, 1);
  assert.equal(wakes(), 1, "an existing run does not wake the worker again");
  // Equal after normalization: whitespace and explicit defaults do not count as a change.
  const c = await start(call, { key: "same", body: { question: `  ${QUESTION} `, budget: { max_cycles: 2 } } });
  assert.equal(c.body.run_id, a.body.run_id);
  const d = await start(call, { key: "same", body: { question: QUESTION, budget: { max_cycles: 1 } } });
  assert.equal(d.status, 409);
  assert.equal(d.body.error.code, "idempotency_conflict");
  // Keys are per workspace.
  const e = await start(call, { key: "same", token: BOB_KEY });
  assert.equal(e.body.created, true);
});

test("store refusals map to their codes", async () => {
  const { call, store } = await setup();
  const cases = [
    [{ kind: "idempotency_expired" }, 409, "idempotency_expired", false],
    [{ kind: "quota_exceeded", message: "Daily allowance used." }, 402, "quota_exceeded", false],
    [{ kind: "rate_limited", message: "Two runs are active." }, 429, "rate_limited", true],
  ] as const;
  for (const [next, status, code, retryable] of cases) {
    store.next = next;
    const r = await start(call, { key: `k-${code}` });
    assert.equal(r.status, status);
    assert.equal(r.body.error.code, code);
    assert.equal(r.body.error.retryable, retryable);
  }
});

test("a failed wake-up or read-back after commit still answers 202 with the run", async () => {
  const { call, store } = await setup({ wakeWorker: async () => { throw new Error("worker down"); } });
  const r = await start(call, { key: "w" });
  assert.equal(r.status, 202);
  assert.ok(store.runs.has(r.body.run_id));
  const slow = await setup({ wakeWorker: () => new Promise(() => {}), wakeGraceMs: 20 });
  const t0 = Date.now();
  assert.equal((await start(slow.call)).status, 202);
  assert.ok(Date.now() - t0 < 1000, "a hung wake-up does not hold the response");
  const s2 = await setup();
  s2.store.getRun = async () => { throw new Error("read replica down"); };
  const r2 = await start(s2.call);
  assert.equal(r2.status, 202);
  assert.equal(r2.body.status, "queued");
});

test("store exceptions become 500 internal_error, retryable", async () => {
  const { call, store } = await setup();
  store.listRuns = async () => { throw new Error("db down"); };
  const r = await call("GET", `${P}/v1/runs`);
  assert.equal(r.status, 500);
  assert.equal(r.body.error.code, "internal_error");
  assert.equal(r.body.error.retryable, true);
  assert.doesNotMatch(r.text, /db down/);
});

// ---- reading ----

test("run view maps the row to the public contract", async () => {
  const { call } = await setup();
  const { body: a } = await start(call);
  const r = await call("GET", `${P}/v1/runs/${a.run_id}`);
  assert.equal(r.status, 200);
  assert.equal(r.body.question, QUESTION);
  assert.equal(r.body.usage.estimated_cost_usd, "0.15");
  assert.equal(r.body.usage.reserved_cost_usd, "0.03");
  assert.equal(r.body.limits.max_cost_usd, "0.50");
  assert.equal(r.body.poll_after_seconds, 3);
  assert.equal("clarification" in r.body, false);
  assert.equal((await call("GET", `${P}/v1/runs/not-a-uuid`)).body.error.code, "invalid_request");
});

test("result: not_ready shape, then json, markdown and report.md once terminal", async () => {
  const { call, store } = await setup();
  const { body: a } = await start(call);
  store.runs.get(a.run_id)!.status = "running";
  store.runs.get(a.run_id)!.phase = "reviewing";
  const nr = await call("GET", `${P}/v1/runs/${a.run_id}/result`);
  assert.equal(nr.status, 409);
  assert.equal(nr.body.error.code, "not_ready");
  assert.equal(nr.body.error.retryable, true);
  assert.deepEqual(nr.body.error.details, { status: "running", phase: "reviewing", poll_after_seconds: 5 });
  assert.equal(nr.headers.get("retry-after"), "5");

  store.finish(a.run_id, sampleReport(a.run_id));
  const j = await call("GET", `${P}/v1/runs/${a.run_id}/result`);
  assert.equal(j.status, 200);
  assert.deepEqual(Object.keys(j.body).sort(), ["current_usage", "report"]);
  assert.equal(j.body.report.run_id, a.run_id);
  assert.equal(j.body.current_usage.estimated_cost_usd, "0.15");
  for (const path of ["/result?format=markdown", "/report.md"]) {
    const m = await call("GET", `${P}/v1/runs/${a.run_id}${path}`);
    assert.equal(m.status, 200);
    assert.match(m.headers.get("content-type")!, /text\/markdown/);
    assert.match(m.text, /Proposed test \(not run\)/);
    for (const l of STANDARD_LIMITATIONS) assert.ok(m.text.includes(l));
  }
  assert.equal((await call("GET", `${P}/v1/runs/${a.run_id}/result?format=pdf`)).status, 400);
});

test("a terminal run without a report is run_terminal, not an endless not_ready", async () => {
  const { call, store } = await setup();
  const { body: a } = await start(call);
  Object.assign(store.runs.get(a.run_id)!, { status: "failed", stop_reason: "internal_error" });
  const r = await call("GET", `${P}/v1/runs/${a.run_id}/result`);
  assert.equal(r.status, 409);
  assert.equal(r.body.error.code, "run_terminal");
  assert.equal(r.body.error.retryable, false);
});

test("events page by cursor and say when they are done", async () => {
  const { call, store } = await setup();
  const { body: a } = await start(call);
  store.events_.get(a.run_id)!.push(
    { id: 2, at: "t", type: "run.started", phase: "planning", cycle: 0, message: "Started", data: {} },
    { id: 3, at: "t", type: "plan.ready", phase: "retrieving", cycle: 1, message: "Plan ready", data: {} },
  );
  const p1 = await call("GET", `${P}/v1/runs/${a.run_id}/events?limit=2`);
  assert.deepEqual(p1.body.events.map((e: any) => e.id), [1, 2]);
  assert.equal(p1.body.next_cursor, 2);
  assert.equal(p1.body.done, false);
  const p2 = await call("GET", `${P}/v1/runs/${a.run_id}/events?after=2`);
  assert.deepEqual(p2.body.events.map((e: any) => e.id), [3]);
  assert.equal(p2.body.done, false);
  store.finish(a.run_id, sampleReport(a.run_id));
  const p3 = await call("GET", `${P}/v1/runs/${a.run_id}/events?after=3`);
  assert.deepEqual(p3.body, { events: [], next_cursor: 3, done: true });
  assert.equal((await call("GET", `${P}/v1/runs/${a.run_id}/events?after=-1`)).status, 400);
});

test("list is workspace-scoped and paginates with an opaque cursor", async () => {
  const { call } = await setup();
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) ids.push((await start(call)).body.run_id);
  await start(call, { token: BOB_KEY });
  const p1 = await call("GET", `${P}/v1/runs?limit=2`);
  assert.deepEqual(p1.body.runs.map((r: any) => r.run_id), [ids[2], ids[1]]);
  assert.equal(p1.body.next_cursor, ids[1], "the cursor is the last row's run id, as rh_list_runs expects");
  const p2 = await call("GET", `${P}/v1/runs?limit=2&cursor=${encodeURIComponent(p1.body.next_cursor)}`);
  assert.equal(p2.status, 200);
  assert.deepEqual(p2.body.runs.map((r: any) => r.run_id), [ids[0]]);
  assert.equal(p2.body.next_cursor, null);
  // A full last page still reports no further page.
  const exact = await call("GET", `${P}/v1/runs?limit=3`);
  assert.equal(exact.body.next_cursor, null);
  for (const bad of ["2026-12-10T20:00:00.000Z", "nope", "'; drop table runs; --"]) {
    const r = await call("GET", `${P}/v1/runs?cursor=${encodeURIComponent(bad)}`);
    assert.equal(r.status, 400, bad);
    assert.equal(r.body.error.code, "invalid_request");
  }
  assert.equal((await call("GET", `${P}/v1/runs?limit=0`)).status, 400);
  assert.equal((await call("GET", `${P}/v1/runs?limit=abc`)).status, 400);
});

test("cancel is idempotent and returns terminal runs unchanged", async () => {
  const { call, store } = await setup();
  const { body: a } = await start(call);
  const c1 = await call("POST", `${P}/v1/runs/${a.run_id}/cancel`);
  assert.equal(c1.status, 200);
  assert.equal(c1.body.status, "cancelling");
  const c2 = await call("POST", `${P}/v1/runs/${a.run_id}/cancel`);
  assert.equal(c2.status, 200);
  assert.equal(c2.body.status, "cancelling");
  const { body: b } = await start(call);
  store.finish(b.run_id, sampleReport(b.run_id));
  const c3 = await call("POST", `${P}/v1/runs/${b.run_id}/cancel`);
  assert.equal(c3.status, 200);
  assert.equal(c3.body.status, "completed");
  assert.equal(c3.body.poll_after_seconds, null);
});

// ---- keys ----

test("keys: raw key returned once, only the hash stored, usable, listable, revocable", async () => {
  const { call, store } = await setup();
  const created = await call("POST", `${P}/v1/keys`, { token: "jwt-dana", body: { name: "laptop" } });
  assert.equal(created.status, 201);
  const raw: string = created.body.key;
  assert.match(raw, /^rh_live_[0-9a-f]{64}$/);
  assert.equal(created.body.prefix, raw.slice(0, 12));
  const stored = store.keys.find((k) => k.id === created.body.id)!;
  assert.equal(stored.hash, await sha256Hex(raw));
  assert.ok(!JSON.stringify(store.keys).includes(raw), "the raw key is never stored");

  const listed = await call("GET", `${P}/v1/keys`, { token: "jwt-dana" });
  assert.equal(listed.body.keys.length, 1);
  assert.ok(!listed.text.includes(raw));
  assert.equal(listed.body.keys[0].name, "laptop");

  // The new key works and lands in dana's workspace.
  const run = await start(call, { token: raw });
  assert.equal(run.status, 202);
  assert.equal(store.runs.get(run.body.run_id)!.workspace_id, store.userWorkspaces.get("dana"));

  // API keys cannot manage keys; other users cannot revoke dana's key.
  assert.equal((await call("GET", `${P}/v1/keys`, { token: raw })).status, 401);
  assert.equal((await call("POST", `${P}/v1/keys`, { token: raw, body: {} })).status, 401);
  assert.equal((await call("DELETE", `${P}/v1/keys/${created.body.id}`, { token: "jwt-erin" })).status, 404);

  const del = await call("DELETE", `${P}/v1/keys/${created.body.id}`, { token: "jwt-dana" });
  assert.equal(del.status, 200);
  assert.deepEqual(del.body, { id: created.body.id, revoked: true });
  assert.equal((await start(call, { token: raw })).status, 401, "a revoked key stops working");
});

test("keys: name is optional, unknown fields rejected", async () => {
  const { call } = await setup();
  const a = await call("POST", `${P}/v1/keys`, { token: "jwt-dana" });
  assert.equal(a.status, 201);
  assert.equal(a.body.name, "API key");
  assert.equal((await call("POST", `${P}/v1/keys`, { token: "jwt-dana", body: { name: "x", scope: "all" } })).status, 400);
  assert.equal((await call("POST", `${P}/v1/keys`, { token: "jwt-dana", body: { name: "x".repeat(81) } })).status, 400);
});
