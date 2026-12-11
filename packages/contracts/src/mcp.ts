// MCP tool definitions, shared by the hosted MCP endpoint and the stdio server, so every host
// sees the same names, descriptions and schemas. Handlers live with each adapter.
import { SOURCES } from "./request.ts";
import { LIMITS } from "./limits.ts";

export const MCP_SERVER_INFO = { name: "rabbithole", title: "Rabbithole research lab", version: "0.1.0" };

const runId = { type: "string", description: "The run_id returned by rabbithole_start_research." };

export const MCP_TOOLS = [
  {
    name: "rabbithole_start_research",
    title: "Start a research run",
    description:
      "Start a bounded research investigation in Rabbithole's lab. Use it when a question needs more than a quick answer: " +
      "it develops up to three competing hypotheses from scholarly abstracts, reviews each against fixed criteria and prior work, " +
      "and proposes a concrete next test. It runs in the background for a few minutes and spends from the account's allowance " +
      `(default cap $${LIMITS.max_cost_usd.default}, at most $${LIMITS.max_cost_usd.max}). Returns a run_id immediately; ` +
      "then call rabbithole_get_run until it is finished and rabbithole_get_result for the report. " +
      "Do not start a second run for the same question if the first call timed out: reuse the same idempotency_key.",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string", minLength: 10, maxLength: 400, description: "The research question, as specific as you can make it." },
        context: { type: "string", maxLength: 4000, description: "What the user already knows, wants or cannot change." },
        in_scope: { type: "array", items: { type: "string" }, maxItems: 8 },
        out_of_scope: { type: "array", items: { type: "string" }, maxItems: 8 },
        allowed_sources: { type: "array", items: { type: "string", enum: [...SOURCES] } },
        include_datasets: { type: "boolean", description: "Also look for open datasets an idea could be tested on." },
        max_cost_usd: { type: "string", description: `Spending cap in USD, ${LIMITS.max_cost_usd.min} to ${LIMITS.max_cost_usd.max}.` },
        max_cycles: { type: "integer", minimum: LIMITS.max_cycles.min, maximum: LIMITS.max_cycles.max },
        idempotency_key: { type: "string", maxLength: 200, description: "Reuse to retry safely without starting a duplicate run." },
      },
      required: ["question"],
      additionalProperties: false,
    },
  },
  {
    name: "rabbithole_get_run",
    title: "Check a research run",
    description: "Check a run's status, phase, spending and stop reason. Poll every few seconds while it is queued or running; it usually finishes within a few minutes.",
    inputSchema: { type: "object", properties: { run_id: runId }, required: ["run_id"], additionalProperties: false },
  },
  {
    name: "rabbithole_get_result",
    title: "Get a research report",
    description:
      "Get the report of a finished run: the assessment, every candidate with its review results, the closest prior work, the proposed test, coverage and limitations. " +
      "A candidate that passed only cleared the recorded AI review checks against the abstracts inspected; it is not proven and not certified novel. " +
      "format \"summary\" (default) is compact; \"markdown\" is the full human-readable report; \"json\" is the full structured report.",
    inputSchema: {
      type: "object",
      properties: { run_id: runId, format: { type: "string", enum: ["summary", "markdown", "json"] } },
      required: ["run_id"],
      additionalProperties: false,
    },
  },
  {
    name: "rabbithole_cancel_run",
    title: "Cancel a research run",
    description: "Stop a run. No new paid work starts after this; calls already in flight may still be charged. A partial report is kept if there is useful evidence.",
    inputSchema: { type: "object", properties: { run_id: runId }, required: ["run_id"], additionalProperties: false },
  },
] as const;

export type McpToolName = (typeof MCP_TOOLS)[number]["name"];
