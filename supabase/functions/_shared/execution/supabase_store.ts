// RunStore for the Edge Functions: the rh_* Postgres functions called through supabase-js with the
// service role key. Never hand this client to anything that serves a customer credential.
import { createClient } from "npm:@supabase/supabase-js@2";
import { rpcStore, type Rpc } from "./rpc_store.ts";
import type { RunStore } from "./port.ts";

/** A database error from an rh_* call, with the Postgres code (e.g. "P0001", "23505") preserved. */
export class StoreError extends Error {
  code: string;
  details: string | null;
  hint: string | null;
  constructor(fn: string, e: { message: string; code?: string; details?: string | null; hint?: string | null }) {
    super(`${fn}: ${e.message}`);
    this.name = "StoreError";
    this.code = e.code ?? "";
    this.details = e.details ?? null;
    this.hint = e.hint ?? null;
  }
}

export function supabaseStore(
  url = Deno.env.get("SUPABASE_URL"),
  serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"),
): RunStore {
  if (!url || !serviceKey) throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set");
  const client = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const rpc: Rpc = async (fn, args) => {
    const { data, error } = await client.rpc(fn, args);
    if (error) throw new StoreError(fn, error);
    return data;
  };
  return rpcStore(rpc);
}
