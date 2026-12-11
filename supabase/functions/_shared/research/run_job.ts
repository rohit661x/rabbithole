// Dispatch a claimed job to its stage, and turn unexpected errors into a bounded retry or a stop.
import type { StopReason } from "../../../../packages/contracts/src/index.ts";
import type { ClaimedJob, JobKind } from "../execution/port.ts";
import { ModelError } from "./model.ts";
import { adapt } from "./stages/adapt.ts";
import { assemble } from "./stages/assemble.ts";
import { fenceOf } from "./stages/common.ts";
import { decide } from "./stages/decide.ts";
import { explore } from "./stages/explore.ts";
import { plan } from "./stages/plan.ts";
import { review } from "./stages/review.ts";
import { synthesize } from "./stages/synthesize.ts";
import type { Deps } from "./types.ts";

export const STAGES: Record<JobKind, (job: ClaimedJob, deps: Deps) => Promise<void>> = { plan, explore, synthesize, review, decide, adapt, assemble };

export function runJob(job: ClaimedJob, deps: Deps): Promise<void> {
  const stage = STAGES[job.kind];
  if (!stage) throw new Error(`unknown job kind ${job.kind}`);
  return stage(job, deps);
}

/** Network trouble and provider 429/5xx are worth retrying; a bug or a 4xx is not. */
export function isRetryable(e: unknown): boolean {
  if (e instanceof ModelError) return e.retryable;
  if (e instanceof TypeError && /fetch|network/i.test(e.message)) return true;
  const msg = String(e instanceof Error ? e.message : e);
  return /timed? ?out|timeout|ECONNRESET|network|\b(429|5\d\d)\b/i.test(msg);
}

// Jobs with no gate: if one fails for good, nothing else would ever move the run, so ask it to stop.
const UNGATED: ReadonlySet<JobKind> = new Set(["plan", "synthesize", "decide", "adapt"]);

/**
 * Run a job. Unexpected errors go to store.fail (retryable for network trouble and provider 429/5xx).
 * When an ungated job fails for good, the run is asked to stop so assemble still publishes a report.
 */
export async function executeJob(job: ClaimedJob, deps: Deps): Promise<"ok" | "retrying" | "failed" | "fenced"> {
  try {
    await runJob(job, deps);
    return "ok";
  } catch (e) {
    const error = String(e instanceof Error ? e.message : e).slice(0, 500);
    const retryable = isRetryable(e);
    deps.log.error("job failed", { job: job.key, run_id: job.run_id, attempt: job.attempt, error, retryable });
    const r = await deps.store.fail(fenceOf(job), { error, retryable });
    if (r === "failed" && UNGATED.has(job.kind)) {
      const reason: StopReason = e instanceof ModelError || retryable ? "provider_failure" : "internal_error";
      await deps.store.requestStop(job.run_id, reason, null);
    }
    return r;
  }
}
