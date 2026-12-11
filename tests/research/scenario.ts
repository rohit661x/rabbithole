// A scripted lab for end-to-end stage tests: canned model outputs keyed by stage, plus a driver
// that claims and runs jobs until nothing is runnable.
import type { Json } from "../../supabase/functions/_shared/execution/port.ts";
import type { ModelCall } from "../../supabase/functions/_shared/research/model.ts";
import { executeJob } from "../../supabase/functions/_shared/research/run_job.ts";
import type { Deps } from "../../supabase/functions/_shared/research/types.ts";
import { FakeModel, FakeSearch, FakeStore } from "./fakes.ts";

export type Result = "pass" | "fail" | "unknown";

export const PLAN = {
  refusal: "", clarification: [], name: "Loop Lab", interpreted: "Why do some songs loop involuntarily in memory?",
  assumptions: ["Songs getting stuck means involuntary musical imagery."], mission: "Looks for why some songs loop.",
  in_scope: ["melody", "memory", "rehearsal"], out_of_scope: ["clinical OCD", "lyrics translation"],
  team: [
    { title: "Music Cognition", brief: "Finds what makes melodies sticky.", query: "involuntary musical imagery", source: "openalex" },
    { title: "Memory Science", brief: "Finds rehearsal loops.", query: "phonological loop rehearsal", source: "pubmed" },
    { title: "Signal Theory", brief: "Finds repetition in signals.", query: "repetition predictability signals", source: "arxiv" },
  ],
  criteria: [
    { name: "Onset Versus Duration", question: "Can the test tell onset from duration?" },
    { name: "Measurable Loop", question: "Is the loop measured without self-report alone?" },
    { name: "Feasible Setup", question: "Can a small lab run it?" },
  ],
};

export const EXPLORE = { learned: "These papers establish melodic repetition aids recall [P1].", gap: "They leave open why loops stop.", key_papers: [{ label: "P1", stance: "supports" }, { label: "P2", stance: "context" }] };

export function idea(cycle: number, i: number, over: Json = {}) {
  return {
    name: `Idea ${cycle}.${i}`, claim: `Claim ${cycle}.${i}: unresolved melodic endings prolong loops.`, why: "Open endings keep prediction active [P1].",
    mechanism: "Unresolved cadences keep prediction error high, which lengthens the loop.",
    evidence: [{ paper: "P1", stance: "supports", adds: "repetition aids recall" }],
    test: { summary: "Compare resolved and unresolved endings.", baseline: "Resolved endings", measurements: ["loop duration"], confounds: ["familiarity"], setup: "Online diary study.", falsification: "No difference in loop duration.", missing: [] },
    prior_queries: [`melodic endings ${cycle}${i}`, `cadence loop ${cycle}${i}`, `prediction repetition ${cycle}${i}`], data_query: "",
    ...over,
  };
}

export const ADAPT = {
  lessons: ["Separate onset from duration in every test."],
  team: [
    { title: "Psychoacoustics", brief: "Finds cadence effects.", query: "cadence resolution expectation", source: "crossref" },
    { title: "Memory Science", brief: "Finds rehearsal loops.", query: "rehearsal loop duration", source: "pubmed" },
    { title: "Sleep Research", brief: "Finds offline replay.", query: "memory replay music", source: "openalex" },
  ],
};

/** The claim a review call is judging, e.g. "2.2". */
export const judged = (c: ModelCall) => c.task.match(/Idea: "Claim (\d+\.\d+)/)?.[1] ?? "?";

/** A review answer with the given result per criterion (K1..K4). */
export function verdict(results: Result[], over: Json = {}) {
  return {
    results: results.map((r, i) => ({ criterion: `K${i + 1}`, result: r, note: `K${i + 1} is ${r} because of [P1].`, evidence: [{ label: "P1", stance: r === "fail" ? "challenges" : "supports", reason: "it covers this [P1]" }] })),
    closest: { label: "P1", what_it_shows: "Repetition aids recall.", difference: "It does not look at endings." },
    counterevidence: ["Familiarity alone may explain loops."], reason: "Judged against the papers found.", datasets: [],
    ...over,
  };
}

export interface Script {
  plan?: () => Json;
  explore?: (c: ModelCall, n: number) => Json;
  synthesize?: (c: ModelCall, n: number) => Json;
  review?: (c: ModelCall, n: number) => Json;
  adapt?: (c: ModelCall, n: number) => Json;
}

export function lab(script: Script = {}) {
  const store = new FakeStore();
  const search = new FakeSearch();
  const model = new FakeModel((c, n) => {
    switch (c.label) {
      case "plan": return script.plan ? script.plan() : PLAN;
      case "explore": return script.explore ? script.explore(c, n) : EXPLORE;
      case "synthesize": return script.synthesize ? script.synthesize(c, n) : { ideas: [1, 2, 3].map((i) => idea(n, i)) };
      case "review": return script.review ? script.review(c, n) : verdict(["fail", "pass", "pass", "pass"]);
      case "adapt": return script.adapt ? script.adapt(c, n) : ADAPT;
      default: throw new Error(`unexpected call ${c.label}`);
    }
  });
  const logs: { level: string; msg: string }[] = [];
  const deps: Deps = {
    store, model, search,
    now: () => new Date("2026-12-10T12:05:00Z"),
    log: { info: (msg) => logs.push({ level: "info", msg }), warn: (msg) => logs.push({ level: "warn", msg }), error: (msg) => logs.push({ level: "error", msg }) },
  };
  return { store, search, model, deps, logs };
}

/** Claim and run jobs one at a time until nothing is runnable. Returns the keys in the order they ran. */
export async function drain(store: FakeStore, deps: Deps, limit = 200): Promise<string[]> {
  const ran: string[] = [];
  for (let i = 0; i < limit; i++) {
    const [job] = await store.claim(1, 150);
    if (!job) return ran;
    ran.push(job.key);
    await executeJob(job, deps);
  }
  throw new Error("drain did not settle");
}
