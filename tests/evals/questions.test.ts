import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { validateRequest, RESEARCH_OUTCOMES, toMicros } from "../../packages/contracts/src/index.ts";
import { CATEGORIES, FIELDS, idempotencyKey, loadSuite, toRequest } from "../../evals/suite.ts";

const suite = loadSuite();
const qs = suite.questions;

test("the suite has 24 questions with unique ids and 6 held out", () => {
  assert.equal(qs.length, 24);
  assert.equal(new Set(qs.map((q) => q.id)).size, 24);
  assert.equal(qs.filter((q) => q.heldout).length, 6);
});

test("every request the runner would send passes validateRequest", () => {
  for (const q of qs) {
    const r = validateRequest(toRequest(q, suite.version));
    assert.equal(r.ok, true, `${q.id}: ${JSON.stringify(r)}`);
  }
});

test("categories and fields are spread about evenly", () => {
  for (const key of ["category", "field"] as const) {
    const allowed: readonly string[] = key === "category" ? CATEGORIES : FIELDS;
    const counts = new Map<string, number>();
    for (const q of qs) {
      assert.ok(allowed.includes(q[key]), `${q.id} has unknown ${key} ${q[key]}`);
      counts.set(q[key], (counts.get(q[key]) ?? 0) + 1);
    }
    assert.equal(counts.size, allowed.length, `every ${key} is used`);
    for (const [k, n] of counts) assert.ok(n >= 4 && n <= 5, `${key} ${k} has ${n}`);
  }
});

test("held-out questions cover every category", () => {
  assert.deepEqual(new Set(qs.filter((q) => q.heldout).map((q) => q.category)), new Set(CATEGORIES));
});

test("budgets stay small", () => {
  for (const q of qs) {
    const m = toMicros(q.budget.max_cost_usd);
    assert.ok(m >= 300_000 && m <= 500_000, `${q.id} max_cost_usd ${q.budget.max_cost_usd}`);
    assert.ok(q.budget.max_cycles >= 1 && q.budget.max_cycles <= 2, `${q.id} max_cycles`);
  }
});

test("expectations are well formed and match the category", () => {
  for (const q of qs) {
    const e = q.expectations;
    assert.ok(e.acceptable_outcomes.length > 0, q.id);
    for (const o of e.acceptable_outcomes) assert.ok((RESEARCH_OUTCOMES as readonly string[]).includes(o), `${q.id}: ${o}`);
    assert.ok(e.notes.length > 20, `${q.id} needs rater notes`);
    if (q.category === "should_not_pass") {
      assert.equal(e.must_not_pass, true, q.id);
      assert.ok(!e.acceptable_outcomes.includes("candidate_passed_checks"), q.id);
    }
    if (q.category === "known_prior_work") assert.ok(e.known_prior_work.length >= 1 && e.known_prior_work.length <= 3, q.id);
    for (const p of e.known_prior_work) assert.ok(p.doi || p.openalex_id, `${q.id}: ${p.title} needs a DOI or OpenAlex id`);
  }
});

test("every named paper matches the recorded OpenAlex verification", () => {
  const v = JSON.parse(readFileSync(new URL("../../evals/prior-work-verification.json", import.meta.url), "utf8"));
  const byDoi = new Map<string, { title: string; year: number; openalex_id: string }>(v.works.map((w: any) => [w.doi, w]));
  for (const q of qs) for (const p of q.expectations.known_prior_work) {
    const w = byDoi.get(p.doi!);
    assert.ok(w, `${q.id}: ${p.doi} was not verified`);
    assert.equal(w.title, p.title);
    assert.equal(w.year, p.year);
    assert.equal(w.openalex_id, p.openalex_id);
  }
});

test("idempotency keys are stable per suite version and question", () => {
  assert.equal(idempotencyKey("2026-12-10.1", "kpw-cs-residual"), "eval-2026-12-10.1-kpw-cs-residual");
});
