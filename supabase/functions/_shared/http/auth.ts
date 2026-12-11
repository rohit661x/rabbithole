// Bearer authentication for the public API and the hosted MCP endpoint.
// Rule 1 of the architecture: the workspace comes from a verified credential, never from the request.
//   rh_live_...  an API key: sha-256 hex, looked up by the store (revoked keys resolve to nothing)
//   anything else  a Supabase user JWT from the website, verified by the injected verifier
import { type ApiError, apiError } from "../../../../packages/contracts/src/index.ts";
import type { RunStore } from "../execution/port.ts";

export const API_KEY_PREFIX = "rh_live_";
/** Characters of the raw key kept (and shown) so people can tell their keys apart. */
export const API_KEY_SHOWN_PREFIX = 12;

export interface Principal {
  workspace_id: string;
  kind: "api_key" | "user";
  user_id: string | null;
}

export interface AuthDeps {
  store: Pick<RunStore, "workspaceForUser" | "workspaceForApiKey">;
  /** Verifies a Supabase access token. Returns null when the token is invalid or expired; throws if the auth service is unreachable. */
  verifyJwt(token: string): Promise<{ id: string } | null>;
}

export type AuthResult = { ok: true; principal: Principal } | { ok: false; error: ApiError };

export async function sha256Hex(s: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A new raw key: rh_live_ + 32 random bytes as hex. Only its hash is ever stored. */
export function generateApiKey(): { key: string; prefix: string } {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const key = API_KEY_PREFIX + [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return { key, prefix: key.slice(0, API_KEY_SHOWN_PREFIX) };
}

export function bearerToken(req: Request): string | null {
  const h = req.headers.get("authorization");
  const m = h?.match(/^Bearer\s+(\S+)\s*$/i);
  return m ? m[1] : null;
}

const missing = () => apiError("unauthorized", "Send a credential: Authorization: Bearer <API key or access token>.");
const invalid = () => apiError("unauthorized", "The credential is invalid, expired or revoked.");

export async function authenticate(req: Request, deps: AuthDeps): Promise<AuthResult> {
  const token = bearerToken(req);
  if (!token) return { ok: false, error: missing() };
  if (token.startsWith(API_KEY_PREFIX)) {
    if (!/^rh_live_[0-9A-Za-z]{16,128}$/.test(token)) return { ok: false, error: invalid() };
    const workspace_id = await deps.store.workspaceForApiKey(await sha256Hex(token));
    return workspace_id ? { ok: true, principal: { workspace_id, kind: "api_key", user_id: null } } : { ok: false, error: invalid() };
  }
  let user: { id: string } | null;
  try {
    user = await deps.verifyJwt(token);
  } catch {
    return { ok: false, error: apiError("service_busy", "Could not verify the access token right now. Retry shortly.") };
  }
  if (!user?.id) return { ok: false, error: invalid() };
  const workspace_id = await deps.store.workspaceForUser(user.id);
  return { ok: true, principal: { workspace_id, kind: "user", user_id: user.id } };
}
