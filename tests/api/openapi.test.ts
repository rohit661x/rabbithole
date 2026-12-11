import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { OPENAPI } from "../../supabase/functions/research-api/openapi.ts";
import { QUESTION } from "./fixtures.ts";
import { setup } from "./harness.ts";

test("docs/openapi.json is generated from the served spec", () => {
  const onDisk = JSON.parse(readFileSync(new URL("../../docs/openapi.json", import.meta.url), "utf8"));
  assert.deepEqual(onDisk, JSON.parse(JSON.stringify(OPENAPI)), "regenerate docs/openapi.json (command in openapi.ts)");
});

test("every route is documented", () => {
  const documented = Object.entries(OPENAPI.paths).flatMap(([p, ops]) => Object.keys(ops).map((m) => `${m.toUpperCase()} ${p}`)).sort();
  assert.deepEqual(documented, [
    "DELETE /v1/keys/{key_id}",
    "GET /openapi.json",
    "GET /v1/health",
    "GET /v1/keys",
    "GET /v1/runs",
    "GET /v1/runs/{run_id}",
    "GET /v1/runs/{run_id}/events",
    "GET /v1/runs/{run_id}/report.md",
    "GET /v1/runs/{run_id}/result",
    "POST /mcp",
    "POST /v1/keys",
    "POST /v1/runs",
    "POST /v1/runs/{run_id}/cancel",
  ]);
});

test("documented response fields match what the API returns", async () => {
  const { call } = await setup();
  const a = await call("POST", "/research-api/v1/runs", { body: { question: QUESTION } });
  const s = OPENAPI.components.schemas;
  assert.deepEqual(Object.keys(a.body).sort(), Object.keys(s.AcceptResponse.properties).sort());
  const v = await call("GET", `/research-api/v1/runs/${a.body.run_id}`);
  assert.deepEqual(Object.keys(v.body).sort(), [...s.RunView.required].sort(), "RunView (clarification is optional)");
  assert.deepEqual(Object.keys(v.body.usage).sort(), Object.keys(s.RunView.properties.usage.properties).sort());
  assert.deepEqual(Object.keys(v.body.links).sort(), Object.keys(s.RunView.properties.links.properties).sort());
  const e = await call("GET", "/research-api/v1/runs?limit=0");
  assert.deepEqual(Object.keys(e.body.error).sort(), ["code", "message", "retryable"]);
});
