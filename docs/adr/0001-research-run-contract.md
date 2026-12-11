# ADR 0001: The research run is the product

Status: accepted, 10 December 2026. Context: `docs/product-direction.md`.

## Decision

Rabbithole sells one thing: a **bounded research run** and its **evidence report**. The website, the HTTP API, the TypeScript SDK and the MCP server are four ways to start a run and read its report. They share one contract, in `packages/contracts`, and one service, the `research-api` Edge Function.

## What a caller sends

`POST /v1/runs` with a `ResearchRequest` (see `packages/contracts/src/request.ts`):

- `question` (required, 10 to 400 characters), optional `context`.
- `constraints`: scope phrases, `allowed_sources` (arxiv, openalex, crossref, pubmed), `evidence_access` (only `"abstracts"` in v1), `include_datasets`.
- `budget`: `max_cost_usd`, `max_duration_seconds`, `max_cycles`, `max_searches`, each capped by `LIMITS` for the alpha.

Validation rejects unknown fields and anything this version cannot honour (`unsupported_constraint`). It never silently drops a constraint or raises a limit. The normalized request, with defaults filled in, is what gets stored, hashed and echoed back as the effective limits.

## Idempotency

Creation takes an `Idempotency-Key` header, scoped to the caller's workspace. Same key and same normalized request returns the existing run (`created: false`). The same key with a different request returns `idempotency_conflict`. Keys are kept for 72 hours; afterwards the key returns `idempotency_expired` instead of starting paid work. An HTTP timeout never cancels an accepted run.

## Four separate facts about a run

| Fact | Values |
| --- | --- |
| Execution status | queued, running, cancelling, completed, stopped, cancelled, failed |
| Research outcome | candidate_passed_checks, no_candidate_passed, insufficient_evidence, not_assessed |
| Report completeness | full, partial, none |
| Stop reason | objective_met, cycle_limit, budget_limit, deadline, user_cancelled, needs_clarification, policy_refusal, insufficient_evidence, provider_failure, internal_error |

A completed run may have no passing candidate. A failed run may still carry a partial report. "Full" means the requested bounded assessment finished, never that the literature search was exhaustive. Terminal transitions are conditional and monotonic: once terminal, nothing changes the status, outcome or report.

## The report

`Report` in `packages/contracts/src/report.ts` (`report.v1`). It holds the question as asked and as interpreted, the frozen review criteria, every candidate from every cycle with per-criterion results (`pass`, `fail` or `unknown`), the closest prior work, counterevidence, a structured proposed test, the strategy history, coverage (every query, provider and failure), sources with their access depth, limitations, provenance and an execution and usage snapshot.

`reportProblems()` must return no problems before a report is published. In particular, citations must point at sources that were actually retrieved in this run, and `unknown` never counts as a pass. Markdown is rendered from the same object by `renderReportMarkdown()`, never rewritten by a model.

## Language

- "Passed review" means: cleared the recorded screening criteria against the evidence inspected during this run.
- "No match in our search" means no matching work was located in the recorded searches. It is not a novelty certificate.
- Adaptation means **the lab revises its research strategy (team, queries, rules) within a fixed review contract**. It does not rewrite code or criteria.
- A proposed test is a proposal. v1 runs no experiments; dataset discovery is not an experiment.

## Money

Budgets are carried as decimal strings in the API and integer micro-dollars inside. Every paid call reserves its worst-case estimated cost first (`pricing.ts`, versioned `PRICE_VERSION`), and settles to the reported usage afterwards. A call whose outcome is uncertain stays reserved and is marked pending. These are estimates, so the service stays a capped alpha until metered billing exists.

## Consequences

- The legacy `dig` flow and its public labs keep working as a demo through their own tables. New runs are private and never appear in the public feed.
- Every client gets the same semantics. The website is just another client, authenticated as the visitor's guest account.
