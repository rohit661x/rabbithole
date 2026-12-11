// Builds src/fixture-data.ts: a report.v1 object and its event trail, derived from the real legacy
// demo lab saved in src/featured.json ("Why do some songs get stuck in your head?").
// It is FIXTURE DATA for the website's ?run=fixture mode and its tests, not output of the v1 research API.
// Run: node scripts/make-fixture.mjs
import { readFileSync, writeFileSync } from "node:fs";

const { run, nodes } = JSON.parse(readFileSync(new URL("../src/featured.json", import.meta.url), "utf8"));
const lab = run.lab;
const PROVIDER = { OpenAlex: "openalex", Crossref: "crossref", arXiv: "arxiv", PubMed: "pubmed" };
const tools = nodes.filter((n) => n.role === "tool");
const by = (role, round) => nodes.filter((n) => n.role === role && (round === undefined || n.round === round));

// Sources: every cited paper gets an id; every paper found counts as inspected.
const found = new Map();
for (const t of tools) for (const p of t.output?.papers ?? []) if (!found.has(p.url)) found.set(p.url, { ...p, provider: PROVIDER[t.title] });
const sources = [];
const cite = (p) => {
  let s = sources.find((x) => x.url === p.url);
  if (!s) {
    const f = found.get(p.url);
    s = { id: `S${sources.length + 1}`, title: p.title, year: p.year ?? null, url: p.url, doi: p.url.startsWith("https://doi.org/") ? p.url.slice(16) : null, provider: f?.provider ?? "openalex", kind: "paper", access: "abstract" };
    sources.push(s);
  }
  return s.id;
};

const criteria = lab.checks.map((c, i) => ({ id: `K${i + 1}`, name: i === 0 ? "No match in our search" : c.name, question: i === 0 ? "Is the claim missing from every paper our searches found?" : c.question }));
const critId = (name) => criteria[lab.checks.findIndex((c) => c.name === name)].id;
const sentences = (s) => s.match(/[^.!?]+[.!?]+/g)?.map((x) => x.trim()) ?? [s];

const proposals = by("synthesizer").flatMap((n) => n.output.candidates.map((c) => ({ ...c, round: n.round })));
const candidates = [];
for (const round of [1, 2]) {
  by("skeptic", round).forEach((k, i) => {
    const p = proposals.find((x) => x.name === k.title && x.round === round);
    const passed = k.status === "done";
    const closest = k.output.closest;
    const [shows, diff] = (closest?.difference ?? "").split(/;\s*/);
    const review = k.output.checks.map((c) => ({
      criterion_id: critId(c.name),
      // The legacy reviewer only had pass or fail. Its note on Crowded Hooks says the check could not
      // be assessed yet, which v1 records as "unknown". Kept here so the fixture exercises that state.
      result: c.pass ? "pass" : k.title === "Crowded Hooks" && c.name === "Prompt Reactivity" ? "unknown" : "fail",
      note: c.note,
      evidence: c.name === "Not already published" && closest ? [{ source_id: cite(closest), stance: "context", reason: "Closest work located in the recorded searches.", access: "abstract" }] : [],
    }));
    const steps = sentences(p.test);
    candidates.push({
      id: `C${round}.${i + 1}`, cycle: round, name: k.title, hypothesis: p.claim, rationale: p.why, mechanism: null,
      status: passed ? "passed_checks" : "rejected", review,
      prior_work: closest ? { closest_source_id: cite(closest), what_it_shows: shows ? shows.replace(/\.?$/, ".") : "", difference: diff ? diff.replace(/^./, (c) => c.toUpperCase()) : "" } : null,
      counterevidence: sentences(k.output.reason).slice(1),
      supporting: (p.evidence ?? []).map((e) => ({ source_id: cite(e), stance: "context", reason: e.adds, access: "abstract" })),
      proposed_test: passed ? null : { summary: steps[0], baseline: null, measurements: [], confounds: [], setup: p.test, falsification: steps.at(-1), missing: ["A separate baseline condition was not specified."], datasets: [] },
      review_summary: sentences(k.output.reason)[0],
    });
  });
}
// The passing candidate's test, split into the structured fields v1 asks for. Wording is the legacy run's own.
const win = candidates.find((c) => c.status === "passed_checks");
win.mechanism = "Covert singing carries an imagined tune from note to note; a comfortable register makes that continuation easier.";
win.proposed_test = {
  summary: "Present unfamiliar wordless tunes transposed to fit, or sit just outside, each listener's comfortable singing range, then log when each tune starts and stops playing in their head.",
  baseline: "The same recordings transposed just outside the listener's range, with equal plays and delays; absolute register, timbre and loudness balanced across listeners.",
  measurements: ["Time-stamped start and stop logs for each episode", "Answers to randomized neutral probes that ask what was already in mind before naming music", "The register listeners hum afterwards, as a manipulation check"],
  confounds: ["Listeners may shift both versions into their range when imagining them", "Brief episodes between probes can be missed", "Humming afterwards may reflect a register chosen for the report"],
  setup: run.finding.test,
  falsification: "Fit does not meaningfully prolong episodes, or changes start rates beyond a prespecified equivalence margin.",
  missing: ["The equivalence margin itself is not specified."],
  datasets: [],
};

const team = (round) => by("explorer", round).map((e) => {
  const t = tools.find((x) => x.parent_id === e.id);
  return { title: e.title, brief: e.brief, source: PROVIDER[t?.title] ?? "openalex", query: t?.brief ?? "" };
});
const queries = tools.map((t) => ({ provider: PROVIDER[t.title], query: t.brief, ok: true, results: t.output?.count ?? 0, at: t.created_at }));
const providers = [...new Set(queries.map((q) => q.provider))].map((p) => {
  const qs = queries.filter((q) => q.provider === p);
  return { provider: p, searches: qs.length, succeeded: qs.filter((q) => q.ok).length, failed: qs.filter((q) => !q.ok).length, results: qs.reduce((a, q) => a + q.results, 0) };
});

const LIMITS = [
  "Evidence is limited to titles and abstracts returned by the recorded searches; full texts were not read.",
  "Review judgments were made by AI models against the recorded criteria; no human expert reviewed them.",
  "\"No match in our search\" means no matching work was located in these searches. It does not certify novelty.",
  "No experiment was run. Proposed tests are proposals.",
];
const report = {
  schema_version: "report.v1",
  run_id: "fixture",
  revision: 1,
  generated_at: run.finished_at,
  question: {
    original: run.question,
    interpreted: "Are the features that make a tune start playing in your head different from the ones that keep it looping?",
    context: null,
    in_scope: [],
    out_of_scope: [],
    assumptions: ["\"Stuck in your head\" means involuntary musical imagery: a tune that starts and repeats without being chosen."],
  },
  assessment: {
    outcome: "candidate_passed_checks",
    summary: `One of ${candidates.length} candidates, ${win.name}, cleared all ${criteria.length} recorded review checks against the abstracts inspected. It is a hypothesis worth testing, not a result.`,
    recommended_candidate_id: win.id,
    next_action: "Run the proposed test, starting with a pilot that checks listeners really imagine the tunes in the transposed register.",
  },
  review_contract: { hash: "fixture0legacy0songs", criteria },
  candidates,
  strategy_history: [
    { version: 1, team: team(1), lessons: [], reason: null },
    { version: 2, team: team(2), lessons: lab.lessons, reason: "All three cycle 1 candidates failed Onset Versus Duration." },
  ],
  coverage: { evidence_access: "abstracts", providers, queries, sources_inspected: found.size },
  sources,
  limitations: [...LIMITS, "Fixture data: derived from a legacy public demo lab for the website's fixture mode. Not produced by the v1 research API; the cost figures are illustrative."],
  provenance: { engine: "legacy-dig (fixture)", prompt_version: "legacy", models: [], contract_hash: "fixture0legacy0songs", price_version: "est-2026-12-10" },
  execution: {
    status: "completed", stop_reason: "objective_met", completeness: "full", cycles_run: 2,
    usage_at_publication: { estimated_cost_usd: "0.19", reserved_cost_usd: "0.00", input_tokens: 29120, output_tokens: 8700, model_calls: 14, searches: tools.length, price_version: "est-2026-12-10", reconciliation: "settled" },
  },
};

// The event trail, from the real node timestamps.
const ev = [];
const push = (at, type, phase, cycle, message, data = {}) => ev.push({ at, type, phase, cycle, message, data });
const start = run.created_at;
push(start, "run.accepted", "planning", 1, "Run accepted.");
push(start, "run.started", "planning", 1, "Planning the investigation.");
push(by("explorer", 1)[0].created_at, "plan.ready", "retrieving", 1, `Review criteria fixed: ${criteria.map((c) => c.name).join(", ")}.`);
for (const round of [1, 2]) {
  if (round === 2) {
    const l = by("learner", 1)[0];
    push(l.finished_at, "strategy.revised", "adapting", 2, `Strategy revised to version 2: ${lab.lessons.length} new rules, team changed.`, { version: 2 });
  }
  for (const t of tools.filter((x) => x.round === round)) push(t.created_at, "search.done", "retrieving", round, `${t.title}: "${t.brief}", ${t.output?.count ?? 0} results.`, { provider: PROVIDER[t.title] });
  for (const e of by("explorer", round)) push(e.finished_at, "explore.done", "retrieving", round, `${e.title} finished reading.`);
  const s = by("synthesizer", round)[0];
  push(s.finished_at, "candidates.proposed", "synthesizing", round, `Proposed ${s.output.candidates.map((c) => c.name).join(", ")}.`, { count: s.output.candidates.length });
  for (const k of by("skeptic", round)) {
    const c = candidates.find((x) => x.name === k.title);
    const bad = c.review.filter((r) => r.result !== "pass").map((r) => `${criteria.find((x) => x.id === r.criterion_id).name} ${r.result === "unknown" ? "unknown" : "failed"}`);
    push(k.finished_at, "review.done", "reviewing", round, `${k.title}: ${bad.length ? bad.join(", ") : "passed every check"}.`, { candidate_id: c.id, passed: !bad.length });
  }
}
push(run.finished_at, "run.finished", "finished", 2, `Completed: ${win.name} passed every review check.`, { status: "completed" });
ev.sort((a, b) => a.at.localeCompare(b.at));
const events = ev.map((e, i) => ({ id: i + 1, ...e }));

const out = `// GENERATED by scripts/make-fixture.mjs from src/featured.json. Do not edit by hand.
// FIXTURE DATA: a report.v1 object and event trail derived from a legacy public demo lab
// ("${run.question}"). It is not output of the v1 research API.
import type { Report, RunEvent } from "../packages/contracts/src/index.ts";

export const FIXTURE_STARTED_AT = ${JSON.stringify(start)};
export const FIXTURE_REPORT: Report = ${JSON.stringify(report, null, 1)};
export const FIXTURE_EVENTS: RunEvent[] = ${JSON.stringify(events, null, 1)};
`;
writeFileSync(new URL("../src/fixture-data.ts", import.meta.url), out);
console.log(`wrote src/fixture-data.ts: ${candidates.length} candidates, ${sources.length} cited sources, ${found.size} inspected, ${events.length} events`);
