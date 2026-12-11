// Drives the pure router with a fake store and a fake JWT verifier.
import { type Deps, handle } from "../../supabase/functions/research-api/router.ts";
import { sha256Hex } from "../../supabase/functions/_shared/http/auth.ts";
import { FakeStore } from "./fake_store.ts";

export const BASE = "https://vkgwylcynvnntirqfdbr.supabase.co";
export const ALICE_KEY = "rh_live_" + "a".repeat(64);
export const BOB_KEY = "rh_live_" + "b".repeat(64);

export async function setup(over: Partial<Deps> = {}) {
  const store = new FakeStore();
  store.apiKeyWorkspaces.set(await sha256Hex(ALICE_KEY), await store.workspaceForUser("alice"));
  store.apiKeyWorkspaces.set(await sha256Hex(BOB_KEY), await store.workspaceForUser("bob"));
  let wakes = 0;
  const deps: Deps = {
    store,
    verifyJwt: async (t) => {
      if (t === "jwt-down") throw new Error("auth unreachable");
      const m = t.match(/^jwt-(\w+)$/);
      return m ? { id: m[1] } : null;
    },
    wakeWorker: async () => { wakes++; },
    ...over,
  };
  const call = async (method: string, path: string, o: { token?: string | null; body?: unknown; headers?: Record<string, string>; raw?: string } = {}) => {
    const headers: Record<string, string> = { ...o.headers };
    const token = o.token === undefined ? ALICE_KEY : o.token;
    if (token) headers.Authorization = `Bearer ${token}`;
    if (o.body !== undefined || o.raw !== undefined) headers["Content-Type"] = "application/json";
    const res = await handle(new Request(`${BASE}${path}`, { method, headers, body: o.raw ?? (o.body === undefined ? undefined : JSON.stringify(o.body)) }), deps);
    const text = await res.text();
    let body: any = text;
    try { body = JSON.parse(text); } catch { /* markdown or empty */ }
    return { status: res.status, headers: res.headers, body, text };
  };
  return { store, deps, call, wakes: () => wakes };
}
