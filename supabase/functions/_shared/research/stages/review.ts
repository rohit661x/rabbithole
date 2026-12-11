// review (cycle N, one per candidate): hunt for prior work, then judge the candidate against every
// frozen criterion: pass, fail or unknown. It passes only if every criterion passes; unknown never does.
import type { CriterionResult, SourceId } from "../../../../../packages/contracts/src/index.ts";
import type { ClaimedJob, Retrieval } from "../../execution/port.ts";
import { Citations, labelSources, prose } from "../citations.ts";
import { reviewPrompt, type ReviewOutput } from "../prompts.ts";
import type { CandidateData, Deps } from "../types.ts";
import { ask, clip, contractOf, fenceOf, guarded, paperSearch, searchAll } from "./common.ts";

// The legacy reviewer's indexes for its three prior-work searches, bounded by allowed_sources.
const PREFERRED: SourceId[] = ["openalex", "crossref", "openalex"];
const RESULTS = new Set(["pass", "fail", "unknown"]);

export function review(job: ClaimedJob, deps: Deps): Promise<void> {
  return guarded(job, deps, async () => {
    const f = fenceOf(job);
    const state = await deps.store.readState(job.run_id);
    const contract = contractOf(state);
    if (!contract) throw new Error("review ran before the contract was frozen");
    const row = state.candidates.find((c) => c.id === job.payload.candidate_id);
    if (!row) throw new Error(`unknown candidate ${job.payload.candidate_id}`);
    if (row.status !== "proposed") { // already reviewed by an earlier attempt
      await deps.store.complete(f, { result: { candidate: row.id, status: row.status, reused: true } });
      return;
    }
    const data = row.data as CandidateData;
    const req = job.run.request, allowed = req.constraints.allowed_sources;

    const queries = data.prior_queries.length ? data.prior_queries.slice(0, 3) : [clip(data.hypothesis, 80)];
    const asks = queries.map((q, i) => paperSearch(deps, job, q, allowed.includes(PREFERRED[i]) ? PREFERRED[i] : allowed[i % allowed.length]));
    const wantData = req.constraints.include_datasets && !!data.data_query;
    if (wantData) {
      asks.push({
        label: "search:datacite",
        run: () => deps.search.datasets(data.data_query),
        fallback: { provider: "datacite", requested_provider: "datacite", query: data.data_query, ok: false, count: 0, error: null } as Retrieval,
      });
    }
    const searched = await searchAll(job, deps, asks);
    if (searched.some((s) => s.fenced)) return;
    const paperRuns = searched.slice(0, queries.length), dataRun = wantData ? searched[queries.length] : null;
    const papers = [...new Map(paperRuns.flatMap((s) => s.sources).filter((s) => s.access !== "metadata").map((s) => [s.id, s])).values()].slice(0, 24);
    const sets = dataRun ? dataRun.sources.slice(0, 6) : [];
    const searchEvents = searched.map((s) => s.retrieval.ok
      ? { type: "search.done" as const, message: `Prior-work search: ${s.retrieval.count} result${s.retrieval.count === 1 ? "" : "s"} from ${s.retrieval.provider}.`, data: { provider: s.retrieval.provider, query: s.retrieval.query, count: s.retrieval.count, candidate: row.id } }
      : { type: "search.failed" as const, message: `Prior-work search on ${s.retrieval.provider} was unavailable.`, data: { provider: s.retrieval.provider, query: s.retrieval.query, error: s.retrieval.error, candidate: row.id } });

    if (!papers.length) {
      // Nothing to check it against, so it cannot count as passing. Say whether search failed or found nothing.
      const anyOk = paperRuns.some((s) => s.retrieval.ok);
      const reason = anyOk
        ? "No prior work came back to check it against, so it cannot count as passing."
        : "Paper search was unavailable, so it could not be checked against prior work.";
      if (!await deps.store.updateCandidate(f, { ...row, status: "unassessed", data: { ...data, unassessed_reason: reason, review: [], review_summary: null } })) return;
      await deps.store.complete(f, { result: { candidate: row.id, status: "unassessed" }, events: searchEvents });
      return;
    }

    const labelled = labelSources(papers, "P", 1200);
    const dlabelled = sets.length ? labelSources(sets, "D", 300) : null;
    const byId = new Map(state.sources.map((s) => [s.id, s]));
    const offered = data.supporting.map((l) => { const s = byId.get(l.source_id); return s ? `${s.title} (${l.stance}): ${l.reason}` : null; }).filter((x): x is string => !!x);
    const out = await ask<ReviewOutput>(job, deps, reviewPrompt({ contract, candidate: data, offered, papers: labelled.block, datasets: dlabelled?.block ?? null }));

    const cites = new Citations();
    const given = out.results ?? [];
    const byCriterion = new Map(given.map((r) => [clip(r.criterion, 10).toUpperCase(), r]));
    const usesIds = contract.criteria.some((k) => byCriterion.has(k.id));
    const results: CriterionResult[] = contract.criteria.map((k, i) => {
      const r = usesIds ? byCriterion.get(k.id) : given[i];
      return {
        criterion_id: k.id,
        result: r && RESULTS.has(r.result) ? r.result : "unknown", // a missing or malformed judgment is not a pass
        note: prose(r?.note ?? "") || "Not reviewed.",
        evidence: cites.links(r?.evidence ?? [], labelled.byLabel),
      };
    });
    const closest = out.closest?.label ? cites.resolve(out.closest.label, labelled.byLabel) : null;
    const datasets = (out.datasets ?? []).map((l) => dlabelled ? cites.resolve(l, dlabelled.byLabel) : (cites.dropped++, null)).filter((s) => !!s).slice(0, 2).map((s) => s!.id);
    const passed = results.every((r) => r.result === "pass");
    const reviewed: CandidateData = {
      ...data,
      proposed_test: { ...data.proposed_test, datasets },
      review: results,
      prior_work: closest ? { closest_source_id: closest.id, what_it_shows: prose(out.closest.what_it_shows), difference: prose(out.closest.difference) } : null,
      counterevidence: (out.counterevidence ?? []).map(prose).filter(Boolean).slice(0, 3),
      review_summary: prose(out.reason) || null,
      review_inspected: [...labelled.shown, ...(dlabelled?.shown ?? [])],
      review_dropped_citations: cites.dropped,
    };
    const status = passed ? "passed_checks" : "rejected";
    if (!await deps.store.updateCandidate(f, { ...row, status, data: reviewed })) return;
    const tally = (x: string) => results.filter((r) => r.result === x).map((r) => r.criterion_id);
    await deps.store.complete(f, {
      result: { candidate: row.id, status, failed: tally("fail"), unknown: tally("unknown"), dropped_citations: cites.dropped },
      events: [...searchEvents, { type: "review.done", message: passed ? `${data.name} passed the configured AI review checks.` : `${data.name} did not pass every check.`, data: { candidate: row.id, status, results: results.map((r) => ({ id: r.criterion_id, result: r.result })) } }],
    });
  });
}
