// explore (cycle N, one per specialist): search, read the abstracts, report what they establish,
// what they leave open, and which sources matter. A failed or empty search still completes, so the
// gate opens and synthesis can work with the other specialists' evidence.
import type { ClaimedJob } from "../../execution/port.ts";
import { Citations, labelSources, prose } from "../citations.ts";
import { explorePrompt, type ExploreOutput } from "../prompts.ts";
import type { Deps, Specialist } from "../types.ts";
import { ask, contractOf, fenceOf, guarded, latestStrategy, paperSearch, searchAll } from "./common.ts";

export function explore(job: ClaimedJob, deps: Deps): Promise<void> {
  return guarded(job, deps, async () => {
    const f = fenceOf(job);
    const specialist = job.payload.specialist as Specialist;
    const state = await deps.store.readState(job.run_id);
    const contract = contractOf(state);
    if (!contract) throw new Error("explore ran before the contract was frozen");
    const lessons = latestStrategy(state)?.strategy.lessons ?? [];

    const [found] = await searchAll(job, deps, [paperSearch(deps, job, specialist.query, specialist.source)]);
    if (found.fenced) return;
    const { retrieval } = found;
    const papers = found.sources.filter((s) => s.access !== "metadata").slice(0, 8);
    const searchEvent = retrieval.ok
      ? { type: "search.done" as const, message: `${specialist.title}: ${retrieval.count} result${retrieval.count === 1 ? "" : "s"} from ${retrieval.provider}.`, data: { provider: retrieval.provider, query: retrieval.query, count: retrieval.count } }
      : { type: "search.failed" as const, message: `${specialist.title}: search was unavailable.`, data: { provider: retrieval.provider, query: retrieval.query, error: retrieval.error } };

    if (!papers.length) {
      await deps.store.complete(f, {
        result: { title: specialist.title, ok: retrieval.ok, count: 0, error: retrieval.ok ? "No papers matched" : "Paper search was unavailable" },
        events: [searchEvent],
      });
      return;
    }

    const labelled = labelSources(papers, "P", 700);
    const out = await ask<ExploreOutput>(job, deps, explorePrompt({ contract, specialist, lessons, papers: labelled.block }));
    const cites = new Citations();
    const keys = cites.links((out.key_papers ?? []).map((k) => ({ label: k.label, stance: k.stance })), labelled.byLabel).slice(0, 4);
    await deps.store.complete(f, {
      result: {
        title: specialist.title,
        ok: true,
        count: papers.length,
        learned: prose(out.learned),
        gap: prose(out.gap),
        keys: keys.map((k) => ({ source_id: k.source_id, stance: k.stance })),
        inspected: labelled.shown,
        dropped_citations: cites.dropped,
      },
      events: [searchEvent, { type: "explore.done", message: `${specialist.title} reported what the papers leave open.`, data: { specialist: specialist.title, key_sources: keys.map((k) => k.source_id) } }],
    });
  });
}
