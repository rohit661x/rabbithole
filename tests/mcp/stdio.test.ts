// Spawns the BUILT stdio server (packages/mcp-server/dist/index.js, plain node) with the official
// MCP client, against the real router served over node:http with a fake store.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MCP_SERVER_INFO, MCP_TOOLS } from "../../packages/contracts/src/index.ts";
import { handle } from "../../supabase/functions/research-api/router.ts";
import { ALICE_KEY, setup } from "../api/harness.ts";
import { QUESTION, sampleReport } from "../api/fixtures.ts";
import { serve } from "./serve.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const dist = `${root}packages/mcp-server/dist/index.js`;
let env: Awaited<ReturnType<typeof setup>>;
let srv: Awaited<ReturnType<typeof serve>>;

before(async () => {
  execFileSync(process.execPath, [`${root}packages/mcp-server/build.mjs`], { stdio: "pipe" });
  env = await setup();
  srv = await serve((req) => handle(req, env.deps));
});
after(async () => srv?.close());

async function connect(apiKey: string | null) {
  const client = new Client({ name: "stdio-test", version: "1.0.0" });
  const vars: Record<string, string> = { PATH: process.env.PATH ?? "", RABBITHOLE_BASE_URL: `${srv.url}/research-api` };
  if (apiKey) vars.RABBITHOLE_API_KEY = apiKey;
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [dist], env: vars, stderr: "pipe" }));
  return client;
}

test("the built server initializes, lists the shared tools and runs the research loop", async () => {
  const client = await connect(ALICE_KEY);
  try {
    assert.deepEqual(client.getServerVersion(), MCP_SERVER_INFO);
    assert.deepEqual(client.getServerCapabilities()?.tools, {});
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema })), JSON.parse(JSON.stringify(MCP_TOOLS.map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema })))));

    const s: any = await client.callTool({ name: "rabbithole_start_research", arguments: { question: QUESTION, idempotency_key: "stdio-1" } });
    assert.equal(s.isError, undefined, s.content?.[0]?.text);
    const id = s.structuredContent.run_id;
    const row = env.store.runs.get(id)!;
    assert.equal(row.client, "mcp");
    assert.equal(row.workspace_id, env.store.userWorkspaces.get("alice"));

    const nr: any = await client.callTool({ name: "rabbithole_get_result", arguments: { run_id: id } });
    assert.equal(nr.isError, undefined);
    assert.equal(nr.structuredContent.ready, false);
    assert.match(nr.content[0].text, /still queued \(phase planning\)/);

    env.store.finish(id, sampleReport(id));
    const res: any = await client.callTool({ name: "rabbithole_get_result", arguments: { run_id: id } });
    assert.equal(res.structuredContent.candidate.id, "C2.2");

    // Same formatter as the hosted endpoint: identical text for the same run.
    const hosted = await env.call("POST", "/research-api/mcp", { body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "rabbithole_get_result", arguments: { run_id: id } } } });
    assert.equal(res.content[0].text, hosted.body.result.content[0].text);

    const bad: any = await client.callTool({ name: "rabbithole_get_run", arguments: { run_id: "nope" } });
    assert.equal(bad.isError, true);
    assert.equal(bad.structuredContent.error.code, "invalid_request");
    await assert.rejects(client.callTool({ name: "rabbithole_unknown", arguments: {} }), /Unknown tool/);
  } finally {
    await client.close();
  }
});

test("without an API key the server still starts and tool calls explain what is missing", async () => {
  const client = await connect(null);
  try {
    assert.equal((await client.listTools()).tools.length, 4);
    const r: any = await client.callTool({ name: "rabbithole_get_run", arguments: { run_id: "11111111-2222-4333-8444-555555555555" } });
    assert.equal(r.isError, true);
    assert.equal(r.structuredContent.error.code, "unauthorized");
    assert.match(r.content[0].text, /RABBITHOLE_API_KEY/);
  } finally {
    await client.close();
  }
});
