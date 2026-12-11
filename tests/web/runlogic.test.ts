import assert from "node:assert/strict";
import { test } from "node:test";
import { reportProblems, type RunEvent, type RunView, STOP_REASONS, validateRequest } from "../../packages/contracts/src/index.ts";
import { fixture, FIXTURE_IDS } from "../../src/fixtures.ts";
import {
  addPhrase, ALPHA_LIMITS, elapsed, apiBaseFrom, CAPS, candidateGroups, cardFromPrepared, cardToRequest, checkCard, CYCLES, lastWorkingPhase,
  mergeEvents, newCard, progress, snippets, soFar, statusLine, STOP_REASON, stopReasonText, uncertainty, willWont,
} from "../../src/runlogic.ts";

const q = "Why do some songs get stuck in your head for hours?";

test("a card maps into exactly the request the API takes", () => {
  const card = newCard({ question: `  ${q}  `, context: " I study music cognition. ", in_scope: ["Unfamiliar tunes"], out_of_scope: ["Clinical OCD"], sources: ["pubmed", "arxiv"], max_cost_usd: "0.25", max_cycles: 1, include_datasets: true });
  assert.deepEqual(cardToRequest(card), {
    question: q,
    context: "I study music cognition.",
    constraints: { in_scope: ["Unfamiliar tunes"], out_of_scope: ["Clinical OCD"], allowed_sources: ["arxiv", "pubmed"], evidence_access: "abstracts", include_datasets: true },
    budget: { max_cost_usd: "0.25", max_cycles: 1 },
    metadata: { origin: "direct" },
  });
  const v = validateRequest(cardToRequest(card));
  assert.ok(v.ok);
});

test("an empty context is left out, and the defaults validate", () => {
  const r = cardToRequest(newCard({ question: q }));
  assert.equal("context" in r, false);
  assert.ok(validateRequest(r).ok);
});

test("the card's choices stay within the alpha limits", () => {
  assert.deepEqual(CAPS, ["0.25", "0.50", "1.00"]);
  assert.deepEqual(CYCLES, [1, 2, 3]);
  assert.equal(newCard().max_cost_usd, "0.50");
});

test("a prepared request fills the card and is marked guided", () => {
  const c = cardFromPrepared({ request: { question: q, context: "ctx", constraints: { in_scope: ["a"], out_of_scope: ["b"] } }, lab_name: "Mind on Repeat" });
  assert.equal(c.question, q);
  assert.deepEqual([c.in_scope, c.out_of_scope, c.origin], [["a"], ["b"], "guided"]);
});

test("card problems come back in words a visitor can act on", () => {
  const short = checkCard(newCard({ question: "Songs?" }));
  assert.equal(short.ok, false);
  if (!short.ok) assert.deepEqual(short.problems, ["Write a question of 10 to 400 characters."]);
  const none = checkCard(newCard({ question: q, sources: [] }));
  assert.ok(!none.ok && none.problems[0] === "Pick at least one source to search.");
  const both = checkCard(newCard({ question: q, in_scope: ["Sleep"], out_of_scope: ["sleep"] }));
  assert.ok(!both.ok && /both in and out of scope: Sleep/.test(both.problems[0]));
  assert.ok(checkCard(newCard({ question: q })).ok);
});

test("scope phrases are tidied, deduplicated and capped", () => {
  assert.deepEqual(addPhrase([], "  open   datasets ").list, ["open datasets"]);
  assert.match(addPhrase(["Sleep"], "sleep").error!, /already there/);
  assert.match(addPhrase([], "Sleep", ["sleep"]).error!, /other list/);
  assert.match(addPhrase(Array.from({ length: 8 }, (_, i) => `p${i}`), "one more").error!, /At most 8/);
  assert.deepEqual(addPhrase(["a"], "   ").list, ["a"]);
});

test("the will and won't line reflects the card", () => {
  const w = willWont(newCard({ question: q, sources: ["openalex"], max_cycles: 1, include_datasets: true, max_cost_usd: "0.25" }));
  assert.match(w.will, /search OpenAlex/);
  assert.match(w.will, /one cycle/);
  assert.match(w.will, /open datasets/);
  assert.match(w.will, /\$0\.25/);
  assert.match(w.wont, /won't read full texts, run experiments/);
});

const run = (over: Partial<RunView>) => ({ ...fixture("fixture").run, ...over });
const states = (p: ReturnType<typeof progress>) => p.map((s) => `${s.phase}:${s.state}`).join(" ");

test("progress: a run in cycle 1 marks earlier phases done and later ones to do", () => {
  assert.equal(states(progress(run({ status: "running", phase: "reviewing", cycle: 1 }))),
    "planning:done retrieving:done synthesizing:done reviewing:now adapting:todo reporting:todo");
});

test("progress: in a later cycle the strategy has already been revised", () => {
  assert.equal(states(progress(run({ status: "running", phase: "retrieving", cycle: 2 }))),
    "planning:done retrieving:now synthesizing:todo reviewing:todo adapting:done reporting:todo");
});

test("progress: queued is all to do; completed in one cycle skips revision", () => {
  assert.ok(progress(run({ status: "queued", phase: "planning", cycle: 1 })).every((s) => s.state === "todo"));
  assert.equal(states(progress(run({ status: "completed", phase: "finished", cycle: 1 }))),
    "planning:done retrieving:done synthesizing:done reviewing:done adapting:skipped reporting:done");
  assert.ok(progress(run({ status: "completed", phase: "finished", cycle: 2 })).every((s) => s.state === "done"));
});

test("progress: a stopped run halts where its events last worked", () => {
  const p = progress(run({ status: "cancelled", phase: "finished", cycle: 1 }), "synthesizing");
  assert.equal(states(p), "planning:done retrieving:done synthesizing:halted reviewing:todo adapting:todo reporting:todo");
  const events = fixture("fixture-cancelled").events;
  assert.equal(lastWorkingPhase(events), "reviewing");
});

test("every stop reason has a plain sentence, and the status line uses it", () => {
  for (const r of STOP_REASONS) assert.ok(STOP_REASON[r].length > 10, r);
  assert.equal(stopReasonText(null, "cancelled"), STOP_REASON.user_cancelled);
  assert.equal(stopReasonText(null, "completed"), "");
  assert.equal(statusLine(run({ status: "stopped", stop_reason: "budget_limit" })), "Stopped. The run reached its spending or search cap.");
  assert.match(statusLine(run({ status: "running", phase: "reviewing", cycle: 2 })), /Reviewing each candidate.*cycle 2 of 3/);
  assert.match(statusLine(run({ status: "cancelling" })), /No new paid work/);
});

test("candidates: passed first, then the rest by cycle", () => {
  const g = candidateGroups(fixture("fixture").report!);
  assert.deepEqual(g.map((x) => x.title), ["Passed review", "Cycle 1: did not pass", "Cycle 2: did not pass"]);
  assert.deepEqual(g[0].items.map((c) => c.name), ["Inner Voice Fit"]);
  const c = candidateGroups(fixture("fixture-cancelled").report!);
  assert.deepEqual(c.map((x) => x.title), ["Cycle 1: did not pass", "Cycle 2: not reviewed"]);
});

test("candidates: the recommended one leads, and unassessed follow rejected within a cycle", () => {
  const r = structuredClone(fixture("fixture").report!);
  r.candidates.push({ ...r.candidates[0], id: "C1.9", status: "unassessed", review: [] });
  r.candidates.push({ ...r.candidates.find((c) => c.status === "passed_checks")!, id: "C1.0", cycle: 1 });
  const g = candidateGroups(r);
  assert.equal(g[0].items[0].id, r.assessment.recommended_candidate_id);
  assert.equal(g[1].title, "Cycle 1: did not pass or not reviewed");
  assert.equal(g[1].items.at(-1)!.id, "C1.9");
});

test("uncertainty lists unknown checks, counterevidence, missing test parts and assumptions", () => {
  const r = structuredClone(fixture("fixture").report!);
  const u = uncertainty(r);
  assert.ok(u.some((x) => /humming afterward/.test(x)));
  assert.ok(u.some((x) => x.startsWith("Missing from the proposed test")));
  assert.ok(u.some((x) => x.startsWith("Assumed:")));
});

const ev = (id: number, type: RunEvent["type"] = "search.done", data = {}): RunEvent => ({ id, at: "2026-12-10T00:00:00Z", type, phase: "retrieving", cycle: 1, message: `e${id}`, data });

test("events merge without duplicates, in cursor order", () => {
  const a = [ev(1), ev(2), ev(3)];
  const m = mergeEvents(a, [ev(3), { ...ev(2), message: "updated" }, ev(5), ev(4)]);
  assert.deepEqual(m.map((e) => e.id), [1, 2, 3, 4, 5]);
  assert.equal(m[1].message, "updated");
  assert.equal(mergeEvents(a, []), a);
});

test("so far: counts searches, proposals and reviews from events", () => {
  const s = soFar([ev(1), ev(2, "search.failed"), ev(3, "candidates.proposed", { candidates: [{ id: "C1.1" }, { id: "C1.2" }, { id: "C1.3" }] }), ev(4, "review.done", { status: "rejected" }), ev(5, "review.done", { status: "passed_checks" }), ev(6, "strategy.revised")]);
  assert.deepEqual(s, { searches: 1, failed: 1, proposed: 3, reviewed: 2, passed: 1, revisions: 1 });
});

test("elapsed time reads in seconds, minutes or hours", () => {
  assert.equal(elapsed("2026-12-10T00:00:00Z", "2026-12-10T00:00:42Z"), "42s");
  assert.equal(elapsed("2026-12-10T00:00:00Z", "2026-12-10T00:01:39Z"), "1m 39s");
  assert.equal(elapsed("2026-12-10T00:00:00Z", "2026-12-10T05:01:57Z"), "5h 01m");
});

test("the API base comes from VITE_RH_API_URL or the Supabase functions URL", () => {
  assert.equal(apiBaseFrom({ VITE_RH_API_URL: "https://api.example.com/", VITE_SUPABASE_URL: "https://x.supabase.co" }), "https://api.example.com");
  assert.equal(apiBaseFrom({ VITE_SUPABASE_URL: "https://x.supabase.co/" }), "https://x.supabase.co/functions/v1/research-api");
});

test("setup snippets carry the key only inside the snippet, or a placeholder", () => {
  const s = snippets("https://api.example.com", "rh_live_abc");
  assert.equal(s.claude, 'claude mcp add --transport http rabbithole https://api.example.com/mcp --header "Authorization: Bearer rh_live_abc"');
  assert.deepEqual(JSON.parse(s.json), { mcpServers: { rabbithole: { type: "http", url: "https://api.example.com/mcp", headers: { Authorization: "Bearer rh_live_abc" } } } });
  assert.match(s.curl, /POST "https:\/\/api.example.com\/v1\/runs"/);
  assert.match(s.curl, /Idempotency-Key/);
  assert.match(s.sdk, /apiKey: "rh_live_abc"/);
  assert.match(snippets("https://a", null).claude, /Bearer YOUR_API_KEY/);
  assert.ok(ALPHA_LIMITS.some((l) => /\$2\.00/.test(l)));
});

test("every fixture is a publishable report, honestly marked as fixture data", () => {
  for (const id of FIXTURE_IDS) {
    const f = fixture(id);
    if (f.report) {
      assert.deepEqual(reportProblems(f.report), [], id);
      assert.ok(f.report.limitations.some((l) => /^Fixture data/.test(l)), id);
    }
    assert.ok(f.events.every((e, i) => e.id === i + 1), `${id} event ids are a cursor`);
  }
  assert.equal(fixture("fixture-running").report, null);
  assert.equal(fixture("fixture-cancelled").report!.execution.completeness, "partial");
});

test("the fixture shows an unknown check distinctly from a fail", () => {
  const r = fixture("fixture").report!;
  const results = r.candidates.flatMap((c) => c.review.map((x) => x.result));
  assert.ok(results.includes("unknown") && results.includes("fail") && results.includes("pass"));
});
