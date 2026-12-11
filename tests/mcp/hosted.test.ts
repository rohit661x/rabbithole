import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { MCP_SERVER_INFO, MCP_TOOLS, STANDARD_LIMITATIONS } from "../../packages/contracts/src/index.ts";
import { handle } from "../../supabase/functions/research-api/router.ts";
import { ALICE_KEY, BOB_KEY, setup } from "../api/harness.ts";
import { QUESTION, sampleReport } from "../api/fixtures.ts";
import { serve } from "./serve.ts";

const P = "/research-api/mcp";
type Call = Awaited<ReturnType<typeof setup>>["call"];
let nextId = 1;
const rpc = (call: Call, method: string, params?: unknown, token?: string) =>
  call("POST", P, { token, body: { jsonrpc: "2.0", id: nextId++, method, ...(params === undefined ? {} : { params }) } });
const tool = async (call: Call, name: string, args: unknown, token?: string) => {
  const r = await rpc(call, "tools/call", { name, arguments: args }, token);
  assert.equal(r.status, 200, r.text);
  return r.body.result;
};

test("initialize negotiates the protocol version and reports server info", async () => {
  const { call } = await setup();
  const r = await rpc(call, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type")!, /application\/json/);
  assert.equal(r.body.result.protocolVersion, "2025-06-18");
  assert.deepEqual(r.body.result.capabilities, { tools: {} });
  assert.deepEqual(r.body.result.serverInfo, MCP_SERVER_INFO);
  const future = await rpc(call, "initialize", { protocolVersion: "2099-01-01", capabilities: {}, clientInfo: { name: "t", version: "1" } });
  assert.equal(future.body.result.protocolVersion, "2025-11-25");
});

test("notifications get 202 with no body; ping, unknown methods and bad messages", async () => {
  const { call } = await setup();
  const n = await call("POST", P, { body: { jsonrpc: "2.0", method: "notifications/initialized" } });
  assert.equal(n.status, 202);
  assert.equal(n.text, "");
  assert.deepEqual((await rpc(call, "ping")).body.result, {});
  const m = await rpc(call, "resources/list");
  assert.equal(m.body.error.code, -32601);
  const parse = await call("POST", P, { raw: "{" });
  assert.equal(parse.status, 400);
  assert.equal(parse.body.error.code, -32700);
  const invalid = await call("POST", P, { body: { id: 1, method: "ping" } });
  assert.equal(invalid.body.error.code, -32600);
});

test("batches answer every request and skip notifications", async () => {
  const { call } = await setup();
  const r = await call("POST", P, { body: [{ jsonrpc: "2.0", id: "a", method: "ping" }, { jsonrpc: "2.0", method: "notifications/initialized" }, { jsonrpc: "2.0", id: "b", method: "tools/list" }] });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.map((x: any) => x.id), ["a", "b"]);
  const onlyNotes = await call("POST", P, { body: [{ jsonrpc: "2.0", method: "notifications/initialized" }] });
  assert.equal(onlyNotes.status, 202);
});

test("GET and DELETE are 405; missing credential is 401 before any JSON-RPC", async () => {
  const { call } = await setup();
  assert.equal((await call("GET", P)).status, 405);
  assert.equal((await call("DELETE", P)).status, 405);
  const r = await call("POST", P, { token: null, body: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
  assert.equal(r.status, 401);
  assert.equal(r.body.error.code, "unauthorized");
  assert.match(r.headers.get("www-authenticate")!, /Bearer/);
});

test("tools/list returns the shared definitions verbatim", async () => {
  const { call } = await setup();
  const r = await rpc(call, "tools/list");
  assert.deepEqual(r.body.result.tools, MCP_TOOLS.map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema })));
});

test("start, poll, not-ready, result summary/markdown/json, cancel", async () => {
  const { call, store } = await setup();
  const s = await tool(call, "rabbithole_start_research", { question: QUESTION, max_cycles: 1, idempotency_key: "agent-op-1" });
  assert.equal(s.isError, undefined);
  const id = s.structuredContent.run_id;
  assert.equal(store.runs.get(id)!.client, "mcp");
  assert.equal(store.runs.get(id)!.request.budget.max_cycles, 1);
  assert.equal(s.structuredContent.idempotency_key, "agent-op-1");
  assert.match(s.content[0].text, /Started research run/);

  // Retrying with the same key returns the same run.
  const again = await tool(call, "rabbithole_start_research", { question: QUESTION, max_cycles: 1, idempotency_key: "agent-op-1" });
  assert.equal(again.structuredContent.run_id, id);
  assert.equal(again.structuredContent.created, false);
  assert.equal(store.runs.size, 1);

  const g = await tool(call, "rabbithole_get_run", { run_id: id });
  assert.equal(g.structuredContent.status, "queued");
  assert.match(g.content[0].text, /Poll again in 3 s/);

  store.runs.get(id)!.status = "running";
  store.runs.get(id)!.phase = "reviewing";
  const nr = await tool(call, "rabbithole_get_result", { run_id: id });
  assert.equal(nr.isError, undefined, "not ready is not an error");
  assert.equal(nr.structuredContent.ready, false);
  assert.match(nr.content[0].text, /still running \(phase reviewing\).*poll again in 5 s/);

  store.finish(id, sampleReport(id));
  const sum = await tool(call, "rabbithole_get_result", { run_id: id });
  assert.equal(sum.structuredContent.outcome, "candidate_passed_checks");
  assert.equal(sum.structuredContent.candidate.id, "C2.2");
  assert.equal(sum.structuredContent.candidate.passed_review, true);
  assert.equal(sum.structuredContent.candidate.closest_prior_work.source.title, "Singing in the Brain");
  assert.equal(sum.structuredContent.links.web, `https://rabbithole-psi-ten.vercel.app/?run=${id}`);
  assert.match(sum.content[0].text, /not proven and not certified novel/);
  assert.match(sum.content[0].text, /Proposed test \(not run\)/);
  for (const l of STANDARD_LIMITATIONS) assert.ok(sum.content[0].text.includes(l));
  assert.ok(sum.content[0].text.length < 3000, "summary stays compact");

  const md = await tool(call, "rabbithole_get_result", { run_id: id, format: "markdown" });
  assert.match(md.content[0].text, /^# Why do some songs loop involuntarily\?/);
  const js = await tool(call, "rabbithole_get_result", { run_id: id, format: "json" });
  assert.equal(js.structuredContent.report.run_id, id);
  assert.ok(js.structuredContent.current_usage);

  const c = await tool(call, "rabbithole_cancel_run", { run_id: id });
  assert.match(c.content[0].text, /already finished \(completed\)/);
});

test("tool errors are results with isError and the API code; unknown tools are protocol errors", async () => {
  const { call, store } = await setup();
  const bad = await tool(call, "rabbithole_start_research", { question: "short" });
  assert.equal(bad.isError, true);
  assert.equal(bad.structuredContent.error.code, "invalid_request");
  assert.match(bad.content[0].text, /^Error invalid_request: question must be 10 to 400 characters/);
  const extra = await tool(call, "rabbithole_start_research", { question: QUESTION, temperature: 2 });
  assert.equal(extra.structuredContent.error.code, "invalid_request");
  const uns = await tool(call, "rabbithole_start_research", { question: QUESTION, max_cost_usd: "50" });
  assert.equal(uns.structuredContent.error.code, "unsupported_constraint");
  store.next = { kind: "quota_exceeded", message: "Daily allowance used." };
  const q = await tool(call, "rabbithole_start_research", { question: QUESTION });
  assert.equal(q.structuredContent.error.code, "quota_exceeded");
  assert.equal(store.runs.size, 0);

  const bob = await tool(call, "rabbithole_start_research", { question: QUESTION }, BOB_KEY);
  const other = await tool(call, "rabbithole_get_run", { run_id: bob.structuredContent.run_id }, ALICE_KEY);
  assert.equal(other.isError, true);
  assert.equal(other.structuredContent.error.code, "not_found");
  assert.equal((await tool(call, "rabbithole_get_run", { run_id: "x" })).structuredContent.error.code, "invalid_request");

  const unknown = await rpc(call, "tools/call", { name: "rabbithole_delete_everything", arguments: {} });
  assert.equal(unknown.body.error.code, -32602);

  store.getRun = async () => { throw new Error("db down"); };
  const boom = await tool(call, "rabbithole_get_run", { run_id: bob.structuredContent.run_id });
  assert.equal(boom.isError, true);
  assert.equal(boom.structuredContent.error.code, "internal_error");
});

test("the official MCP SDK client works against the hosted endpoint (Streamable HTTP)", async () => {
  const { deps, store } = await setup();
  const srv = await serve((req) => handle(req, deps));
  const client = new Client({ name: "compat-test", version: "1.0.0" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`${srv.url}/research-api/mcp`), { requestInit: { headers: { Authorization: `Bearer ${ALICE_KEY}` } } }));
    assert.equal(client.getServerVersion()?.name, "rabbithole");
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name), MCP_TOOLS.map((t) => t.name));
    const r: any = await client.callTool({ name: "rabbithole_start_research", arguments: { question: QUESTION } });
    assert.equal(r.isError, undefined);
    assert.ok(store.runs.has(r.structuredContent.run_id));
    const g: any = await client.callTool({ name: "rabbithole_get_run", arguments: { run_id: r.structuredContent.run_id } });
    assert.equal(g.structuredContent.status, "queued");
    await client.ping();
  } finally {
    await client.close();
    await srv.close();
  }
});
