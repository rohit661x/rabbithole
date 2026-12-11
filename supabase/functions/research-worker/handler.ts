// The research worker's request handler, separate from the Deno entry so it can be tested in Node.
// One invocation claims one job, runs its stage in the background, heartbeats its lease, and then
// wakes the worker again for the work it enqueued.
import { SERVICE_DEFAULTS } from "../../../packages/contracts/src/index.ts";
import type { ClaimedJob, Fence, RunStore } from "../_shared/execution/port.ts";
import { executeJob } from "../_shared/research/run_job.ts";
import type { Deps } from "../_shared/research/types.ts";

export interface WorkerOptions {
  /** Everything a stage needs; its store is wrapped per job to count enqueued work. */
  deps: Deps;
  /** RH_WORKER_SECRET. Empty means every request is refused. */
  secret: string;
  /** This function's own URL, for waking the next worker. */
  selfUrl: string;
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  /** EdgeRuntime.waitUntil: keeps the invocation alive after the response. */
  waitUntil: (p: Promise<unknown>) => void;
  lease_seconds?: number;
  heartbeat_ms?: number;
  max_wakes?: number;
}

/** Compare secrets in time independent of where they differ. */
export function safeEqual(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });

/** Wrap the store so we know how much runnable work a job enqueued. Every other method passes through. */
function counting(store: RunStore) {
  const seen = { enqueued: 0 };
  const complete: RunStore["complete"] = async (f, c) => {
    const ok = await store.complete(f, c);
    if (ok) seen.enqueued += (c.enqueue ?? []).length;
    return ok;
  };
  const requestStop: RunStore["requestStop"] = async (run_id, reason, f) => {
    await store.requestStop(run_id, reason, f);
    seen.enqueued += 1; // the assemble job it enqueues
  };
  const wrapped = new Proxy(store, {
    get(target, prop) {
      if (prop === "complete") return complete;
      if (prop === "requestStop") return requestStop;
      const v = Reflect.get(target, prop, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  return { wrapped, seen };
}

export function createWorkerHandler(o: WorkerOptions): (req: Request) => Promise<Response> {
  const lease = o.lease_seconds ?? SERVICE_DEFAULTS.lease_seconds;
  const beatEvery = o.heartbeat_ms ?? Math.floor((lease * 1000) / 3);
  const log = o.deps.log;

  const wake = (n: number) => {
    for (let i = 0; i < Math.min(n, o.max_wakes ?? 4); i++) {
      // Fire and forget: the scheduler tick picks up anything a lost wake leaves behind.
      o.fetch(o.selfUrl, { method: "POST", headers: { "Content-Type": "application/json", "x-worker-secret": o.secret }, body: "{}", signal: AbortSignal.timeout(10_000) })
        .then((r) => r.body?.cancel())
        .catch((e) => log.warn("wake failed", { error: String(e) }));
    }
  };

  async function work(job: ClaimedJob) {
    const fence: Fence = { job_id: job.id, attempt: job.attempt };
    const { wrapped, seen } = counting(o.deps.store);
    const timer = setInterval(() => {
      o.deps.store.heartbeat(fence, lease)
        .then((ok) => { if (!ok) log.warn("lease lost", { job: job.key, run_id: job.run_id }); })
        .catch((e) => log.warn("heartbeat failed", { error: String(e) }));
    }, beatEvery);
    try {
      const r = await executeJob(job, { ...o.deps, store: wrapped });
      log.info("job finished", { job: job.key, run_id: job.run_id, attempt: job.attempt, result: r });
      if (r === "retrying") seen.enqueued += 1;
    } catch (e) {
      // executeJob already reports stage errors; this is the store itself failing.
      log.error("job crashed", { job: job.key, run_id: job.run_id, error: String(e) });
    } finally {
      clearInterval(timer);
    }
    // A finished sibling may also have opened a gate we cannot see, so wake at least once unless the run is done.
    wake(Math.max(seen.enqueued, job.kind === "assemble" ? 0 : 1));
  }

  return async (req: Request) => {
    if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
    if (!o.secret || !safeEqual(req.headers.get("x-worker-secret") ?? "", o.secret)) return json({ error: "not allowed" }, 403);
    const body = await req.json().catch(() => ({}));
    const id = typeof body?.job_id === "string" ? body.job_id : null;
    const jobs = id ? [await o.deps.store.claimOne(id, lease)].filter((j): j is ClaimedJob => !!j) : await o.deps.store.claim(1, lease);
    for (const job of jobs) o.waitUntil(work(job));
    return json({ claimed: jobs.map((j) => ({ job_id: j.id, key: j.key, attempt: j.attempt })) }, 202);
  };
}
