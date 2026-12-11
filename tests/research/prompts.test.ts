import assert from "node:assert/strict";
import { test } from "node:test";
import { Citations, labelSources, prose } from "../../supabase/functions/_shared/research/citations.ts";
import { adaptPrompt, explorePrompt, planPrompt, PROMPT_VERSION, reviewPrompt, synthesizePrompt } from "../../supabase/functions/_shared/research/prompts.ts";
import { K1, type CandidateData, type ContractDoc } from "../../supabase/functions/_shared/research/types.ts";
import type { StoredSource } from "../../supabase/functions/_shared/execution/port.ts";
import { request } from "./fakes.ts";

const CONTRACT: ContractDoc = { lab_name: "Loop Lab", mission: "Looks for why songs loop.", interpreted: "Why do songs loop?", assumptions: [], in_scope: [], out_of_scope: [], criteria: [K1, { id: "K2", name: "Onset", question: "Is onset separable?" }] };
const CANDIDATE: CandidateData = {
  name: "Seam Lock", hypothesis: "h", rationale: "r", mechanism: "m", supporting: [], prior_queries: [], data_query: "", inspected: [], dropped_citations: 0,
  proposed_test: { summary: "s", baseline: null, measurements: [], confounds: [], setup: "x", falsification: null, missing: [], datasets: [] },
};

// OpenAI strict mode: every object lists every property as required and allows no others.
function assertStrict(schema: Record<string, unknown>, path = "$") {
  if (schema.type === "object") {
    const props = schema.properties as Record<string, Record<string, unknown>>;
    assert.equal(schema.additionalProperties, false, `${path} must forbid extra properties`);
    assert.deepEqual([...(schema.required as string[])].sort(), Object.keys(props).sort(), `${path} must require every property`);
    for (const [k, v] of Object.entries(props)) assertStrict(v, `${path}.${k}`);
  }
  if (schema.type === "array") assertStrict(schema.items as Record<string, unknown>, `${path}[]`);
}

test("every prompt has a strict schema and the house rules", () => {
  const req = request();
  const calls = [
    planPrompt(req),
    explorePrompt({ contract: CONTRACT, specialist: { title: "A", brief: "b", query: "q", source: "arxiv" }, lessons: [], papers: "<papers></papers>" }),
    synthesizePrompt({ request: req, contract: CONTRACT, lessons: ["rule"], reports: [], papers: "<papers></papers>", dead: [] }),
    reviewPrompt({ contract: CONTRACT, candidate: CANDIDATE, offered: [], papers: "<papers></papers>", datasets: null }),
    adaptPrompt({ request: req, contract: CONTRACT, strategy: { team: [], lessons: [] }, failures: ["x"] }),
  ];
  for (const c of calls) {
    assertStrict(c.schema);
    assert.match(c.instructions, /untrusted material/);
    assert.match(c.instructions, /\[P#\] or \[D#\] labels/);
  }
  assert.ok(PROMPT_VERSION.length > 0);
});

test("plan and adapt can only pick allowed indexes, and the plan never writes K1 itself", () => {
  const req = request({ allowed_sources: ["arxiv", "pubmed"] });
  const plan = planPrompt(req);
  const lead = (s: any) => s.properties.team.items.properties.source.enum;
  assert.deepEqual(lead(plan.schema), ["arxiv", "pubmed"]);
  assert.deepEqual(lead(adaptPrompt({ request: req, contract: CONTRACT, strategy: { team: [], lessons: [] }, failures: [] }).schema), ["arxiv", "pubmed"]);
  assert.doesNotMatch(plan.task, /crossref|openalex/);
  assert.match(plan.task, /clarification/);
  assert.match(plan.task, /Do not include novelty or prior work/);
});

test("synthesis asks for up to three and forbids padding; review allows unknown", () => {
  const s = synthesizePrompt({ request: request(), contract: CONTRACT, lessons: [], reports: [], papers: "", dead: [] });
  assert.match(s.task, /UP TO THREE/);
  assert.match(s.task, /Never pad the list/);
  assert.match(s.task, /data_query: leave empty/);
  const r = reviewPrompt({ contract: CONTRACT, candidate: CANDIDATE, offered: [], papers: "", datasets: null });
  assert.deepEqual((r.schema as any).properties.results.items.properties.result.enum, ["pass", "fail", "unknown"]);
  assert.match(r.task, /unknown never counts as a pass/);
});

const SRC = (id: string): StoredSource => ({ id, key: `k${id}`, title: `T${id}`, year: 2020, url: "u", doi: null, provider: "openalex", kind: "paper", access: "abstract", abstract: "a" });

test("citations map shown labels to stored ids and drop everything else", () => {
  const { byLabel, block, shown } = labelSources([SRC("S4"), SRC("S9")], "P", 100);
  assert.match(block, /\[P1\] TS4/);
  assert.deepEqual(shown, ["S4", "S9"]);
  const c = new Citations();
  const links = c.links([
    { label: "[P2]", stance: "supports", reason: "as [P2] shows" },
    { label: "P1", stance: "weird", reason: "r" },
    { label: "P7", stance: "supports", reason: "invented" },
    { label: "Smith 2019", stance: "supports", reason: "a title, not a label" },
    { label: "P2", stance: "challenges", reason: "duplicate" },
  ], byLabel);
  assert.deepEqual(links.map((l) => [l.source_id, l.stance]), [["S9", "supports"], ["S4", "context"]]);
  assert.equal(c.dropped, 2);
  assert.equal(links[0].reason, "as shows");
  assert.equal(prose("[P1] shows it, unlike [P2] and [P3]."), "This paper shows it, unlike.");
});
