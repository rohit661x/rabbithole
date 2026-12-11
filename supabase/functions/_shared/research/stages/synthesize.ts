// synthesize (cycle N): turn the specialists' reports into up to three rival candidates, each with a
// structured proposed test. Never padded to three. An empty answer gets one retry, then the run is
// assembled as insufficient evidence.
import type { CandidateRow, ClaimedJob } from "../../execution/port.ts";
import { Citations, labelSources, prose } from "../citations.ts";
import { synthesizePrompt, type SynthIdea, type SynthOutput } from "../prompts.ts";
import type { CandidateData, Deps } from "../types.ts";
import { ask, assembleJob, clip, contractOf, fenceOf, guarded, latestStrategy, reviewJobs } from "./common.ts";

type ExploreResult = { title: string; learned?: string; gap?: string; keys?: { source_id: string }[] };

export function synthesize(job: ClaimedJob, deps: Deps): Promise<void> {
  return guarded(job, deps, async () => {
    const f = fenceOf(job), cycle = job.cycle;
    const state = await deps.store.readState(job.run_id);
    const contract = contractOf(state);
    if (!contract) throw new Error("synthesize ran before the contract was frozen");

    // A previous attempt saved candidates but lost its completion: enqueue their reviews, no new call.
    const existing = state.candidates.filter((c) => c.cycle === cycle).map((c) => c.id).sort();
    if (existing.length) {
      await deps.store.complete(f, { result: { candidates: existing, reused: true }, enqueue: reviewJobs(cycle, existing), phase: "reviewing" });
      return;
    }

    // The most recent specialist reports across cycles, as the legacy synthesizer read them.
    const explores = state.jobs
      .filter((j) => j.kind === "explore" && j.status === "done" && (j.result as ExploreResult | null)?.learned)
      .sort((a, b) => b.cycle - a.cycle)
      .slice(0, 14)
      .map((j) => j.result as ExploreResult);
    if (!explores.length) {
      // Nothing to build on. Say whether search worked and found nothing, or never worked.
      const searched = state.retrievals.some((r) => r.ok);
      await deps.store.complete(f, {
        result: { candidates: [], reason: searched ? "no evidence" : "providers unavailable" },
        enqueue: [assembleJob(cycle, searched ? "insufficient_evidence" : "provider_failure")],
        phase: "reporting",
      });
      return;
    }
    const keyIds = [...new Set(explores.flatMap((e) => (e.keys ?? []).map((k) => k.source_id)))].slice(0, 24);
    const byId = new Map(state.sources.map((s) => [s.id, s]));
    const found = keyIds.map((id) => byId.get(id)).filter((s) => !!s);
    const labelled = labelSources(found, "P", 350);
    const dead = state.candidates
      .filter((c) => c.cycle < cycle && c.status !== "passed_checks")
      .map((c) => ({ claim: (c.data as CandidateData).hypothesis, reason: (c.data as CandidateData).review_summary ?? (c.data as CandidateData).unassessed_reason ?? "not reviewed" }))
      .slice(-12);

    const out = await ask<SynthOutput>(job, deps, synthesizePrompt({
      request: job.run.request,
      contract,
      lessons: latestStrategy(state)?.strategy.lessons ?? [],
      reports: explores.filter((e) => e.gap).map((e) => ({ title: e.title, learned: e.learned ?? "", gap: e.gap ?? "" })),
      papers: labelled.block,
      dead,
    }));

    const ideas = (out.ideas ?? []).filter((i) => clip(i.claim, 400)).slice(0, 3);
    if (!ideas.length) {
      if (job.attempt <= 1) {
        const r = await deps.store.fail(f, { error: "Synthesis proposed no candidates", retryable: true });
        if (r === "failed") await deps.store.requestStop(job.run_id, "insufficient_evidence", null);
        return;
      }
      await deps.store.complete(f, {
        result: { candidates: [] },
        enqueue: [assembleJob(cycle, "insufficient_evidence")],
        phase: "reporting",
        summary: "The evidence found was too thin to propose a candidate.",
      });
      return;
    }

    const cites = new Citations();
    const rows: CandidateRow[] = ideas.map((i, n) => ({ id: `C${cycle}.${n + 1}`, cycle, status: "proposed", data: candidateData(i, cites, labelled) }));
    if (!await deps.store.saveCandidates(f, rows)) return;
    await deps.store.complete(f, {
      result: { candidates: rows.map((r) => r.id), dropped_citations: cites.dropped },
      enqueue: reviewJobs(cycle, rows.map((r) => r.id)),
      phase: "reviewing",
      summary: `Reviewing ${rows.length} candidate${rows.length === 1 ? "" : "s"} from cycle ${cycle}.`,
      events: [{ type: "candidates.proposed", message: `${rows.length} candidate${rows.length === 1 ? "" : "s"} proposed for review.`, data: { candidates: rows.map((r) => ({ id: r.id, name: (r.data as CandidateData).name })) } }],
    });
  });
}

function candidateData(i: SynthIdea, cites: Citations, labelled: ReturnType<typeof labelSources>): CandidateData {
  const before = cites.dropped;
  const supporting = cites.links((i.evidence ?? []).map((e) => ({ label: e.paper, stance: e.stance, reason: e.adds })), labelled.byLabel).slice(0, 4);
  const t = i.test ?? ({} as SynthIdea["test"]);
  const missing = (t.missing ?? []).map(prose).filter(Boolean);
  const baseline = prose(t.baseline ?? "") || null;
  const falsification = prose(t.falsification ?? "") || null;
  if (!baseline) missing.push("No baseline or control could be specified.");
  if (!falsification) missing.push("No falsification condition could be specified.");
  return {
    name: clip(i.name, 60),
    hypothesis: prose(i.claim),
    rationale: prose(i.why),
    mechanism: prose(i.mechanism ?? "") || null,
    supporting,
    proposed_test: {
      summary: prose(t.summary ?? ""),
      baseline,
      measurements: (t.measurements ?? []).map(prose).filter(Boolean),
      confounds: (t.confounds ?? []).map(prose).filter(Boolean),
      setup: prose(t.setup ?? ""),
      falsification,
      missing,
      datasets: [],
    },
    prior_queries: (i.prior_queries ?? []).map((q) => clip(q, 120)).filter(Boolean).slice(0, 3),
    data_query: clip(i.data_query, 120),
    inspected: labelled.shown,
    dropped_citations: cites.dropped - before,
  };
}
