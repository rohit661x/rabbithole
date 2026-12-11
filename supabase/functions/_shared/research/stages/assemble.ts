// assemble: build the report deterministically from RunState (no paid call, so it may run while the
// run is stopping or cancelling), publish it, and move the run to its terminal state.
import type { StopReason } from "../../../../../packages/contracts/src/index.ts";
import type { ClaimedJob } from "../../execution/port.ts";
import { assembleReport } from "../assemble.ts";
import type { Deps } from "../types.ts";
import { fenceOf } from "./common.ts";

export async function assemble(job: ClaimedJob, deps: Deps): Promise<void> {
  const f = fenceOf(job);
  const state = await deps.store.readState(job.run_id);
  const p = job.payload ?? {};
  // A cancel that arrived first wins: the run ends cancelled, so say why.
  const stop_reason: StopReason = state.run.status === "cancelling" ? "user_cancelled" : p.stop_reason ?? state.run.stop_requested ?? "internal_error";
  const { report, terminal } = assembleReport({
    state,
    stop_reason,
    questions: p.questions,
    refusal: p.refusal ?? null,
    interpreted: p.interpreted ?? null,
    assumptions: p.assumptions,
    models: deps.model.models,
    now: deps.now(),
  }, (msg, data) => deps.log.warn(msg, { run_id: job.run_id, ...data }));
  if (!await deps.store.publish(f, { report, terminal })) return;
  // Publishing made the run terminal, so the store may already refuse this; that is expected.
  await deps.store.complete(f, {
    result: { revision: report.revision, outcome: terminal.outcome, status: terminal.status },
    phase: "finished",
    events: [{ type: "run.finished", message: terminal.summary, data: { status: terminal.status, outcome: terminal.outcome, completeness: terminal.completeness, stop_reason: terminal.stop_reason } }],
  });
}
