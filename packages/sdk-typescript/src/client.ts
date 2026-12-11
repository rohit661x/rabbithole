// @rabbithole/sdk: a small fetch-based client for the Rabbithole research API.
// Zero runtime dependencies. Runs in browsers, Node 18+, Deno and edge runtimes.
//
// Safety rules it keeps:
// - runs.create always sends an Idempotency-Key (generated if you pass none) and reuses it on its
//   own retries, so a transport failure can never start a second run.
// - Only errors the API marks retryable, and network failures, are retried, with backoff.
// - waitForResult only polls. It never starts a run, and when it stops it tells you the run_id.
import type {
  AcceptResponse,
  ApiErrorBody,
  EventPage,
  Report,
  ResearchRequest,
  RunList,
  RunView,
  UsageSnapshot,
} from "../../contracts/src/index.ts";
import { errorFromStatus, RabbitholeError } from "./errors.ts";

export const DEFAULT_BASE_URL = "https://vkgwylcynvnntirqfdbr.supabase.co/functions/v1/research-api";
export const SDK_VERSION = "0.1.0";

type Token = string | (() => string | null | undefined | Promise<string | null | undefined>);

export interface RabbitholeOptions {
  /** An API key (rh_live_...). In Node, defaults to process.env.RABBITHOLE_API_KEY. */
  apiKey?: string;
  /** A website session access token, or a function returning a fresh one. Used when apiKey is absent. */
  accessToken?: Token;
  baseUrl?: string;
  /** Reported to the API as X-Rabbithole-Client. Default "sdk". */
  client?: "sdk" | "web" | "mcp";
  fetch?: typeof fetch;
  /** Per-request timeout. Default 30 s. */
  timeoutMs?: number;
  /** Retries after the first attempt for retryable failures. Default 3. */
  maxRetries?: number;
  /** First backoff delay; doubles each retry (with jitter), capped at 8 s. Default 500 ms. */
  retryBaseDelayMs?: number;
}

export interface RunResult {
  /** The frozen report, with its usage snapshot at publication. */
  report: Report;
  /** Usage now; may differ from the snapshot while late calls are reconciled. */
  current_usage: UsageSnapshot;
}
export interface WaitResult extends RunResult {
  run: RunView;
}
export interface ApiKeyInfo {
  id: string;
  name: string;
  prefix: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}
export interface CreatedKey {
  id: string;
  name: string;
  prefix: string;
  created_at: string;
  /** The raw key. Shown once: store it now. */
  key: string;
}

export interface CreateOptions {
  /** Reuse the same key to retry the same operation. Generated when absent. */
  idempotencyKey?: string;
  signal?: AbortSignal;
}
export interface WaitOptions {
  /** Give up waiting (not the run) after this long. Default 30 minutes. */
  timeoutMs?: number;
  /** Called with the run after every poll. */
  onUpdate?: (run: RunView) => void;
  signal?: AbortSignal;
}

type RetryPolicy = "safe" | "never";
interface Req {
  method: "GET" | "POST" | "DELETE";
  path: string;
  body?: unknown;
  headers?: Record<string, string>;
  retry: RetryPolicy;
  as?: "json" | "text";
  signal?: AbortSignal;
}

export function newIdempotencyKey(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  const b = new Uint8Array(16);
  if (c?.getRandomValues) c.getRandomValues(b);
  else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const aborted = (runId?: string) => new RabbitholeError({ code: "aborted", message: "The operation was aborted.", runId });

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(aborted());
    const t = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(t); reject(aborted()); };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function envApiKey(): string | undefined {
  try {
    return (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.RABBITHOLE_API_KEY || undefined;
  } catch {
    return undefined;
  }
}

const id = (runId: string) => encodeURIComponent(runId);

export class Rabbithole {
  readonly runs: Runs;
  readonly keys: Keys;
  readonly baseUrl: string;
  #apiKey: string | undefined;
  #accessToken: Token | undefined;
  #client: string;
  #fetch: typeof fetch;
  #timeoutMs: number;
  #maxRetries: number;
  #baseDelay: number;

  constructor(opts: RabbitholeOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.#apiKey = opts.apiKey ?? (opts.accessToken ? undefined : envApiKey());
    this.#accessToken = opts.accessToken;
    this.#client = opts.client ?? "sdk";
    const f = opts.fetch ?? (globalThis as { fetch?: typeof fetch }).fetch;
    if (!f) throw new Error("No fetch implementation: pass options.fetch (Node 18+, Deno and browsers have one built in).");
    this.#fetch = (input, init) => f(input, init); // unbound call: browsers reject fetch with a foreign `this`
    this.#timeoutMs = opts.timeoutMs ?? 30_000;
    this.#maxRetries = opts.maxRetries ?? 3;
    this.#baseDelay = opts.retryBaseDelayMs ?? 500;
    this.runs = new Runs(this);
    this.keys = new Keys(this);
  }

  async #authorization(): Promise<string> {
    let token: string | null | undefined = this.#apiKey;
    if (!token && this.#accessToken) token = typeof this.#accessToken === "function" ? await this.#accessToken() : this.#accessToken;
    if (!token) {
      throw new RabbitholeError({ code: "unauthorized", message: "No credential: pass apiKey (or set RABBITHOLE_API_KEY) or accessToken.", retryable: false });
    }
    return `Bearer ${token}`;
  }

  #delay(attempt: number, retryAfter: string | null): number {
    const ra = retryAfter !== null ? Number(retryAfter) : NaN;
    if (Number.isFinite(ra) && ra >= 0) return Math.min(ra * 1000, 60_000);
    const d = Math.min(this.#baseDelay * 2 ** attempt, 8_000);
    return d * (0.75 + Math.random() / 2);
  }

  async #once(r: Req): Promise<Response> {
    const ctrl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, this.#timeoutMs);
    const onAbort = () => ctrl.abort();
    if (r.signal?.aborted) throw aborted();
    r.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const headers: Record<string, string> = {
        Authorization: await this.#authorization(),
        "X-Rabbithole-Client": this.#client,
        Accept: r.as === "text" ? "text/markdown, application/json" : "application/json",
        ...r.headers,
      };
      if (r.body !== undefined) headers["Content-Type"] = "application/json";
      return await this.#fetch(`${this.baseUrl}${r.path}`, {
        method: r.method,
        headers,
        body: r.body === undefined ? undefined : JSON.stringify(r.body),
        signal: ctrl.signal,
      });
    } catch (e) {
      if (e instanceof RabbitholeError) throw e;
      if (r.signal?.aborted) throw aborted();
      if (timedOut) throw new RabbitholeError({ code: "request_timeout", message: `No answer within ${this.#timeoutMs} ms.`, retryable: true, cause: e });
      throw new RabbitholeError({ code: "network_error", message: `Network error: ${(e as Error)?.message ?? String(e)}`, retryable: true, cause: e });
    } finally {
      clearTimeout(timer);
      r.signal?.removeEventListener("abort", onAbort);
    }
  }

  /** @internal Shared by the resource classes. */
  async request<T>(r: Req): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.#once(r);
      } catch (e) {
        const err = e as RabbitholeError;
        if (r.retry === "safe" && err.retryable && attempt < this.#maxRetries) {
          await sleep(this.#delay(attempt, null), r.signal);
          continue;
        }
        throw err;
      }
      if (res.ok) {
        const text = await res.text();
        if (r.as === "text") return text as T;
        try {
          return JSON.parse(text) as T;
        } catch {
          throw new RabbitholeError({ code: "invalid_response", message: `Expected JSON from ${r.method} ${r.path}.`, status: res.status });
        }
      }
      const text = await res.text().catch(() => "");
      let err: RabbitholeError;
      try {
        const body = JSON.parse(text) as ApiErrorBody;
        err = body?.error?.code ? RabbitholeError.fromApi(body.error, res.status) : errorFromStatus(res.status, text);
      } catch {
        err = errorFromStatus(res.status, text);
      }
      // not_ready is "retryable" in the sense of "ask again later"; polling is the caller's (or waitForResult's) job.
      if (r.retry === "safe" && err.retryable && err.code !== "not_ready" && attempt < this.#maxRetries) {
        await sleep(this.#delay(attempt, res.headers.get("retry-after")), r.signal);
        continue;
      }
      throw err;
    }
  }
}

const withRun = <T>(runId: string, p: Promise<T>): Promise<T> =>
  p.catch((e) => {
    if (e instanceof RabbitholeError && !e.runId) e.runId = runId;
    throw e;
  });

export class Runs {
  #c: Rabbithole;
  constructor(c: Rabbithole) {
    this.#c = c;
  }

  /** Start a run. Safe to call again with the same idempotencyKey: you get the same run back (created: false). */
  async create(request: ResearchRequest, opts: CreateOptions = {}): Promise<AcceptResponse> {
    const key = opts.idempotencyKey ?? newIdempotencyKey();
    try {
      return await this.#c.request<AcceptResponse>({ method: "POST", path: "/v1/runs", body: request, headers: { "Idempotency-Key": key }, retry: "safe", signal: opts.signal });
    } catch (e) {
      if (e instanceof RabbitholeError) e.idempotencyKey = key;
      throw e;
    }
  }

  get(runId: string, opts: { signal?: AbortSignal } = {}): Promise<RunView> {
    return withRun(runId, this.#c.request<RunView>({ method: "GET", path: `/v1/runs/${id(runId)}`, retry: "safe", signal: opts.signal }));
  }

  /** The report of a finished run. Throws not_ready (with details.poll_after_seconds) while it is running. */
  result(runId: string, opts?: { format?: "json"; signal?: AbortSignal }): Promise<RunResult>;
  result(runId: string, opts: { format: "markdown"; signal?: AbortSignal }): Promise<string>;
  result(runId: string, opts: { format?: "json" | "markdown"; signal?: AbortSignal } = {}): Promise<RunResult | string> {
    const md = opts.format === "markdown";
    return withRun(runId, this.#c.request<RunResult | string>({
      method: "GET",
      path: `/v1/runs/${id(runId)}/result${md ? "?format=markdown" : ""}`,
      retry: "safe",
      as: md ? "text" : "json",
      signal: opts.signal,
    }));
  }

  /** The report as Markdown, rendered by the service from the same report object. */
  markdown(runId: string, opts: { signal?: AbortSignal } = {}): Promise<string> {
    return withRun(runId, this.#c.request<string>({ method: "GET", path: `/v1/runs/${id(runId)}/report.md`, retry: "safe", as: "text", signal: opts.signal }));
  }

  events(runId: string, opts: { after?: number; limit?: number; signal?: AbortSignal } = {}): Promise<EventPage> {
    const q = new URLSearchParams();
    if (opts.after !== undefined) q.set("after", String(opts.after));
    if (opts.limit !== undefined) q.set("limit", String(opts.limit));
    const qs = q.toString();
    return withRun(runId, this.#c.request<EventPage>({ method: "GET", path: `/v1/runs/${id(runId)}/events${qs ? `?${qs}` : ""}`, retry: "safe", signal: opts.signal }));
  }

  list(opts: { limit?: number; cursor?: string | null; signal?: AbortSignal } = {}): Promise<RunList> {
    const q = new URLSearchParams();
    if (opts.limit !== undefined) q.set("limit", String(opts.limit));
    if (opts.cursor) q.set("cursor", opts.cursor);
    const qs = q.toString();
    return this.#c.request<RunList>({ method: "GET", path: `/v1/runs${qs ? `?${qs}` : ""}`, retry: "safe", signal: opts.signal });
  }

  /** Idempotent: cancelling twice, or cancelling a finished run, returns the run as it is. */
  cancel(runId: string, opts: { signal?: AbortSignal } = {}): Promise<RunView> {
    return withRun(runId, this.#c.request<RunView>({ method: "POST", path: `/v1/runs/${id(runId)}/cancel`, retry: "safe", signal: opts.signal }));
  }

  /**
   * Poll until the run is finished, then return its report. Honours poll_after_seconds.
   * Never starts a run. On timeout it throws wait_timeout with runId set; the run keeps going and
   * you can call waitForResult(runId) again. Transient failures while polling are ridden out.
   */
  async waitForResult(runId: string, opts: WaitOptions = {}): Promise<WaitResult> {
    const timeoutMs = opts.timeoutMs ?? 30 * 60_000;
    const deadline = Date.now() + timeoutMs;
    let delay = 1_000;
    let failures = 0;
    let last: RunView | null = null;
    for (;;) {
      if (opts.signal?.aborted) throw aborted(runId);
      let view: RunView | null = null;
      try {
        view = await this.get(runId, { signal: opts.signal });
      } catch (e) {
        if (!(e instanceof RabbitholeError) || !e.retryable || e.code === "aborted") throw e;
      }
      if (view) {
        last = view;
        opts.onUpdate?.(view);
        if (view.poll_after_seconds === null) {
          try {
            const r = await this.result(runId, { signal: opts.signal });
            return { run: view, report: r.report, current_usage: r.current_usage };
          } catch (e) {
            if (!(e instanceof RabbitholeError) || !e.retryable || e.code === "aborted") throw e;
          }
        }
        failures = 0;
        delay = Math.min(Math.max((view.poll_after_seconds ?? 2) * 1000, 1_000), 30_000);
      } else {
        // The request already retried internally; back off further before the next poll.
        delay = Math.min(1_000 * 2 ** failures++, 30_000);
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new RabbitholeError({
          code: "wait_timeout",
          message: `Stopped waiting after ${Math.round(timeoutMs / 1000)} s. The run continues; call waitForResult("${runId}") or runs.get("${runId}") to resume.`,
          retryable: true,
          runId,
          details: { run_id: runId, status: last?.status ?? null, phase: last?.phase ?? null },
        });
      }
      try {
        await sleep(Math.min(delay, remaining), opts.signal);
      } catch {
        throw aborted(runId);
      }
    }
  }
}

export class Keys {
  #c: Rabbithole;
  constructor(c: Rabbithole) {
    this.#c = c;
  }
  /** Website sessions only. The raw key is in the response once; it is never retrievable again. Not retried. */
  create(opts: { name?: string } = {}): Promise<CreatedKey> {
    return this.#c.request<CreatedKey>({ method: "POST", path: "/v1/keys", body: opts.name === undefined ? {} : { name: opts.name }, retry: "never" });
  }
  list(): Promise<{ keys: ApiKeyInfo[] }> {
    return this.#c.request<{ keys: ApiKeyInfo[] }>({ method: "GET", path: "/v1/keys", retry: "safe" });
  }
  revoke(keyId: string): Promise<{ id: string; revoked: true }> {
    return this.#c.request<{ id: string; revoked: true }>({ method: "DELETE", path: `/v1/keys/${encodeURIComponent(keyId)}`, retry: "never" });
  }
}
