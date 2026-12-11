#!/usr/bin/env node
// rabbithole-mcp: Rabbithole's four research tools for any MCP host that speaks stdio
// (Claude Desktop, Cursor, Claude Code, ...).
//
// Env: RABBITHOLE_API_KEY (required for tool calls), RABBITHOLE_BASE_URL (optional).
// Logs go to stderr only; stdout belongs to the protocol.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Rabbithole } from "../../sdk-typescript/src/index.ts";
import { createMcpServer, sdkBackend } from "./server.ts";

const proc = (globalThis as unknown as {
  process: { env: Record<string, string | undefined>; stderr: { write(s: string): boolean }; exit(code?: number): never };
}).process;

const apiKey = proc.env.RABBITHOLE_API_KEY?.trim() || undefined;
const rh = new Rabbithole({ apiKey, baseUrl: proc.env.RABBITHOLE_BASE_URL?.trim() || undefined, client: "mcp" });
if (!apiKey) proc.stderr.write("rabbithole-mcp: RABBITHOLE_API_KEY is not set; tool calls will fail until it is.\n");

try {
  await createMcpServer(sdkBackend(rh)).connect(new StdioServerTransport());
} catch (e) {
  proc.stderr.write(`rabbithole-mcp: failed to start: ${(e as Error)?.message ?? e}\n`);
  proc.exit(1);
}
