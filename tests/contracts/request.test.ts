import { test } from "node:test";
import assert from "node:assert/strict";
import { requestHash, validateRequest, LIMITS, toMicros, fromMicros } from "../../packages/contracts/src/index.ts";

const ok = (x: unknown) => { const r = validateRequest(x); assert.equal(r.ok, true, JSON.stringify(r)); return (r as { request: any }).request; };
const bad = (x: unknown, code: string) => { const r = validateRequest(x); assert.equal(r.ok, false); assert.equal((r as any).error.code, code); return (r as any).error; };

test("fills every default and echoes effective limits", () => {
  const r = ok({ question: "  Why do  some songs get stuck in your head? " });
  assert.equal(r.question, "Why do some songs get stuck in your head?");
  assert.deepEqual(r.budget, { max_cost_usd: LIMITS.max_cost_usd.default, max_duration_seconds: 600, max_cycles: 2, max_searches: 24 });
  assert.deepEqual(r.constraints.allowed_sources, ["arxiv", "openalex", "crossref", "pubmed"]);
  assert.equal(r.constraints.evidence_access, "abstracts");
});

test("rejects unknown fields instead of dropping them", () => {
  bad({ question: "Which retrieval strategies reduce unsupported claims?", temperature: 1 }, "invalid_request");
  bad({ question: "Which retrieval strategies reduce unsupported claims?", budget: { max_tokens: 5 } }, "invalid_request");
});

test("asking for more than the alpha allows is unsupported, never silently capped", () => {
  bad({ question: "Which retrieval strategies reduce unsupported claims?", budget: { max_cost_usd: "50" } }, "unsupported_constraint");
  bad({ question: "Which retrieval strategies reduce unsupported claims?", budget: { max_cycles: 9 } }, "unsupported_constraint");
  bad({ question: "Which retrieval strategies reduce unsupported claims?", constraints: { evidence_access: "full_text" } }, "unsupported_constraint");
  bad({ question: "Which retrieval strategies reduce unsupported claims?", constraints: { allowed_sources: ["google"] } }, "unsupported_constraint");
});

test("rejects scope that contradicts itself", () => {
  bad({ question: "Which retrieval strategies reduce unsupported claims?", constraints: { in_scope: ["Model training"], out_of_scope: ["model training"] } }, "invalid_request");
});

test("money round-trips exactly", () => {
  assert.equal(toMicros("0.50"), 500000);
  assert.equal(toMicros(1.25), 1250000);
  assert.ok(Number.isNaN(toMicros("1e3")));
  assert.ok(Number.isNaN(toMicros({ usd: 1 })) && Number.isNaN(toMicros(true)) && Number.isNaN(toMicros(Infinity)));
  bad({ question: "Which retrieval strategies reduce unsupported claims?", budget: { max_cost_usd: { usd: 1 } } }, "invalid_request");
  assert.equal(fromMicros(1999999), "2.00");
  assert.equal(ok({ question: "Which retrieval strategies reduce unsupported claims?", budget: { max_cost_usd: 1 } }).budget.max_cost_usd, "1.00");
});

test("equal requests hash equally regardless of key order", async () => {
  const a = ok({ question: "Which retrieval strategies reduce unsupported claims?", budget: { max_cycles: 1, max_searches: 10 } });
  const b = ok({ budget: { max_searches: 10, max_cycles: 1 }, question: "Which retrieval strategies reduce unsupported claims?" });
  assert.equal(await requestHash(a), await requestHash(b));
  const c = ok({ question: "Which retrieval strategies reduce unsupported claims?", budget: { max_cycles: 2, max_searches: 10 } });
  assert.notEqual(await requestHash(a), await requestHash(c));
});
