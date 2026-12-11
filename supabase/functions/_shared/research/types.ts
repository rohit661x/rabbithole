// Shapes the research stages store through the RunStore, and the dependencies every stage receives.
import type { CandidateStatus, Criterion, CriterionResult, EvidenceLink, ProposedTest, SourceId } from "../../../../packages/contracts/src/index.ts";
import type { RunStore } from "../execution/port.ts";
import type { ModelClient, Prices } from "./model.ts";
import type { SearchClient } from "./sources.ts";

export interface Logger {
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
  error(msg: string, data?: Record<string, unknown>): void;
}

export interface Deps {
  store: RunStore;
  model: ModelClient;
  search: SearchClient;
  now(): Date;
  log: Logger;
  /** Price table for reservations; defaults to pricing.ts DEFAULT_PRICES. */
  prices?: Prices;
}

export interface Specialist {
  title: string;
  brief: string;
  query: string;
  source: SourceId;
}

/** One strategy version: the team and the lab's cumulative rules. Criteria are never part of it. */
export interface Strategy {
  team: Specialist[];
  lessons: string[];
}

/** The frozen review contract plus the plan it came from. Saved once per run. */
export interface ContractDoc {
  lab_name: string;
  mission: string;
  interpreted: string;
  assumptions: string[];
  in_scope: string[];
  out_of_scope: string[];
  criteria: Criterion[];
}

/** CandidateRow.data: the candidate as proposed, then with its review merged in. */
export interface CandidateData {
  name: string;
  hypothesis: string;
  rationale: string;
  mechanism: string | null;
  supporting: EvidenceLink[];
  proposed_test: ProposedTest;
  prior_queries: string[];
  data_query: string;
  /** Stored ids of the sources the synthesizer was shown. */
  inspected: string[];
  dropped_citations: number;
  review?: CriterionResult[];
  prior_work?: { closest_source_id: string | null; what_it_shows: string; difference: string } | null;
  counterevidence?: string[];
  review_summary?: string | null;
  review_inspected?: string[];
  review_dropped_citations?: number;
  /** Set when the review could not run (no prior work came back). */
  unassessed_reason?: string | null;
}

export type ReviewedStatus = CandidateStatus;

/** The prior-work criterion every contract starts with. Added by code, never by a model. */
export const K1: Criterion = { id: "K1", name: "No match in our search", question: "Is the claim missing from every paper our searches found?" };
