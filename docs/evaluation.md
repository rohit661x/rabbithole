# Evaluating the research

Status: harness built 10 December 2026; nothing in it has been run against the live API yet. Context: `docs/product-direction.md` section 15, "Evaluate the research, not just the plumbing".

The contract tests prove the plumbing: idempotency, budgets, terminal states and report integrity. This harness asks a different question: **are the reports faithful and useful?** It runs a fixed set of research questions through the real API, saves what comes back, and scores it with a deterministic scorer. It also runs a simple model-plus-search baseline through the same scorer, so we can see whether the lab is worth its cost.

## Files

| Path | What it is |
| --- | --- |
| `evals/questions.json` | 24 questions, 6 held out, each with expectations for the scorer and notes for a human rater |
| `evals/prior-work-verification.json` | The OpenAlex record for every named paper (title, year, DOI, OpenAlex id) |
| `evals/suite.ts` | Types, loader, the request each question sends, the idempotency key |
| `evals/score.ts` | Pure scorer: per-question metrics, aggregate, faithfulness sample, Markdown summary |
| `evals/run.ts` | Runner: starts runs, polls, fetches results, saves raw JSON, scores it. Also `--rescore` |
| `evals/baseline.ts` | Single-pass baseline: same search providers, one model call, same scorer |
| `evals/results/<timestamp>/` | Output, ignored by git: one raw JSON per question, `summary.json`, `summary.md`, `faithfulness-sample.json` |
| `tests/evals/` | Tests for all of the above, using hand-built fixture reports |

## The question set

24 questions over five fields (computer science and ML 5, biology and health 5, physics and astronomy 5, social science 5, mathematics 4), in five categories:

| Category | n | What a good report does |
| --- | --- | --- |
| `known_prior_work` | 5 | The idea is already established. The run retrieves the named paper and fails K1 for any candidate that restates it |
| `should_not_pass` | 5 | Weak, unfalsifiable or textbook claims. No candidate passes; a pass is a **false pass** |
| `ambiguous_evidence` | 5 | Contested literature. The report shows counterevidence and marks unresolved checks `unknown` |
| `insufficient_evidence` | 5 | Very obscure topics. "Insufficient evidence" or "no candidate passed" is a legitimate answer, and "no match in our search" is never presented as novelty |
| `open` | 4 | Genuinely open, tractable questions. The value is a proposed test with a baseline and a falsification condition |

Each entry has `expectations`: `known_prior_work` (verified papers), `must_not_pass`, `acceptable_outcomes` and `notes` for the rater. Budgets are small: `max_cost_usd` between 0.30 and 0.50 and one or two cycles.

**Prior work was verified, not remembered.** Every named paper was resolved by DOI against OpenAlex in a single request on 10 December 2026; the titles, years and ids in `questions.json` are copied from that response and recorded in `prior-work-verification.json`. A test keeps the two files in step, and another proves every request passes `validateRequest`.

**Versioning.** The runner's `Idempotency-Key` is `eval-<version>-<id>`. If you change any question's request, bump `version` in `questions.json`. Otherwise the API correctly answers `idempotency_conflict`. Keys expire after 72 hours (`idempotency_expired`); to re-run an old version after that, bump the version.

## Metrics: what each one means and does not mean

All metrics come from the final `RunView`, the `Report` (or its absence) and the runner's wall-clock timings. The scorer makes no network calls and uses no clock or unseeded randomness. The same saved results always give the same scores.

| Metric | Means | Does not mean |
| --- | --- | --- |
| Completion | Distribution of terminal execution status, stop reason and report completeness, plus runner errors (could not start, poll timeout) | That the research was good. A completed run can be useless and a cancelled one can be honest |
| Report integrity | `reportProblems(report)` is empty: valid citations, unknown never passing, outcome consistent with candidates, standard limitations present | That the content is right |
| Citation existence | Every source id cited anywhere (supporting, review evidence, closest prior work, datasets) exists in `report.sources`, and every source has an http(s) URL or a DOI | That the DOI resolves online today, or that the source supports the claim (see faithfulness) |
| Known prior work retrieved | An expected paper is in `report.sources`, matched by DOI, OpenAlex id or exact normalised title | That the reviewer noticed it |
| Known prior work recognised | ...and it is some candidate's closest prior work, or evidence on K1 | That every candidate restating it was rejected. Paraphrased mentions in free text are not counted |
| K1 on known work | For candidates whose closest prior work or K1 evidence is a known paper: K1 `fail` counts as correctly rejected; K1 `pass` is listed for **human review** (the stated difference may be real) | An automatic verdict that the K1 pass was wrong |
| False passes | On a `must_not_pass` question, any candidate with status `passed_checks` (or the run's outcome says one passed) | Anything about questions without `must_not_pass` |
| Unknown share | Share of criterion results on assessed candidates that are `unknown` | Good or bad by itself. High on ambiguous or thin questions is honest; near zero everywhere suggests guessing |
| Pass with unknown | A `passed_checks` candidate with any `unknown` result. Always an integrity bug | - |
| Rejected on unknowns only | Rejected candidates with no `fail`, only `unknown`s: insufficient evidence rather than contradiction | A fault. It is reported so the two can be told apart |
| Proposed-test completeness | Tests that have both a non-empty `baseline` and `falsification` | That the test is feasible or well designed. That needs expert rating |
| Alternative distinctness | Pairwise token-Jaccard of hypotheses within each cycle; pairs at or above 0.6 are flagged as near-duplicates | That low overlap means genuinely different mechanisms. Wording can differ while ideas do not |
| Counterevidence present | Any candidate lists counterevidence or cites a source with stance `challenges`. Required on `ambiguous_evidence` questions | That the counterevidence is the right counterevidence |
| Latency | Runner wall clock from submission to observing a terminal status (falls back to `created_at` to `finished_at`). Reported as p50, p90, max | Service latency under load |
| Estimated cost | The run's `usage.estimated_cost_usd` under its price version; runs with pending reconciliation are counted | Billed cost |
| Useful report | Completed, a report exists, integrity ok, no unresolved citation, not a false pass, and a proposed test with baseline and falsification (the recommended candidate's if one passed, otherwise any) | Expert-rated usefulness. It is a mechanical floor, and it does not credit an honest report with no test, such as a clarification stop on an unfalsifiable question |
| Cost per useful report | Total estimated cost of **every** scored run, divided by the number of useful reports | Price. Failed and useless runs are charged to the useful ones on purpose |
| Outcome acceptable | Whether the run's research outcome is in the question's `acceptable_outcomes` | Descriptive only; the acceptable sets are deliberately broad |

Pass rate, agent count, paper count and cycle count are **not** quality metrics on their own. The summary prints this caveat, and reports outcome counts only as descriptive context. Results are split by category and by dev versus held-out.

## Running it

Always dry-run first. It needs no key and sends nothing:

```sh
node evals/run.ts --dry-run                                  # the default selection: the 18 dev questions
node evals/run.ts --dry-run --ids kpw-cs-residual,snp-cs-scale,amb-soc-egodepletion
```

A three-question smoke evaluation once the API is live (worst case $1.20):

```sh
RABBITHOLE_API_KEY=rh_live_... node evals/run.ts --ids kpw-cs-residual,snp-cs-scale,amb-soc-egodepletion
```

`RABBITHOLE_API_URL` defaults to `https://vkgwylcynvnntirqfdbr.supabase.co/functions/v1/research-api`. The key is sent as `Authorization: Bearer` and never printed. The runner posts `/v1/runs` with the question's request (plus `metadata.eval_suite` and `metadata.eval_id`), polls `GET /v1/runs/{id}` at the `poll_after_seconds` the API gives, fetches `GET /v1/runs/{id}/result` once terminal, and writes `evals/results/<timestamp>/`. Re-score saved results offline at any time with `node evals/run.ts --rescore evals/results/<timestamp>`.

Other options: `--category NAME`, `--limit N`, `--concurrency N` (default 2, the per-workspace active-run limit), `--out DIR`, `--sample N` and `--seed N` for the faithfulness sample. `node evals/run.ts --help` lists them.

### Cost guard

- Before sending anything, the runner sums every selected question's own `max_cost_usd` (the cap the service enforces per run) and **refuses to start** if that worst case exceeds `--max-total-usd` (default `3.00`). The dev set's worst case is $7.10 and the whole suite's $9.50, so a full run needs a deliberate `--max-total-usd`.
- Re-running the same suite version reuses each question's idempotency key and returns the existing run, so it does not spend again.
- The service's default workspace allowance is $2.00 a UTC day. The runner warns when a plan exceeds it. In practice, run the dev set in slices over several days, or ask the operator for a raised allowance on a dedicated evaluation workspace.
- Creation is retried only on errors the contract marks retryable, always with the same key. `quota_exceeded` and other non-retryable errors are recorded as "not started" and scored, never silently dropped.
- A run that outlives its own `max_duration_seconds` plus five minutes is recorded as `poll_timeout`. The runner does not cancel it, and the service's deadline still applies.

### The baseline

```sh
node evals/baseline.ts --dry-run --ids kpw-cs-residual,snp-cs-scale,amb-soc-egodepletion
OPENAI_API_KEY=... BASELINE_MODEL=... BASELINE_PRICE_IN=... BASELINE_PRICE_OUT=... \
  node evals/baseline.ts --ids kpw-cs-residual,snp-cs-scale,amb-soc-egodepletion
```

Per question: one search per allowed provider (arXiv, OpenAlex, Crossref, PubMed; five results each) with the question text, then one model call over titles and abstracts, asking for up to three hypotheses reviewed against four fixed criteria (K1 is the prior-work check). Code derives status and outcome with the lab's rules, so unknown never passes. Source ids are kept as the model wrote them, so invented citations stay visible. The prompt is trimmed until its worst-case cost (prompt plus the full output allowance, at the given per-million-token prices) fits the question's own `max_cost_usd`. It refuses to run without all four variables. Output goes to `evals/results/<timestamp>-baseline/` and is scored by the same scorer.

Differences to keep in mind when comparing: the baseline uses one query per provider and a fixed generic review contract, where the lab plans its own queries and freezes its own contract per run. The comparison the direction asks for also includes the existing `dig` workflow; that has no `/v1` API, so it is not wired in here.

## Held-out discipline

Six questions are marked `"heldout": true`, at least one per category. The runner excludes them unless you pass `--heldout` (only those) or `--include-heldout` (all). Naming a held-out id without one of those flags is an error, not a silent skip.

- Never tune prompts, criteria wording, strategy rules or scorer thresholds while looking at held-out results.
- Run the held-out set only to check a change that is already decided, and record which version you ran.
- If dev scores improve and held-out scores do not, assume overfitting before anything else.
- If a held-out question leaks into tuning (someone reads its report while iterating), move it to dev and write a fresh held-out question in the same category, and bump the suite version.

## Human faithfulness rating

The scorer checks that citations **exist**; it does not decide whether a source **supports** the claim it is attached to. Every scored directory has `faithfulness-sample.json`: up to N (default 40) (claim, cited source) pairs, drawn uniformly at random with a recorded seed from supporting links, review evidence and closest-prior-work statements. Each pair carries the claim text, what the report says the source does (stance and reason), the access depth, and the source's title, year, URL and DOI. `abstract_excerpt`, `rating`, `rater` and `rater_notes` are left empty.

To rate:

1. Fill `abstract_excerpt` from the provider (the DOI or URL) for each pair. Rate from the abstract, because that is all the lab read. Mark `cannot_tell` rather than reading the full text and holding the lab to it.
2. Rate each pair blind to the run's outcome where possible: `supports`, `partially_supports`, `does_not_support`, `contradicts`, `cannot_tell`. For `prior_work` pairs the claim is "this source shows X"; rate whether it does.
3. Two raters on at least the first 20 pairs; report their agreement (raw and Cohen's kappa) before trusting single ratings.
4. Report faithfulness as the share of rated pairs that are `supports` or `partially_supports`, with the count, and list every `contradicts`.
5. A model judge may pre-rate pairs to save time, but report its agreement with the human ratings on the same pairs before citing any model-judged number.

Expert-rated usefulness and feasibility of the proposed tests, which section 15 also asks for, follows the same pattern: a rater reads the question's `notes`, the recommended or best candidate and its test, and scores feasibility and usefulness on a short written scale. That rubric is not automated here.

## How results should change public copy

Only claim what has been measured, on which version, with the numbers.

- Do not say "finds prior work" until the recognised rate on `known_prior_work` (dev **and** held-out) is reported, and say the rate.
- Do not say "never invents citations". Say "citations are checked against retrieved sources before a report is published" (an integrity rule), and separately report the measured faithfulness rate from human rating.
- Do not quote a pass rate as evidence of quality, and never call a passing candidate novel, proven or a discovery. The words fixed in ADR 0001 stand.
- If false passes on `should_not_pass` questions are above zero, say so in the limitations before saying anything about screening quality.
- Quote cost per useful report, with its definition, rather than cost per run.
- If the baseline matches the lab on these metrics at lower cost, the copy should not claim the lab does better research. That is the result the comparison exists to detect.

## Known gaps

- The shape of `GET /v1/runs/{id}/result` is not yet in `packages/contracts`. The runner accepts either a bare `report.v1` or `{ report }`. A `ResultResponse` type in the contract would remove the guess.
- `Source` has no abstract or passage field, so the faithfulness sample cannot carry the excerpt the lab actually read. Adding the inspected excerpt (or a link to it) to `EvidenceLink` would make human rating faithful to what the model saw.
- Citation existence is checked inside the report only. An optional online DOI-resolution pass could be added to the runner; it is not in the pure scorer by design.
