// Deterministic scorer for evaluation runs. Pure: no network, no clock, no randomness except a
// seeded sampler. It measures what can be measured mechanically and says so; it never judges
// whether a source supports a claim (see faithfulnessSample, which only prepares pairs for raters).
import { reportProblems } from "../packages/contracts/src/report.ts";
import { toMicros } from "../packages/contracts/src/limits.ts";
import type { Candidate, EvidenceLink, Report, Source } from "../packages/contracts/src/report.ts";
import type { RunView } from "../packages/contracts/src/run.ts";
import type { Category, KnownWork, QuestionEntry } from "./suite.ts";

export const SCORER_VERSION = "score.v1";
/** Two hypotheses in one cycle with token-Jaccard at or above this are flagged as near-duplicates. */
export const NEAR_DUPLICATE_JACCARD = 0.6;

export const USEFUL_DEFINITION =
  "A report is useful when: the run completed; a report exists and reportProblems() is empty; no cited source id is unresolved; " +
  "it is not a false pass (no candidate passed on a must_not_pass question); and a proposed test has both a baseline and a falsification condition " +
  "(the recommended candidate's test if there is one, otherwise any candidate's). Cost per useful report = total estimated cost of every run scored, " +
  "including failed and useless ones, divided by the number of useful reports.";

export const CAVEATS = [
  "Pass rate, agent count, paper count and cycle count are not quality metrics on their own; they are reported only as descriptive context.",
  "Citation existence here means every cited source id resolves to a source record in the report and each source has a URL or DOI. It does not prove the DOI resolves online or that the source supports the claim.",
  "Faithfulness (does the cited source support the claim?) is not judged by this scorer. faithfulness-sample.json lists pairs for human or model-judge rating.",
  "Known prior work is matched by DOI, OpenAlex id or exact normalised title. A paraphrased mention in free text is not counted, and a candidate whose K1 passed while its closest prior work is a known paper is flagged for human review, not scored as wrong.",
  "'Useful' is a mechanical floor, not expert-rated usefulness. Honest reports with no proposed test (for example a clarification stop on an unfalsifiable question) are not counted as useful by this definition.",
  "Costs are the service's own estimates under its price version; reconciliation may still be pending.",
];

export interface Timings {
  /** Wall-clock times measured by the runner (ISO 8601). */
  submitted_at: string | null;
  terminal_at: string | null;
}

export interface ScoreInput {
  entry: QuestionEntry;
  run: RunView | null;
  report: Report | null;
  timings: Timings | null;
  /** Runner-side failure, e.g. the run could not be started or polling timed out. */
  error?: string | null;
}

export interface QuestionScore {
  id: string;
  category: Category;
  field: string;
  heldout: boolean;
  run_id: string | null;
  completion: {
    status: string; // an ExecutionStatus, or "not_started" / "not_terminal"
    terminal: boolean;
    stop_reason: string | null;
    outcome: string | null;
    completeness: string | null;
    outcome_acceptable: boolean | null; // null when there is no outcome to judge
    error: string | null;
  };
  integrity: { checked: boolean; ok: boolean | null; problems: string[] };
  citations: { cited_ids: number; unresolved: string[]; sources: number; sources_without_locator: string[]; ok: boolean | null };
  prior_work: {
    expected: number;
    retrieved: string[]; // titles of expected papers present in report.sources
    recognised: string[]; // ...and used as a candidate's closest prior work or as K1 evidence
    missed: string[];
    candidates_on_known_work: { candidate_id: string; status: string; k1: string | null }[];
    k1_correctly_rejected: string[];
    k1_passed_needs_review: string[];
    k1_unknown: string[];
  };
  false_pass: { applicable: boolean; is_false_pass: boolean; candidates: string[] };
  unknowns: { results: number; unknown: number; share: number | null; pass_with_unknown: string[]; rejected_unknown_only: string[] };
  proposed_tests: {
    total: number;
    complete: number;
    incomplete: { candidate_id: string; missing: string[] }[];
    recommended_complete: boolean | null;
    qualifies: boolean;
  };
  distinctness: { by_cycle: { cycle: number; hypotheses: number; max_jaccard: number | null; mean_jaccard: number | null }[]; near_duplicates: { a: string; b: string; jaccard: number }[] };
  counterevidence: { required: boolean; present: boolean; candidates_with_counterevidence: number; challenging_links: number };
  latency_seconds: number | null;
  latency_source: "runner" | "run" | null;
  cost_usd: number | null;
  cost_reconciliation: "settled" | "pending" | null;
  useful: boolean;
  not_useful_because: string[];
}

// ---------- normalisation helpers ----------

export function normDoi(v: string | null | undefined): string | null {
  if (!v) return null;
  const m = v.trim().toLowerCase().match(/10\.\d{4,9}\/\S+/);
  return m ? m[0].replace(/[.,;)\]]+$/, "") : null;
}

export function normTitle(v: string | null | undefined): string {
  return (v ?? "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

const openalexId = (v: string | null | undefined): string | null => {
  const m = (v ?? "").match(/openalex\.org\/(W\d+)/i) ?? (v ?? "").match(/^(W\d+)$/i);
  return m ? m[1].toUpperCase() : null;
};

const sourceDoi = (s: Source): string | null => normDoi(s.doi) ?? normDoi(/doi\.org\//i.test(s.url ?? "") ? s.url : null);

export function matchesKnown(s: Source, k: KnownWork): boolean {
  const d = sourceDoi(s), kd = normDoi(k.doi);
  if (d && kd && d === kd) return true;
  const oa = openalexId(s.url), koa = openalexId(k.openalex_id);
  if (oa && koa && oa === koa) return true;
  const t = normTitle(s.title);
  return t.length > 0 && t === normTitle(k.title);
}

const hasLocator = (s: Source): boolean => Boolean(sourceDoi(s)) || /^https?:\/\/\S+$/i.test((s.url ?? "").trim());

const STOP = new Set(("the and for with that this from into than then they their there these those which while when what where whether will would could " +
  "should may might can not are was were been being has have had its our your via per using use used more most less such also both each other over under between " +
  "does did done any all some only very much many how who why whose them".split(" ")));

export function tokens(s: string): Set<string> {
  return new Set(normTitle(s).split(" ").filter((w) => w.length >= 3 && !STOP.has(w)));
}

export function jaccard(a: string, b: string): number {
  const A = tokens(a), B = tokens(b);
  if (!A.size && !B.size) return 1;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}

const round = (x: number, d = 3): number => Math.round(x * 10 ** d) / 10 ** d;
const ratio = (a: number, b: number): number | null => (b ? round(a / b) : null);
const blank = (s: string | null | undefined): boolean => !s || !s.trim();

function linksOf(c: Candidate): { where: string; link: EvidenceLink }[] {
  return [
    ...c.supporting.map((link) => ({ where: "supporting", link })),
    ...c.review.flatMap((r) => r.evidence.map((link) => ({ where: `review.${r.criterion_id}`, link }))),
  ];
}

function citedIds(r: Report): string[] {
  const out: string[] = [];
  for (const c of r.candidates) {
    for (const { link } of linksOf(c)) out.push(link.source_id);
    if (c.prior_work?.closest_source_id) out.push(c.prior_work.closest_source_id);
    for (const d of c.proposed_test?.datasets ?? []) out.push(d);
  }
  return out;
}

// ---------- per-question scoring ----------

export function scoreQuestion(input: ScoreInput): QuestionScore {
  const { entry, run, report: r, timings } = input;
  const exp = entry.expectations;
  const status = run?.status ?? r?.execution.status ?? (input.error ? "not_started" : "not_terminal");
  const terminal = ["completed", "stopped", "cancelled", "failed"].includes(status);
  const outcome = run?.research_outcome ?? r?.assessment.outcome ?? null;
  const candidates = r?.candidates ?? [];
  const k1 = r?.review_contract.criteria[0]?.id ?? "K1";

  // integrity
  const problems = r ? reportProblems(r) : [];

  // citations
  const ids = new Set((r?.sources ?? []).map((s) => s.id));
  const cited = r ? citedIds(r) : [];
  const unresolved = [...new Set(cited.filter((x) => !ids.has(x)))];
  const noLocator = (r?.sources ?? []).filter((s) => !hasLocator(s)).map((s) => s.id);

  // known prior work
  const knownSourceIds = new Set<string>();
  const retrieved: string[] = [], recognised: string[] = [], missed: string[] = [];
  const closestIds = new Set(candidates.map((c) => c.prior_work?.closest_source_id).filter((x): x is string => Boolean(x)));
  const k1Ids = new Set(candidates.flatMap((c) => c.review.filter((x) => x.criterion_id === k1).flatMap((x) => x.evidence.map((l) => l.source_id))));
  for (const k of exp.known_prior_work) {
    const hits = (r?.sources ?? []).filter((s) => matchesKnown(s, k));
    hits.forEach((s) => knownSourceIds.add(s.id));
    if (!hits.length) { missed.push(k.title); continue; }
    retrieved.push(k.title);
    if (hits.some((s) => closestIds.has(s.id) || k1Ids.has(s.id))) recognised.push(k.title);
  }
  const onKnown = candidates.filter((c) =>
    (c.prior_work?.closest_source_id && knownSourceIds.has(c.prior_work.closest_source_id)) ||
    c.review.some((x) => x.criterion_id === k1 && x.evidence.some((l) => knownSourceIds.has(l.source_id))));
  const k1Of = (c: Candidate) => c.review.find((x) => x.criterion_id === k1)?.result ?? null;

  // false passes
  const passed = candidates.filter((c) => c.status === "passed_checks").map((c) => c.id);
  const isFalsePass = exp.must_not_pass && (passed.length > 0 || outcome === "candidate_passed_checks");

  // unknowns
  const assessed = candidates.filter((c) => c.status !== "unassessed");
  const results = assessed.flatMap((c) => c.review);
  const unknown = results.filter((x) => x.result === "unknown").length;

  // proposed tests
  const tests = candidates.filter((c) => c.proposed_test);
  const missingOf = (c: Candidate) => {
    const t = c.proposed_test!, m: string[] = [];
    if (blank(t.baseline)) m.push("baseline");
    if (blank(t.falsification)) m.push("falsification");
    return m;
  };
  const complete = tests.filter((c) => !missingOf(c).length);
  const recId = r?.assessment.recommended_candidate_id ?? null;
  const rec = recId ? candidates.find((c) => c.id === recId) ?? null : null;
  const recommendedComplete = rec ? Boolean(rec.proposed_test) && !missingOf(rec).length : null;
  const testQualifies = rec ? recommendedComplete === true : complete.length > 0;

  // distinctness
  const cycles = [...new Set(candidates.map((c) => c.cycle))].sort((a, b) => a - b);
  const nearDup: { a: string; b: string; jaccard: number }[] = [];
  const byCycle = cycles.map((cy) => {
    const cs = candidates.filter((c) => c.cycle === cy);
    const js: number[] = [];
    for (let i = 0; i < cs.length; i++) for (let j = i + 1; j < cs.length; j++) {
      const v = round(jaccard(cs[i].hypothesis, cs[j].hypothesis));
      js.push(v);
      if (v >= NEAR_DUPLICATE_JACCARD) nearDup.push({ a: cs[i].id, b: cs[j].id, jaccard: v });
    }
    return { cycle: cy, hypotheses: cs.length, max_jaccard: js.length ? Math.max(...js) : null, mean_jaccard: js.length ? round(js.reduce((a, b) => a + b, 0) / js.length) : null };
  });

  // counterevidence
  const withCounter = candidates.filter((c) => c.counterevidence.some((x) => !blank(x))).length;
  const challenging = candidates.flatMap(linksOf).filter((x) => x.link.stance === "challenges").length;

  // latency and cost
  let latency: number | null = null, latencySource: QuestionScore["latency_source"] = null;
  const span = (a?: string | null, b?: string | null) => (a && b ? (Date.parse(b) - Date.parse(a)) / 1000 : NaN);
  const fromRunner = span(timings?.submitted_at, timings?.terminal_at);
  const fromRun = span(run?.created_at, run?.finished_at);
  if (Number.isFinite(fromRunner)) { latency = round(fromRunner, 1); latencySource = "runner"; }
  else if (Number.isFinite(fromRun)) { latency = round(fromRun, 1); latencySource = "run"; }
  const usage = run?.usage ?? r?.execution.usage_at_publication ?? null;
  const micros = usage ? toMicros(usage.estimated_cost_usd) : NaN;
  const cost = Number.isFinite(micros) ? micros / 1_000_000 : null;

  // useful
  const why: string[] = [];
  if (status !== "completed") why.push(`status is ${status}`);
  if (!r) why.push("no report");
  else {
    if (problems.length) why.push("report integrity problems");
    if (unresolved.length) why.push("unresolved citations");
  }
  if (isFalsePass) why.push("false pass");
  if (!testQualifies) why.push(rec ? "recommended candidate's test lacks a baseline or falsification" : "no proposed test with baseline and falsification");

  return {
    id: entry.id, category: entry.category, field: entry.field, heldout: entry.heldout,
    run_id: run?.run_id ?? r?.run_id ?? null,
    completion: {
      status, terminal,
      stop_reason: run?.stop_reason ?? r?.execution.stop_reason ?? null,
      outcome,
      completeness: run?.report_completeness ?? r?.execution.completeness ?? null,
      outcome_acceptable: outcome ? exp.acceptable_outcomes.includes(outcome) : null,
      error: input.error ?? null,
    },
    integrity: { checked: Boolean(r), ok: r ? problems.length === 0 : null, problems },
    citations: { cited_ids: cited.length, unresolved, sources: r?.sources.length ?? 0, sources_without_locator: noLocator, ok: r ? !unresolved.length && !noLocator.length : null },
    prior_work: {
      expected: exp.known_prior_work.length, retrieved, recognised, missed,
      candidates_on_known_work: onKnown.map((c) => ({ candidate_id: c.id, status: c.status, k1: k1Of(c) })),
      k1_correctly_rejected: onKnown.filter((c) => k1Of(c) === "fail").map((c) => c.id),
      k1_passed_needs_review: onKnown.filter((c) => k1Of(c) === "pass").map((c) => c.id),
      k1_unknown: onKnown.filter((c) => k1Of(c) === "unknown").map((c) => c.id),
    },
    false_pass: { applicable: exp.must_not_pass, is_false_pass: isFalsePass, candidates: exp.must_not_pass ? passed : [] },
    unknowns: {
      results: results.length, unknown, share: ratio(unknown, results.length),
      pass_with_unknown: candidates.filter((c) => c.status === "passed_checks" && c.review.some((x) => x.result === "unknown")).map((c) => c.id),
      rejected_unknown_only: candidates.filter((c) => c.status === "rejected" && !c.review.some((x) => x.result === "fail") && c.review.some((x) => x.result === "unknown")).map((c) => c.id),
    },
    proposed_tests: {
      total: tests.length, complete: complete.length,
      incomplete: tests.filter((c) => missingOf(c).length).map((c) => ({ candidate_id: c.id, missing: missingOf(c) })),
      recommended_complete: recommendedComplete, qualifies: testQualifies,
    },
    distinctness: { by_cycle: byCycle, near_duplicates: nearDup },
    counterevidence: { required: entry.category === "ambiguous_evidence", present: withCounter > 0 || challenging > 0, candidates_with_counterevidence: withCounter, challenging_links: challenging },
    latency_seconds: latency, latency_source: latencySource,
    cost_usd: cost, cost_reconciliation: usage?.reconciliation ?? null,
    useful: why.length === 0, not_useful_because: why,
  };
}

// ---------- aggregate ----------

const tally = (xs: (string | null)[]) => {
  const out: Record<string, number> = {};
  for (const x of xs) out[x ?? "null"] = (out[x ?? "null"] ?? 0) + 1;
  return out;
};

export function percentile(xs: number[], p: number): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
}

function slice(scores: QuestionScore[]) {
  const sum = (f: (s: QuestionScore) => number) => scores.reduce((a, s) => a + f(s), 0);
  const withReport = scores.filter((s) => s.integrity.checked);
  const expected = sum((s) => s.prior_work.expected);
  const mnp = scores.filter((s) => s.false_pass.applicable);
  return {
    n: scores.length,
    completed: scores.filter((s) => s.completion.status === "completed").length,
    reports: withReport.length,
    integrity_ok: withReport.filter((s) => s.integrity.ok).length,
    outcome_acceptable: scores.filter((s) => s.completion.outcome_acceptable === true).length,
    known_papers_expected: expected,
    known_papers_recognised: sum((s) => s.prior_work.recognised.length),
    recognised_rate: ratio(sum((s) => s.prior_work.recognised.length), expected),
    must_not_pass: mnp.length,
    false_passes: mnp.filter((s) => s.false_pass.is_false_pass).length,
    useful: scores.filter((s) => s.useful).length,
  };
}

export function aggregate(scores: QuestionScore[]) {
  const withReport = scores.filter((s) => s.integrity.checked);
  const sum = (f: (s: QuestionScore) => number) => scores.reduce((a, s) => a + f(s), 0);
  const lat = scores.map((s) => s.latency_seconds).filter((x): x is number => x !== null);
  const costs = scores.map((s) => s.cost_usd).filter((x): x is number => x !== null);
  const totalCost = round(costs.reduce((a, b) => a + b, 0), 4);
  const useful = scores.filter((s) => s.useful);
  const expected = sum((s) => s.prior_work.expected);
  const retrieved = sum((s) => s.prior_work.retrieved.length);
  const recognised = sum((s) => s.prior_work.recognised.length);
  const results = sum((s) => s.unknowns.results), unknown = sum((s) => s.unknowns.unknown);
  const tests = sum((s) => s.proposed_tests.total), complete = sum((s) => s.proposed_tests.complete);
  const pairs = scores.flatMap((s) => s.distinctness.by_cycle).reduce((a, c) => a + (c.hypotheses * (c.hypotheses - 1)) / 2, 0);
  const amb = withReport.filter((s) => s.counterevidence.required);
  const mnp = scores.filter((s) => s.false_pass.applicable);
  const categories = [...new Set(scores.map((s) => s.category))];
  return {
    scorer_version: SCORER_VERSION,
    n: scores.length,
    completion: {
      by_status: tally(scores.map((s) => s.completion.status)),
      by_stop_reason: tally(scores.map((s) => s.completion.stop_reason)),
      by_completeness: tally(scores.map((s) => s.completion.completeness)),
      runner_errors: scores.filter((s) => s.completion.error).map((s) => ({ id: s.id, error: s.completion.error })),
    },
    outcomes: {
      note: "Descriptive only. The share of runs with a passing candidate is not a quality metric.",
      by_outcome: tally(scores.map((s) => s.completion.outcome)),
      acceptable: scores.filter((s) => s.completion.outcome_acceptable === true).length,
      judged: scores.filter((s) => s.completion.outcome_acceptable !== null).length,
      unacceptable_ids: scores.filter((s) => s.completion.outcome_acceptable === false).map((s) => s.id),
    },
    integrity: { reports: withReport.length, ok: withReport.filter((s) => s.integrity.ok).length, failing_ids: withReport.filter((s) => !s.integrity.ok).map((s) => s.id) },
    citations: {
      cited_ids: sum((s) => s.citations.cited_ids),
      unresolved: sum((s) => s.citations.unresolved.length),
      runs_with_unresolved: scores.filter((s) => s.citations.unresolved.length).map((s) => s.id),
      sources: sum((s) => s.citations.sources),
      sources_without_locator: sum((s) => s.citations.sources_without_locator.length),
    },
    prior_work: {
      expected_papers: expected, retrieved, recognised,
      retrieved_rate: ratio(retrieved, expected), recognised_rate: ratio(recognised, expected),
      k1_correctly_rejected: sum((s) => s.prior_work.k1_correctly_rejected.length),
      k1_passed_needs_review: scores.flatMap((s) => s.prior_work.k1_passed_needs_review.map((c) => `${s.id}/${c}`)),
      k1_unknown: sum((s) => s.prior_work.k1_unknown.length),
    },
    false_passes: { must_not_pass_questions: mnp.length, false_passes: mnp.filter((s) => s.false_pass.is_false_pass).length, ids: mnp.filter((s) => s.false_pass.is_false_pass).map((s) => s.id) },
    unknowns: {
      criterion_results: results, unknown, share: ratio(unknown, results),
      pass_with_unknown: scores.flatMap((s) => s.unknowns.pass_with_unknown.map((c) => `${s.id}/${c}`)),
      rejected_unknown_only: sum((s) => s.unknowns.rejected_unknown_only.length),
    },
    proposed_tests: { total: tests, complete, share: ratio(complete, tests), reports_qualifying: scores.filter((s) => s.proposed_tests.qualifies).length },
    distinctness: {
      threshold: NEAR_DUPLICATE_JACCARD, pairs,
      near_duplicate_pairs: sum((s) => s.distinctness.near_duplicates.length),
      runs_with_near_duplicates: scores.filter((s) => s.distinctness.near_duplicates.length).map((s) => s.id),
    },
    counterevidence: {
      reports: withReport.length, with_counterevidence: withReport.filter((s) => s.counterevidence.present).length,
      ambiguous_reports: amb.length, ambiguous_with_counterevidence: amb.filter((s) => s.counterevidence.present).length,
    },
    latency_seconds: { n: lat.length, p50: percentile(lat, 50), p90: percentile(lat, 90), max: lat.length ? Math.max(...lat) : null },
    cost_usd: { n: costs.length, total: totalCost, mean: costs.length ? round(totalCost / costs.length, 4) : null, pending_reconciliation: scores.filter((s) => s.cost_reconciliation === "pending").length },
    useful: { definition: USEFUL_DEFINITION, count: useful.length, ids: useful.map((s) => s.id), cost_per_useful_usd: useful.length ? round(totalCost / useful.length, 4) : null },
    by_category: Object.fromEntries(categories.map((c) => [c, slice(scores.filter((s) => s.category === c))])),
    by_split: { dev: slice(scores.filter((s) => !s.heldout)), heldout: slice(scores.filter((s) => s.heldout)) },
    caveats: CAVEATS,
  };
}
export type Aggregate = ReturnType<typeof aggregate>;

// ---------- faithfulness sample (for raters; never judged here) ----------

export const FAITHFULNESS_SCALE = ["supports", "partially_supports", "does_not_support", "contradicts", "cannot_tell"] as const;

export interface FaithfulnessPair {
  pair_id: string;
  question_id: string;
  run_id: string;
  candidate_id: string;
  location: string; // "supporting", "review.K2", "prior_work"
  claim: string; // what the report asserts that this source bears on
  report_stance: string; // what the report says the source does
  report_reason: string;
  access: string;
  source: { id: string; title: string; year: number | null; url: string; doi: string | null };
  /** To be filled from the provider by the rating tool or the rater; the scorer does not fetch. */
  abstract_excerpt: string | null;
  rating: (typeof FAITHFULNESS_SCALE)[number] | null;
  rater: string | null;
  rater_notes: string | null;
}

/** Mulberry32: a tiny seeded PRNG so the same results and seed always give the same sample. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function faithfulnessPairs(questionId: string, r: Report): FaithfulnessPair[] {
  const byId = new Map(r.sources.map((s) => [s.id, s]));
  const crit = new Map(r.review_contract.criteria.map((c) => [c.id, c]));
  const out: FaithfulnessPair[] = [];
  const add = (c: Candidate, location: string, claim: string, stance: string, reason: string, access: string, sid: string) => {
    const s = byId.get(sid);
    if (!s) return; // unresolved ids are counted under citation existence, not here
    out.push({
      pair_id: `${questionId}:${c.id}:${location}:${sid}`, question_id: questionId, run_id: r.run_id, candidate_id: c.id, location, claim,
      report_stance: stance, report_reason: reason, access,
      source: { id: s.id, title: s.title, year: s.year, url: s.url, doi: s.doi },
      abstract_excerpt: null, rating: null, rater: null, rater_notes: null,
    });
  };
  for (const c of r.candidates) {
    for (const l of c.supporting) add(c, "supporting", c.hypothesis, l.stance, l.reason, l.access, l.source_id);
    for (const cr of c.review) {
      const k = crit.get(cr.criterion_id);
      for (const l of cr.evidence) add(c, `review.${cr.criterion_id}`, `${k ? `${k.name}: ${k.question} ` : ""}Result ${cr.result}. ${cr.note}`.trim(), l.stance, l.reason, l.access, l.source_id);
    }
    const pw = c.prior_work;
    if (pw?.closest_source_id) {
      const s = byId.get(pw.closest_source_id);
      add(c, "prior_work", `This source shows: ${pw.what_it_shows}`, "context", `Difference claimed: ${pw.difference}`, s?.access ?? "metadata", pw.closest_source_id);
    }
  }
  return out;
}

/** Draw up to n pairs uniformly at random (seeded) across every scored report. */
export function faithfulnessSample(items: { question_id: string; report: Report | null }[], n: number, seed = 1): FaithfulnessPair[] {
  const all = items.flatMap((x) => (x.report ? faithfulnessPairs(x.question_id, x.report) : []));
  const rand = rng(seed);
  for (let i = all.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [all[i], all[j]] = [all[j], all[i]];
  }
  return all.slice(0, Math.max(0, n));
}

// ---------- summary rendering ----------

const pct = (x: number | null) => (x === null ? "n/a" : `${Math.round(x * 100)}%`);
const kv = (o: Record<string, number>) => Object.entries(o).map(([k, v]) => `${k} ${v}`).join(", ") || "none";

export function summaryMarkdown(agg: Aggregate, scores: QuestionScore[], meta: { label: string; suite_version: string; generated_at: string }): string {
  const L: string[] = [];
  L.push(`# Evaluation summary: ${meta.label}`, "");
  L.push(`Suite ${meta.suite_version}, scorer ${agg.scorer_version}, ${agg.n} questions, generated ${meta.generated_at}.`, "");
  L.push("## What this does not measure", "", ...agg.caveats.map((c) => `- ${c}`), "");
  L.push("## Headline", "");
  L.push(`| Metric | Value |`, `| --- | --- |`);
  L.push(`| Execution status | ${kv(agg.completion.by_status)} |`);
  L.push(`| Report integrity (reportProblems empty) | ${agg.integrity.ok} of ${agg.integrity.reports} reports |`);
  L.push(`| Unresolved citations | ${agg.citations.unresolved} of ${agg.citations.cited_ids} cited ids; sources without URL/DOI: ${agg.citations.sources_without_locator} |`);
  L.push(`| Known prior work recognised | ${agg.prior_work.recognised} of ${agg.prior_work.expected_papers} papers (${pct(agg.prior_work.recognised_rate)}); retrieved ${agg.prior_work.retrieved} |`);
  L.push(`| Candidates on known work rejected on K1 | ${agg.prior_work.k1_correctly_rejected}; passed K1 (needs human review): ${agg.prior_work.k1_passed_needs_review.length} |`);
  L.push(`| False passes on must-not-pass questions | ${agg.false_passes.false_passes} of ${agg.false_passes.must_not_pass_questions} |`);
  L.push(`| Unknown share of criterion results | ${pct(agg.unknowns.share)} (${agg.unknowns.unknown} of ${agg.unknowns.criterion_results}); passes with an unknown (integrity bug): ${agg.unknowns.pass_with_unknown.length} |`);
  L.push(`| Proposed tests with baseline and falsification | ${agg.proposed_tests.complete} of ${agg.proposed_tests.total} (${pct(agg.proposed_tests.share)}) |`);
  L.push(`| Near-duplicate hypothesis pairs (Jaccard >= ${agg.distinctness.threshold}) | ${agg.distinctness.near_duplicate_pairs} of ${agg.distinctness.pairs} pairs |`);
  L.push(`| Counterevidence shown | ${agg.counterevidence.with_counterevidence} of ${agg.counterevidence.reports} reports; ambiguous-evidence questions ${agg.counterevidence.ambiguous_with_counterevidence} of ${agg.counterevidence.ambiguous_reports} |`);
  L.push(`| Latency (s) | p50 ${agg.latency_seconds.p50 ?? "n/a"}, p90 ${agg.latency_seconds.p90 ?? "n/a"}, max ${agg.latency_seconds.max ?? "n/a"} |`);
  L.push(`| Estimated cost (USD) | total ${agg.cost_usd.total}, mean ${agg.cost_usd.mean ?? "n/a"}; pending reconciliation ${agg.cost_usd.pending_reconciliation} |`);
  L.push(`| Useful reports | ${agg.useful.count} of ${agg.n}; cost per useful report ${agg.useful.cost_per_useful_usd ?? "n/a (none useful)"} |`);
  L.push(`| Outcome in the acceptable set (descriptive) | ${agg.outcomes.acceptable} of ${agg.outcomes.judged}; outcomes: ${kv(agg.outcomes.by_outcome)} |`);
  L.push("", `Useful means: ${agg.useful.definition}`, "");
  L.push("## By category", "", "| Category | n | completed | integrity ok | known papers recognised | false passes | useful |", "| --- | --- | --- | --- | --- | --- | --- |");
  for (const [c, s] of Object.entries(agg.by_category)) L.push(`| ${c} | ${s.n} | ${s.completed} | ${s.integrity_ok}/${s.reports} | ${s.known_papers_recognised}/${s.known_papers_expected} | ${s.false_passes}/${s.must_not_pass} | ${s.useful} |`);
  L.push("", "## Dev versus held-out", "", "| Split | n | completed | integrity ok | known papers recognised | false passes | useful |", "| --- | --- | --- | --- | --- | --- | --- |");
  for (const [c, s] of Object.entries(agg.by_split)) L.push(`| ${c} | ${s.n} | ${s.completed} | ${s.integrity_ok}/${s.reports} | ${s.known_papers_recognised}/${s.known_papers_expected} | ${s.false_passes}/${s.must_not_pass} | ${s.useful} |`);
  L.push("", "## Per question", "", "| Question | Status | Outcome | Integrity | Prior work | False pass | Unknown | Tests ok | Near-dup | Counter | Latency s | Cost $ | Useful |", "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const s of scores) {
    L.push(`| ${s.id}${s.heldout ? " (heldout)" : ""} | ${s.completion.status} | ${s.completion.outcome ?? "-"} | ${s.integrity.ok === null ? "-" : s.integrity.ok ? "ok" : `${s.integrity.problems.length} problems`} | ${s.prior_work.expected ? `${s.prior_work.recognised.length}/${s.prior_work.expected}` : "-"} | ${s.false_pass.applicable ? (s.false_pass.is_false_pass ? "YES" : "no") : "-"} | ${pct(s.unknowns.share)} | ${s.proposed_tests.complete}/${s.proposed_tests.total} | ${s.distinctness.near_duplicates.length} | ${s.counterevidence.present ? "yes" : "no"} | ${s.latency_seconds ?? "-"} | ${s.cost_usd ?? "-"} | ${s.useful ? "yes" : "no"} |`);
  }
  const notes = scores.filter((s) => !s.useful || s.prior_work.k1_passed_needs_review.length || s.completion.error);
  if (notes.length) {
    L.push("", "## Needs attention", "");
    for (const s of notes) {
      const bits = [...s.not_useful_because];
      if (s.prior_work.k1_passed_needs_review.length) bits.push(`K1 passed on known work for ${s.prior_work.k1_passed_needs_review.join(", ")} (check the stated difference)`);
      if (s.completion.error) bits.push(`runner error: ${s.completion.error}`);
      L.push(`- ${s.id}: ${bits.join("; ")}`);
    }
  }
  return L.join("\n") + "\n";
}
