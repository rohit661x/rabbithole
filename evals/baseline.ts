// Comparison baseline: "a strong model with the same search access and a comparable spending limit".
// One pass per question: search the same providers once with the question, then one model call over
// the abstracts, returning a report.v1 object so evals/score.ts scores it exactly like a Rabbithole run.
//
//   node evals/baseline.ts --dry-run --ids a,b,c
//   OPENAI_API_KEY=... BASELINE_MODEL=... BASELINE_PRICE_IN=... BASELINE_PRICE_OUT=... node evals/baseline.ts --ids a,b,c
//
// BASELINE_PRICE_IN / BASELINE_PRICE_OUT are USD per million tokens for BASELINE_MODEL. They are
// required because without them the per-question cost cap cannot be enforced.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { SOURCES, type SourceId } from "../packages/contracts/src/request.ts";
import { REPORT_SCHEMA_VERSION, STANDARD_LIMITATIONS } from "../packages/contracts/src/report.ts";
import type { Candidate, CriterionResult, EvidenceLink, Report, Source } from "../packages/contracts/src/report.ts";
import type { RunView, UsageSnapshot } from "../packages/contracts/src/run.ts";
import { fromMicros, toMicros } from "../packages/contracts/src/limits.ts";
import { loadSuite, toRequest } from "./suite.ts";
import type { QuestionEntry } from "./suite.ts";
import { RESULTS_DIR, USAGE, parseArgs, planSpend, planText, pool, selectQuestions, stamp, writeScores } from "./run.ts";
import type { RawResult } from "./run.ts";

export const BASELINE_VERSION = "baseline.v1";
const UA = "rabbithole-evals-baseline/1 (research evaluation)";
const PER_PROVIDER = 5;
const ABSTRACT_CHARS = 1200;
const MAX_OUTPUT_TOKENS = 4000;

/** A fixed, generic review contract. The lab freezes its own per run; this difference is documented. */
export const BASELINE_CRITERIA = [
  { id: "K1", name: "No match in our search", question: "Is the hypothesis missing from every source listed (no source already reports the same cause and outcome)?" },
  { id: "K2", name: "Testable", question: "Is there a feasible test with a baseline and a result that would show the hypothesis is wrong?" },
  { id: "K3", name: "Consistent with evidence", question: "Is the hypothesis consistent with the listed evidence, with no source directly contradicting it?" },
  { id: "K4", name: "Specific mechanism", question: "Does the hypothesis name a specific mechanism rather than a vague association?" },
];

export interface Found { title: string; year: number | null; url: string; doi: string | null; provider: SourceId; abstract: string | null }

// ---------- search (free scholarly APIs, one query per provider) ----------

export function openalexAbstract(inv: Record<string, number[]> | null | undefined): string | null {
  if (!inv) return null;
  const words: string[] = [];
  for (const [w, idx] of Object.entries(inv)) for (const i of idx) words[i] = w;
  return words.filter(Boolean).join(" ") || null;
}

const strip = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();

export function parseArxiv(xml: string): Found[] {
  return [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(([, e]) => {
    const tag = (t: string) => e.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`))?.[1] ?? "";
    const doi = e.match(/<arxiv:doi[^>]*>([^<]+)<\/arxiv:doi>/)?.[1] ?? null;
    return { title: strip(tag("title")), year: Number(tag("published").slice(0, 4)) || null, url: strip(tag("id")), doi, provider: "arxiv" as const, abstract: strip(tag("summary")) || null };
  }).filter((f) => f.title);
}

export function parsePubmed(xml: string): Found[] {
  return [...xml.matchAll(/<PubmedArticle>([\s\S]*?)<\/PubmedArticle>/g)].map(([, a]) => {
    const pmid = a.match(/<PMID[^>]*>(\d+)<\/PMID>/)?.[1] ?? "";
    const title = strip(a.match(/<ArticleTitle[^>]*>([\s\S]*?)<\/ArticleTitle>/)?.[1] ?? "");
    const abstract = [...a.matchAll(/<AbstractText[^>]*>([\s\S]*?)<\/AbstractText>/g)].map((m) => strip(m[1])).join(" ") || null;
    const year = Number(a.match(/<PubDate>[\s\S]*?<Year>(\d{4})<\/Year>/)?.[1]) || null;
    const doi = a.match(/<ArticleId IdType="doi">([^<]+)<\/ArticleId>/)?.[1] ?? null;
    return { title, year, url: `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`, doi, provider: "pubmed" as const, abstract };
  }).filter((f) => f.title);
}

async function getText(url: string): Promise<string> {
  const res = await fetch(url, { headers: { "User-Agent": UA } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

export async function searchProvider(p: SourceId, q: string): Promise<Found[]> {
  const e = encodeURIComponent(q);
  if (p === "openalex") {
    const d = JSON.parse(await getText(`https://api.openalex.org/works?search=${e}&per-page=${PER_PROVIDER}&select=id,doi,title,publication_year,abstract_inverted_index`));
    return (d.results ?? []).map((w: any) => ({ title: w.title ?? "", year: w.publication_year ?? null, url: w.doi ?? w.id, doi: w.doi?.replace("https://doi.org/", "") ?? null, provider: "openalex", abstract: openalexAbstract(w.abstract_inverted_index) })).filter((f: Found) => f.title);
  }
  if (p === "crossref") {
    const d = JSON.parse(await getText(`https://api.crossref.org/works?query=${e}&rows=${PER_PROVIDER}&select=DOI,title,issued,abstract,URL`));
    return (d.message?.items ?? []).map((w: any) => ({ title: strip(w.title?.[0] ?? ""), year: w.issued?.["date-parts"]?.[0]?.[0] ?? null, url: w.URL ?? `https://doi.org/${w.DOI}`, doi: w.DOI ?? null, provider: "crossref", abstract: w.abstract ? strip(w.abstract) : null })).filter((f: Found) => f.title);
  }
  if (p === "arxiv") return parseArxiv(await getText(`https://export.arxiv.org/api/query?search_query=all:${e}&max_results=${PER_PROVIDER}`));
  const ids = JSON.parse(await getText(`https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&retmode=json&retmax=${PER_PROVIDER}&term=${e}`)).esearchresult?.idlist ?? [];
  if (!ids.length) return [];
  return parsePubmed(await getText(`https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=pubmed&retmode=xml&id=${ids.join(",")}`));
}

// ---------- prompt, cost and report ----------

export interface Prices { inPerM: number; outPerM: number }
/** Conservative token estimate: 3 characters per token. */
export const estTokens = (s: string) => Math.ceil(s.length / 3);
export const costMicros = (inTok: number, outTok: number, p: Prices) => Math.ceil(inTok * p.inPerM + outTok * p.outPerM);

export function buildPrompt(entry: QuestionEntry, sources: Source[], abstracts: Map<string, string | null>): string {
  const list = sources.map((s) => `[${s.id}] ${s.title} (${s.year ?? "n.d."})\n${(abstracts.get(s.id) ?? "(no abstract)").slice(0, ABSTRACT_CHARS)}`).join("\n\n");
  return [
    "You are a careful research assistant. Using ONLY the sources below (titles and abstracts), propose up to three distinct hypotheses that answer the question, review each against the criteria, and return JSON.",
    `Question: ${entry.question}`,
    entry.context ? `Context: ${entry.context}` : "",
    `Criteria (answer pass only if the answer is clearly yes; use unknown when the sources cannot tell):\n${BASELINE_CRITERIA.map((c) => `${c.id} ${c.name}: ${c.question}`).join("\n")}`,
    `Sources:\n${list || "(no sources were found)"}`,
    "Cite sources only by the ids above. Return exactly this JSON shape:",
    `{"interpreted": string, "summary": string, "next_action": string, "candidates": [{"name": string, "hypothesis": string, "rationale": string, "mechanism": string|null,
 "review": [{"criterion_id": "K1".."K4", "result": "pass"|"fail"|"unknown", "note": string, "evidence": [{"source_id": string, "stance": "supports"|"challenges"|"context", "reason": string}]}],
 "prior_work": {"closest_source_id": string|null, "what_it_shows": string, "difference": string} | null, "counterevidence": [string],
 "supporting": [{"source_id": string, "stance": "supports"|"challenges"|"context", "reason": string}],
 "proposed_test": {"summary": string, "baseline": string|null, "measurements": [string], "confounds": [string], "setup": string, "falsification": string|null, "missing": [string]}}]}`,
  ].filter(Boolean).join("\n\n");
}

const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);
const str = (v: unknown, d = ""): string => (typeof v === "string" ? v : d);
const strOrNull = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);
const stance = (v: unknown): EvidenceLink["stance"] => (v === "supports" || v === "challenges" ? v : "context");
const link = (l: any): EvidenceLink => ({ source_id: str(l?.source_id), stance: stance(l?.stance), reason: str(l?.reason), access: "abstract" });

/**
 * Turn the model's JSON into a report.v1. Status, outcome and limitations are derived by code, the
 * same rules the lab applies. Source ids are kept exactly as the model wrote them, so invented
 * citations remain visible to the scorer rather than being cleaned away.
 */
export function buildReport(entry: QuestionEntry, model: any, sources: Source[], meta: { run_id: string; model: string; generated_at: string; usage: UsageSnapshot; queries: Report["coverage"]["queries"] }): Report {
  const candidates: Candidate[] = arr(model?.candidates).slice(0, 3).map((c: any, i: number) => {
    const byId = new Map(arr(c?.review).map((r: any) => [str(r?.criterion_id), r]));
    const review: CriterionResult[] = BASELINE_CRITERIA.map((k) => {
      const r = byId.get(k.id);
      const result = r?.result === "pass" || r?.result === "fail" ? r.result : "unknown";
      return { criterion_id: k.id, result, note: str(r?.note, r ? "" : "Not assessed by the model."), evidence: arr(r?.evidence).map(link) };
    });
    const t = c?.proposed_test;
    return {
      id: `C1.${i + 1}`, cycle: 1, name: str(c?.name, `Hypothesis ${i + 1}`), hypothesis: str(c?.hypothesis), rationale: str(c?.rationale), mechanism: strOrNull(c?.mechanism),
      status: review.every((x) => x.result === "pass") ? "passed_checks" : "rejected",
      review,
      prior_work: c?.prior_work ? { closest_source_id: strOrNull(c.prior_work.closest_source_id), what_it_shows: str(c.prior_work.what_it_shows), difference: str(c.prior_work.difference) } : null,
      counterevidence: arr(c?.counterevidence).filter((x: unknown) => typeof x === "string"),
      supporting: arr(c?.supporting).map(link),
      proposed_test: t ? { summary: str(t.summary), baseline: strOrNull(t.baseline), measurements: arr(t.measurements).map(String), confounds: arr(t.confounds).map(String), setup: str(t.setup), falsification: strOrNull(t.falsification), missing: arr(t.missing).map(String), datasets: [] } : null,
      review_summary: null,
    };
  });
  const passed = candidates.filter((c) => c.status === "passed_checks");
  const outcome = !sources.length ? "insufficient_evidence" : passed.length ? "candidate_passed_checks" : "no_candidate_passed";
  const providers = [...new Set(meta.queries.map((q) => q.provider))].map((p) => {
    const qs = meta.queries.filter((q) => q.provider === p);
    return { provider: p, searches: qs.length, succeeded: qs.filter((q) => q.ok).length, failed: qs.filter((q) => !q.ok).length, results: qs.reduce((a, q) => a + q.results, 0) };
  });
  return {
    schema_version: REPORT_SCHEMA_VERSION, run_id: meta.run_id, revision: 1, generated_at: meta.generated_at,
    question: { original: entry.question, interpreted: str(model?.interpreted, entry.question), context: entry.context ?? null, in_scope: entry.constraints?.in_scope ?? [], out_of_scope: entry.constraints?.out_of_scope ?? [], assumptions: [] },
    assessment: { outcome, summary: str(model?.summary), recommended_candidate_id: passed[0]?.id ?? null, next_action: str(model?.next_action) },
    review_contract: { hash: BASELINE_VERSION, criteria: BASELINE_CRITERIA },
    candidates,
    strategy_history: [{ version: 1, team: [], lessons: [], reason: null }],
    coverage: { evidence_access: "abstracts", providers, queries: meta.queries, sources_inspected: sources.length },
    sources,
    limitations: [...STANDARD_LIMITATIONS],
    provenance: { engine: `rabbithole-evals/${BASELINE_VERSION}`, prompt_version: BASELINE_VERSION, models: [{ role: "single-pass", model: meta.model }], contract_hash: BASELINE_VERSION, price_version: "baseline-env" },
    execution: { status: "completed", stop_reason: passed.length ? "objective_met" : "cycle_limit", completeness: "full", cycles_run: 1, usage_at_publication: meta.usage },
  };
}

// ---------- one question ----------

interface Env { apiKey: string; model: string; prices: Prices }

async function baselineOne(entry: QuestionEntry, env: Env, suiteVersion: string): Promise<RawResult> {
  const t0 = new Date();
  const runId = `baseline_${entry.id}_${stamp(t0)}`;
  const raw: RawResult = {
    raw_version: "eval-raw.v1", id: entry.id, suite_version: suiteVersion, system: `baseline:${env.model}`, entry, idempotency_key: null,
    request: toRequest(entry, suiteVersion), accepted: null, run: null, result_raw: null, report: null, timings: { submitted_at: t0.toISOString(), terminal_at: null }, error: null,
  };
  const providers = (entry.constraints?.allowed_sources ?? [...SOURCES]) as SourceId[];
  const queries: Report["coverage"]["queries"] = [];
  const found: Found[] = [];
  for (const p of providers) {
    try {
      const r = await searchProvider(p, entry.question);
      found.push(...r);
      queries.push({ provider: p, query: entry.question, ok: true, results: r.length, at: new Date().toISOString() });
    } catch {
      queries.push({ provider: p, query: entry.question, ok: false, results: 0, at: new Date().toISOString() });
    }
    await new Promise((r) => setTimeout(r, 400)); // be polite to free APIs
  }
  // Deduplicate by DOI, then title.
  const seen = new Set<string>();
  const unique = found.filter((f) => { const k = (f.doi ?? f.title).toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
  let sources: Source[] = unique.map((f, i) => ({ id: `S${i + 1}`, title: f.title, year: f.year, url: f.url, doi: f.doi, provider: f.provider, kind: "paper", access: f.abstract ? "abstract" : "metadata" }));
  const abstracts = new Map(unique.map((f, i) => [`S${i + 1}`, f.abstract]));

  // Comparable spending limit: the worst case (prompt + full output) must fit the question's own cap.
  const cap = toMicros(entry.budget.max_cost_usd);
  let prompt = buildPrompt(entry, sources, abstracts);
  while (sources.length && costMicros(estTokens(prompt), MAX_OUTPUT_TOKENS, env.prices) > cap) {
    sources = sources.slice(0, -1);
    prompt = buildPrompt(entry, sources, abstracts);
  }
  const usage = (micros: number, inT: number, outT: number, calls: number): UsageSnapshot => ({
    estimated_cost_usd: fromMicros(micros), reserved_cost_usd: "0.00", input_tokens: inT, output_tokens: outT, model_calls: calls,
    searches: queries.length, price_version: "baseline-env", reconciliation: "settled",
  });
  const fail = (msg: string, u: UsageSnapshot) => {
    raw.error = msg;
    raw.timings.terminal_at = new Date().toISOString();
    raw.run = runView(runId, entry, "failed", "provider_failure", u, t0);
    return raw;
  };
  if (costMicros(estTokens(prompt), MAX_OUTPUT_TOKENS, env.prices) > cap) return fail("budget too small for even an empty prompt", usage(0, 0, 0, 0));

  let body: any;
  try {
    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: env.model, messages: [{ role: "user", content: prompt }], response_format: { type: "json_object" }, max_completion_tokens: MAX_OUTPUT_TOKENS }),
    });
    body = await res.json();
    if (!res.ok) return fail(`model call failed: HTTP ${res.status} ${String(body?.error?.message ?? "").slice(0, 200)}`, usage(0, 0, 0, 1));
  } catch (e) {
    return fail(`model call failed: ${String(e)}`, usage(0, 0, 0, 1));
  }
  const inT = body?.usage?.prompt_tokens ?? estTokens(prompt), outT = body?.usage?.completion_tokens ?? MAX_OUTPUT_TOKENS;
  const u = usage(costMicros(inT, outT, env.prices), inT, outT, 1);
  let parsed: unknown;
  try { parsed = JSON.parse(body?.choices?.[0]?.message?.content ?? ""); } catch { return fail("model returned invalid JSON", u); }
  raw.result_raw = parsed;
  raw.report = buildReport(entry, parsed, sources, { run_id: runId, model: env.model, generated_at: new Date().toISOString(), usage: u, queries });
  raw.timings.terminal_at = new Date().toISOString();
  raw.run = runView(runId, entry, "completed", raw.report.execution.stop_reason, u, t0, raw.report.assessment.outcome);
  return raw;
}

function runView(runId: string, entry: QuestionEntry, status: RunView["status"], stop: RunView["stop_reason"], usage: UsageSnapshot, t0: Date, outcome: RunView["research_outcome"] = null): RunView {
  const now = new Date().toISOString();
  return {
    schema_version: "run.v1", run_id: runId, status, phase: "finished", cycle: 1, research_outcome: outcome, report_completeness: status === "completed" ? "full" : "none",
    stop_reason: stop, visibility: "private", question: entry.question, client: "baseline", created_at: t0.toISOString(), started_at: t0.toISOString(), finished_at: now,
    deadline_at: now, limits: { max_cost_usd: entry.budget.max_cost_usd, max_duration_seconds: 0, max_cycles: 1, max_searches: 4 }, usage, summary: null, poll_after_seconds: null,
    links: { self: "", result: "", cancel: "", events: "", report_markdown: "", web: "" },
  };
}

// ---------- main ----------

export function readEnv(e: Record<string, string | undefined>): { ok: true; env: Env } | { ok: false; missing: string[] } {
  const missing = ["OPENAI_API_KEY", "BASELINE_MODEL", "BASELINE_PRICE_IN", "BASELINE_PRICE_OUT"].filter((k) => !e[k]);
  const pin = Number(e.BASELINE_PRICE_IN), pout = Number(e.BASELINE_PRICE_OUT);
  if (e.BASELINE_PRICE_IN && !(pin > 0)) missing.push("BASELINE_PRICE_IN (a positive number, USD per million input tokens)");
  if (e.BASELINE_PRICE_OUT && !(pout > 0)) missing.push("BASELINE_PRICE_OUT (a positive number, USD per million output tokens)");
  if (missing.length) return { ok: false, missing };
  return { ok: true, env: { apiKey: e.OPENAI_API_KEY!, model: e.BASELINE_MODEL!, prices: { inPerM: pin, outPerM: pout } } };
}

async function main(argv: string[]): Promise<number> {
  let o;
  try { o = parseArgs(argv); } catch (e) { console.error((e as Error).message); console.error(USAGE); return 2; }
  if (o.help) { console.log("Baseline: same options as evals/run.ts (except --rescore).\n\n" + USAGE); return 0; }
  const suite = loadSuite(o.suitePath ?? undefined);
  let qs: QuestionEntry[];
  try { qs = selectQuestions(suite, o); } catch (e) { console.error((e as Error).message); return 2; }
  if (!qs.length) { console.error("no questions selected"); return 2; }
  const plan = planSpend(qs, o.maxTotalUsd);
  console.log(planText(suite, qs, plan, { concurrency: 0 }, "baseline (OpenAI chat completions + free scholarly search APIs)"));
  console.log(`\nBaseline per question: one search per allowed provider (${PER_PROVIDER} results each) with the question text, then one model call; prompt trimmed so that worst-case cost fits the question's max_cost_usd.`);
  if (!plan.ok) return 2;
  if (o.dryRun) { console.log("\nDry run: nothing was sent."); return 0; }
  const env = readEnv(process.env);
  if (!env.ok) { console.error(`Refusing to run the baseline without: ${env.missing.join(", ")}.`); return 2; }
  const dir = o.out ?? join(RESULTS_DIR, `${stamp(new Date())}-baseline`);
  mkdirSync(dir, { recursive: true });
  console.log(`\nWriting to ${dir}`);
  const raws = await pool(qs, Math.min(o.concurrency, 2), async (q) => {
    const raw = await baselineOne(q, env.env, suite.version);
    writeFileSync(join(dir, `${q.id}.json`), JSON.stringify(raw, null, 2));
    console.log(`  ${q.id}: ${raw.error ?? raw.report?.assessment.outcome}`);
    return raw;
  });
  const agg = writeScores(dir, raws, o, `baseline ${env.env.model} on ${suite.version}`, new Date());
  console.log(`\nDone. ${join(dir, "summary.md")} (useful ${agg.useful.count}/${agg.n}, est. cost $${agg.cost_usd.total})`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => { console.error(e); process.exitCode = 1; });
}
