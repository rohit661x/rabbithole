// adapt (cycle N): the lab revises its research strategy (rules and team) within the fixed review
// contract, saves it as the next version with the reason, and enqueues cycle N+1's explorers.
import type { ClaimedJob } from "../../execution/port.ts";
import { prose } from "../citations.ts";
import { adaptPrompt, type AdaptOutput } from "../prompts.ts";
import type { CandidateData, Deps, Specialist, Strategy } from "../types.ts";
import { ask, clip, contractOf, exploreJobs, fenceOf, guarded, latestStrategy } from "./common.ts";

export function adapt(job: ClaimedJob, deps: Deps): Promise<void> {
  return guarded(job, deps, async () => {
    const f = fenceOf(job), cycle = job.cycle, next = cycle + 1;
    const state = await deps.store.readState(job.run_id);
    const contract = contractOf(state), current = latestStrategy(state);
    if (!contract || !current) throw new Error("adapt ran before planning finished");
    const done = (s: Strategy, version: number) => deps.store.complete(f, {
      result: { version, team: s.team.map((t) => t.title) },
      enqueue: exploreJobs(next, s.team),
      phase: "retrieving",
      cycle: next,
      summary: `Cycle ${next}: the lab revised its research strategy and is searching again.`,
      events: [{ type: "strategy.revised", message: `Strategy version ${version}: ${s.team.map((t) => t.title).join(", ")}.`, data: { version, lessons: s.lessons.slice(-2) } }],
    });
    // A previous attempt saved the next version but lost its completion.
    if (current.version > cycle) { await done(current.strategy, current.version); return; }

    const mine = state.candidates.filter((c) => c.cycle === cycle);
    const failures = mine.map((c) => {
      const d = c.data as CandidateData;
      if (c.status === "unassessed" || !d.review?.length) return `"${d.hypothesis}" could not be reviewed: ${d.unassessed_reason ?? "the review did not finish"}`;
      const bad = d.review.filter((r) => r.result !== "pass").map((r) => `${r.criterion_id} ${r.result}: ${r.note}`);
      return `"${d.hypothesis}" ${bad.join("; ") || d.review_summary || "did not pass"}`;
    });
    const out = await ask<AdaptOutput>(job, deps, adaptPrompt({ request: job.run.request, contract, strategy: current.strategy, failures }));

    const allowed = job.run.request.constraints.allowed_sources;
    const team: Specialist[] = (out.team ?? [])
      .filter((s) => allowed.includes(s.source) && clip(s.query, 200))
      .slice(0, 3)
      .map((s) => ({ title: clip(s.title, 60), brief: clip(s.brief, 300), query: clip(s.query, 200), source: s.source }));
    const strategy: Strategy = {
      team: team.length ? team : current.strategy.team,
      lessons: [...current.strategy.lessons, ...(out.lessons ?? []).slice(0, 2).map(prose).filter(Boolean)].slice(-12),
    };
    const version = current.version + 1;
    if (!await deps.store.saveStrategy(f, version, strategy, reasonFor(cycle, mine))) return;
    await done(strategy, version);
  });
}

/** Why the new version exists: what failed in the cycle before it. Deterministic, no model text. */
function reasonFor(cycle: number, rows: { id: string; status: string; data: unknown }[]): string {
  const parts = rows.map((c) => {
    const d = c.data as CandidateData;
    if (c.status === "unassessed" || !d.review?.length) return `${c.id} could not be reviewed`;
    const fail = d.review.filter((r) => r.result === "fail").map((r) => r.criterion_id);
    const unknown = d.review.filter((r) => r.result === "unknown").map((r) => r.criterion_id);
    return `${c.id} ${[fail.length ? `failed ${fail.join(", ")}` : "", unknown.length ? `could not be judged on ${unknown.join(", ")}` : ""].filter(Boolean).join(" and ")}`;
  });
  return `No candidate in cycle ${cycle} passed every check${parts.length ? ` (${parts.join("; ")})` : ""}.`;
}
