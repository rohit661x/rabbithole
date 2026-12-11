// @rabbithole/contracts: the one source of truth for requests, runs, reports and errors.
// Dependency-free, and free of browser, Node and Deno globals except fetch-era standards
// (crypto.subtle, TextEncoder), so the website, Edge Functions, SDK and MCP server share it.
export * from "./errors.ts";
export * from "./limits.ts";
export * from "./pricing.ts";
export * from "./request.ts";
export * from "./run.ts";
export * from "./report.ts";
export * from "./markdown.ts";
export * from "./mcp.ts";

export const API_VERSION = "v1";
export const ENGINE_VERSION = "rabbithole-research/1.0.0";
