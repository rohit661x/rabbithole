// OpenAPI 3.1 description of research-api. This module is the source of truth: the function serves
// it at /openapi.json, and docs/openapi.json is generated from it (tests/api/openapi.test.ts fails
// if they drift). Regenerate with:
//   node -e 'import("./supabase/functions/research-api/openapi.ts").then(m => process.stdout.write(JSON.stringify(m.OPENAPI, null, 2) + "\n"))' > docs/openapi.json
// Enums come from the contracts.
import {
  CLIENTS,
  COMPLETENESS,
  ERROR_CODES,
  EVENT_TYPES,
  EXECUTION_STATUSES,
  LIMITS,
  PHASES,
  RESEARCH_OUTCOMES,
  SOURCES,
  STOP_REASONS,
} from "../../../packages/contracts/src/index.ts";

export const DEFAULT_API_BASE = "https://vkgwylcynvnntirqfdbr.supabase.co/functions/v1/research-api";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const str = { type: "string" } as const;
const int = { type: "integer" } as const;
const nullable = (s: Record<string, unknown>) => ({ anyOf: [s, { type: "null" }] });
const en = (values: readonly string[]) => ({ type: "string", enum: [...values] });
const obj = (properties: Record<string, unknown>, required: string[] = Object.keys(properties), extra: Record<string, unknown> = {}) => ({
  type: "object",
  properties,
  required,
  ...extra,
});
const jsonBody = (schema: unknown) => ({ "application/json": { schema } });
const errorResp = (description: string) => ({ description, content: jsonBody(ref("ErrorBody")) });
const runIdParam = { name: "run_id", in: "path", required: true, schema: { type: "string", format: "uuid" } };
const E401 = { "401": errorResp("unauthorized: missing, invalid, expired or revoked credential") };
const E404 = { "404": errorResp("not_found: no such run in your workspace (another workspace's run looks the same)") };
const E400 = { "400": errorResp("invalid_request: malformed parameter or body") };

const links = obj({ self: str, result: str, cancel: str, events: str, report_markdown: str, web: str });
const usage = obj({
  estimated_cost_usd: { type: "string", description: "Settled plus still-reserved cost, USD decimal string" },
  reserved_cost_usd: str,
  input_tokens: int,
  output_tokens: int,
  model_calls: int,
  searches: int,
  price_version: str,
  reconciliation: en(["settled", "pending"]),
});
const limits = obj({ max_cost_usd: str, max_duration_seconds: int, max_cycles: int, max_searches: int });

export const OPENAPI = {
  openapi: "3.1.0",
  info: {
    title: "Rabbithole research API",
    version: "1.0.0-alpha",
    summary: "Give your agent a research lab.",
    description:
      "Start a bounded research run, poll it, and read its evidence report. Runs are private to the workspace of the credential that started them. " +
      "Every error has the shape { error: { code, message, retryable, details? } }. Retry only errors marked retryable; when retrying POST /v1/runs, reuse the same Idempotency-Key.",
  },
  servers: [{ url: DEFAULT_API_BASE, description: "Production" }],
  security: [{ bearer: [] }],
  tags: [{ name: "runs" }, { name: "keys" }, { name: "mcp" }, { name: "meta" }],
  paths: {
    "/v1/runs": {
      post: {
        tags: ["runs"],
        operationId: "createRun",
        summary: "Start a research run",
        description:
          "Validates the request, then durably accepts a private run and returns 202. Same Idempotency-Key and same normalized request returns the existing run (created: false). " +
          "An HTTP timeout never cancels an accepted run.",
        parameters: [
          { name: "Idempotency-Key", in: "header", required: false, schema: { type: "string", maxLength: 200 }, description: "Scoped to your workspace, kept 72 hours." },
          { name: "X-Rabbithole-Client", in: "header", required: false, schema: en(CLIENTS), description: "Which client started the run. Default api." },
        ],
        requestBody: { required: true, content: jsonBody(ref("ResearchRequest")) },
        responses: {
          "202": { description: "Accepted (or the existing run for this Idempotency-Key)", content: jsonBody(ref("AcceptResponse")) },
          ...E400,
          ...E401,
          "402": errorResp("quota_exceeded: the workspace or global daily allowance is used up"),
          "409": errorResp("idempotency_conflict (same key, different request) or idempotency_expired (key older than 72 hours)"),
          "422": errorResp("unsupported_constraint: well-formed but not available in this version (e.g. full_text, a budget above the alpha cap)"),
          "429": errorResp("rate_limited: too many active runs"),
        },
      },
      get: {
        tags: ["runs"],
        operationId: "listRuns",
        summary: "List your workspace's runs, newest first",
        parameters: [
          { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 100, default: 20 } },
          { name: "cursor", in: "query", schema: { type: "string", format: "uuid" }, description: "next_cursor from the previous page" },
        ],
        responses: { "200": { description: "A page of runs", content: jsonBody(ref("RunList")) }, ...E400, ...E401 },
      },
    },
    "/v1/runs/{run_id}": {
      get: {
        tags: ["runs"],
        operationId: "getRun",
        summary: "Inspect a run",
        parameters: [runIdParam],
        responses: { "200": { description: "The run", content: jsonBody(ref("RunView")) }, ...E400, ...E401, ...E404 },
      },
    },
    "/v1/runs/{run_id}/result": {
      get: {
        tags: ["runs"],
        operationId: "getResult",
        summary: "Get the report of a finished run",
        description: "Ready once the run is terminal. The report is frozen at publication; current_usage may still be reconciled afterwards.",
        parameters: [runIdParam, { name: "format", in: "query", schema: { type: "string", enum: ["json", "markdown"], default: "json" } }],
        responses: {
          "200": {
            description: "The report",
            content: { ...jsonBody(ref("RunResult")), "text/markdown": { schema: str } },
          },
          ...E400,
          ...E401,
          ...E404,
          "409": errorResp("not_ready (retryable; details: status, phase, poll_after_seconds) or run_terminal (the run ended without a report)"),
        },
      },
    },
    "/v1/runs/{run_id}/report.md": {
      get: {
        tags: ["runs"],
        operationId: "getReportMarkdown",
        summary: "The report as Markdown",
        parameters: [runIdParam],
        responses: { "200": { description: "Markdown", content: { "text/markdown": { schema: str } } }, ...E401, ...E404, "409": errorResp("not_ready or run_terminal") },
      },
    },
    "/v1/runs/{run_id}/events": {
      get: {
        tags: ["runs"],
        operationId: "listEvents",
        summary: "Progress events after a cursor",
        parameters: [
          runIdParam,
          { name: "after", in: "query", schema: { type: "integer", minimum: 0, default: 0 }, description: "next_cursor from the previous page" },
          { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 500, default: 100 } },
        ],
        responses: { "200": { description: "A page of events", content: jsonBody(ref("EventPage")) }, ...E400, ...E401, ...E404 },
      },
    },
    "/v1/runs/{run_id}/cancel": {
      post: {
        tags: ["runs"],
        operationId: "cancelRun",
        summary: "Cancel a run (idempotent)",
        description: "No new paid work is admitted after this; calls in flight may still be charged. A terminal run is returned unchanged with 200.",
        parameters: [runIdParam],
        responses: { "200": { description: "The run after the request", content: jsonBody(ref("RunView")) }, ...E400, ...E401, ...E404 },
      },
    },
    "/v1/keys": {
      post: {
        tags: ["keys"],
        operationId: "createKey",
        summary: "Create an API key (website session only)",
        description: "The raw key is in this response only. Only its SHA-256 hash is stored. Requires a website user access token, not an API key.",
        requestBody: { required: false, content: jsonBody(obj({ name: { type: "string", maxLength: 80 } }, [], { additionalProperties: false })) },
        responses: { "201": { description: "The new key", content: jsonBody(ref("CreatedKey")) }, ...E400, ...E401 },
      },
      get: {
        tags: ["keys"],
        operationId: "listKeys",
        summary: "List API keys (website session only)",
        responses: { "200": { description: "Keys, without secrets", content: jsonBody(obj({ keys: { type: "array", items: ref("ApiKey") } })) }, ...E401 },
      },
    },
    "/v1/keys/{key_id}": {
      delete: {
        tags: ["keys"],
        operationId: "revokeKey",
        summary: "Revoke an API key (website session only)",
        parameters: [{ name: "key_id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
        responses: { "200": { description: "Revoked", content: jsonBody(obj({ id: str, revoked: { const: true } })) }, ...E400, ...E401, "404": errorResp("not_found") },
      },
    },
    "/mcp": {
      post: {
        tags: ["mcp"],
        operationId: "mcp",
        summary: "Hosted MCP endpoint (Streamable HTTP, stateless, JSON responses)",
        description:
          "JSON-RPC 2.0: initialize, ping, tools/list, tools/call, notifications. Tools: rabbithole_start_research, rabbithole_get_run, rabbithole_get_result, rabbithole_cancel_run. " +
          "Notifications get 202 with no body. GET and DELETE return 405 (no event stream, no sessions).",
        requestBody: { required: true, content: jsonBody({ type: ["object", "array"] }) },
        responses: { "200": { description: "JSON-RPC response", content: jsonBody({ type: ["object", "array"] }) }, "202": { description: "Notification accepted" }, ...E401 },
      },
    },
    "/openapi.json": {
      get: { tags: ["meta"], operationId: "openapi", summary: "This document", security: [], responses: { "200": { description: "OpenAPI 3.1", content: jsonBody({ type: "object" }) } } },
    },
    "/v1/health": {
      get: {
        tags: ["meta"],
        operationId: "health",
        summary: "Liveness",
        security: [],
        responses: { "200": { description: "OK", content: jsonBody(obj({ ok: { type: "boolean" }, api_version: str, engine: str })) } },
      },
    },
  },
  components: {
    securitySchemes: {
      bearer: {
        type: "http",
        scheme: "bearer",
        description: "An API key (rh_live_...) or, from the website, a Supabase user access token. The workspace comes from the credential.",
      },
    },
    schemas: {
      ResearchRequest: obj(
        {
          question: { type: "string", minLength: 10, maxLength: 400 },
          context: { type: "string", maxLength: 4000 },
          constraints: obj(
            {
              in_scope: { type: "array", items: { type: "string", maxLength: 160 }, maxItems: 8 },
              out_of_scope: { type: "array", items: { type: "string", maxLength: 160 }, maxItems: 8 },
              allowed_sources: { type: "array", items: en(SOURCES), minItems: 1 },
              evidence_access: { type: "string", enum: ["abstracts"], description: "\"full_text\" is rejected with unsupported_constraint in v1" },
              include_datasets: { type: "boolean" },
            },
            [],
            { additionalProperties: false },
          ),
          budget: obj(
            {
              max_cost_usd: { type: ["string", "number"], description: `USD, ${LIMITS.max_cost_usd.min} to ${LIMITS.max_cost_usd.max}, default ${LIMITS.max_cost_usd.default}` },
              max_duration_seconds: { type: "integer", minimum: LIMITS.max_duration_seconds.min, maximum: LIMITS.max_duration_seconds.max, default: LIMITS.max_duration_seconds.default },
              max_cycles: { type: "integer", minimum: LIMITS.max_cycles.min, maximum: LIMITS.max_cycles.max, default: LIMITS.max_cycles.default },
              max_searches: { type: "integer", minimum: LIMITS.max_searches.min, maximum: LIMITS.max_searches.max, default: LIMITS.max_searches.default },
            },
            [],
            { additionalProperties: false },
          ),
          metadata: { type: "object", additionalProperties: { type: "string", maxLength: 200 }, maxProperties: 10 },
        },
        ["question"],
        { additionalProperties: false },
      ),
      AcceptResponse: obj({
        schema_version: { const: "run.v1" },
        run_id: { type: "string", format: "uuid" },
        status: en(EXECUTION_STATUSES),
        phase: en(PHASES),
        visibility: { const: "private" },
        created: { type: "boolean", description: "false when an identical retry returned the existing run" },
        poll_after_seconds: int,
        links,
      }),
      RunView: obj(
        {
          schema_version: { const: "run.v1" },
          run_id: { type: "string", format: "uuid" },
          status: en(EXECUTION_STATUSES),
          phase: en(PHASES),
          cycle: int,
          research_outcome: nullable(en(RESEARCH_OUTCOMES)),
          report_completeness: en(COMPLETENESS),
          stop_reason: nullable(en(STOP_REASONS)),
          visibility: en(["private", "public"]),
          question: str,
          client: str,
          created_at: { type: "string", format: "date-time" },
          started_at: nullable({ type: "string", format: "date-time" }),
          finished_at: nullable({ type: "string", format: "date-time" }),
          deadline_at: { type: "string", format: "date-time" },
          limits,
          usage,
          summary: nullable(str),
          clarification: obj({ questions: { type: "array", items: str } }),
          poll_after_seconds: nullable(int),
          links,
        },
        [
          "schema_version", "run_id", "status", "phase", "cycle", "research_outcome", "report_completeness", "stop_reason", "visibility", "question", "client",
          "created_at", "started_at", "finished_at", "deadline_at", "limits", "usage", "summary", "poll_after_seconds", "links",
        ],
      ),
      RunResult: obj({ report: ref("Report"), current_usage: usage }),
      Report: {
        type: "object",
        description: "report.v1; see packages/contracts/src/report.ts for every field. Candidates that passed only cleared the recorded AI review checks against the abstracts inspected.",
        properties: {
          schema_version: { const: "report.v1" },
          run_id: str,
          revision: int,
          generated_at: str,
          question: { type: "object" },
          assessment: obj({ outcome: en(RESEARCH_OUTCOMES), summary: str, recommended_candidate_id: nullable(str), next_action: str }),
          review_contract: { type: "object" },
          candidates: { type: "array", items: { type: "object" } },
          strategy_history: { type: "array", items: { type: "object" } },
          coverage: { type: "object" },
          sources: { type: "array", items: { type: "object" } },
          limitations: { type: "array", items: str },
          provenance: { type: "object" },
          execution: { type: "object" },
        },
        required: ["schema_version", "run_id", "revision", "assessment", "candidates", "sources", "limitations", "execution"],
      },
      RunList: obj({
        runs: {
          type: "array",
          items: obj({
            run_id: str,
            question: str,
            status: en(EXECUTION_STATUSES),
            research_outcome: nullable(en(RESEARCH_OUTCOMES)),
            client: str,
            created_at: str,
            finished_at: nullable(str),
          }),
        },
        next_cursor: nullable(str),
      }),
      EventPage: obj({
        events: {
          type: "array",
          items: obj({ id: int, at: str, type: en(EVENT_TYPES), phase: en(PHASES), cycle: int, message: str, data: { type: "object" } }),
        },
        next_cursor: int,
        done: { type: "boolean", description: "The run is terminal and no more events will come" },
      }),
      ApiKey: obj({ id: str, name: str, prefix: str, created_at: str, last_used_at: nullable(str), revoked_at: nullable(str) }),
      CreatedKey: obj({ id: str, name: str, prefix: str, created_at: str, key: { type: "string", description: "Shown once" } }),
      ErrorBody: obj({
        error: obj({ code: en(ERROR_CODES), message: str, retryable: { type: "boolean" }, details: { type: "object" } }, ["code", "message", "retryable"]),
      }),
    },
  },
};
