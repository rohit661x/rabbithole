// Pure logic behind the request card, the run page and "Connect your agent". No React, no network,
// so the rules that decide what a visitor reads are unit-tested in tests/web/.
import {
  type Candidate, type ExecutionStatus, isTerminal, LIMITS, type Phase, type Report, type ResearchOutcome, type ResearchRequest,
  type RunEvent, type RunView, SERVICE_DEFAULTS, SOURCES, type SourceId, type StopReason, toMicros, validateRequest,
} from "../packages/contracts/src/index.ts";

/* ---------- Request card ---------- */

export const SOURCE_LABEL: Record<SourceId, string> = { arxiv: "arXiv", openalex: "OpenAlex", crossref: "Crossref", pubmed: "PubMed" };
const within = (usd: string) => toMicros(usd) >= toMicros(LIMITS.max_cost_usd.min) && toMicros(usd) <= toMicros(LIMITS.max_cost_usd.max);
export const CAPS = ["0.25", "0.50", "1.00"].filter(within);
export const CYCLES = Array.from({ length: LIMITS.max_cycles.max - LIMITS.max_cycles.min + 1 }, (_, i) => LIMITS.max_cycles.min + i);
export const MAX_PHRASES = 8;

export type Card = {
  question: string;
  context: string;
  in_scope: string[];
  out_of_scope: string[];
  sources: SourceId[];
  max_cost_usd: string;
  max_cycles: number;
  include_datasets: boolean;
  origin: "guided" | "direct";
};

/** What the legacy dig function's "prepare" action returns. */
export type Prepared = { request: { question: string; context?: string | null; constraints?: { in_scope?: string[]; out_of_scope?: string[] } }; lab_name?: string };

export const newCard = (init: Partial<Card> = {}): Card => ({
  question: "", context: "", in_scope: [], out_of_scope: [], sources: [...SOURCES],
  max_cost_usd: CAPS.includes(LIMITS.max_cost_usd.default) ? LIMITS.max_cost_usd.default : CAPS[0],
  max_cycles: LIMITS.max_cycles.default, include_datasets: false, origin: "direct", ...init,
});

export const cardFromPrepared = (p: Prepared): Card => newCard({
  question: p.request.question ?? "",
  context: p.request.context ?? "",
  in_scope: (p.request.constraints?.in_scope ?? []).slice(0, MAX_PHRASES),
  out_of_scope: (p.request.constraints?.out_of_scope ?? []).slice(0, MAX_PHRASES),
  origin: "guided",
});

const tidy = (s: string) => s.replace(/\s+/g, " ").trim();

/** Add a scope phrase, or say why it cannot be added. */
export function addPhrase(list: string[], text: string, other: string[] = []): { list: string[]; error?: string } {
  const t = tidy(text);
  if (!t) return { list };
  if (t.length > 160) return { list, error: "Keep each phrase under 160 characters." };
  if (list.some((x) => x.toLowerCase() === t.toLowerCase())) return { list, error: "That phrase is already there." };
  if (other.some((x) => x.toLowerCase() === t.toLowerCase())) return { list, error: "That phrase is already on the other list." };
  if (list.length >= MAX_PHRASES) return { list, error: `At most ${MAX_PHRASES} phrases.` };
  return { list: [...list, t] };
}

/** The card, mapped into exactly the request POST /v1/runs takes. */
export function cardToRequest(c: Card): ResearchRequest {
  const req: ResearchRequest = {
    question: tidy(c.question),
    constraints: {
      in_scope: c.in_scope.map(tidy).filter(Boolean),
      out_of_scope: c.out_of_scope.map(tidy).filter(Boolean),
      allowed_sources: SOURCES.filter((s) => c.sources.includes(s)),
      evidence_access: "abstracts",
      include_datasets: c.include_datasets,
    },
    budget: { max_cost_usd: c.max_cost_usd, max_cycles: c.max_cycles },
    metadata: { origin: c.origin },
  };
  if (c.context.trim()) req.context = c.context.trim();
  return req;
}

const FRIENDLY: [RegExp, string][] = [
  [/^question must be/, "Write a question of 10 to 400 characters."],
  [/^constraints\.allowed_sources/, "Pick at least one source to search."],
  [/both in and out of scope: (.*)/, "These phrases are both in and out of scope: $1."],
  [/^context must be at most/, "Keep the context under 4000 characters."],
];
const friendly = (m: string) => {
  for (const [re, say] of FRIENDLY) { const x = m.match(re); if (x) return say.replace("$1", x[1] ?? ""); }
  return m.charAt(0).toUpperCase() + m.slice(1) + (/[.!?]$/.test(m) ? "" : ".");
};

/** Validate with the same rules the API uses, in words a visitor can act on. */
export function checkCard(c: Card): { ok: true; request: ResearchRequest } | { ok: false; problems: string[] } {
  const request = cardToRequest(c);
  if (!request.constraints!.allowed_sources!.length) return { ok: false, problems: ["Pick at least one source to search."] };
  const v = validateRequest(request);
  if (v.ok) return { ok: true, request };
  const raw = (v.error.details?.problems as string[] | undefined) ?? [v.error.message];
  return { ok: false, problems: [...new Set(raw.map(friendly))] };
}

const list = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);
export const money = (usd: string | number) => `$${Number(usd).toFixed(2)}`;

/** One plain statement of what the run will and will not do, read from the card. */
export function willWont(c: Card): { will: string; wont: string } {
  const sources = list(SOURCES.filter((s) => c.sources.includes(s)).map((s) => SOURCE_LABEL[s])) || "no sources";
  const cycles = c.max_cycles === 1 ? "one cycle" : `up to ${c.max_cycles} cycles`;
  return {
    will: `It will search ${sources} for titles and abstracts, propose competing hypotheses, try to knock each one down against fixed review criteria, and propose a test, over ${cycles}${c.include_datasets ? ", and look for open datasets a test could use" : ""}. It stops at an estimated ${money(c.max_cost_usd)}.`,
    wont: "It won't read full texts, run experiments or show the run to anyone else. A candidate that passes has cleared AI review checks against the abstracts found, nothing more.",
  };
}

/* ---------- Run status ---------- */

export const STEPS: { phase: Exclude<Phase, "finished">; label: string }[] = [
  { phase: "planning", label: "Planning" },
  { phase: "retrieving", label: "Searching" },
  { phase: "synthesizing", label: "Proposing" },
  { phase: "reviewing", label: "Reviewing" },
  { phase: "adapting", label: "Revising strategy" },
  { phase: "reporting", label: "Reporting" },
];
export type StepState = "done" | "now" | "todo" | "skipped" | "halted";

export const isActive = (s: ExecutionStatus) => !isTerminal(s);

/** The calm progress strip: one state per phase, from the run view and the last phase seen in its events. */
export function progress(run: Pick<RunView, "status" | "phase" | "cycle">, lastPhase?: Phase): { phase: Phase; label: string; state: StepState }[] {
  const idx = (p: Phase) => STEPS.findIndex((s) => s.phase === p);
  const adapt = idx("adapting");
  const revised = run.cycle > 1;
  if (run.status === "queued") return STEPS.map((s) => ({ ...s, state: "todo" }));
  if (run.status === "completed") return STEPS.map((s, i) => ({ ...s, state: i === adapt && !revised ? "skipped" : "done" }));
  const terminal = isTerminal(run.status);
  const at = run.phase === "finished" ? (lastPhase && lastPhase !== "finished" ? lastPhase : "reporting") : run.phase;
  const cur = Math.max(0, idx(at));
  return STEPS.map((s, i) => {
    let state: StepState = i < cur ? "done" : i === cur ? (terminal ? "halted" : "now") : "todo";
    if (i === adapt && i < cur && !revised) state = "skipped";
    if (i === adapt && i > cur && revised) state = "done"; // a later cycle has already been through revision
    return { ...s, state };
  });
}

export const STATUS_LABEL: Record<ExecutionStatus, string> = {
  queued: "Queued", running: "Running", cancelling: "Cancelling", completed: "Completed", stopped: "Stopped", cancelled: "Cancelled", failed: "Failed",
};

const PHASE_TEXT: Record<Phase, string> = {
  planning: "Planning the investigation and fixing the review criteria",
  retrieving: "Searching scholarly sources",
  synthesizing: "Proposing competing hypotheses",
  reviewing: "Reviewing each candidate against the fixed criteria",
  adapting: "Revising the research strategy",
  reporting: "Writing the report",
  finished: "Finished",
};

export const STOP_REASON: Record<StopReason, string> = {
  objective_met: "A candidate passed every review check, so the lab stopped.",
  cycle_limit: "Every planned cycle ran and no candidate passed every review check.",
  budget_limit: "The run reached its spending or search cap.",
  deadline: "The run reached its time limit.",
  user_cancelled: "The run was cancelled from this account.",
  needs_clarification: "The question was too ambiguous to plan. Answer the questions below and start a new run.",
  policy_refusal: "The lab does not research this kind of request.",
  insufficient_evidence: "The searches worked, but too little relevant evidence came back to judge.",
  provider_failure: "Essential search or model providers stayed unavailable.",
  internal_error: "Something went wrong inside the lab.",
};

export const stopReasonText = (r: StopReason | null | undefined, status?: ExecutionStatus) =>
  r ? STOP_REASON[r] : status === "cancelled" ? STOP_REASON.user_cancelled : status === "failed" ? STOP_REASON.internal_error : "";

type Line = Pick<RunView, "status" | "phase" | "cycle" | "stop_reason" | "limits">;
/** What is happening, after the status word: the phase while active, the stop reason once terminal. */
export function statusDetail(run: Line): string {
  if (run.status === "queued") return "It starts in a moment; you can close this tab.";
  if (run.status === "cancelling") return "No new paid work starts; calls already in flight may finish.";
  if (run.status === "running") return `${PHASE_TEXT[run.phase]}, cycle ${run.cycle} of ${run.limits.max_cycles}.`;
  return stopReasonText(run.stop_reason, run.status);
}
/** One line for the aria-live status region. */
export const statusLine = (run: Line) => `${STATUS_LABEL[run.status]}. ${statusDetail(run)}`.trim();

export const OUTCOME_TEXT: Record<ResearchOutcome, string> = {
  candidate_passed_checks: "A candidate passed the configured AI review checks",
  no_candidate_passed: "No candidate passed every review check",
  insufficient_evidence: "Too little relevant evidence to judge",
  not_assessed: "Not assessed",
};

/* ---------- Report ---------- */

export type CandidateGroup = { key: string; title: string; items: Candidate[] };

/** Passed candidates first (the recommended one leading), then the rest by cycle. */
export function candidateGroups(r: Report): CandidateGroup[] {
  const rec = r.assessment.recommended_candidate_id;
  const passed = r.candidates.filter((c) => c.status === "passed_checks")
    .sort((a, b) => Number(b.id === rec) - Number(a.id === rec) || a.cycle - b.cycle || a.id.localeCompare(b.id, undefined, { numeric: true }));
  const rest = r.candidates.filter((c) => c.status !== "passed_checks");
  const cycles = [...new Set(rest.map((c) => c.cycle))].sort((a, b) => a - b);
  const groups: CandidateGroup[] = passed.length ? [{ key: "passed", title: "Passed review", items: passed }] : [];
  for (const k of cycles) {
    const items = rest.filter((c) => c.cycle === k)
      .sort((a, b) => Number(a.status === "unassessed") - Number(b.status === "unassessed") || a.id.localeCompare(b.id, undefined, { numeric: true }));
    const kinds = new Set(items.map((c) => c.status));
    const what = kinds.size > 1 ? "did not pass or not reviewed" : kinds.has("unassessed") ? "not reviewed" : "did not pass";
    groups.push({ key: `cycle-${k}`, title: `Cycle ${k}: ${what}`, items });
  }
  return groups;
}

export const MARK = {
  pass: { symbol: "✓", word: "pass" },
  fail: { symbol: "✕", word: "FAIL" },
  unknown: { symbol: "?", word: "unknown" },
} as const;

export const tally = (c: Candidate) => ({
  pass: c.review.filter((x) => x.result === "pass").length,
  fail: c.review.filter((x) => x.result === "fail").length,
  unknown: c.review.filter((x) => x.result === "unknown").length,
});

export const CANDIDATE_STATUS: Record<Candidate["status"], string> = {
  passed_checks: "Passed the configured AI review checks",
  rejected: "Did not pass review",
  unassessed: "Not reviewed",
};

/** The candidate the report recommends, or failing that the first that passed. */
export const focusCandidate = (r: Report) =>
  r.candidates.find((c) => c.id === r.assessment.recommended_candidate_id) ?? r.candidates.find((c) => c.status === "passed_checks") ?? null;

/** What is still unresolved about the focus candidate, plus the question's own assumptions. */
export function uncertainty(r: Report): string[] {
  const c = focusCandidate(r);
  const name = new Map(r.review_contract.criteria.map((k) => [k.id, k.name]));
  const out: string[] = [];
  if (c) {
    for (const x of c.review) if (x.result === "unknown") out.push(`${name.get(x.criterion_id) ?? x.criterion_id} could not be assessed: ${x.note}`);
    out.push(...c.counterevidence);
    for (const m of c.proposed_test?.missing ?? []) out.push(`Missing from the proposed test: ${m.replace(/^./, (ch) => ch.toLowerCase())}`);
  }
  for (const a of r.question.assumptions) out.push(`Assumed: ${a}`);
  return out;
}

export const failedSearches = (r: Report) => r.coverage.queries.filter((q) => !q.ok);

/* ---------- Events ---------- */

/** Merge a new page of events into what is already shown: no duplicates, in cursor order. */
export function mergeEvents(have: RunEvent[], page: RunEvent[]): RunEvent[] {
  if (!page.length) return have;
  const all = new Map(have.map((e) => [e.id, e]));
  for (const e of page) all.set(e.id, e);
  return [...all.values()].sort((a, b) => a.id - b.id);
}

/** The latest phase the events mention before the run finished, for runs that stop mid-way. */
export const lastWorkingPhase = (events: RunEvent[]): Phase | undefined => [...events].reverse().find((e) => e.phase !== "finished")?.phase;

/** A running summary while no report exists yet. */
export function soFar(events: RunEvent[]) {
  const n = (t: RunEvent["type"]) => events.filter((e) => e.type === t).length;
  const reviews = events.filter((e) => e.type === "review.done");
  return {
    searches: n("search.done"), failed: n("search.failed"),
    proposed: events.filter((e) => e.type === "candidates.proposed").reduce((a, e) => a + (Array.isArray(e.data.candidates) ? e.data.candidates.length : typeof e.data.count === "number" ? e.data.count : 0), 0),
    reviewed: reviews.length, passed: reviews.filter((e) => e.data.status === "passed_checks" || e.data.passed === true).length, revisions: n("strategy.revised"),
  };
}

export const elapsed = (from: string, to: string) => {
  const s = Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 1000)), m = Math.floor(s / 60), h = Math.floor(m / 60);
  return h ? `${h}h ${String(m % 60).padStart(2, "0")}m` : m ? `${m}m ${String(s % 60).padStart(2, "0")}s` : `${s}s`;
};

/* ---------- Connect your agent ---------- */

/** "alpha": keys and the hosted MCP endpoint are offered. "soon": the section only describes them. */
export type AgentAccess = "alpha" | "soon";

export function apiBaseFrom(env: { VITE_RH_API_URL?: string; VITE_SUPABASE_URL?: string }): string {
  const base = env.VITE_RH_API_URL?.trim() || `${(env.VITE_SUPABASE_URL ?? "").trim().replace(/\/+$/, "")}/functions/v1/research-api`;
  return base.replace(/\/+$/, "");
}

export const KEY_PLACEHOLDER = "YOUR_API_KEY";

/** Copyable setup snippets. The key is only ever placed into these strings, never sent anywhere. */
export function snippets(apiBase: string, key: string | null) {
  const k = key || KEY_PLACEHOLDER;
  return {
    claude: `claude mcp add --transport http rabbithole ${apiBase}/mcp --header "Authorization: Bearer ${k}"`,
    json: JSON.stringify({ mcpServers: { rabbithole: { type: "http", url: `${apiBase}/mcp`, headers: { Authorization: `Bearer ${k}` } } } }, null, 2),
    curl: [
      `curl -X POST "${apiBase}/v1/runs" \\`,
      `  -H "Authorization: Bearer ${k}" \\`,
      `  -H "Content-Type: application/json" \\`,
      `  -H "Idempotency-Key: $(uuidgen)" \\`,
      `  -d '{"question": "Why do some songs get stuck in your head?", "budget": {"max_cost_usd": "0.50"}}'`,
      ``,
      `# Poll the run until it finishes, then fetch the report`,
      `curl -H "Authorization: Bearer ${k}" "${apiBase}/v1/runs/RUN_ID"`,
      `curl -H "Authorization: Bearer ${k}" "${apiBase}/v1/runs/RUN_ID/result"`,
    ].join("\n"),
    sdk: [
      `import { Rabbithole } from "@rabbithole/sdk";`,
      ``,
      `const client = new Rabbithole({ apiKey: "${k}", baseUrl: "${apiBase}" });`,
      `const run = await client.runs.create({`,
      `  question: "Why do some songs get stuck in your head?",`,
      `  budget: { max_cost_usd: "0.50" },`,
      `});`,
      `const { report } = await client.runs.waitForResult(run.run_id);`,
      `console.log(report.assessment.summary);`,
    ].join("\n"),
  };
}

/** The alpha's limits, stated from the contract so the page cannot drift from the service. */
export const ALPHA_LIMITS = [
  `Each run is capped at ${money(LIMITS.max_cost_usd.max)} (default ${money(LIMITS.max_cost_usd.default)}) and ${LIMITS.max_cycles.max} cycles; an account can spend ${money(SERVICE_DEFAULTS.workspace_daily_usd)} a day and run ${SERVICE_DEFAULTS.max_active_runs_per_workspace} at once.`,
  "Runs are private to the account that started them. Runs your agent starts appear under Your runs here.",
  "Evidence is titles and abstracts only, and every cost shown is an estimate.",
];
