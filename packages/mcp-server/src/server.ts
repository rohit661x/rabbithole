// The stdio MCP server's core: the low-level MCP Server with the four shared tools, backed by
// the SDK over HTTP. Kept apart from index.ts so it can be built into other hosts.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from "@modelcontextprotocol/sdk/types.js";
import { type ApiError, MCP_SERVER_INFO } from "../../contracts/src/index.ts";
import { type Rabbithole, RabbitholeError } from "../../sdk-typescript/src/index.ts";
import { callTool, listTools, MCP_INSTRUCTIONS, type Outcome, type ToolBackend } from "./tools.ts";

/** SDK errors -> API errors, so tool results look the same as the hosted endpoint's. */
function toApiError(e: RabbitholeError): ApiError {
  switch (e.code) {
    case "network_error":
    case "request_timeout":
      return { code: "service_busy", message: `Could not reach the Rabbithole API: ${e.message}`, retryable: true };
    case "aborted":
    case "invalid_response":
    case "wait_timeout":
      return { code: "internal_error", message: e.message, retryable: true };
    default:
      return { code: e.code, message: e.message, retryable: e.retryable, ...(Object.keys(e.details).length ? { details: e.details } : {}) };
  }
}

async function wrap<T>(p: Promise<T>): Promise<Outcome<T>> {
  try {
    return { ok: true, value: await p };
  } catch (e) {
    if (e instanceof RabbitholeError) return { ok: false, error: toApiError(e) };
    throw e;
  }
}

export function sdkBackend(rh: Rabbithole): ToolBackend {
  return {
    start: (request, key) => wrap(rh.runs.create(request, { idempotencyKey: key })),
    getRun: (id) => wrap(rh.runs.get(id)),
    getResult: async (id) => {
      const r = await wrap(rh.runs.result(id));
      if (!r.ok) return r;
      let links: { web?: string; report_markdown?: string } | undefined;
      try {
        const v = await rh.runs.get(id);
        links = { web: v.links.web, report_markdown: v.links.report_markdown };
      } catch { /* links are a convenience; the report stands without them */ }
      return { ok: true, value: { ...r.value, links } };
    },
    cancel: (id) => wrap(rh.runs.cancel(id)),
  };
}

export function createMcpServer(backend: ToolBackend): Server {
  const server = new Server({ ...MCP_SERVER_INFO }, { capabilities: { tools: {} }, instructions: MCP_INSTRUCTIONS });
  // The shared definitions are deeply readonly (as const); the SDK's types want mutable arrays.
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: listTools() as unknown as { name: string; inputSchema: { type: "object" } }[] }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const r = await callTool(req.params.name, req.params.arguments ?? {}, backend);
    if (!r) throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${req.params.name}`);
    return r;
  });
  return server;
}
