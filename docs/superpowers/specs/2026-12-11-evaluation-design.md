# Rabbithole evaluation: design

Status: approved in conversation on 2026-12-11 (approach C). Covers the evaluation only. Multi-day runs on company compute, heavy load, and improving the system's reasoning are planned separately.

## Intent

Rabbithole is a generic idea-to-spec-to-launch tool. The user drives the exploration: the fun of walking down the rabbit hole is theirs. The system guides it toward more novel paths, says what it is doing, and confirms or denies novelty. The value is the quality of the thinking, reasoning and nudges that get a person (or, later, an agent firing launches through MCP) from a curiosity to an idea worth pursuing.

The evaluation must therefore measure the whole session, not only the research run, and reward ideas people can build on.

## What "good" means

- **Worth pursuing**, not "novel or bust": valuable, insightful, educational or cool, and worth the time and money to pursue. A known idea done in a new way is fine. A boring one is not.
- **Buildable**: every launch shows what the closest prior work established, what the idea might add, and how someone can test or extend it.
- Novelty is confirmed or denied later, as ideas are seriously pursued. Being anticipated by later published work is the strongest available evidence that an idea was worth pursuing.

## Goals

1. A ledger: every search, critique and revision records its cost, what it changed in the run, and, later, whether people pursued the resulting idea.
2. A historical benchmark with ground truth no AI judge can fake.
3. A forward benchmark that grows from real launches.
4. Ablations: runs with and without each step, to estimate each step's contribution to the chance of a new, useful discovery per dollar.

## Non-goals

- A learned scoring model. That is later R&D; the ledger and benchmarks produce its training data.
- Grading the user's own curiosity. Seeds are inputs, never scored.

## Anti-goals (failure even if it "works")

- Optimizing for ideas that sound novel. Published evidence (HindSight, arXiv 2603.15164) shows AI novelty judges correlate negatively with real future work.
- Shooting down a worthwhile re-creation because it is not new.
- A scorer that matches vague ideas to anything.

## Approaches considered

- **A. Questions written backwards from future papers.** Easy to score, but the question carries the answer, so scores inflate. Kept only as a positive control for the scorer.
- **B. Questions open on the cutoff date**, harvested from "future work" sections. Honest, but starts from an expert's finished question, so it skips the guided walk that is the product.
- **C. Replay curious people against the past (chosen).** Seeds are curiosities, a simulated user walks the session, and the proposals are scored against what was later published, relative to a baseline. It tests the whole product, and nothing about future papers enters the seeds.

## The historical benchmark (approach C)

**Cutoff and model**

- Cutoff 2026-03-31. Every agent, including the simulated user, is pinned to `gpt-5.4-mini-2026-03-17` (knowledge cutoff 2025-08-31; $0.75 in / $4.50 out per million tokens, Standard).
- Agents see only material first made public on or before 2026-03-31.
- "First public" means the earliest of the arXiv v1, bioRxiv/medRxiv posting, or other preprint date and the publication date. A journal date alone is not enough, because a paper preprinted earlier counts as before the cutoff.

**Seeds**

- Subject areas come from the OpenAlex topic taxonomy, keeping only topics with enough papers first public before the cutoff, so a topic that only emerged afterwards cannot leak.
- Each is phrased as a person's curiosity, not a research question.
- Sampling is stratified by how active the area is.

**Simulated users**

- Fixed, versioned personas, reported separately: curious layperson, domain expert, and agent-over-MCP.
- A persona knows its curiosity and background, answers Rabbithole's narrowing questions and nudges, and knows nothing about future papers.
- A small number of real human sessions check that the personas behave plausibly.

**Freeze**

- The session's spec and proposals are frozen, hashed and stored before any scoring.

**Answer pool**

- Everything in the seed's area, and its immediate neighbours, first made public from 2026-04-01 to 2026-09-30, including preprints.

**Scoring**

- A proposal is anticipated when a specific pool paper pursues the same idea. The scorer must cite that paper and the overlapping claim, and the overlap must include both the mechanism and the test or outcome.
- Whether the later results supported the prediction is recorded separately.

**Baseline and lift**

- Plain prompting ("give me three research ideas about X") on the same pinned model, scored the same way.
- The reported number is the lift over that baseline, and lift per dollar.

**Scorer guards**

- *False-match rate:* score proposals against a deliberately unrelated pool; the rate of matches there is the scorer's error floor.
- *Positive control:* a small set of seeds written from specific future papers (approach A), where a match is known to exist.
- *Human spot checks:* a sample of matches and misses.

## The forward benchmark

Every real launch from now on is a frozen prediction. Six months after launch, score it against work first made public since. Real people's curiosities become a rolling benchmark of the live system.

## The ledger

Per step (search, critique, revision, nudge), record:

- cost: tokens, dollars and searches;
- what changed: candidates added, removed or revised, criteria results moved, strategy changed;
- links to the frozen proposal it influenced.

Per idea, adoption is recorded later: exported, test run, extended, cited, or matched by later work.

## Ablations

The same seeds and personas are run with one step removed or altered at a time:

- no adaptation cycle;
- no prior-work review;
- fewer specialists;
- no narrowing questions.

Each is scored by lift and lift per dollar against the full system.

## Relation to what exists

- `evals/` holds 24 questions on known prior work and discredited claims, with a scorer and a capped runner. It stays as a regression check that Rabbithole recognises known work and rejects debunked ideas.
- The new benchmark sits beside it.
- The research runtime already records searches, reservations and events per run; the ledger extends that, so it is not new storage.

## Decisions from the builder check (Claude's calls, open to correction)

- **The session tested is what exists today:** narrowing questions in `dig` (`narrow`), then `prepare`, then the editable request card, then one `/v1` run.
  - A "nudge" in the ledger is each narrowing question or suggestion Rabbithole makes. The legacy `dig` `nudge` action is a watchdog for stalled agents, not a user nudge.
  - One launch per seed session in v1.
  - The agent-over-MCP persona has no narrowing step, so the "no narrowing" ablation applies to the human personas only.
  - When the guided walk grows, the benchmark tests the new walk; the personas already cover it.
- **The unit scored is every candidate the run produced**, across all cycles, with its status.
  - Two numbers are reported: the anticipation rate per candidate, and per session (at least one anticipated).
  - The baseline is asked for the same number of ideas the run produced, so the count cannot create or erase the lift.
  - The simulated user's tokens are excluded from cost: it stands in for a person.
- **Two baselines**, both on the pinned model with the same seed and the persona's narrowing answers:
  - the headline: a strong single agent with the same search access and a comparable spending limit, as `docs/product-direction.md` requires (this isolates the pipeline's value);
  - a plain prompt with no search (this shows search and pipeline together).
- **A frozen corpus, not live search.** For each sampled seed area, fetch the pre-cutoff literature once into a stored snapshot, keeping first-public dates and v1 abstracts. Agents search that snapshot with our own ranking.
  - Live indices leak the future through citation-shaped rankings, latest-version abstracts and post-cutoff removals.
  - This also makes reruns reproducible after the pinned model retires, since outputs are cached by hash.
- **A dedicated evaluation workspace** with its own allowance, separate from the live service's limits.
- **Adoption signals in v1** are those the product can observe:
  - copied or exported, the test plan opened, and an explicit "I'm pursuing this" mark;
  - "Matched by later work" comes from the forward benchmark.
  - Citations and external test runs stay empty until a follow-up survey exists.
- **The forward benchmark uses only launches whose owner opted in**, through a checkbox on the request card. Opted-out sessions are never scored.

## Left to the builder

- The seed count, the strata and the persona prompts.
- How much material counts as "enough papers" for a topic.
- How to fetch first-public dates across sources.
- The scorer prompt and output schema.
- Running the benchmark: on the existing runner, or a pinned-model variant of the worker.
- The storage schema for frozen sessions and scores.
