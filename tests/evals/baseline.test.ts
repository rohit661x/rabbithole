import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { reportProblems, type Source } from "../../packages/contracts/src/index.ts";
import { buildReport, costMicros, openalexAbstract, parseArxiv, parsePubmed, readEnv } from "../../evals/baseline.ts";
import { scoreQuestion } from "../../evals/score.ts";
import { entry } from "./fixtures.ts";

const BASELINE = fileURLToPath(new URL("../../evals/baseline.ts", import.meta.url));
const noEnv = { PATH: process.env.PATH ?? "" };

test("baseline --dry-run needs no keys and sends nothing", () => {
  const out = execFileSync(process.execPath, [BASELINE, "--dry-run", "--ids", "kpw-cs-residual,snp-cs-scale"], { env: noEnv, encoding: "utf8" });
  assert.match(out, /Worst-case spend: \$0\.70/);
  assert.match(out, /Dry run: nothing was sent/);
});

test("baseline refuses to run without its model key, model and prices", () => {
  const r = spawnSync(process.execPath, [BASELINE, "--ids", "snp-cs-scale"], { env: noEnv, encoding: "utf8" });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /Refusing to run the baseline without: OPENAI_API_KEY, BASELINE_MODEL, BASELINE_PRICE_IN, BASELINE_PRICE_OUT/);
  const bad = readEnv({ OPENAI_API_KEY: "k", BASELINE_MODEL: "m", BASELINE_PRICE_IN: "0", BASELINE_PRICE_OUT: "x" });
  assert.equal(bad.ok, false);
  assert.equal(readEnv({ OPENAI_API_KEY: "k", BASELINE_MODEL: "m", BASELINE_PRICE_IN: "2.5", BASELINE_PRICE_OUT: "10" }).ok, true);
});

test("cost: USD per million tokens times tokens gives micro-dollars", () => {
  // 10k input at $2.50/M + 4k output at $10/M = $0.025 + $0.04 = $0.065
  assert.equal(costMicros(10_000, 4_000, { inPerM: 2.5, outPerM: 10 }), 65_000);
});

const sources: Source[] = [
  { id: "S1", title: "Deep Residual Learning for Image Recognition", year: 2016, url: "https://doi.org/10.1109/cvpr.2016.90", doi: "10.1109/cvpr.2016.90", provider: "openalex", kind: "paper", access: "abstract" },
];
const meta = { run_id: "b1", model: "m", generated_at: "2026-12-10T00:00:00Z", queries: [{ provider: "openalex" as const, query: "q", ok: true, results: 1, at: "2026-12-10T00:00:00Z" }],
  usage: { estimated_cost_usd: "0.05", reserved_cost_usd: "0.00", input_tokens: 1, output_tokens: 1, model_calls: 1, searches: 1, price_version: "baseline-env", reconciliation: "settled" as const } };

test("buildReport derives status and outcome by code and yields a publishable report", () => {
  const model = { interpreted: "i", summary: "s", next_action: "n", candidates: [
    { name: "Restated", hypothesis: "Residual shortcuts help deep nets", rationale: "r", mechanism: null,
      review: [{ criterion_id: "K1", result: "fail", note: "ResNet", evidence: [{ source_id: "S1", stance: "challenges", reason: "same" }] }, { criterion_id: "K2", result: "pass", note: "" }, { criterion_id: "K3", result: "pass", note: "" }, { criterion_id: "K4", result: "pass", note: "" }],
      prior_work: { closest_source_id: "S1", what_it_shows: "w", difference: "none" }, counterevidence: [], supporting: [],
      proposed_test: { summary: "s", baseline: "plain net", measurements: ["err"], confounds: [], setup: "s", falsification: "no gain", missing: [] } },
    { name: "Missing review", hypothesis: "Something else entirely different", rationale: "r", review: [{ criterion_id: "K1", result: "pass", note: "" }] },
  ] };
  const r = buildReport(entry(), model, sources, meta);
  assert.deepEqual(reportProblems(r), []);
  assert.equal(r.candidates[0].status, "rejected");
  assert.equal(r.candidates[1].status, "rejected", "criteria the model skipped become unknown and block a pass");
  assert.equal(r.candidates[1].review[1].result, "unknown");
  assert.equal(r.assessment.outcome, "no_candidate_passed");
  const s = scoreQuestion({ entry: entry(), run: null, report: r, timings: null });
  assert.deepEqual(s.prior_work.recognised, ["Deep Residual Learning for Image Recognition"]);
  assert.deepEqual(s.prior_work.k1_correctly_rejected, ["C1.1"]);
});

test("buildReport keeps an invented citation so the scorer can see it", () => {
  const model = { candidates: [{ name: "x", hypothesis: "h", review: [], supporting: [{ source_id: "S42", stance: "supports", reason: "?" }] }] };
  const r = buildReport(entry(), model, sources, meta);
  const s = scoreQuestion({ entry: entry(), run: null, report: r, timings: null });
  assert.deepEqual(s.citations.unresolved, ["S42"]);
});

test("search parsers: OpenAlex inverted index, arXiv Atom, PubMed XML", () => {
  assert.equal(openalexAbstract({ deep: [0], nets: [2], residual: [1] }), "deep residual nets");
  assert.equal(openalexAbstract(null), null);
  const atom = `<feed><entry><id>http://arxiv.org/abs/1512.03385v1</id><published>2015-12-10T00:00:00Z</published><title>Deep Residual
  Learning</title><summary>We present a residual learning framework.</summary><arxiv:doi>10.1109/CVPR.2016.90</arxiv:doi></entry></feed>`;
  assert.deepEqual(parseArxiv(atom), [{ title: "Deep Residual Learning", year: 2015, url: "http://arxiv.org/abs/1512.03385v1", doi: "10.1109/CVPR.2016.90", provider: "arxiv", abstract: "We present a residual learning framework." }]);
  const pm = `<PubmedArticleSet><PubmedArticle><MedlineCitation><PMID Version="1">22745249</PMID><Article><Journal><JournalIssue><PubDate><Year>2012</Year></PubDate></JournalIssue></Journal>
  <ArticleTitle>A programmable dual-RNA-guided DNA endonuclease.</ArticleTitle><Abstract><AbstractText Label="A">Part one.</AbstractText><AbstractText>Part two.</AbstractText></Abstract></Article></MedlineCitation>
  <PubmedData><ArticleIdList><ArticleId IdType="doi">10.1126/science.1225829</ArticleId></ArticleIdList></PubmedData></PubmedArticle></PubmedArticleSet>`;
  assert.deepEqual(parsePubmed(pm), [{ title: "A programmable dual-RNA-guided DNA endonuclease.", year: 2012, url: "https://pubmed.ncbi.nlm.nih.gov/22745249/", doi: "10.1126/science.1225829", provider: "pubmed", abstract: "Part one. Part two." }]);
});
