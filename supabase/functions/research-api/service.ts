// The research service: what every interface does, without HTTP. The /v1 routes and the hosted
// MCP tools both call these functions, so the two can never disagree about semantics.
// Each function is scoped by the caller's verified workspace and returns a typed outcome instead
// of throwing for anything the caller caused. Store failures do throw; the router maps them to 500.
import {
  type AcceptResponse,
  type ApiError,
  apiError,
  CLIENTS,
  type ClientKind,
  type EventPage,
  isTerminal,
  type Report,
  requestHash,
  type RunList,
  type RunView,
  type UsageSnapshot,
  validateRequest,
} from "../../../packages/contracts/src/index.ts";
import type { RunStore } from "../_shared/execution/port.ts";
import { generateApiKey, sha256Hex } from "../_shared/http/auth.ts";
import { type LinkBases, pollAfter, toAccept, toListItem, toRunView, usageSnapshot } from "./views.ts";

export type Out<T> = { ok: true; value: T } | { ok: false; error: ApiError };
const ok = <T>(value: T): Out<T> => ({ ok: true, value });
const err = <T>(error: ApiError): Out<T> => ({ ok: false, error });

export interface ServiceDeps {
  store: RunStore;
  /** Wake the research worker. Fire-and-forget: the pg_cron tick picks the run up anyway if this fails. */
  wakeWorker?: () => Promise<void>;
  /** Keep a promise alive after the response is sent (EdgeRuntime.waitUntil in production). */
  waitUntil?: (p: Promise<unknown>) => void;
  /** How long acceptance may wait on the wake-up before answering. Default 250 ms. */
  wakeGraceMs?: number;
}

export interface Ctx {
  deps: ServiceDeps;
  workspace_id: string;
  links: LinkBases;
}

export interface RunResult {
  report: Report;
  current_usage: UsageSnapshot;
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MAX_IDEMPOTENCY_KEY = 200;

const notFound = () => apiError("not_found", "No run with this id in your workspace.");
const badRunId = () => apiError("invalid_request", "run_id must be a UUID.");

export function parseClient(v: string | null | undefined): ClientKind | null {
  if (v === null || v === undefined || v === "") return "api";
  const c = v.trim().toLowerCase();
  return (CLIENTS as readonly string[]).includes(c) ? (c as ClientKind) : null;
}

export function checkIdempotencyKey(key: string | null | undefined): Out<string | null> {
  if (key === null || key === undefined) return ok(null);
  const k = key.trim();
  if (!k || k.length > MAX_IDEMPOTENCY_KEY || /[^\x20-\x7e]/.test(k)) {
    return err(apiError("invalid_request", `Idempotency-Key must be 1 to ${MAX_IDEMPOTENCY_KEY} printable ASCII characters.`));
  }
  return ok(k);
}

/** Starts the worker without letting it delay the response beyond a short grace period. Never throws. */
async function kickWorker(deps: ServiceDeps): Promise<void> {
  if (!deps.wakeWorker) return;
  let wake: Promise<void>;
  try {
    wake = deps.wakeWorker().catch(() => {});
  } catch {
    return;
  }
  deps.waitUntil?.(wake);
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([wake, new Promise<void>((r) => (timer = setTimeout(r, deps.wakeGraceMs ?? 250)))]);
  clearTimeout(timer);
}

export async function createRun(ctx: Ctx, body: unknown, idempotencyKey: string | null, client: ClientKind): Promise<Out<AcceptResponse>> {
  const v = validateRequest(body);
  if (!v.ok) return err(v.error);
  const key = checkIdempotencyKey(idempotencyKey);
  if (!key.ok) return err(key.error);
  const r = await ctx.deps.store.createRun({
    workspace_id: ctx.workspace_id,
    idempotency_key: key.value,
    request: v.request,
    request_hash: await requestHash(v.request),
    client,
  });
  switch (r.kind) {
    case "created":
    case "existing": {
      // The run is committed. Nothing after this point may turn acceptance into an error:
      // a failed read-back or wake-up still answers 202 with the run id.
      let row = null;
      try {
        row = await ctx.deps.store.getRun(ctx.workspace_id, r.run_id);
      } catch { /* the run exists; report it as queued */ }
      if (r.kind === "created") await kickWorker(ctx.deps);
      return ok(toAccept(r.run_id, row, r.kind === "created", ctx.links));
    }
    case "idempotency_conflict":
      return err(apiError("idempotency_conflict", "This Idempotency-Key was already used with a different request. Send a new key for a new request."));
    case "idempotency_expired":
      return err(apiError("idempotency_expired", "This Idempotency-Key is past its 72-hour protection window. Send a new key to start a new run."));
    case "quota_exceeded":
      return err(apiError("quota_exceeded", r.message || "The daily research allowance is used up."));
    case "rate_limited":
      return err(apiError("rate_limited", r.message || "Too many active runs right now. Wait for one to finish.", { poll_after_seconds: 30 }));
    default:
      return err(apiError("internal_error", "Unexpected result from the run store."));
  }
}

export async function getRunView(ctx: Ctx, run_id: string): Promise<Out<RunView>> {
  if (!UUID_RE.test(run_id)) return err(badRunId());
  const row = await ctx.deps.store.getRun(ctx.workspace_id, run_id);
  return row ? ok(toRunView(row, ctx.links)) : err(notFound());
}

/**
 * The frozen report of a terminal run, with current usage alongside (usage may be reconciled
 * after publication; the report's own snapshot never changes). Not terminal yet: not_ready.
 */
export async function getResult(ctx: Ctx, run_id: string): Promise<Out<RunResult & { run: RunView }>> {
  if (!UUID_RE.test(run_id)) return err(badRunId());
  const row = await ctx.deps.store.getRun(ctx.workspace_id, run_id);
  if (!row) return err(notFound());
  if (!isTerminal(row.status)) {
    return err(apiError("not_ready", `The run is still ${row.status} (phase: ${row.phase}). Poll again later.`, {
      status: row.status,
      phase: row.phase,
      poll_after_seconds: pollAfter(row.status),
    }));
  }
  const report = await ctx.deps.store.getReport(ctx.workspace_id, run_id);
  if (!report) {
    return err(apiError("run_terminal", `The run ended (${row.status}${row.stop_reason ? `, ${row.stop_reason}` : ""}) without a report.`, {
      status: row.status,
      stop_reason: row.stop_reason,
      report_completeness: row.report_completeness,
    }));
  }
  return ok({ report, current_usage: usageSnapshot(row), run: toRunView(row, ctx.links) });
}

export async function listRuns(ctx: Ctx, limit: number, cursor: string | null): Promise<Out<RunList>> {
  // One extra row tells us whether another page exists. The cursor is the last row's run id,
  // passed to the store as `before` (rh_list_runs takes p_before as a run UUID); clients treat it as opaque.
  const rows = await ctx.deps.store.listRuns(ctx.workspace_id, { limit: limit + 1, before: cursor });
  const page = rows.slice(0, limit);
  return ok({ runs: page.map(toListItem), next_cursor: rows.length > limit && page.length ? page[page.length - 1].id : null });
}

export async function listEvents(ctx: Ctx, run_id: string, after: number, limit: number): Promise<Out<EventPage>> {
  if (!UUID_RE.test(run_id)) return err(badRunId());
  // Read the run first: it scopes access, and a status read before the events can only make
  // `done` conservative (false when the run finished in between), never wrong.
  const row = await ctx.deps.store.getRun(ctx.workspace_id, run_id);
  if (!row) return err(notFound());
  const events = await ctx.deps.store.events(ctx.workspace_id, run_id, after, limit);
  const next_cursor = events.length ? events[events.length - 1].id : after;
  return ok({ events, next_cursor, done: isTerminal(row.status) && events.length < limit });
}

/** Idempotent. A terminal run comes back unchanged. */
export async function cancelRun(ctx: Ctx, run_id: string): Promise<Out<RunView>> {
  if (!UUID_RE.test(run_id)) return err(badRunId());
  const row = await ctx.deps.store.requestCancel(ctx.workspace_id, run_id);
  return row ? ok(toRunView(row, ctx.links)) : err(notFound());
}

// ---- API keys (website users only; the router enforces that) ----

export interface CreatedKey {
  id: string;
  name: string;
  prefix: string;
  created_at: string;
  /** The raw key. Returned once, never stored, never shown again. */
  key: string;
}

export async function createKey(ctx: Ctx, body: unknown): Promise<Out<CreatedKey>> {
  const b = body === undefined || body === null ? {} : body;
  if (typeof b !== "object" || Array.isArray(b)) return err(apiError("invalid_request", "The body must be a JSON object such as {\"name\": \"laptop\"}."));
  const extra = Object.keys(b).filter((k) => k !== "name");
  if (extra.length) return err(apiError("invalid_request", `unknown field "${extra[0]}"`));
  const raw = (b as { name?: unknown }).name;
  if (raw !== undefined && typeof raw !== "string") return err(apiError("invalid_request", "name must be a string."));
  const name = (raw ?? "").replace(/\s+/g, " ").trim() || "API key";
  if (name.length > 80) return err(apiError("invalid_request", "name must be at most 80 characters."));
  const { key, prefix } = generateApiKey();
  const saved = await ctx.deps.store.createApiKey(ctx.workspace_id, { prefix, hash: await sha256Hex(key), name });
  return ok({ id: saved.id, name: saved.name, prefix: saved.prefix, created_at: saved.created_at, key });
}

export async function listKeys(ctx: Ctx) {
  return ok({ keys: await ctx.deps.store.listApiKeys(ctx.workspace_id) });
}

export async function revokeKey(ctx: Ctx, key_id: string): Promise<Out<{ id: string; revoked: true }>> {
  if (!UUID_RE.test(key_id)) return err(apiError("invalid_request", "The key id must be a UUID."));
  const done = await ctx.deps.store.revokeApiKey(ctx.workspace_id, key_id);
  return done ? ok({ id: key_id, revoked: true }) : err(apiError("not_found", "No such key in your workspace."));
}
