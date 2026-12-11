// research-api Edge Function (verify_jwt = false: it authenticates every request itself).
// Wires the pure router to Postgres, Supabase Auth and the research worker. See router.ts.
//
// Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (provided by Supabase), RH_WORKER_SECRET (wakes the
// worker), optional RH_WEB_URL (links.web), optional RH_API_URL (public base for links).
import { createClient } from "npm:@supabase/supabase-js@2";
import { createSupabaseStore } from "../_shared/execution/supabase_store.ts";
import { handle } from "./router.ts";

const env = (k: string) => Deno.env.get(k) ?? "";
const auth = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), {
  auth: { persistSession: false, autoRefreshToken: false },
});
const store = createSupabaseStore();

// deno-lint-ignore no-explicit-any
const edge = (globalThis as any).EdgeRuntime as { waitUntil?: (p: Promise<unknown>) => void } | undefined;

async function verifyJwt(token: string): Promise<{ id: string } | null> {
  const { data, error } = await auth.auth.getUser(token);
  if (error) {
    // 4xx: the token is bad. Anything else: Auth is unavailable, which is not the caller's fault.
    const status = (error as { status?: number }).status ?? 0;
    if (status >= 400 && status < 500) return null;
    throw error;
  }
  return data.user ? { id: data.user.id } : null;
}

async function wakeWorker(): Promise<void> {
  const secret = env("RH_WORKER_SECRET");
  if (!secret) return; // the pg_cron tick still picks the run up within ~10 s
  const r = await fetch(`${env("SUPABASE_URL")}/functions/v1/research-worker`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-worker-secret": secret },
    body: "{}",
    signal: AbortSignal.timeout(5000),
  });
  await r.body?.cancel();
}

Deno.serve((req) =>
  handle(req, {
    store,
    verifyJwt,
    wakeWorker,
    waitUntil: edge?.waitUntil ? (p) => edge.waitUntil!(p) : undefined,
    webUrl: env("RH_WEB_URL") || undefined,
    apiBaseUrl: env("RH_API_URL") || undefined,
  })
);
