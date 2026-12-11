// decide (cycle N, no paid call): a candidate passed every check -> assemble (objective_met);
// else cycles remain -> adapt; else assemble (cycle_limit).
import type { ClaimedJob } from "../../execution/port.ts";
import type { Deps } from "../types.ts";
import { assembleJob, fenceOf, guarded } from "./common.ts";

export function decide(job: ClaimedJob, deps: Deps): Promise<void> {
  return guarded(job, deps, async () => {
    const f = fenceOf(job), cycle = job.cycle;
    const state = await deps.store.readState(job.run_id);
    const passed = state.candidates.filter((c) => c.status === "passed_checks").map((c) => c.id);
    const max = job.run.limits?.max_cycles ?? job.run.request.budget.max_cycles;
    if (passed.length) {
      await deps.store.complete(f, { result: { decision: "objective_met", passed }, enqueue: [assembleJob(cycle, "objective_met")], phase: "reporting", summary: "A candidate passed the configured AI review checks." });
    } else if (cycle < max) {
      await deps.store.complete(f, { result: { decision: "adapt" }, enqueue: [{ key: `c${cycle}-adapt`, kind: "adapt", cycle, payload: {} }], phase: "adapting", summary: `No candidate passed in cycle ${cycle}; the lab is revising its research strategy.` });
    } else {
      await deps.store.complete(f, { result: { decision: "cycle_limit" }, enqueue: [assembleJob(cycle, "cycle_limit")], phase: "reporting", summary: "Every planned cycle ran and no candidate passed every check." });
    }
  });
}
