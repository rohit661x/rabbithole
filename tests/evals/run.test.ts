import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { extractReport, loadRaw, parseArgs, planSpend, pool, runOne, selectQuestions, writeScores, type Ctx, type RawResult } from "../../evals/run.ts";
import { loadSuite } from "../../evals/suite.ts";
import { cleanReport, entry, run } from "./fixtures.ts";

const suite = loadSuite();
const RUNNER = fileURLToPath(new URL("../../evals/run.ts", import.meta.url));

test("defaults: concurrency 2, a $3.00 cap, held-out questions excluded", () => {
  const o = parseArgs([]);
  assert.equal(o.concurrency, 2);
  assert.equal(o.maxTotalUsd, "3.00");
  assert.equal(o.heldout, "exclude");
  assert.equal(o.dryRun, false);
  assert.throws(() => parseArgs(["--max-total-usd", "lots"]), /decimal amount/);
  assert.throws(() => parseArgs(["--category", "vibes"]), /unknown category/);
  assert.throws(() => parseArgs(["--frobnicate"]), /unknown option/);
});

test("selection filters, and held-out ids must be asked for explicitly", () => {
  assert.equal(selectQuestions(suite, parseArgs([])).length, 18);
  assert.equal(selectQuestions(suite, parseArgs(["--heldout"])).length, 6);
  assert.ok(selectQuestions(suite, parseArgs(["--heldout"])).every((q) => q.heldout));
  assert.equal(selectQuestions(suite, parseArgs(["--include-heldout"])).length, 24);
  assert.equal(selectQuestions(suite, parseArgs(["--category", "open"])).length, 3);
  assert.equal(selectQuestions(suite, parseArgs(["--include-heldout", "--category", "open"])).length, 4);
  assert.equal(selectQuestions(suite, parseArgs(["--limit", "2"])).length, 2);
  assert.deepEqual(selectQuestions(suite, parseArgs(["--ids", "snp-cs-scale,kpw-cs-residual"])).map((q) => q.id), ["kpw-cs-residual", "snp-cs-scale"]);
  assert.throws(() => selectQuestions(suite, parseArgs(["--ids", "kpw-phys-sne"])), /held-out questions need/);
  assert.equal(selectQuestions(suite, parseArgs(["--ids", "kpw-phys-sne", "--heldout"])).length, 1);
  assert.throws(() => selectQuestions(suite, parseArgs(["--ids", "nope"])), /unknown question ids/);
});

test("spend guard: the sum of per-run caps must not exceed the suite cap", () => {
  const pick = (ids: string[]) => selectQuestions(suite, { ids, category: null, heldout: "include", limit: null });
  // 0.40 + 0.30 + 0.50 = 1.20
  const three = planSpend(pick(["kpw-cs-residual", "snp-cs-scale", "amb-soc-egodepletion"]), "3.00");
  assert.equal(three.total_micros, 1_200_000);
  assert.equal(three.total_usd, "1.20");
  assert.equal(three.ok, true);
  // exactly at the cap is allowed; a cent under is not
  assert.equal(planSpend(pick(["kpw-cs-residual", "snp-cs-scale", "amb-soc-egodepletion"]), "1.20").ok, true);
  assert.equal(planSpend(pick(["kpw-cs-residual", "snp-cs-scale", "amb-soc-egodepletion"]), "1.19").ok, false);
  // development set: 3x0.40 + 4x0.30 + 4x0.50 + 4x0.30 + 3x0.50 = 7.10, refused at the default cap
  const dev = planSpend(selectQuestions(suite, parseArgs([])), "3.00");
  assert.equal(dev.total_usd, "7.10");
  assert.equal(dev.ok, false);
  // whole suite: dev + heldout (0.40 + 0.40 + 0.30 + 0.50 + 0.30 + 0.50 = 2.40) = 9.50
  assert.equal(planSpend(selectQuestions(suite, parseArgs(["--include-heldout"])), "10.00").total_usd, "9.50");
  assert.throws(() => planSpend([{ ...entry(), budget: { max_cost_usd: "free", max_cycles: 1 } }], "3.00"), /must cap its spend/);
});

test("--dry-run prints the plan and worst case, sends nothing, and refuses over the cap", () => {
  const env = { ...process.env, RABBITHOLE_API_KEY: "", RABBITHOLE_API_URL: "http://127.0.0.1:9/never" };
  const ok = execFileSync(process.execPath, [RUNNER, "--dry-run", "--ids", "kpw-cs-residual,snp-cs-scale,amb-soc-egodepletion"], { env, encoding: "utf8" });
  assert.match(ok, /Worst-case spend: \$1\.20/);
  assert.match(ok, /eval-2026-12-10\.1-kpw-cs-residual/);
  assert.match(ok, /Dry run: nothing was sent/);
  const refused = spawnSync(process.execPath, [RUNNER, "--dry-run"], { env, encoding: "utf8" });
  assert.equal(refused.status, 2);
  assert.match(refused.stdout, /REFUSED: worst-case spend \$7\.10 exceeds --max-total-usd \$3\.00/);
  const noKey = spawnSync(process.execPath, [RUNNER, "--ids", "snp-cs-scale"], { env, encoding: "utf8" });
  assert.equal(noKey.status, 2);
  assert.match(noKey.stderr, /RABBITHOLE_API_KEY is not set/);
});

function fakeCtx(replies: { match: RegExp; status: number; body: unknown }[]) {
  const calls: { method: string; url: string; headers: Record<string, string>; body: string | undefined }[] = [];
  const sleeps: number[] = [];
  let t = Date.parse("2026-12-10T10:00:00Z");
  const ctx: Ctx = {
    apiUrl: "https://api.example/functions/v1/research-api/", apiKey: "rh_live_test", suiteVersion: "v-test",
    fetch: (async (url: string, init: RequestInit) => {
      calls.push({ method: init.method!, url, headers: init.headers as Record<string, string>, body: init.body as string | undefined });
      const i = replies.findIndex((r) => r.match.test(`${init.method} ${url}`));
      assert.ok(i >= 0, `unexpected ${init.method} ${url}`);
      const [r] = replies.splice(i, 1);
      return new Response(JSON.stringify(r.body), { status: r.status, headers: { "content-type": "application/json" } });
    }) as typeof fetch,
    sleep: async (ms) => { sleeps.push(ms); t += ms; },
    now: () => new Date(t),
    log: () => {},
  };
  return { ctx, calls, sleeps };
}

test("runOne: creates with the idempotency key, retries a rate limit, honours poll_after_seconds, fetches the result", async () => {
  const report = cleanReport();
  const { ctx, calls, sleeps } = fakeCtx([
    { match: /^POST .*\/v1\/runs$/, status: 429, body: { error: { code: "rate_limited", message: "busy", retryable: true } } },
    { match: /^POST .*\/v1\/runs$/, status: 202, body: { run_id: "run_1", status: "queued", created: true, poll_after_seconds: 3 } },
    { match: /^GET .*\/v1\/runs\/run_1$/, status: 200, body: run({ status: "running", poll_after_seconds: 7, finished_at: null }) },
    { match: /^GET .*\/v1\/runs\/run_1$/, status: 200, body: run() },
    { match: /^GET .*\/v1\/runs\/run_1\/result$/, status: 200, body: { report, usage: run().usage } },
  ]);
  const e = entry();
  const raw = await runOne(e, ctx);
  assert.equal(raw.error, null);
  assert.equal(raw.idempotency_key, "eval-v-test-kpw-test");
  assert.equal(raw.run?.status, "completed");
  assert.deepEqual(raw.report, report);
  const posts = calls.filter((c) => c.method === "POST");
  assert.equal(posts.length, 2, "the rate-limited create was retried");
  for (const p of posts) {
    assert.equal(p.headers["Idempotency-Key"], "eval-v-test-kpw-test", "the retry reuses the key");
    assert.equal(p.headers.Authorization, "Bearer rh_live_test");
    assert.equal(p.url, "https://api.example/functions/v1/research-api/v1/runs");
  }
  assert.deepEqual(JSON.parse(posts[0].body!).metadata, { eval_suite: "v-test", eval_id: "kpw-test" });
  assert.deepEqual(sleeps.slice(1), [3000, 7000], "waits poll_after_seconds from the accept, then from the running view");
  assert.ok(raw.timings.submitted_at && raw.timings.terminal_at);
});

test("runOne: a non-retryable create error is recorded, not retried", async () => {
  const { ctx, calls } = fakeCtx([{ match: /^POST/, status: 402, body: { error: { code: "quota_exceeded", message: "daily allowance used", retryable: false } } }]);
  const raw = await runOne(entry(), ctx);
  assert.equal(calls.length, 1);
  assert.match(raw.error!, /create failed: quota_exceeded/);
  assert.equal(raw.run, null);
});

test("extractReport accepts a bare or wrapped report and rejects anything else", () => {
  const r = cleanReport();
  assert.equal(extractReport(r), r);
  assert.equal(extractReport({ report: r }), r);
  assert.equal(extractReport({ error: { code: "not_ready" } }), null);
});

test("pool never exceeds its limit and keeps order", async () => {
  let live = 0, peak = 0;
  const out = await pool([1, 2, 3, 4, 5], 2, async (x) => { live++; peak = Math.max(peak, live); await new Promise((r) => setTimeout(r, 5)); live--; return x * 2; });
  assert.deepEqual(out, [2, 4, 6, 8, 10]);
  assert.equal(peak, 2);
});

test("saved raw results re-score to the same summary files", () => {
  const dir = mkdtempSync(join(tmpdir(), "rh-evals-"));
  const raw: RawResult = {
    raw_version: "eval-raw.v1", id: "kpw-test", suite_version: "v-test", system: "rabbithole", entry: entry(), idempotency_key: "k",
    request: { question: "q" }, accepted: null, run: run(), result_raw: null, report: cleanReport(),
    timings: { submitted_at: "2026-12-10T10:00:00Z", terminal_at: "2026-12-10T10:01:00Z" }, error: null,
  };
  writeFileSync(join(dir, "kpw-test.json"), JSON.stringify(raw));
  const loaded = loadRaw(dir);
  assert.equal(loaded.length, 1);
  const agg = writeScores(dir, loaded, { sample: 3, seed: 1 }, "test", new Date("2026-12-10T12:00:00Z"));
  assert.equal(agg.useful.count, 1);
  assert.equal(loadRaw(dir).length, 1, "summary files are not mistaken for raw results");
  const sample = JSON.parse(readFileSync(join(dir, "faithfulness-sample.json"), "utf8"));
  assert.equal(sample.pairs.length, 3);
  assert.match(readFileSync(join(dir, "summary.md"), "utf8"), /Useful reports \| 1 of 1/);
});
