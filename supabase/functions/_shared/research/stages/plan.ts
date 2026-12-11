// plan (cycle 0): interpret the request, freeze the review contract, write strategy version 1,
// then enqueue cycle 1's explorers. Or stop early with a clarification or a refusal.
import type { ClaimedJob } from "../../execution/port.ts";
import { planPrompt, type PlanOutput } from "../prompts.ts";
import { type ContractDoc, type Deps, K1, type Specialist } from "../types.ts";
import { ask, assembleJob, clip, contractOf, exploreJobs, fenceOf, guarded, latestStrategy, sha256Hex } from "./common.ts";

export function plan(job: ClaimedJob, deps: Deps): Promise<void> {
  return guarded(job, deps, async () => {
    const f = fenceOf(job), req = job.run.request, allowed = req.constraints.allowed_sources;

    // A previous attempt already froze the contract (its completion was lost): finish its work, no new call.
    const state = await deps.store.readState(job.run_id);
    const saved = contractOf(state), v1 = latestStrategy(state);
    if (saved && v1) {
      await deps.store.complete(f, { result: { lab_name: saved.lab_name, reused: true }, enqueue: exploreJobs(1, v1.strategy.team), phase: "retrieving", cycle: 1 });
      return;
    }

    const out = await ask<PlanOutput>(job, deps, planPrompt(req));

    if (clip(out.refusal, 400).length > 15) {
      await deps.store.complete(f, {
        result: { refused: true },
        enqueue: [assembleJob(0, "policy_refusal", { refusal: clip(out.refusal, 400) })],
        phase: "reporting",
        summary: "The lab will not research this request.",
      });
      return;
    }

    const questions = (out.clarification ?? []).map((q) => clip(q, 300)).filter(Boolean).slice(0, 3);
    if (questions.length) {
      await deps.store.complete(f, {
        result: { clarification: questions },
        enqueue: [assembleJob(0, "needs_clarification", { questions, interpreted: clip(out.interpreted, 400), assumptions: (out.assumptions ?? []).map((a) => clip(a, 300)).filter(Boolean).slice(0, 4) })],
        phase: "reporting",
        summary: "The question needs clarifying before it can be researched.",
      });
      return;
    }

    const team: Specialist[] = (out.team ?? [])
      .filter((s) => allowed.includes(s.source) && clip(s.query, 200))
      .slice(0, 3)
      .map((s) => ({ title: clip(s.title, 60), brief: clip(s.brief, 300), query: clip(s.query, 200), source: s.source }));
    if (!team.length) throw new Error("plan returned no usable specialists");

    const fresh: ContractDoc = {
      lab_name: clip(out.name, 60),
      mission: clip(out.mission, 300),
      interpreted: clip(out.interpreted, 400) || req.question,
      assumptions: (out.assumptions ?? []).map((a) => clip(a, 300)).filter(Boolean).slice(0, 4),
      // Scope the caller gave is kept as given; the plan only fills it in when none was given.
      in_scope: req.constraints.in_scope.length ? req.constraints.in_scope : (out.in_scope ?? []).map((x) => clip(x, 160)).filter(Boolean).slice(0, 3),
      out_of_scope: req.constraints.out_of_scope.length ? req.constraints.out_of_scope : (out.out_of_scope ?? []).map((x) => clip(x, 160)).filter(Boolean).slice(0, 2),
      criteria: [K1, ...(out.criteria ?? []).filter((c) => clip(c.name, 60) && clip(c.question, 300)).slice(0, 3).map((c, i) => ({ id: `K${i + 2}`, name: clip(c.name, 60), question: clip(c.question, 300) }))],
    };
    // The contract is frozen once: if an earlier attempt saved it but not the strategy, keep that contract.
    const contract = saved ?? fresh;
    const hash = state.contract?.hash ?? await sha256Hex(contract);
    if (!saved && !await deps.store.saveContract(f, contract, hash)) return;
    if (!await deps.store.saveStrategy(f, 1, { team, lessons: [] }, null)) return;
    await deps.store.complete(f, {
      result: { lab_name: contract.lab_name, criteria: contract.criteria.map((c) => c.id), team: team.map((t) => t.title) },
      enqueue: exploreJobs(1, team),
      phase: "retrieving",
      cycle: 1,
      summary: `Investigating: ${contract.interpreted}`,
      events: [{ type: "plan.ready", message: `The review criteria are fixed (${contract.criteria.length}) and ${team.length} specialists start searching.`, data: { contract_hash: hash, criteria: contract.criteria } }],
    });
  });
}
