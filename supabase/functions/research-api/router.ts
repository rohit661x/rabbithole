// research-api: the one authenticated HTTP surface for runs, keys and the hosted MCP endpoint.
// Pure: handle(req, deps) takes a Request and returns a Response, with the store, the JWT
// verifier and the worker wake-up injected, so Node tests drive it with fakes and Deno serves it.
import { API_VERSION, apiError, ENGINE_VERSION, renderReportMarkdown } from "../../../packages/contracts/src/index.ts";
import { type AuthDeps, authenticate, type Principal } from "../_shared/http/auth.ts";
import { errorResponse, fail, json, preflight, text } from "../_shared/http/http.ts";
import { handleMcpPost, mcpMethodNotAllowed, serviceBackend } from "./mcp.ts";
import { OPENAPI } from "./openapi.ts";
import * as svc from "./service.ts";
import { DEFAULT_WEB_URL, type LinkBases } from "./views.ts";

export interface Deps extends svc.ServiceDeps {
  verifyJwt: AuthDeps["verifyJwt"];
  /** Public base URL of this API (RH_API_URL). Derived from the request when absent. */
  apiBaseUrl?: string;
  /** Website origin for links.web (RH_WEB_URL). */
  webUrl?: string;
}

const MAX_BODY_BYTES = 64 * 1024;
const trimSlash = (s: string) => s.replace(/\/+$/, "");

/**
 * Supabase forwards the full path (/research-api/v1/runs); a Vercel rewrite may forward /api/v1/runs;
 * local serving may include /functions/v1. Returns the route ("/v1/runs") and the stripped prefix.
 */
export function splitPath(pathname: string): { route: string; prefix: string } {
  let p = pathname.replace(/\/{2,}/g, "/");
  let prefix = "";
  const fn = p.match(/^\/functions\/v1(?=\/)/);
  if (fn) { prefix += fn[0]; p = p.slice(fn[0].length); }
  // The function name, then (defensively) an /api segment a proxy may have kept: /research-api/api/v1/...
  for (const seg of [/^\/research-api(?=\/|$)/, /^\/api(?=\/|$)/]) {
    const m = p.match(seg);
    if (m) { prefix += m[0]; p = p.slice(m[0].length); }
  }
  p = p.replace(/\/+$/, "");
  return { route: p || "/", prefix };
}

/** The public base URL the caller used, so links in responses work from where they called. */
export function publicBase(req: Request, prefix: string, deps: Pick<Deps, "apiBaseUrl">): string {
  if (deps.apiBaseUrl) return trimSlash(deps.apiBaseUrl);
  const url = new URL(req.url);
  const host = req.headers.get("x-forwarded-host")?.split(",")[0].trim() || url.host;
  let proto = req.headers.get("x-forwarded-proto")?.split(",")[0].trim() || url.protocol.replace(":", "");
  if (/\.supabase\.co$/.test(host)) {
    // On a Supabase host the only public path to this function is /functions/v1/research-api,
    // whatever path the runtime hands us.
    proto = "https";
    prefix = "/functions/v1/research-api";
  }
  return `${proto}://${host}${prefix}`;
}

async function readBody(req: Request): Promise<{ ok: true; text: string } | { ok: false; res: Response }> {
  const len = Number(req.headers.get("content-length") ?? "0");
  if (len > MAX_BODY_BYTES) return { ok: false, res: fail("invalid_request", `The body is larger than ${MAX_BODY_BYTES} bytes.`) };
  const t = await req.text();
  if (t.length > MAX_BODY_BYTES) return { ok: false, res: fail("invalid_request", `The body is larger than ${MAX_BODY_BYTES} bytes.`) };
  return { ok: true, text: t };
}

async function readJson(req: Request, allowEmpty = false): Promise<{ ok: true; value: unknown } | { ok: false; res: Response }> {
  const b = await readBody(req);
  if (!b.ok) return b;
  if (!b.text.trim()) return allowEmpty ? { ok: true, value: undefined } : { ok: false, res: fail("invalid_request", "The body must be a JSON object.") };
  try {
    return { ok: true, value: JSON.parse(b.text) };
  } catch {
    return { ok: false, res: fail("invalid_request", "The body is not valid JSON.") };
  }
}

function intParam(u: URL, name: string, dflt: number, min: number, max: number): { ok: true; value: number } | { ok: false; res: Response } {
  const raw = u.searchParams.get(name);
  if (raw === null || raw === "") return { ok: true, value: dflt };
  if (!/^\d+$/.test(raw)) return { ok: false, res: fail("invalid_request", `${name} must be a whole number.`) };
  const n = Number(raw);
  if (n < min || n > max) return { ok: false, res: fail("invalid_request", `${name} must be between ${min} and ${max}.`) };
  return { ok: true, value: n };
}

const send = <T>(r: svc.Out<T>, status = 200): Response => (r.ok ? json(r.value, status) : errorResponse(r.error));

function methodNotAllowed(method: string, allow: string[]): Response {
  return errorResponse(apiError("invalid_request", `${method} is not allowed here. Allowed: ${allow.join(", ")}.`), { status: 405, headers: { Allow: allow.join(", ") } });
}

type Handler = (a: { req: Request; url: URL; ctx: svc.Ctx; principal: Principal; params: string[] }) => Promise<Response>;
interface Route { pattern: RegExp; methods: Record<string, Handler> }

const ID = "([^/]+)";
const ROUTES: Route[] = [
  {
    pattern: /^\/v1\/runs$/,
    methods: {
      POST: async ({ req, ctx }) => {
        const client = svc.parseClient(req.headers.get("x-rabbithole-client"));
        if (!client) return fail("invalid_request", "X-Rabbithole-Client must be one of web, sdk, mcp, api.");
        const body = await readJson(req);
        if (!body.ok) return body.res;
        return send(await svc.createRun(ctx, body.value, req.headers.get("idempotency-key"), client), 202);
      },
      GET: async ({ url, ctx }) => {
        const limit = intParam(url, "limit", 20, 1, 100);
        if (!limit.ok) return limit.res;
        const cursor = url.searchParams.get("cursor") || null;
        if (cursor && !svc.UUID_RE.test(cursor)) return fail("invalid_request", "cursor must be the next_cursor from a previous page.");
        return send(await svc.listRuns(ctx, limit.value, cursor));
      },
    },
  },
  { pattern: new RegExp(`^/v1/runs/${ID}$`), methods: { GET: async ({ ctx, params }) => send(await svc.getRunView(ctx, params[0])) } },
  {
    pattern: new RegExp(`^/v1/runs/${ID}/result$`),
    methods: {
      GET: async ({ url, ctx, params }) => {
        const format = url.searchParams.get("format") ?? "json";
        if (format !== "json" && format !== "markdown") return fail("invalid_request", "format must be json or markdown.");
        const r = await svc.getResult(ctx, params[0]);
        if (!r.ok) return errorResponse(r.error);
        if (format === "markdown") return text(renderReportMarkdown(r.value.report), "text/markdown; charset=utf-8");
        return json({ report: r.value.report, current_usage: r.value.current_usage });
      },
    },
  },
  {
    pattern: new RegExp(`^/v1/runs/${ID}/report\\.md$`),
    methods: {
      GET: async ({ ctx, params }) => {
        const r = await svc.getResult(ctx, params[0]);
        return r.ok ? text(renderReportMarkdown(r.value.report), "text/markdown; charset=utf-8") : errorResponse(r.error);
      },
    },
  },
  {
    pattern: new RegExp(`^/v1/runs/${ID}/events$`),
    methods: {
      GET: async ({ url, ctx, params }) => {
        const after = intParam(url, "after", 0, 0, Number.MAX_SAFE_INTEGER);
        if (!after.ok) return after.res;
        const limit = intParam(url, "limit", 100, 1, 500);
        if (!limit.ok) return limit.res;
        return send(await svc.listEvents(ctx, params[0], after.value, limit.value));
      },
    },
  },
  { pattern: new RegExp(`^/v1/runs/${ID}/cancel$`), methods: { POST: async ({ ctx, params }) => send(await svc.cancelRun(ctx, params[0])) } },
  {
    pattern: /^\/v1\/keys$/,
    methods: {
      POST: async ({ req, ctx, principal }) => {
        if (principal.kind !== "user") return keysNeedUser();
        const body = await readJson(req, true);
        if (!body.ok) return body.res;
        return send(await svc.createKey(ctx, body.value), 201);
      },
      GET: async ({ ctx, principal }) => (principal.kind !== "user" ? keysNeedUser() : send(await svc.listKeys(ctx))),
    },
  },
  {
    pattern: new RegExp(`^/v1/keys/${ID}$`),
    methods: { DELETE: async ({ ctx, principal, params }) => (principal.kind !== "user" ? keysNeedUser() : send(await svc.revokeKey(ctx, params[0]))) },
  },
];

const keysNeedUser = () => fail("unauthorized", "API keys are managed from the website while signed in. An API key cannot create, list or revoke keys.");

export async function handle(req: Request, deps: Deps): Promise<Response> {
  try {
    return await route(req, deps);
  } catch (e) {
    console.error("research-api error", e);
    return fail("internal_error", "Something went wrong on our side. It is safe to retry; reuse the same Idempotency-Key when creating a run.");
  }
}

async function route(req: Request, deps: Deps): Promise<Response> {
  const url = new URL(req.url);
  const { route: path, prefix } = splitPath(url.pathname);
  const method = req.method.toUpperCase();
  if (method === "OPTIONS") return preflight();

  // Public, unauthenticated
  if (path === "/v1/health" || path === "/health") {
    return method === "GET" ? json({ ok: true, api_version: API_VERSION, engine: ENGINE_VERSION }) : methodNotAllowed(method, ["GET"]);
  }
  if (path === "/openapi.json" || path === "/v1/openapi.json") {
    if (method !== "GET") return methodNotAllowed(method, ["GET"]);
    const base = publicBase(req, prefix, deps);
    return json({ ...OPENAPI, servers: [{ url: base, description: "This deployment" }, ...OPENAPI.servers.filter((s) => s.url !== base)] });
  }

  const isMcp = path === "/mcp";
  let handler: Handler | undefined;
  let params: string[] = [];
  if (!isMcp) {
    const r = ROUTES.find((x) => x.pattern.test(path));
    if (!r) return fail("not_found", `No route ${method} ${path}. See ${publicBase(req, prefix, deps)}/openapi.json.`);
    handler = r.methods[method];
    if (!handler) return methodNotAllowed(method, Object.keys(r.methods));
    params = (path.match(r.pattern) ?? []).slice(1).map((s) => {
      try { return decodeURIComponent(s); } catch { return s; }
    });
  } else if (method !== "POST") {
    return mcpMethodNotAllowed(method);
  }

  const auth = await authenticate(req, deps);
  if (!auth.ok) return errorResponse(auth.error, auth.error.code === "unauthorized" ? { headers: { "WWW-Authenticate": 'Bearer realm="rabbithole"' } } : {});
  const links: LinkBases = { apiBase: publicBase(req, prefix, deps), webBase: trimSlash(deps.webUrl || DEFAULT_WEB_URL) };
  const ctx: svc.Ctx = { deps, workspace_id: auth.principal.workspace_id, links };

  if (isMcp) {
    const body = await readBody(req);
    if (!body.ok) return body.res;
    return handleMcpPost(body.text, serviceBackend(ctx));
  }
  return handler!({ req, url, ctx, principal: auth.principal, params });
}
