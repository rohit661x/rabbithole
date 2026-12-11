// The research request: what a person or an agent asks for. Immutable once a run accepts it.
import { type ApiError, apiError } from "./errors.ts";
import { LIMITS, toMicros } from "./limits.ts";

export const SOURCES = ["arxiv", "openalex", "crossref", "pubmed"] as const;
export type SourceId = (typeof SOURCES)[number];

export const CLIENTS = ["web", "api", "sdk", "mcp"] as const;
export type ClientKind = (typeof CLIENTS)[number];

/** What a caller sends to POST /v1/runs. Everything except the question is optional. */
export interface ResearchRequest {
  question: string;
  context?: string;
  constraints?: {
    in_scope?: string[];
    out_of_scope?: string[];
    allowed_sources?: SourceId[];
    /** Only "abstracts" is supported in v1. "full_text" is rejected, never silently downgraded. */
    evidence_access?: "abstracts" | "full_text";
    /** Look for open datasets (DataCite) an idea could be tested on. Discovery only, never an experiment. */
    include_datasets?: boolean;
  };
  budget?: {
    max_cost_usd?: string | number;
    max_duration_seconds?: number;
    max_cycles?: number;
    max_searches?: number;
  };
  /** Up to 10 short client tags, echoed back. Never used by the research itself. */
  metadata?: Record<string, string>;
}

export interface EffectiveLimits {
  max_cost_usd: string;
  max_duration_seconds: number;
  max_cycles: number;
  max_searches: number;
}

/** The request after validation, with every default filled in. This is what gets stored and hashed. */
export interface NormalizedRequest {
  question: string;
  context: string | null;
  constraints: {
    in_scope: string[];
    out_of_scope: string[];
    allowed_sources: SourceId[];
    evidence_access: "abstracts";
    include_datasets: boolean;
  };
  budget: EffectiveLimits;
  metadata: Record<string, string>;
}

type Result = { ok: true; request: NormalizedRequest } | { ok: false; error: ApiError };

const tidy = (s: string) => s.replace(/\s+/g, " ").trim();
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function phrases(v: unknown, field: string, problems: string[]): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) {
    problems.push(`${field} must be an array of strings`);
    return [];
  }
  const out = v.map((x: string) => tidy(x)).filter(Boolean);
  if (out.length > 8) problems.push(`${field} allows at most 8 entries`);
  if (out.some((x) => x.length > 160)) problems.push(`${field} entries must be at most 160 characters`);
  return out.slice(0, 8);
}

function whole(v: unknown, field: keyof typeof LIMITS, problems: string[], unsupported: string[]): number {
  const L = LIMITS[field] as { min: number; default: number; max: number };
  if (v === undefined) return L.default;
  if (typeof v !== "number" || !Number.isInteger(v)) {
    problems.push(`budget.${field} must be a whole number`);
    return L.default;
  }
  if (v < L.min) problems.push(`budget.${field} must be at least ${L.min}`);
  if (v > L.max) unsupported.push(`budget.${field} can be at most ${L.max} during the alpha`);
  return v;
}

/** Validate and normalize a request. Unknown or conflicting constraints are rejected, never dropped. */
export function validateRequest(input: unknown): Result {
  const problems: string[] = [], unsupported: string[] = [];
  if (!isObj(input)) return { ok: false, error: apiError("invalid_request", "The request body must be a JSON object.") };
  const known = new Set(["question", "context", "constraints", "budget", "metadata"]);
  for (const k of Object.keys(input)) if (!known.has(k)) problems.push(`unknown field "${k}"`);

  const question = typeof input.question === "string" ? tidy(input.question) : "";
  if (question.length < 10 || question.length > 400) problems.push("question must be 10 to 400 characters");

  let context: string | null = null;
  if (input.context !== undefined) {
    if (typeof input.context !== "string") problems.push("context must be a string");
    else if (input.context.length > 4000) problems.push("context must be at most 4000 characters");
    else context = input.context.trim() || null;
  }

  const c = input.constraints ?? {};
  if (!isObj(c)) problems.push("constraints must be an object");
  const cc = isObj(c) ? c : {};
  for (const k of Object.keys(cc)) if (!["in_scope", "out_of_scope", "allowed_sources", "evidence_access", "include_datasets"].includes(k)) problems.push(`unknown field "constraints.${k}"`);
  const in_scope = phrases(cc.in_scope, "constraints.in_scope", problems);
  const out_of_scope = phrases(cc.out_of_scope, "constraints.out_of_scope", problems);
  const overlap = in_scope.filter((x) => out_of_scope.some((y) => y.toLowerCase() === x.toLowerCase()));
  if (overlap.length) problems.push(`these phrases are both in and out of scope: ${overlap.join(", ")}`);

  let allowed_sources: SourceId[] = [...SOURCES];
  if (cc.allowed_sources !== undefined) {
    if (!Array.isArray(cc.allowed_sources) || !cc.allowed_sources.length) problems.push("constraints.allowed_sources must be a non-empty array");
    else {
      const bad = cc.allowed_sources.filter((s) => !(SOURCES as readonly unknown[]).includes(s));
      if (bad.length) unsupported.push(`unsupported sources: ${bad.join(", ")} (supported: ${SOURCES.join(", ")})`);
      allowed_sources = SOURCES.filter((s) => (cc.allowed_sources as unknown[]).includes(s));
    }
  }
  if (cc.evidence_access !== undefined && cc.evidence_access !== "abstracts") {
    if (cc.evidence_access === "full_text") unsupported.push("evidence_access \"full_text\" is not available yet; v1 reads abstracts");
    else problems.push("constraints.evidence_access must be \"abstracts\"");
  }
  if (cc.include_datasets !== undefined && typeof cc.include_datasets !== "boolean") problems.push("constraints.include_datasets must be true or false");

  const b = input.budget ?? {};
  if (!isObj(b)) problems.push("budget must be an object");
  const bb = isObj(b) ? b : {};
  for (const k of Object.keys(bb)) if (!(k in LIMITS)) problems.push(`unknown field "budget.${k}"`);
  let max_cost_usd: string = LIMITS.max_cost_usd.default;
  if (bb.max_cost_usd !== undefined) {
    const m = toMicros(bb.max_cost_usd as string | number);
    if (!Number.isFinite(m)) problems.push("budget.max_cost_usd must be a decimal amount such as \"0.50\"");
    else if (m < toMicros(LIMITS.max_cost_usd.min)) problems.push(`budget.max_cost_usd must be at least ${LIMITS.max_cost_usd.min}`);
    else if (m > toMicros(LIMITS.max_cost_usd.max)) unsupported.push(`budget.max_cost_usd can be at most ${LIMITS.max_cost_usd.max} during the alpha`);
    else max_cost_usd = (m / 1_000_000).toFixed(2);
  }
  const budget: EffectiveLimits = {
    max_cost_usd,
    max_duration_seconds: whole(bb.max_duration_seconds, "max_duration_seconds", problems, unsupported),
    max_cycles: whole(bb.max_cycles, "max_cycles", problems, unsupported),
    max_searches: whole(bb.max_searches, "max_searches", problems, unsupported),
  };

  const metadata: Record<string, string> = {};
  if (input.metadata !== undefined) {
    if (!isObj(input.metadata)) problems.push("metadata must be an object of strings");
    else {
      const entries = Object.entries(input.metadata);
      if (entries.length > 10) problems.push("metadata allows at most 10 keys");
      for (const [k, v] of entries) {
        if (typeof v !== "string" || k.length > 40 || v.length > 200) problems.push(`metadata.${k} must be a string of at most 200 characters`);
        else metadata[k] = v;
      }
    }
  }

  if (problems.length) return { ok: false, error: apiError("invalid_request", problems[0], { problems }) };
  if (unsupported.length) return { ok: false, error: apiError("unsupported_constraint", unsupported[0], { problems: unsupported }) };
  return {
    ok: true,
    request: {
      question,
      context,
      constraints: { in_scope, out_of_scope, allowed_sources, evidence_access: "abstracts", include_datasets: cc.include_datasets === true },
      budget,
      metadata,
    },
  };
}

/** Canonical JSON: keys sorted at every level, so equal requests hash equally. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (isObj(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(",")}}`;
  return JSON.stringify(v);
}

/** SHA-256 of the canonical normalized request, hex. Works in Deno, Node 22 and browsers. */
export async function requestHash(r: NormalizedRequest): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalJson(r));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
