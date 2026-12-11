// Hosted MCP endpoint: Streamable HTTP, stateless, JSON responses only (no SSE, no sessions).
// POST carries one JSON-RPC message (or a batch, for 2025-03-26 clients); requests get a JSON
// response, notifications and responses get 202 with no body. Tool calls go straight to the
// research service, the same functions the /v1 routes use.
import { apiError, MCP_SERVER_INFO } from "../../../packages/contracts/src/index.ts";
import { callTool, listTools, TOOL_NAMES, type ToolBackend } from "../../../packages/mcp-server/src/tools.ts";
import { CORS_HEADERS, json } from "../_shared/http/http.ts";
import * as svc from "./service.ts";

/** Newest first. Matches @modelcontextprotocol/sdk 1.32's supported list (minus the 2024-10-07 draft). */
export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
export const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];

const INSTRUCTIONS =
  "Rabbithole is a research lab you can call. Start a bounded run with rabbithole_start_research, poll rabbithole_get_run " +
  "every few seconds until it finishes (usually a few minutes), then read rabbithole_get_result. Runs spend from the account's " +
  "allowance; never start a duplicate run for the same question, reuse the idempotency_key instead.";

// JSON-RPC error codes
const PARSE_ERROR = -32700, INVALID_REQUEST = -32600, METHOD_NOT_FOUND = -32601, INVALID_PARAMS = -32602, INTERNAL_ERROR = -32603;

type Id = string | number | null;
type RpcResponse = { jsonrpc: "2.0"; id: Id; result: unknown } | { jsonrpc: "2.0"; id: Id; error: { code: number; message: string; data?: unknown } };

const rpcError = (id: Id, code: number, message: string, data?: unknown): RpcResponse => ({ jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } });
const rpcResult = (id: Id, result: unknown): RpcResponse => ({ jsonrpc: "2.0", id, result });
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const validId = (v: unknown): v is string | number => typeof v === "string" || (typeof v === "number" && Number.isFinite(v));

/** The tool backend for one authenticated caller: the service, scoped to their workspace. */
export function serviceBackend(ctx: svc.Ctx): ToolBackend {
  return {
    start: (request, key) => svc.createRun(ctx, request, key, "mcp"),
    getRun: (id) => svc.getRunView(ctx, id),
    getResult: async (id) => {
      const r = await svc.getResult(ctx, id);
      return r.ok ? { ok: true, value: { report: r.value.report, current_usage: r.value.current_usage, links: { web: r.value.run.links.web, report_markdown: r.value.run.links.report_markdown } } } : r;
    },
    cancel: (id) => svc.cancelRun(ctx, id),
  };
}

/** Handle one JSON-RPC message. Returns null when nothing should be sent back (notifications, responses). */
export async function handleMessage(msg: unknown, backend: ToolBackend): Promise<RpcResponse | null> {
  if (!isObj(msg) || msg.jsonrpc !== "2.0") return rpcError(isObj(msg) && validId(msg.id) ? msg.id : null, INVALID_REQUEST, "Expected a JSON-RPC 2.0 message.");
  const hasId = "id" in msg && msg.id !== undefined;
  if (typeof msg.method !== "string") {
    // A response from the client (to a request we never send) or garbage.
    if (hasId && ("result" in msg || "error" in msg)) return null;
    return rpcError(validId(msg.id) ? msg.id : null, INVALID_REQUEST, "Missing method.");
  }
  if (!hasId) return null; // notification: notifications/initialized, notifications/cancelled, ...
  if (!validId(msg.id)) return rpcError(null, INVALID_REQUEST, "id must be a string or a number.");
  const id = msg.id;
  const params = msg.params === undefined ? {} : msg.params;
  if (!isObj(params)) return rpcError(id, INVALID_PARAMS, "params must be an object.");

  switch (msg.method) {
    case "initialize": {
      const asked = params.protocolVersion;
      const protocolVersion = typeof asked === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(asked) ? asked : LATEST_PROTOCOL_VERSION;
      return rpcResult(id, { protocolVersion, capabilities: { tools: {} }, serverInfo: MCP_SERVER_INFO, instructions: INSTRUCTIONS });
    }
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, { tools: listTools() });
    case "tools/call": {
      const name = params.name;
      if (typeof name !== "string" || !TOOL_NAMES.has(name)) return rpcError(id, INVALID_PARAMS, `Unknown tool: ${String(name)}`);
      if (params.arguments !== undefined && !isObj(params.arguments)) return rpcError(id, INVALID_PARAMS, "arguments must be an object.");
      try {
        return rpcResult(id, await callTool(name, params.arguments ?? {}, backend));
      } catch (e) {
        console.error("mcp tools/call failed", e);
        const err = apiError("internal_error", "Something went wrong on our side. Retry the same call.");
        return rpcResult(id, { content: [{ type: "text", text: `Error ${err.code}: ${err.message}` }], structuredContent: { error: err }, isError: true });
      }
    }
    default:
      return rpcError(id, METHOD_NOT_FOUND, `Method not found: ${msg.method}`);
  }
}

const MCP_HEADERS = { Allow: "POST, OPTIONS" };

/** POST /mcp after authentication. `rawBody` is the request text. */
export async function handleMcpPost(rawBody: string, backend: ToolBackend): Promise<Response> {
  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return json(rpcError(null, PARSE_ERROR, "Parse error: the body is not valid JSON."), 400);
  }
  if (Array.isArray(body)) {
    if (!body.length) return json(rpcError(null, INVALID_REQUEST, "Empty batch."), 400);
    if (body.length > 20) return json(rpcError(null, INVALID_REQUEST, "Batches are limited to 20 messages."), 400);
    const out: RpcResponse[] = [];
    for (const m of body) {
      const r = await handleMessage(m, backend);
      if (r) out.push(r);
    }
    return out.length ? json(out) : new Response(null, { status: 202, headers: CORS_HEADERS });
  }
  let r: RpcResponse | null;
  try {
    r = await handleMessage(body, backend);
  } catch (e) {
    console.error("mcp message failed", e);
    r = rpcError(isObj(body) && validId(body.id) ? body.id : null, INTERNAL_ERROR, "Internal error.");
  }
  return r ? json(r, "error" in r && r.error.code === INVALID_REQUEST ? 400 : 200) : new Response(null, { status: 202, headers: CORS_HEADERS });
}

/** GET (no server-initiated stream) and DELETE (no sessions) are not offered. */
export function mcpMethodNotAllowed(method: string): Response {
  return json(rpcError(null, METHOD_NOT_FOUND, `${method} is not supported on this endpoint: it is stateless and has no event stream. Use POST.`), 405, MCP_HEADERS);
}
