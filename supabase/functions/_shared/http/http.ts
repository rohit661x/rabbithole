// Response helpers shared by the public Edge Functions. Every error has one shape,
// { error: { code, message, retryable, details? } }, and the status that httpStatusFor gives it.
// Pure: no Deno or Node globals beyond Request/Response, so Node tests can drive it.
import { type ApiError, apiError, type ErrorCode, httpStatusFor } from "../../../../packages/contracts/src/index.ts";

/** Any origin may call the API with a bearer credential. Nothing sensitive is exposed to scripts. */
export const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "authorization, content-type, idempotency-key, x-rabbithole-client, x-client-info, apikey, mcp-protocol-version, last-event-id",
  "Access-Control-Expose-Headers": "retry-after",
  "Access-Control-Max-Age": "86400",
};

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
  });
}

export function text(body: string, contentType: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { ...CORS_HEADERS, "Content-Type": contentType, "Cache-Control": "no-store", ...headers } });
}

/** An error response. `status` overrides httpStatusFor only for transport-level cases (405). */
export function errorResponse(err: ApiError, opts: { status?: number; headers?: Record<string, string> } = {}): Response {
  const headers: Record<string, string> = { ...opts.headers };
  const poll = err.details?.poll_after_seconds;
  if ((err.code === "not_ready" || err.code === "rate_limited") && typeof poll === "number") headers["Retry-After"] = String(poll);
  return json({ error: err }, opts.status ?? httpStatusFor(err.code), headers);
}

export const fail = (code: ErrorCode, message: string, details?: Record<string, unknown>): Response =>
  errorResponse(apiError(code, message, details));

export const preflight = (): Response => new Response(null, { status: 204, headers: CORS_HEADERS });
