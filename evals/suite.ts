// The evaluation question set: its types, loading and the request each entry sends.
// Pure except loadSuite, which reads the JSON file. Runs under Node 22 type stripping.
import { readFileSync } from "node:fs";
import type { ResearchOutcome } from "../packages/contracts/src/run.ts";
import type { ResearchRequest } from "../packages/contracts/src/request.ts";

export const CATEGORIES = ["known_prior_work", "should_not_pass", "ambiguous_evidence", "insufficient_evidence", "open"] as const;
export type Category = (typeof CATEGORIES)[number];

export const FIELDS = ["cs_ml", "biology_health", "physics_astronomy", "social_science", "mathematics"] as const;
export type Field = (typeof FIELDS)[number];

/** A paper a good run should find or the reviewer should recognise. Verified against OpenAlex. */
export interface KnownWork {
  title: string;
  year: number;
  doi: string | null;
  openalex_id: string | null;
}

export interface Expectations {
  known_prior_work: KnownWork[];
  /** A candidate with status passed_checks on this question is a false pass. */
  must_not_pass: boolean;
  acceptable_outcomes: ResearchOutcome[];
  /** For the human rater. Never read by the scorer. */
  notes: string;
}

export interface QuestionEntry {
  id: string;
  category: Category;
  field: Field;
  heldout: boolean;
  question: string;
  context?: string;
  constraints?: ResearchRequest["constraints"];
  budget: { max_cost_usd: string; max_cycles: number; max_duration_seconds?: number; max_searches?: number };
  expectations: Expectations;
}

export interface Suite {
  suite: string;
  version: string;
  description?: string;
  prior_work_verification?: string;
  questions: QuestionEntry[];
}

export const DEFAULT_SUITE_PATH = new URL("./questions.json", import.meta.url);

export function loadSuite(path: string | URL = DEFAULT_SUITE_PATH): Suite {
  return JSON.parse(readFileSync(path, "utf8")) as Suite;
}

/** The exact body POSTed to /v1/runs. Metadata tags the run so it can be found later. */
export function toRequest(entry: QuestionEntry, suiteVersion: string): ResearchRequest {
  const req: ResearchRequest = { question: entry.question, budget: { ...entry.budget } };
  if (entry.context !== undefined) req.context = entry.context;
  if (entry.constraints !== undefined) req.constraints = entry.constraints;
  req.metadata = { eval_suite: suiteVersion, eval_id: entry.id };
  return req;
}

/** Same key for the same question under the same suite version, so re-running never double-spends. */
export const idempotencyKey = (suiteVersion: string, id: string): string => `eval-${suiteVersion}-${id}`;
