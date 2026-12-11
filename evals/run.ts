// Evaluation runner: starts research runs over HTTP, waits for them, saves the raw JSON and scores it.
//
//   node evals/run.ts --dry-run                      # what would run, and the worst-case spend
//   node evals/run.ts --ids a,b,c                    # run three questions (needs RABBITHOLE_API_KEY)
//   node evals/run.ts --rescore evals/results/<dir>  # score saved results again, no API calls
//
// Every request uses Idempotency-Key eval-<suite version>-<id>, so re-running the same suite version
// returns the existing runs instead of paying for new ones. Runs under Node 22 type stripping.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SERVICE_DEFAULTS, fromMicros, toMicros } from "../packages/contracts/src/limits.ts";
import { isTerminal } from "../packages/contracts/src/run.ts";
import type { ExecutionStatus, RunView } from "../packages/contracts/src/run.ts";
import type { Report } from "../packages/contracts/src/report.ts";
import type { ResearchRequest } from "../packages/contracts/src/request.ts";
import { CATEGORIES, idempotencyKey, loadSuite, toRequest } from "./suite.ts";
import type { QuestionEntry, Suite } from "./suite.ts";
import { aggregate, faithfulnessSample, scoreQuestion, summaryMarkdown } from "./score.ts";
import type { Timings } from "./score.ts";

export const DEFAULT_API_URL = "https://vkgwylcynvnntirqfdbr.supabase.co/functions/v1/research-api";
export const DEFAULT_MAX_TOTAL_USD = "3.00";
export const RESULTS_DIR = fileURLToPath(new URL("./results/", import.meta.url));

export interface Options {
  ids: string[] | null;
  category: string | null;
  heldout: "exclude" | "only" | "include";
  limit: number | null;
  concurrency: number;
  maxTotalUsd: string;
  dryRun: boolean;
  out: string | null;
  suitePath: string | null;
  rescore: string | null;
  sample: number;
  seed: number;
  help: boolean;
}

export const USAGE = `Usage: node evals/run.ts [options]

Selection (held-out questions are excluded unless asked for):
  --ids a,b,c            only these question ids
  --category NAME        only this category (${CATEGORIES.join(", ")})
  --heldout              only the held-out questions (final evaluation only; never tune on them)
  --include-heldout      development and held-out questions together
  --limit N              at most N questions, in file order

Spending:
  --max-total-usd X      refuse to start if the sum of per-run max_cost_usd exceeds X (default ${DEFAULT_MAX_TOTAL_USD})
  --dry-run              print what would run and the worst-case spend, then exit; no network, no key needed

Running:
  --concurrency N        runs in flight at once (default 2, the per-workspace active-run limit)
  --out DIR              results directory (default evals/results/<timestamp>)
  --suite PATH           question file (default evals/questions.json)
  --sample N             faithfulness pairs to sample for rating (default 40)
  --seed N               sampling seed (default 1)
  --rescore DIR          re-score saved raw results in DIR; no API calls

Environment: RABBITHOLE_API_URL (default ${DEFAULT_API_URL}), RABBITHOLE_API_KEY (rh_live_..., required unless --dry-run or --rescore).
`;

export function parseArgs(argv: string[]): Options {
  const o: Options = { ids: null, category: null, heldout: "exclude", limit: null, concurrency: 2, maxTotalUsd: DEFAULT_MAX_TOTAL_USD, dryRun: false, out: null, suitePath: null, rescore: null, sample: 40, seed: 1, help: false };
  const val = (i: number, flag: string) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`${flag} needs a value`);
    return v;
  };
  const int = (v: string, flag: string, min: number) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < min) throw new Error(`${flag} must be a whole number >= ${min}`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case "--ids": o.ids = val(i, a).split(",").map((s) => s.trim()).filter(Boolean); i++; break;
      case "--category": o.category = val(i, a); i++; break;
      case "--heldout": o.heldout = "only"; break;
      case "--include-heldout": o.heldout = "include"; break;
      case "--limit": o.limit = int(val(i, a), a, 1); i++; break;
      case "--concurrency": o.concurrency = int(val(i, a), a, 1); i++; break;
      case "--max-total-usd": o.maxTotalUsd = val(i, a); i++; break;
      case "--dry-run": o.dryRun = true; break;
      case "--out": o.out = val(i, a); i++; break;
      case "--suite": o.suitePath = val(i, a); i++; break;
      case "--rescore": o.rescore = val(i, a); i++; break;
      case "--sample": o.sample = int(val(i, a), a, 0); i++; break;
      case "--seed": o.seed = int(val(i, a), a, 0); i++; break;
      case "--help": case "-h": o.help = true; break;
      default: throw new Error(`unknown option ${a}`);
    }
  }
  if (!Number.isFinite(toMicros(o.maxTotalUsd))) throw new Error("--max-total-usd must be a decimal amount such as 3.00");
  if (o.category && !(CATEGORIES as readonly string[]).includes(o.category)) throw new Error(`unknown category ${o.category}`);
  return o;
}

/** Apply the filters. Naming a held-out id without --heldout/--include-heldout is an error, not a silent skip. */
export function selectQuestions(suite: Suite, o: Pick<Options, "ids" | "category" | "heldout" | "limit">): QuestionEntry[] {
  const byId = new Map(suite.questions.map((q) => [q.id, q]));
  if (o.ids) {
    const unknown = o.ids.filter((id) => !byId.has(id));
    if (unknown.length) throw new Error(`unknown question ids: ${unknown.join(", ")}`);
    const held = o.ids.filter((id) => byId.get(id)!.heldout);
    if (held.length && o.heldout === "exclude") throw new Error(`held-out questions need --heldout or --include-heldout: ${held.join(", ")}`);
  }
  let qs = suite.questions.filter((q) => (o.heldout === "only" ? q.heldout : o.heldout === "exclude" ? !q.heldout : true));
  if (o.ids) qs = qs.filter((q) => o.ids!.includes(q.id));
  if (o.category) qs = qs.filter((q) => q.category === o.category);
  if (o.limit !== null) qs = qs.slice(0, o.limit);
  return qs;
}

export interface SpendPlan {
  total_micros: number;
  total_usd: string;
  limit_usd: string;
  ok: boolean;
  per_run: { id: string; max_cost_usd: string }[];
}

/** Worst case = the sum of every run's own cost cap, which the service enforces per run. */
export function planSpend(qs: QuestionEntry[], maxTotalUsd: string): SpendPlan {
  const per_run = qs.map((q) => {
    const m = toMicros(q.budget.max_cost_usd);
    if (!Number.isFinite(m)) throw new Error(`${q.id} has no valid budget.max_cost_usd; every eval question must cap its spend`);
    return { id: q.id, max_cost_usd: fromMicros(m) };
  });
  const total = qs.reduce((a, q) => a + toMicros(q.budget.max_cost_usd), 0);
  const limit = toMicros(maxTotalUsd);
  return { total_micros: total, total_usd: fromMicros(total), limit_usd: fromMicros(limit), ok: total <= limit, per_run };
}

export function planText(suite: Suite, qs: QuestionEntry[], plan: SpendPlan, o: Pick<Options, "concurrency">, apiUrl: string): string {
  const L = [`Suite ${suite.suite} ${suite.version}: ${qs.length} question(s) selected.`, `API: ${apiUrl}`, ""];
  for (const q of qs) L.push(`  ${q.id.padEnd(26)} ${q.category.padEnd(22)} ${q.heldout ? "heldout " : "dev     "} max $${q.budget.max_cost_usd}  cycles ${q.budget.max_cycles}  key ${idempotencyKey(suite.version, q.id)}`);
  L.push("", `Worst-case spend: $${plan.total_usd} (sum of per-run max_cost_usd). Suite cap: $${plan.limit_usd}.`);
  if (!plan.ok) L.push(`REFUSED: worst-case spend $${plan.total_usd} exceeds --max-total-usd $${plan.limit_usd}. Select fewer questions or raise the cap deliberately.`);
  if (plan.total_micros > toMicros(SERVICE_DEFAULTS.workspace_daily_usd)) L.push(`Warning: above the default workspace daily allowance ($${SERVICE_DEFAULTS.workspace_daily_usd}); later runs may be refused with quota_exceeded.`);
  if (o.concurrency > SERVICE_DEFAULTS.max_active_runs_per_workspace) L.push(`Warning: concurrency ${o.concurrency} exceeds the default ${SERVICE_DEFAULTS.max_active_runs_per_workspace} active runs per workspace; expect rate_limited retries.`);
  return L.join("\n");
}

// ---------- HTTP ----------

export interface RawResult {
  raw_version: "eval-raw.v1";
  id: string;
  suite_version: string;
  system: string; // "rabbithole" or "baseline:<model>"
  entry: QuestionEntry;
  idempotency_key: string | null;
  request: ResearchRequest;
  accepted: unknown;
  run: RunView | null;
  result_raw: unknown;
  report: Report | null;
  timings: Timings;
  error: string | null;
}

export interface Ctx {
  apiUrl: string;
  apiKey: string;
  suiteVersion: string;
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
  log: (s: string) => void;
}

interface Reply { status: number; body: any; retryAfter: number | null }

async function call(ctx: Ctx, method: "GET" | "POST", path: string, body?: unknown, key?: string): Promise<Reply> {
  const headers: Record<string, string> = { Authorization: `Bearer ${ctx.apiKey}`, Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (key) headers["Idempotency-Key"] = key;
  const res = await ctx.fetch(`${ctx.apiUrl.replace(/\/$/, "")}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let parsed: unknown = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = { error: { code: "invalid_json", message: text.slice(0, 200), retryable: res.status >= 500 } }; }
  const ra = Number(res.headers.get("retry-after"));
  return { status: res.status, body: parsed, retryAfter: Number.isFinite(ra) && ra > 0 ? ra : null };
}

const errCode = (r: Reply) => (r.body?.error?.code as string | undefined) ?? `http_${r.status}`;
const retryable = (r: Reply) => r.status >= 500 || r.status === 429 || r.body?.error?.retryable === true;

/** Call with retries on documented-retryable errors. Creation is safe to retry: the idempotency key is reused. */
async function withRetry(ctx: Ctx, what: string, f: () => Promise<Reply>, attempts = 6): Promise<Reply> {
  let last: Reply | null = null;
  for (let i = 0; i < attempts; i++) {
    try {
      last = await f();
      if (last.status < 400 || !retryable(last)) return last;
      ctx.log(`  ${what}: ${errCode(last)}, retrying`);
    } catch (e) {
      last = { status: 0, body: { error: { code: "network_error", message: String(e), retryable: true } }, retryAfter: null };
      ctx.log(`  ${what}: network error, retrying`);
    }
    await ctx.sleep(1000 * (last.retryAfter ?? Math.min(60, 2 ** i * 2)));
  }
  return last!;
}

/** The Report from a result body: either the report itself or wrapped as { report }. */
export function extractReport(body: any): Report | null {
  if (body?.schema_version === "report.v1") return body as Report;
  if (body?.report?.schema_version === "report.v1") return body.report as Report;
  return null;
}

export async function runOne(entry: QuestionEntry, ctx: Ctx): Promise<RawResult> {
  const key = idempotencyKey(ctx.suiteVersion, entry.id);
  const request = toRequest(entry, ctx.suiteVersion);
  const out: RawResult = {
    raw_version: "eval-raw.v1", id: entry.id, suite_version: ctx.suiteVersion, system: "rabbithole", entry, idempotency_key: key, request,
    accepted: null, run: null, result_raw: null, report: null, timings: { submitted_at: ctx.now().toISOString(), terminal_at: null }, error: null,
  };
  const created = await withRetry(ctx, `${entry.id} create`, () => call(ctx, "POST", "/v1/runs", request, key));
  if (created.status >= 400 || !created.body?.run_id) {
    out.error = `create failed: ${errCode(created)}${created.body?.error?.message ? ` (${created.body.error.message})` : ""}`;
    out.accepted = created.body;
    return out;
  }
  out.accepted = created.body;
  const runId: string = created.body.run_id;
  ctx.log(`  ${entry.id}: ${created.body.created === false ? "existing" : "new"} run ${runId}`);

  const maxSeconds = (entry.budget.max_duration_seconds ?? 1800) + 300;
  const giveUp = ctx.now().getTime() + maxSeconds * 1000;
  let wait = Number(created.body.poll_after_seconds ?? 3);
  let status: ExecutionStatus | null = null;
  while (true) {
    await ctx.sleep(1000 * Math.min(30, Math.max(0, wait)));
    const r = await withRetry(ctx, `${entry.id} poll`, () => call(ctx, "GET", `/v1/runs/${encodeURIComponent(runId)}`));
    if (r.status >= 400) { out.error = `poll failed: ${errCode(r)}`; return out; }
    out.run = r.body as RunView;
    status = out.run.status;
    if (isTerminal(status)) break;
    if (ctx.now().getTime() > giveUp) { out.error = `poll_timeout after ${maxSeconds}s (last status ${status}); the run was not cancelled`; return out; }
    wait = out.run.poll_after_seconds ?? 5;
  }
  out.timings.terminal_at = ctx.now().toISOString();
  ctx.log(`  ${entry.id}: ${status}, outcome ${out.run.research_outcome ?? "none"}`);

  let res: Reply | null = null;
  for (let i = 0; i < 5; i++) {
    res = await withRetry(ctx, `${entry.id} result`, () => call(ctx, "GET", `/v1/runs/${encodeURIComponent(runId)}/result`));
    if (errCode(res) !== "not_ready") break;
    await ctx.sleep(3000);
  }
  out.result_raw = res!.body;
  out.report = extractReport(res!.body);
  if (!out.report && out.run.report_completeness !== "none") out.error = `result had no report: ${res!.status >= 400 ? errCode(res!) : "unrecognised body"}`;
  return out;
}

/** Run tasks with at most `limit` in flight. Results keep input order. */
export async function pool<T, R>(items: T[], limit: number, f: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const i = next++; out[i] = await f(items[i]); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// ---------- scoring and files ----------

const NOT_RAW = new Set(["summary.json", "faithfulness-sample.json"]);

export function loadRaw(dir: string): RawResult[] {
  const files: string[] = readdirSync(dir);
  return files.filter((f) => f.endsWith(".json") && !NOT_RAW.has(f)).sort()
    .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as RawResult)
    .filter((r) => r.raw_version === "eval-raw.v1");
}

export function writeScores(dir: string, raws: RawResult[], o: Pick<Options, "sample" | "seed">, label: string, now: Date): ReturnType<typeof aggregate> {
  const scores = raws.map((x) => scoreQuestion({ entry: x.entry, run: x.run, report: x.report, timings: x.timings, error: x.error }));
  const agg = aggregate(scores);
  const meta = { label, suite_version: raws[0]?.suite_version ?? "unknown", systems: [...new Set(raws.map((r) => r.system))], generated_at: now.toISOString() };
  writeFileSync(join(dir, "summary.json"), JSON.stringify({ meta, aggregate: agg, scores }, null, 2));
  writeFileSync(join(dir, "summary.md"), summaryMarkdown(agg, scores, meta));
  const pairs = faithfulnessSample(raws.map((x) => ({ question_id: x.id, report: x.report })), o.sample, o.seed);
  writeFileSync(join(dir, "faithfulness-sample.json"), JSON.stringify({
    instructions: "Rate each pair from the source's abstract (fill abstract_excerpt from the provider) on the scale; the scorer did not judge these. See docs/evaluation.md.",
    scale: ["supports", "partially_supports", "does_not_support", "contradicts", "cannot_tell"],
    seed: o.seed, pairs,
  }, null, 2));
  return agg;
}

export const stamp = (d: Date) => d.toISOString().replace(/[:.]/g, "-");

async function main(argv: string[]): Promise<number> {
  let o: Options;
  try { o = parseArgs(argv); } catch (e) { console.error(String((e as Error).message)); console.error(USAGE); return 2; }
  if (o.help) { console.log(USAGE); return 0; }

  if (o.rescore) {
    const raws = loadRaw(o.rescore);
    if (!raws.length) { console.error(`no raw results in ${o.rescore}`); return 2; }
    const agg = writeScores(o.rescore, raws, o, `rescore of ${o.rescore}`, new Date());
    console.log(`Re-scored ${raws.length} result(s): ${join(o.rescore, "summary.md")} (useful ${agg.useful.count}/${agg.n})`);
    return 0;
  }

  const suite = loadSuite(o.suitePath ?? undefined);
  let qs: QuestionEntry[];
  try { qs = selectQuestions(suite, o); } catch (e) { console.error((e as Error).message); return 2; }
  if (!qs.length) { console.error("no questions selected"); return 2; }
  const apiUrl = process.env.RABBITHOLE_API_URL || DEFAULT_API_URL;
  const plan = planSpend(qs, o.maxTotalUsd);
  console.log(planText(suite, qs, plan, o, apiUrl));
  if (!plan.ok) return 2;
  if (o.dryRun) { console.log("\nDry run: nothing was sent."); return 0; }

  const apiKey = process.env.RABBITHOLE_API_KEY;
  if (!apiKey) { console.error("RABBITHOLE_API_KEY is not set. Use --dry-run to preview without a key."); return 2; }

  const started = new Date();
  const dir = o.out ?? join(RESULTS_DIR, stamp(started));
  mkdirSync(dir, { recursive: true });
  const ctx: Ctx = { apiUrl, apiKey, suiteVersion: suite.version, fetch, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), now: () => new Date(), log: (s) => console.log(s) };
  console.log(`\nWriting to ${dir}`);
  const raws = await pool(qs, o.concurrency, async (q) => {
    let raw: RawResult;
    try { raw = await runOne(q, ctx); }
    catch (e) {
      raw = { raw_version: "eval-raw.v1", id: q.id, suite_version: suite.version, system: "rabbithole", entry: q, idempotency_key: idempotencyKey(suite.version, q.id), request: toRequest(q, suite.version), accepted: null, run: null, result_raw: null, report: null, timings: { submitted_at: null, terminal_at: null }, error: `runner crashed: ${String(e)}` };
    }
    writeFileSync(join(dir, `${q.id}.json`), JSON.stringify(raw, null, 2));
    return raw;
  });
  const agg = writeScores(dir, raws, o, `rabbithole ${suite.version}`, new Date());
  console.log(`\nDone. ${join(dir, "summary.md")}`);
  console.log(`Status: ${JSON.stringify(agg.completion.by_status)}; integrity ok ${agg.integrity.ok}/${agg.integrity.reports}; false passes ${agg.false_passes.false_passes}; useful ${agg.useful.count}/${agg.n}; est. cost $${agg.cost_usd.total}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => { console.error(e); process.exitCode = 1; });
}
