// A tiny typed client for the research API (/v1). The website is just another client: it calls the
// same routes as the SDK and MCP server, authenticated as the visitor's anonymous guest account.
// Written against packages/contracts so the merge can swap it for @rabbithole/sdk.
import type { AcceptResponse, ErrorCode, EventPage, Report, ResearchRequest, RunList, RunView, UsageSnapshot } from "../packages/contracts/src/index.ts";
import { ensureUser, supabase } from "./data";
import { type AgentAccess, apiBaseFrom } from "./runlogic";

/** Flip to "soon" to hide key management and show the section as a preview again. */
export const AGENT_ACCESS: AgentAccess = "alpha";

export const API_BASE = apiBaseFrom({ VITE_RH_API_URL: import.meta.env.VITE_RH_API_URL, VITE_SUPABASE_URL: import.meta.env.VITE_SUPABASE_URL });

export class ApiFailure extends Error {
  constructor(public code: ErrorCode | "network" | "no_session", message: string, public status = 0, public retryable = false, public details: Record<string, unknown> = {}) {
    super(message);
  }
}

/** The guest session's access token. Reads never create an account; only actions that need one do. */
async function token(create: boolean): Promise<string> {
  const s = create ? await ensureUser() : (await supabase.auth.getSession()).data.session;
  if (!s) throw new ApiFailure("no_session", create ? "Could not start a guest session. Check your connection and try again." : "No guest session yet.");
  return s.access_token;
}

async function call<T>(method: string, path: string, opts: { body?: unknown; idempotencyKey?: string; create?: boolean } = {}): Promise<T> {
  const headers: Record<string, string> = { Authorization: `Bearer ${await token(!!opts.create)}`, "X-Rabbithole-Client": "web" };
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  if (opts.idempotencyKey) headers["Idempotency-Key"] = opts.idempotencyKey;
  let r: Response;
  try {
    r = await fetch(`${API_BASE}${path}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  } catch {
    throw new ApiFailure("network", "Could not reach Rabbithole. Check your connection and try again.", 0, true);
  }
  const b = await r.json().catch(() => null);
  if (!r.ok) {
    const e = b?.error;
    if (e?.code) throw new ApiFailure(e.code, e.message ?? "Something went wrong.", r.status, !!e.retryable, e.details ?? {});
    throw new ApiFailure(r.status >= 500 ? "service_busy" : "internal_error", "Something went wrong. Try again.", r.status, r.status >= 500);
  }
  return b as T;
}

export type ApiKey = { id: string; prefix: string; name: string; created_at: string; last_used_at?: string | null };
export type NewApiKey = ApiKey & { key: string };
export type Result = { ready: true; report: Report; current_usage: UsageSnapshot } | { ready: false; poll_after_seconds: number };

const id = encodeURIComponent;
export const api = {
  createRun: (request: ResearchRequest, idempotencyKey: string) => call<AcceptResponse>("POST", "/v1/runs", { body: request, idempotencyKey, create: true }),
  listRuns: () => call<RunList>("GET", "/v1/runs"),
  getRun: (runId: string) => call<RunView>("GET", `/v1/runs/${id(runId)}`),
  events: (runId: string, after: number) => call<EventPage>("GET", `/v1/runs/${id(runId)}/events?after=${after}`),
  cancel: (runId: string) => call<RunView>("POST", `/v1/runs/${id(runId)}/cancel`),
  async result(runId: string): Promise<Result> {
    try {
      const b = await call<{ report: Report; current_usage: UsageSnapshot }>("GET", `/v1/runs/${id(runId)}/result`);
      return { ready: true, ...b };
    } catch (e) {
      if (e instanceof ApiFailure && e.code === "not_ready") return { ready: false, poll_after_seconds: Number(e.details.poll_after_seconds) || 3 };
      throw e;
    }
  },
  createKey: (name: string) => call<NewApiKey>("POST", "/v1/keys", { body: { name }, create: true }),
  listKeys: async () => { const b = await call<{ keys: ApiKey[] } | ApiKey[]>("GET", "/v1/keys"); return Array.isArray(b) ? b : b.keys ?? []; },
  revokeKey: (keyId: string) => call<unknown>("DELETE", `/v1/keys/${id(keyId)}`),
};
