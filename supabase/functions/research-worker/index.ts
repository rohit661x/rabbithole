// research-worker: the private worker entry point (verify_jwt = false; it checks x-worker-secret).
// Woken by the pg_cron tick and by itself. This is the only file in the research path that reads
// Deno.env; everything it builds is injected into the runtime-neutral research core.
import { createSupabaseStore } from "../_shared/execution/supabase_store.ts";
import { createOpenAIModel, pricesFromEnv } from "../_shared/research/model.ts";
import { createSearchClient, createSources } from "../_shared/research/sources.ts";
import type { Deps, Logger } from "../_shared/research/types.ts";
import { createWorkerHandler } from "./handler.ts";

const env = (k: string) => Deno.env.get(k) ?? "";
const doFetch = (url: string, init?: RequestInit) => fetch(url, init);

const line = (level: string) => (msg: string, data?: Record<string, unknown>) =>
  console[level === "error" ? "error" : level === "warn" ? "warn" : "log"](JSON.stringify({ level, msg, ...data }));
const log: Logger = { info: line("info"), warn: line("warn"), error: line("error") };

const deps: Deps = {
  store: createSupabaseStore(), // reads SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY
  model: createOpenAIModel({ apiKey: env("OPENAI_API_KEY"), model: env("OPENAI_MODEL"), modelBig: env("OPENAI_MODEL_BIG"), fetch: doFetch }),
  search: createSearchClient(createSources({ env: (k) => Deno.env.get(k), fetch: doFetch })),
  now: () => new Date(),
  log,
  prices: pricesFromEnv((k) => Deno.env.get(k)),
};

// deno-lint-ignore no-explicit-any
const runtime = (globalThis as any).EdgeRuntime;

Deno.serve(createWorkerHandler({
  deps,
  secret: env("RH_WORKER_SECRET"),
  selfUrl: `${env("SUPABASE_URL")}/functions/v1/research-worker`,
  fetch: doFetch,
  waitUntil: (p) => runtime?.waitUntil ? runtime.waitUntil(p) : void p,
}));
