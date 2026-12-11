// The four tools, dispatched against a backend. The stdio server's backend is the SDK (HTTP);
// the hosted /mcp endpoint's backend is the research service itself (no HTTP loop-back).
// Same parsing, same results, same error mapping in both.
import { type AcceptResponse, type ApiError, MCP_TOOLS, type Report, type ResearchRequest, type RunView, type UsageSnapshot } from "../../contracts/src/index.ts";
import {
  cancelResult,
  errorResult,
  notReadyResult,
  parseResultArgs,
  parseRunIdArgs,
  parseStartArgs,
  reportResult,
  runResult,
  startedResult,
  type ToolResult,
} from "./format.ts";

export type Outcome<T> = { ok: true; value: T } | { ok: false; error: ApiError };

export interface ToolBackend {
  start(request: ResearchRequest, idempotency_key: string): Promise<Outcome<AcceptResponse>>;
  getRun(run_id: string): Promise<Outcome<RunView>>;
  /** not_ready errors carry details { status, phase, poll_after_seconds }. */
  getResult(run_id: string): Promise<Outcome<{ report: Report; current_usage?: UsageSnapshot; links?: { web?: string; report_markdown?: string } }>>;
  cancel(run_id: string): Promise<Outcome<RunView>>;
}

/** Sent to hosts in the initialize result by both servers. */
export const MCP_INSTRUCTIONS =
  "Rabbithole is a research lab you can call. Start a bounded run with rabbithole_start_research, poll rabbithole_get_run " +
  "every few seconds until it finishes (usually a few minutes), then read rabbithole_get_result. Runs spend from the account's " +
  "allowance; never start a duplicate run for the same question, reuse the idempotency_key instead.";

export const TOOL_NAMES: ReadonlySet<string> = new Set(MCP_TOOLS.map((t) => t.name));

/** tools/list payload: the shared definitions, verbatim. */
export const listTools = () => MCP_TOOLS.map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema }));

function newKey(): string {
  return `mcp-${crypto.randomUUID()}`;
}

/** Returns null for an unknown tool name, which is a protocol error rather than a tool error. */
export async function callTool(name: string, args: unknown, backend: ToolBackend): Promise<ToolResult | null> {
  switch (name) {
    case "rabbithole_start_research": {
      const p = parseStartArgs(args ?? {});
      if (!p.ok) return errorResult(p.error);
      const key = p.idempotency_key ?? newKey();
      const r = await backend.start(p.request, key);
      return r.ok ? startedResult(r.value, key) : errorResult(r.error);
    }
    case "rabbithole_get_run": {
      const p = parseRunIdArgs(args ?? {});
      if (!p.ok) return errorResult(p.error);
      const r = await backend.getRun(p.run_id);
      return r.ok ? runResult(r.value) : errorResult(r.error);
    }
    case "rabbithole_get_result": {
      const p = parseResultArgs(args ?? {});
      if (!p.ok) return errorResult(p.error);
      const r = await backend.getResult(p.run_id);
      if (r.ok) return reportResult(r.value.report, p.format, { links: r.value.links, current_usage: r.value.current_usage });
      if (r.error.code === "not_ready") return notReadyResult(p.run_id, r.error.details ?? {});
      return errorResult(r.error);
    }
    case "rabbithole_cancel_run": {
      const p = parseRunIdArgs(args ?? {});
      if (!p.ok) return errorResult(p.error);
      const r = await backend.cancel(p.run_id);
      return r.ok ? cancelResult(r.value) : errorResult(r.error);
    }
    default:
      return null;
  }
}
