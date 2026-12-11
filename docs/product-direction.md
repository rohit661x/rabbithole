# RabbitHole: from a research website to a callable research lab

**Product direction and refactor brief for the founder and coding agents**  
**Prepared:** 10 December 2026, America/Toronto  
**Status:** Recommended design and implementation plan. No application code, database policies, deployments, or repository settings were changed for this brief.

## Read this first

**The confirmed direction is to make RabbitHole’s research workflow callable by an LLM or chat application.**

RabbitHole should become a programmable research lab. A person or an external agent submits a research question, context, constraints, and a budget. RabbitHole runs its own investigation and returns competing hypotheses, literature-based criticism, the limits of the evidence, and a concrete next test.

The unit of product value is **a research run and its evidence report**. The website, HTTP API, SDK, and MCP server are different interfaces to that same capability.

The existing website remains useful. It becomes the place where people can try a run, inspect the evidence, watch how the strategy changed, and manage their usage. External agents receive equivalent capabilities through structured requests and results. They should not have to reproduce the website’s questions, clicks, or animation.

### Recommended product language

**Headline**

> Give your agent a research lab.

**One-sentence description**

> RabbitHole turns research questions into competing hypotheses, literature-based critiques, and practical next experiments through an API and MCP.

**Expanded description**

> Submit a question, define its scope and budget, and let RabbitHole investigate. It searches scholarly sources, develops alternative hypotheses, and challenges each against fixed review criteria. When the candidates fall short, it can revise its research strategy within the remaining budget. The result is a structured report showing what passed review, what failed, what remains uncertain, and what to test next.

**Engineering definition**

> A durable research service with a versioned request and result contract, bounded execution, traceable evidence, and interchangeable clients.

These are proposed descriptions of the new product. The API, SDK, and MCP interface described here do not exist in the audited version.

### Five decisions that should guide the refactor

1. **Expose the research capability as one coherent workflow.** Callers specify their objective and constraints; RabbitHole owns its internal specialists, research stages, and review process.
2. **Preserve the research mechanism.** Keep competing hypotheses, literature retrieval, criticism, fixed checks, and versioned strategy changes.
3. **Make every accepted run independently durable.** Closing a tab, losing a tool connection, or retrying a request must have defined consequences.
4. **Return evidence that another agent can interpret correctly.** Distinguish a hypothesis, a source-supported statement, a model judgment, and an experiment that has only been proposed.
5. **Prove one useful workflow before expanding.** Start with the hypothesis-development and review process already implemented.

---

## 1. What was studied

### Repository baseline

The canonical working repository is [rohit661x/rabbithole-lab][C1]. The original [rohit661x/rabbithole][C2] is its mirror. Both main branches were observed at:

`6d818f77edd4dbe647ee25992f1b082e03beef4b`

The repository’s own collaborator instructions identify `rabbithole-lab` as the working repository. This brief is pinned to that revision so implementation agents can distinguish audited behavior from subsequent changes. [C3]

The review covered the main frontend, research engine, search adapters, database coordination and access migrations, and the earlier saved frontend improvement brief. The live public homepage and its existing “Mind on Repeat” run were inspected. No new paid lab was launched, no production database configuration was inspected, and no load or recovery test was performed. The deployed commit was not independently attested. [C4] [L1]

**Before implementation:** fetch the current main branch, reread its instructions, and reconcile any newer frontend handoff or unmerged work. Do not overwrite changes because they were absent from this baseline.

### The actual existing product

The current app is a public research experience built around this sequence:

1. A visitor enters a broad interest.
2. Two narrowing questions help define a research question.
3. An architect produces a lab specification: scope, specialists, and review checks.
4. The visitor opens the lab.
5. Specialists retrieve scholarly records and read abstract excerpts.
6. A synthesizer proposes three competing hypotheses.
7. Reviewers search for prior work and assess each proposal against the checks.
8. If every candidate fails, the lab changes its team, queries, and playbook, then tries another cycle.
9. The run stops when a candidate passes all checks or the configured cycle limit is reached. [C5] [C6] [C7]

The live featured run demonstrates this presentation: failed hypotheses, revised research rules, a new team configuration, a candidate that cleared the checks, related papers, and a proposed test. It is useful evidence that the current product communicates a research process. It is not evidence that the resulting hypothesis is true or that the system reliably improves research quality across tasks. [C4]

### What “recursive adaptation” means here

The execution pattern is fixed: explore, synthesize, review, and adapt when needed.

Within that pattern, the existing engine can change specialist assignments, search queries, and accumulated research rules. It preserves the review checks in the normal application path. It does not currently rewrite its code, implement new tools, train models, or run the proposed experiments. The learner’s model call executes inside the director; its separate node also serves the trace and interface. [C6]

Use this description in future documentation:

> The lab adapts its research strategy within a fixed review contract.

That is a meaningful capability. Its effect on research quality still needs evaluation.

### Current foundations and limitations

| Area | What exists | What the new product needs |
| --- | --- | --- |
| Research workflow | Specialists, competing hypotheses, prior-work review, repeated cycles | A stable capability independent of a webpage |
| Retrieval | arXiv, Crossref, OpenAlex, PubMed; optional DataCite discovery | Source records, actual search coverage, access depth, and failure history in the report |
| Coordination | SQL-based claim, spawn, finish, and rescue functions | Durable scheduling, atomic stage transitions, attempt fencing, and cancellation |
| Interface | A custom `dig` endpoint; direct browser reads from Supabase | Versioned create, inspect, result, and cancel operations |
| Identity | Guest accounts and a private “my labs” association | Authenticated workspace ownership for private runs |
| Privacy | Public research tables and public viewing by design | Private new runs, with legacy public demos explicitly separated |
| Usage | Aggregate token counts and coarse global/cycle limits | Per-run admission, reservations, reconciled usage, and stop reasons |
| Results | A frontend-oriented finding object and agent tree | A versioned report usable without interpreting the internal tree |

These findings are grounded in the audited engine, client data layer, and migrations. They are architectural observations, not a claim that every possible failure occurred in production. [C6] [C8] [C9] [C10] [C13]

---

## 2. Refine the idea: what the customer is buying

### The customer’s job

The initial customer is a developer building a research or coding assistant that needs a deeper investigation than its normal conversation can comfortably perform.

A representative task is:

> “Investigate this technical question within these constraints. Develop competing hypotheses, compare them with relevant literature, and identify the smallest experiment that would distinguish the promising directions.”

The developer needs a useful research assessment that fits into a larger workflow. They should not need to assemble their own specialist prompts, scholarly connectors, retry logic, evidence store, review loop, and report parser.

The human using that developer’s assistant may never visit the RabbitHole website. The report must therefore carry its own meaning, evidence, limitations, and execution status.

### The initial product promise

**RabbitHole helps an agent decide what is worth testing next and why.**

This is narrower and more defensible than promising automated discoveries. It also gives the existing workflow a clear purpose: alternatives expose different explanations, criticism eliminates weak proposals, and the proposed experiment makes the remaining uncertainty actionable.

A useful run can conclude that no candidate cleared the checks. It can also identify that the evidence is too limited to support a recommendation. Those are legitimate research results.

### What to borrow from Firecrawl

Borrow the integration model: one understandable capability, a small interface, structured output, documented limits, and convenient access from code and agent tools.

Firecrawl currently offers an MCP surface and an Agent API with a prompt-oriented interface, schema-shaped results, and run/budget controls. Those are useful packaging references. They do not establish that RabbitHole will achieve similar adoption. [E1] [E2]

### What must actually differentiate RabbitHole

Research through an API or MCP is already available elsewhere. For example, Parallel documents research tools through MCP and a Task API with persistent run identifiers and source-bearing results. Distribution alone is not a sufficient product distinction. [E3] [E4]

The proposed distinction is the combination of:

- Competing hypotheses rather than a single unchallenged narrative.
- Explicit attempts to find prior work and counterevidence.
- Review criteria that remain fixed during an investigation.
- Inspectable changes to the research strategy after failed candidates.
- A concrete proposed experiment with a baseline and a falsification condition.
- Clear boundaries between what was retrieved, inferred, reviewed, and actually executed.

**This is a positioning hypothesis to validate.** The launch evaluation must compare RabbitHole with a strong model using the same search access and a comparable spending limit.

---

## 3. The conceptual change, precisely

| Dimension | Current product | Proposed product |
| --- | --- | --- |
| Primary entry point | A person visiting the site | A research request from any supported client |
| Product object | A lab shown in a webpage | A durable research run with a report |
| Input | Broad topic followed by guided questions | Question, context, constraints, budget |
| Guided conversation | Required path for visitors | Optional help for forming a request |
| Internal orchestration | A prominent part of the experience | Owned by RabbitHole; inspectable when useful |
| Output | Finding card, tree, activity, and playbook | Structured report, evidence, alternatives, limitations, next test |
| Meaning of completion | Often expressed as an idea surviving | Execution completion separated from research judgment |
| Adaptation | Changes to team and playbook | Versioned strategy changes under a frozen review contract |
| Recovery | Self-invocation plus recovery nudges from viewers | Service-owned scheduling and recovery |
| Visibility | Public demonstration | Private customer runs; curated public examples |
| Website’s role | The main product surface | Playground, report reader, run inspector, usage console |
| Integration | Custom frontend/backend coupling | One contract across HTTP, SDK, MCP, and website |
| Quality measure | Compelling visible activity | Faithful evidence, useful judgments, dependable completion, acceptable cost |

**The main engineering change is the boundary around the existing engine.** Research logic moves behind a service contract that the interface also uses.

---

## 4. Version 1 scope

### One supported workflow

Ship one workflow: **investigate a research question and develop critically reviewed hypotheses**.

The run should:

1. Validate the request and record explicit assumptions.
2. Create a research plan and freeze its review criteria.
3. Retrieve relevant scholarly evidence.
4. Develop up to three genuinely different candidate hypotheses.
5. Assess each against prior work and the fixed criteria.
6. Revise the strategy when warranted and permitted by the budget.
7. Assemble a report containing all relevant outcomes, including rejection or insufficient evidence.

“Up to three” matters. The service must not fabricate alternatives to fill a quota when the evidence is inadequate.

An optional description of a user’s existing idea can be included as context. A dedicated mode that must assess that exact idea without replacing it should be added only with explicit contract and evaluation coverage. Do not silently advertise that stronger behavior in the first release.

### Evidence depth

The first release should describe its actual capability as **abstract-based research assessment**, because that is what the current adapters and prompts support. Metadata-only records must not be represented as papers read in depth. Full-text retrieval can be a later, separately tested capability. [C6] [C7]

### Keep the first release bounded

Defer autonomous experiment execution, arbitrary code execution, general browser control, configurable agent graphs, a marketplace of labs, shared learning across customers, and an unrestricted collection of research modes.

Also defer arbitrary user-defined output schemas. Start with one high-quality report schema and JSON/Markdown representations. Custom projections can be added after the canonical result is stable.

These features may become useful later. They are not prerequisites for making the current research process callable.

---

## 5. Target architecture

Keep the current TypeScript and Supabase foundation for the initial refactor. Organize the code into clear modules before introducing additional deployment systems.

```mermaid
flowchart TD
    UI["Website and playground"] --> API["Research application service"]
    SDK["HTTP clients and SDK"] --> API
    MCP["MCP adapter"] --> API
    API --> DB["Runs, contracts, budgets, and jobs"]
    DB --> Dispatch["Scheduled dispatcher"]
    Dispatch --> Worker["Bounded research workers"]
    Worker --> Sources["Scholarly source adapters"]
    Worker --> Models["Model adapter"]
    Worker --> DB
    DB --> Reports["Versioned reports and evidence"]
    Reports --> API
```

### Responsibility boundaries

**Application service:** authenticates the caller, validates requests, enforces workspace limits, creates durable runs, returns status and results, and handles cancellation.

**Research core:** plans the investigation, retrieves evidence through adapters, develops hypotheses, reviews them, and proposes strategy updates. It does not know whether the caller is a webpage, an SDK, or an MCP host.

**Execution layer:** schedules jobs, claims work, enforces leases and budgets, retries bounded failures, and commits outcomes.

**Evidence/report layer:** validates source relationships and builds the customer-facing result. JSON, Markdown, and the website render the same canonical report, subject to the run's access controls.

**Client adapters:** translate requests and responses. They do not reimplement research prompts or maintain a separate orchestration loop.

The diagram describes logical boundaries, not a requirement for a fleet of microservices.

### A practical deployment starting point

Retain Supabase Postgres as the durable source of truth. Start with backend-only job/outbox records and a scheduled dispatcher. A transaction should commit a state change and the work needed to continue it together.

Supabase documents both durable Postgres-backed queues and scheduled function invocation. These are candidates for implementing the dispatch mechanism within the current stack. Confirm the actual project’s supported extensions and deployment configuration before selecting one. [E7] [E8]

Edge Functions have finite runtime limits, including for background work. Each worker invocation must perform bounded work and checkpoint progress. If a stage cannot fit the verified runtime, move that worker to a suitable background runtime while preserving the same run contract. [E9]

Queue delivery does not make external model calls exactly once. Design for repeat delivery, idempotent state transitions, and honest accounting of uncertain calls.

---

## 6. Domain model: separate the things that change at different rates

| Object | Purpose | Change rule |
| --- | --- | --- |
| Research request | Original question, context, constraints, accepted limits | Immutable after acceptance |
| Run | Identity, owner, timestamps, execution status, stop reason | Controlled state transitions |
| Review contract | Scope, criterion IDs/text, policy version, required evidence conditions | Frozen before candidate review |
| Strategy version | Team, search plan, accumulated lessons, reason for revision | New version when strategy changes |
| Job attempt | One claimed unit of work, lease, attempt generation, provider calls | Append history; fence stale attempts |
| Source record | Normalized bibliographic identity and retrieved content metadata | Preserve the version actually used |
| Evidence link | Relationship between a claim/check and a source passage | Versioned assessment with provenance |
| Candidate | Hypothesis, rationale, proposed test, review results | Preserve previous versions |
| Report | Consumer-facing assessment and evidence references | Immutable published revision |
| Usage ledger | Reservations, actual usage, price version, unresolved charges | Append/reconcile without erasing history |

Separate the frozen review contract from the mutable strategy in storage. In the current code they are fields of the same lab object; the learner preserves checks by copying the object. The new design should enforce the distinction through permitted updates and validated contract hashes. [C6]

A strategy may change how the lab searches. It may not quietly lower the criteria, broaden the budget, or alter the original scope.

If the customer wants different criteria or a materially different question, create a new run. A later continuation feature can link that run to its parent while receiving its own budget and policy snapshot.

---

## 7. The public API

### Minimum complete surface

| Operation | Proposed HTTP interface | Behavior |
| --- | --- | --- |
| Start | `POST /v1/runs` | Validate and durably accept a private run; return its ID |
| Inspect | `GET /v1/runs/{run_id}` | Return execution state, phase, effective limits, usage, and report availability |
| Result | `GET /v1/runs/{run_id}/result` | Return the canonical report or a typed not-ready response |
| Cancel | `POST /v1/runs/{run_id}/cancel` | Record cancellation intent and stop further admission of work |

Add cursor-based events and paginated evidence retrieval where needed by the inspector. They support the same run; they are not separate research products.

A list operation is useful for the console and recovery of recent runs. It must be workspace-scoped. Webhooks can follow after polling and lifecycle semantics are reliable.

### Proposed request

This is a design example, not a request to an existing endpoint. The numeric limits are illustrative caps, not a price quote or completion promise.

```json
{
  "question": "Which retrieval strategies could reduce unsupported claims in a technical research assistant?",
  "context": "We can change retrieval and source selection, but cannot train the base model.",
  "constraints": {
    "in_scope": [
      "Claim-level evidence selection",
      "Comparisons with a fixed retrieval baseline"
    ],
    "out_of_scope": [
      "Model training",
      "Running experiments during this investigation"
    ],
    "allowed_sources": ["arxiv", "openalex", "crossref"],
    "evidence_access": "abstracts"
  },
  "budget": {
    "max_cost_usd": "2.00",
    "max_duration_seconds": 300,
    "max_cycles": 2,
    "max_searches": 24
  }
}
```

Use an owner/workspace-scoped `Idempotency-Key` header for creation. The SDK should generate it before sending and reuse it on retries of the same operation.

The authenticated credential determines the workspace. A caller-supplied workspace field must never confer access.

Return the effective limits. Reject unsupported or conflicting constraints; do not silently drop them or raise spending limits. Source fallback must stay within the accepted source policy.

The proposed monetary cap means the maximum customer usage charge under the price version accepted for the run. Use exact monetary units internally. Until that rate/accounting contract exists, keep the service in a capped, controlled alpha rather than marketing an unenforceable dollar limit.

### Acceptance response

Return `202 Accepted` only after the run, idempotency record, accepted budget, and first durable work item are committed.

```json
{
  "schema_version": "run.v1",
  "run_id": "run_example",
  "status": "queued",
  "phase": "planning",
  "visibility": "private",
  "poll_after_seconds": 3,
  "links": {
    "self": "/v1/runs/run_example",
    "result": "/v1/runs/run_example/result",
    "cancel": "/v1/runs/run_example/cancel"
  }
}
```

The example ID and paths are placeholders.

### Contract details that prevent integration problems

- Identical retries under the same workspace and idempotency key return the same run. A different normalized request under that key returns a conflict.
- Persist the key-to-run mapping for the documented run-retention period. An expired or deleted mapping should return an explicit expiry/tombstone response during its documented protection window, rather than unexpectedly launching paid work.
- HTTP timeouts do not cancel an accepted run. The caller can recover using the same creation key or inspect the returned run ID.
- Separate validation, authorization, quota, rate-limit, not-ready, and execution errors with stable machine-readable codes.
- Retry only errors documented as retryable. Creation retries must preserve the idempotency key.
- Keep report schemas versioned. Do not expose database rows as the permanent public contract.
- Optional narrowing belongs in request preparation. An agent with a precise question should submit directly.
- Blocking ambiguity discovered during planning should produce a stopped run with a typed clarification reason and concrete questions. The caller can submit a clarified request. V1 does not need an indefinite conversational waiting state.

Planning work counts toward the run’s limits. A future separate preview-plan operation would also need an explicit usage and expiry contract.

---

## 8. SDK and MCP access

### SDK design

Start with TypeScript to match the repository. Supply a plain HTTP example so other languages are not blocked; add a maintained Python SDK after the contract settles.

The SDK should expose the same concepts:

```typescript
const run = await client.runs.create(request, {
  idempotencyKey: operationId
});

const status = await client.runs.get(run.run_id);
const result = await client.runs.result(run.run_id);
await client.runs.cancel(run.run_id);
```

This is proposed usage, not a published package.

A convenience `waitForResult` method may poll with backoff and a caller timeout. It must preserve the run ID when waiting stops. It must not create a fresh run after a transport failure.

### MCP design

Expose four small tools initially:

| Tool | Purpose |
| --- | --- |
| `rabbithole_start_research` | Start a bounded investigation and return a durable run ID |
| `rabbithole_get_run` | Inspect progress, limits, usage, and stop state |
| `rabbithole_get_result` | Retrieve the report, including limitations and source references |
| `rabbithole_cancel_run` | Stop further work on the caller’s run |

Descriptions should tell the model when the tool is appropriate, that starting research consumes the account’s allowance, what limits apply, and how to retrieve the result.

Keep the default response compact: a useful summary, research assessment, limitations, next action, and references to the full report/evidence. Do not return the entire agent trace to the host on every poll.

The official MCP tools specification supports typed inputs and structured results. Use those features and validate responses against the declared schema. [E5]

For long tasks, keep RabbitHole’s run persistence independent of MCP. The currently documented Tasks extension is capability-negotiated; use it only for clients that declare compatible support. The baseline start/status/result/cancel tools must remain useful without that extension. [E6]

### What “any LLM or chat app” should mean

The service should be callable from any application that can make authenticated HTTP calls or invoke a compatible tool adapter.

This does not imply automatic availability inside every consumer chat product. Each host has its own connector, authentication, transport, and background-task capabilities. Publish a tested compatibility list instead of a universal integration claim.

Use server-side API credentials for developer applications. A hosted user-facing MCP integration will need a supported account-authorization flow and revocation. Do not ask users to paste provider secrets into research prompts, and do not reuse the internal `DIG_SECRET` as a customer credential.

---

## 9. The report is the central deliverable

The current finding object is useful for the website, but it mixes proposal text, counters, review judgments, rivals, and paper references. Establish a cleaner public report before clients depend on that shape. [C8]

### Required report sections

| Section | Required content |
| --- | --- |
| Question and scope | Original question, interpreted question, constraints, explicit assumptions |
| Assessment | What the investigation supports recommending, or why no recommendation is justified |
| Candidates | Distinct hypotheses, rationale, proposed mechanism, retained/rejected/unassessed state |
| Review | Criterion IDs, pass/fail/unknown, justification, evidence references |
| Prior work | Closest retrieved work, what it establishes, and the claimed remaining difference |
| Counterevidence | Contrary findings, alternative explanations, unresolved disagreements |
| Proposed test | Baseline/control, measurements, confounds, feasible setup, falsification condition |
| Coverage | Actual providers/queries, time of retrieval, evidence depth, relevant failures |
| Limitations | Search coverage, model judgment, missing full text/data, unperformed experiments |
| Provenance | Engine, model configuration, prompt/policy versions, review-contract hash |
| Execution | Status, stop reason, report completeness, usage snapshot at publication |
| Artifacts | Full report, source records, evidence links, authorized audit events |

Return a structured proposed-test object, not only an impressive paragraph. If a baseline or falsification condition cannot be specified, say so.

### Evidence relationships

Use stable source, passage, claim, candidate, and criterion IDs. An evidence link should record:

- Which claim or criterion it concerns.
- Which retrieved passage or abstract excerpt was actually inspected.
- Whether the model assessed it as supporting, challenging, or contextual.
- The reason for that assessment.
- The retrieval/provider record and content hash/version where available.
- Whether the source was inspected as metadata, an abstract, or full text.

A citation resolving to a real paper is necessary but insufficient. A real source may still fail to support the associated claim. Evaluate citation faithfulness separately from citation existence.

Deduplicate bibliographic identity without erasing distinct retrieval events or provider failures. Preserve enough of the permitted source material to inspect how the judgment was made; document retention and reuse constraints for each adapter.

### Scientific meaning that must survive downstream use

A candidate passing review means:

> This proposal cleared the recorded screening criteria against the evidence inspected during this run.

It does not mean the claim is true, globally novel, or experimentally verified.

Use `unknown` when a criterion could not be assessed. Do not convert missing evidence into a pass. Distinguish a successful search with no relevant results from an unavailable provider.

A prior-work result should say that no matching work was located in the recorded search, where appropriate. It should not certify novelty.

An experiment in the report is a proposed action unless a future execution service actually performs and records it. Dataset discovery is not an experiment.

### Report integrity

JSON and Markdown should be generated from the same validated report object. The UI should render it directly. Avoid a second free-form rewrite that changes caveats or silently strengthens conclusions.

Preserve all candidate decisions and relevant failures, including earlier cycles. Do not report only a winner.

The run audit trail should contain queries, source references, stage events, strategy changes, and concise decision rationales. It follows the run's authorization rules. It should not expose secrets or depend on disclosing private model scratch work. Public sharing is a separate, explicit product action.

---

## 10. Separate execution state from research judgment

The current statuses `survived`, `exhausted`, and `failed` combine research outcomes and operational outcomes. A director error can currently produce `exhausted` when a partial finding already exists. Correct that ambiguity before exposing the service. [C6]

### Proposed state vocabulary

**Execution status**

`queued | running | cancelling | completed | stopped | cancelled | failed`

**Research outcome**

`candidate_passed_checks | no_candidate_passed | insufficient_evidence | not_assessed`

**Report completeness**

`full | partial | none`

**Stop reason**

Examples: `objective_met`, `cycle_limit`, `budget_limit`, `deadline`, `user_cancelled`, `needs_clarification`, `insufficient_evidence`, `provider_failure`, `internal_error`.

Research outcome can remain unset while assessment is pending. “Full” means the requested bounded assessment was completed; it never means the literature search was exhaustive.

### Examples

| Situation | Execution | Research/report meaning |
| --- | --- | --- |
| Candidate clears every required check | completed | Candidate passed screening; full bounded report |
| All candidates assessed, none pass within planned cycles | completed | No candidate passed; full bounded report |
| Successful retrieval leaves too little relevant evidence | completed | Insufficient evidence, with coverage limits |
| All essential providers remain unavailable | failed | Provider failure; partial evidence or none |
| Cost ceiling reached during review | stopped | Budget limit; partial report, unassessed checks retained |
| Deadline expires in the queue | stopped | Deadline; no research assessment |
| User cancels during retrieval | cancelled | Partial report if useful evidence exists |
| Coordinator crashes after a provisional finding | failed | Internal error and partial finding both visible |

A successful API request does not assert a successful hypothesis. A useful partial report does not erase an execution failure.

Persist a validated report revision before marking a run completed. Terminal transitions must be conditional and monotonic: late workers cannot change a cancelled run back to running or replace its final report.

Cancellation is an atomic, idempotent control transition. If the run is already terminal, return that existing state. Otherwise, accepting cancellation fences new work immediately, enters `cancelling`, and reaches `cancelled` within a configured, bounded cleanup period even if a provider remains unresponsive. Completion and cancellation compete through the same conditional transition; they cannot both win.

Keep the terminal research outcome and report immutable. The separate usage ledger may receive versioned reconciliation updates afterward. The result API should return the frozen report, including its usage snapshot at publication, alongside current usage and its reconciliation status. Late accounting must not reopen the research run or silently rewrite its conclusions.

---

## 11. Durability, budgets, and privacy are part of the product

### Durable execution

The existing SQL coordination is worth retaining conceptually. However, director stage changes and child creation occur through separate operations, and rescued workers lack an attempt generation on later writes. Browser viewers also trigger periodic recovery. [C6] [C9] [C10] [C12] [C13]

Require these properties:

1. **Atomic scheduling:** create a stage transition and its required jobs/outbox records in one database transaction.
2. **Stable logical job keys:** retries identify the same stage/candidate work instead of blindly spawning copies.
3. **Leases and fencing:** a worker receives an attempt generation. Every authoritative write checks that generation and the run’s current control state.
4. **Service-owned recovery:** a scheduled process detects expired work and progresses or terminates it without a viewer.
5. **Bounded retries:** provider retry policies have attempt/time ceilings and record their costs.
6. **Explicit stop control:** cancellation and deadlines prevent new work from being admitted.

A late provider response may still need usage reconciliation. That does not authorize it to overwrite the report or start another research stage.

### Enforceable limits

Preserve cycle/depth limits, then add per-run bounds on cost, elapsed time, searches, concurrent work, and model calls where appropriate.

Reserve the maximum permitted spend for a paid call before admitting it. Parallel workers must share one atomic budget ledger. Reconcile actual charges afterward. Include planning, retries, failed/ambiguous provider calls, and optional dataset searches in the accounting model.

When provider usage is uncertain after a timeout, retain a conservative reservation and mark usage as pending reconciliation. Do not assume the call was free or refund a reservation merely because an HTTP response was lost.

Start the run's fixed deadline at durable acceptance. The elapsed-time budget includes queueing, planning, retries, and execution. Return the deadline timestamp and enforce it at each work admission and terminal transition.

Cancellation means no newly admitted paid work after the cancellation fence. Already admitted calls may finish or incur charges; record that explicitly. Assemble partial reports from persisted state without launching another paid synthesis call after cancellation.

### Private customer runs

The current public-read model is intentional, and `my_labs` only hides the association between a user and a public lab. It is not a privacy boundary for research content. [C9] [C11]

For the initial migration, use a separate backend-only namespace for the new run/job/evidence model. Do not write confidential v1 requests into legacy public tables.

Authenticate every read, export, event, and cancellation. Derive scope from the verified principal; enforce it in application queries and database permissions. Service-role access can bypass row-level policies, so an RLS declaration alone is not an authorization design.

Keep old public labs and the featured replay explicitly public. Do not infer sole ownership from a bookmark, retroactively claim legacy data is private, or automatically publish new runs in the recent-labs feed.

Preserve tenant boundaries through caches, artifacts, logs, and any future learned memory. Keep strategy lessons local to a run for v1. Shared policy changes should be versioned releases evaluated separately.

---

## 12. The new human experience

Preserve the rabbit identity, warm colors, examples, and explanatory replay. The product does not need a generic enterprise dashboard to become useful infrastructure.

### Homepage

Lead with the capability and its output.

**Headline:** Give your agent a research lab.

**Subheading:** Turn a question into competing hypotheses, evidence-backed critiques, and a practical next experiment.

**Primary actions:** Try a research run; Connect your agent.

Show a compact real example with the question, what was assessed, a candidate result, and its limitations. Keep the replay as a way to understand the process.

Developer setup should be visible without forcing every visitor to read protocol details. The website should explain “what I get” before “how the internal agents work.”

### Request preparation

Keep the guided questions for people who need help narrowing a topic. Compile their answers into the same request structure used by external callers.

Allow a precise question to proceed directly. Show scope, source depth, and accepted limits before starting paid work. Do not make two question screens an architectural requirement.

During migration, the old draft-spec flow can remain behind the legacy adapter. A future versioned plan-preview operation can restore an editable pre-run spec without making it compulsory for every agent call.

### Run page

Use this information order:

1. Current status and meaningful phase.
2. Assessment or best available partial result.
3. Candidates, reasons, and nearest prior work.
4. Proposed test and unresolved uncertainty.
5. Coverage, usage, limitations, and stop reason.
6. Optional strategy history, activity, and agent tree.

Keep cancel and result export easy to find. Never require the tab to remain open.

### Important language changes

| Existing tendency | Preferred wording |
| --- | --- |
| “Discovery” or “proven finding” | Hypothesis, assessment, proposed test |
| “Novel” without qualification | No matching work located in the recorded search |
| “Rewrites itself” | Revises its research strategy |
| “Passed” without context | Passed the configured AI review checks |
| A failure hidden as exhaustion | Stopped/failed, with a reason and partial result |
| A lesson described as causing improvement | Strategy changed; later candidates received these review outcomes |

Keep the earlier frontend recommendations where they still apply: a public canonical share origin for public demos, replay that starts when the viewer chooses it, mobile visibility, and evidence close to the hypothesis. Private reports require authenticated links or explicit sharing, not a direct reuse of the old public-link button. [L1]

---

## 13. Repository refactor map

### Reuse, extract, extend

| Existing location | Recommended change |
| --- | --- |
| `supabase/functions/dig/index.ts` | Extract transport, model calls, research stages, coordination, and report assembly into separate modules |
| `supabase/functions/dig/search.ts` | Preserve adapters; extend normalized records with retrieval provenance and failure distinctions |
| `supabase/migrations/` | Add isolated v1 ownership, contracts, jobs/attempts, events, usage, and report storage |
| `src/data.ts` | Split legacy public reads from a typed v1 client |
| `src/Start.tsx`, `src/Spec.tsx` | Make preparation optional; map inputs into the shared request |
| `src/Hole.tsx`, `src/Telemetry.tsx` | Render report/event models; keep the tree as optional detail |
| `src/main.tsx` | Remove responsibility for v1 recovery; observe the service instead |
| `src/featured.json` and replay | Preserve as labeled legacy demonstration material |
| `src/learned.ts` | Treat lesson/result associations as descriptive presentation, not causal evaluation |
| README and AGENTS instructions | Replace hackathon product assumptions with the confirmed service concept and implementation invariants |

### Suggested module destinations

These are proposed paths, not existing files:

| Proposed location | Responsibility |
| --- | --- |
| `packages/contracts/` | Request/result schemas, lifecycle enums, validation, OpenAPI source |
| `supabase/functions/_shared/research/` | Planning, retrieval, synthesis, review, adaptation, report assembly |
| `supabase/functions/_shared/execution/` | Job/attempt transitions, budget admission, persistence ports |
| `supabase/functions/research-api/` | Authenticated HTTP adapter |
| `supabase/functions/research-worker/` | Private worker entry point |
| `packages/sdk-typescript/` | Thin supported client |
| `packages/mcp-server/` | Tool definitions, authorization integration, API mapping |
| `tests/contracts/`, `tests/execution/`, `evals/` | Contract, reliability, and research-quality checks |

Keep shared contract code independent of browser globals and Deno-specific runtime imports. Do not relocate the whole frontend or change its framework merely to fit this proposed folder map.

Extract existing behavior first. Change research prompts only when required by the new explicit semantics or a measured evaluation improvement.

---

## 14. Ordered implementation plan

### Phase 0 — Establish the contract and baseline

**Deliverables**

- Update the product brief in the working branch.
- Define request, run, report, evidence, and error schemas.
- Record the lifecycle and budget semantics in a short architecture decision.
- Capture representative existing run fixtures, clearly identifying legacy limitations.
- Choose the first supported external host and the alpha evaluation questions.

**Exit condition:** another coding agent can explain what the product accepts, returns, and guarantees without reading the UI or guessing from the word “recursive.”

### Phase 1 — Extract the research core

Split the monolithic function into modules with explicit dependencies for models, retrieval, persistence, and execution.

Keep the existing workflow and frontend functioning through a legacy adapter. Preserve current useful tests and add focused fixtures for report assembly and stage decisions.

**Exit condition:** the workflow can be driven through a server-side application interface without a webpage, and the old route still behaves as expected.

### Phase 2 — Build durable private runs

Introduce the isolated v1 data model, authenticated ownership, idempotent creation, transactional scheduling, leases/fencing, service-owned recovery, usage reservations, deadlines, and cancellation.

Implement honest terminal outcomes and deterministic partial report assembly.

**Exit condition:** a private run submitted once survives client disconnection and produces an explicit terminal result even when dispatch or a worker fails.

This phase is required before broad external access. Wrapping the existing endpoint in MCP first would expose its existing limitations without fixing them.

### Phase 3 — Publish the first HTTP interface and report

Implement the versioned endpoints, machine-readable errors, canonical report, source/evidence references, and compact status/events.

Generate the human-readable report from the canonical object. Document cost, timeout, retry, cancellation, and retention behavior.

**Exit condition:** a small external script can create, inspect, retrieve, and cancel a run without internal secrets or direct database reads.

### Phase 4 — Make clients use one service

Build the thin TypeScript SDK and MCP adapter. Update the new website flow to use the same application service and report schema.

Preserve legacy public viewing through an explicit adapter. Private v1 runs must never fall through to public listing or subscriptions.

**Exit condition:** HTTP, SDK, MCP, and the website produce equivalent behavior for the same authenticated request. The inspector can open a run started from an external client.

### Phase 5 — Run a controlled alpha

Use a fixed research evaluation set and a small number of external developers. Measure faithfulness, useful research decisions, completion reliability, time, and cost.

Repair failure modes before adding modes, models, providers, and integrations.

**Exit condition:** there is evidence that the workflow is useful enough for repeat integration and that its operational promises hold. Public copy reflects the measured capability.

### Parallel work boundaries

After contracts are agreed, assign separate workstreams:

| Workstream | Owns | Depends on |
| --- | --- | --- |
| Research core | Stage extraction, evidence/report semantics | Shared contract |
| Execution/data | Ownership, jobs, budgets, recovery, cancellation | Shared contract |
| Integration | HTTP schema, SDK, MCP, integration examples | Application interface; can use fixtures initially |
| Experience/evaluation | Result-first UI, legacy adapter, evaluation fixtures | Report/event schemas |

Choose one integration owner for migrations and lifecycle changes. Avoid multiple agents independently redesigning the same request/result types or rewriting the monolithic engine concurrently.

### Rollout and rollback

Use additive migrations and a feature flag for v1 creation. Keep legacy read routes available during migration.

If v1 must be rolled back, stop accepting new v1 runs first. Drain or explicitly cancel accepted runs, preserve their results and access controls, and keep their inspection endpoints available. Do not route their data or execution through the public legacy path.

A production deployment remains subject to the repository’s integration instructions. This planning brief does not authorize pushes, migrations, or deployment.

---

## 15. Acceptance criteria

These checks address concrete risks in the service being proposed.

| Test | Required result |
| --- | --- |
| Concurrent creation retries | One owner-scoped key creates one run; changed payload under that key conflicts |
| Client disappears | Accepted work progresses or terminates explicitly with all browsers closed |
| Dispatch fails after commit | Durable work remains discoverable; no stage silently disappears |
| Old worker returns after rescue | Its stale attempt cannot change state, spawn work, or finalize the report |
| Parallel workers approach the budget | Atomic reservations prevent admitted spend exceeding the cap |
| Provider response is lost | Usage remains conservatively reserved until reconciled |
| Cancellation races with execution | No new paid work is admitted after the fence; late work cannot revive the run |
| Another workspace knows the run ID | Status, result, evidence, events, exports, and subscriptions remain inaccessible |
| All source providers fail | The run reports retrieval failure and never treats absence as novelty |
| Model invents a source ID | Invalid citations cannot enter the canonical report |
| Learner attempts to change a criterion | Storage/application validation rejects the change for that run |
| Coordinator fails after partial research | Failure and partial findings are both preserved |
| All candidates fail valid review | The job can complete successfully with no candidate passing |
| A check cannot be evaluated | It remains unknown and cannot count toward a passing candidate |
| UI/SDK/MCP use the same request | Semantics and report schema agree; transport timeout preserves recoverability |
| Private run is created during migration | It never enters a public legacy feed, replay, cache, or event channel |

Use deterministic provider/model fixtures for failure injection and contract checks. Use bounded live smoke runs to verify actual integration. The brief does not claim these tests have been run.

### Evaluate the research, not just the plumbing

Build an initial set of approximately 20–30 questions as a proposed starting evaluation, with named known prior work, ambiguous evidence, weak hypotheses, and cases that should produce no pass.

Track:

- Citation existence and claim-to-source faithfulness.
- Whether known prior work is correctly recognized.
- False passes on deliberately unsupported or already-established claims.
- Clear distinction between contradiction and insufficient evidence.
- Expert-rated usefulness and feasibility of the proposed test.
- Whether alternatives are meaningfully different.
- Completion/failure rates, latency distribution, and cost per useful report.

Compare the existing workflow, the refactored workflow, and a simpler model-plus-search baseline using comparable budgets and the same evaluation questions. Keep a held-out subset to detect overfitting to reviewer feedback or prompt tuning.

Do not use pass rate, agent count, paper count, or cycle count as standalone evidence of quality.

---

## 16. Distribution and commercial direction

### Sequence distribution around a working capability

1. A documented HTTP workflow and a working TypeScript example.
2. One tested MCP integration that completes a real research run.
3. A playground that shows the same request, report, and cost information.
4. A small set of examples for scientific/technical research assistants.
5. Additional host integrations and a Python SDK driven by observed demand.

Keep setup short, error messages actionable, and tool descriptions precise. An agent should know when to choose RabbitHole and what useful object it will receive.

A working MCP server does not itself create distribution. Adoption depends on a useful task, reliable results, compatible authentication, good examples, and a reason to return.

### What to measure before choosing pricing

Record model/retrieval cost, failed and retried work, run duration, support burden, and repeat usage. Evaluate cost per useful assessment, not only cost per completed request.

A likely commercial unit is a bounded research run or metered research usage with explicit caps. The pricing model, free allowance, and margin target remain decisions to validate after measuring actual workloads.

Do not promise near-unlimited research, guaranteed novelty, or fixed completion times from a single successful demo.

### Expansion order if the first workflow works

1. A dedicated “evaluate this exact proposal” mode.
2. More complete evidence access, including licensed or accessible full text.
3. Project-level continuity with explicit, inspectable memory.
4. Broader evaluation/report modes.
5. Separately designed experiment execution.

Each expansion should have its own contract, evaluation, and spending boundary.

---

## 17. Decisions left for implementation discovery

The product direction is settled. These implementation choices require current deployment facts or alpha measurements:

| Decision | Recommended starting point | What resolves it |
| --- | --- | --- |
| Dispatch mechanism | Postgres jobs/outbox with a scheduled dispatcher | Verify deployed Supabase capabilities and recovery behavior |
| Worker runtime | Existing runtime for bounded stages | Measure stage duration against verified limits |
| First SDK | TypeScript; HTTP examples for all languages | Initial integrator needs |
| MCP hosting/auth | One supported hosted path plus developer credentials | Chosen host’s documented capabilities and security model |
| Price/cap defaults | Small, explicit workspace allowances | Actual cost distributions and accounting implementation |
| Retention | Explicit documented lifetime before alpha | Customer requirements, source permissions, deletion/export behavior |
| First evaluation domain | A narrow technical research set | Access to expert review and repeat developer demand |

Resolve these within their workstreams. They are not reasons to postpone the contract, module extraction, or evidence design.

---

## 18. Copyable kickoff brief for coding agents

> We are refactoring RabbitHole from a public, human-operated research website into a programmable research lab that other LLMs and applications can call.
>
> The product primitive is a durable research run with a structured evidence report. The website, HTTP API, SDK, and MCP server must use the same application service.
>
> Preserve the existing research mechanism: scholarly retrieval, competing hypotheses, explicit review, and bounded strategy changes after failed candidates. Keep the review criteria fixed during a run. Describe adaptation accurately as changes to research strategy, not arbitrary self-modifying software.
>
> Start with the existing hypothesis-development workflow. The output must distinguish source material, synthesis, hypothesis, review judgment, and an unperformed proposed experiment. Passing review is not proof of truth or exhaustive novelty.
>
> Extract the current engine before changing its research behavior. Separate execution status, research outcome, report completeness, and stop reason. Build durable scheduling, attempt fencing, idempotency, private ownership, cancellation, and enforceable budgets before broad external access.
>
> Keep new private runs separate from the legacy public demo model. Do not use the internal worker secret as customer authentication. Keep the existing rabbit identity and replay while making reports and evidence the primary result.
>
> Read the current AGENTS instructions and main branch first. The planning audit used commit 6d818f77edd4dbe647ee25992f1b082e03beef4b in rohit661x/rabbithole-lab. Reconcile newer work, agree schemas, and implement in reviewable phases. Do not infer deployment permission from this brief.
>
> A phase is complete when its observable acceptance criteria pass, not when an interface looks finished.

---

## Sources and evidence notes

### Audited project sources

- **C1:** Canonical repository at the reviewed commit.
- **C2:** Original mirrored repository at the reviewed commit.
- **C3:** Project collaborator instructions and canonical-repository declaration.
- **C4:** Live public featured run inspected during this review; its content can change.
- **C5:** README describing the current research workflow and limits.
- **C6:** Research engine, prompts, HTTP handling, and stage transitions.
- **C7:** Scholarly search and dataset adapters.
- **C8:** Frontend types, direct reads, identity helper, and endpoint calls.
- **C9:** Initial schema, public read policies, and worker coordination.
- **C10:** Recovery migration.
- **C11:** Private guest/run associations.
- **C12:** Frontend polling and browser-driven recovery trigger.
- **C13:** Versioned lab configuration, token accounting, and updated lab coordination migration.
- **L1:** Earlier saved frontend improvement brief (private, not linked), read as context rather than assumed implemented.

### External primary sources

- **E1–E2:** Firecrawl MCP and Agent documentation; integration patterns.
- **E3–E4:** Parallel Task API and MCP documentation; existing research-service capabilities.
- **E5–E6:** MCP tools and Tasks extension specifications.
- **E7–E9:** Supabase queue, scheduling, and runtime documentation.

External sources were checked during this review. Proposed architecture, positioning, limits, phases, and evaluation targets are recommendations, not claims that those sources endorse RabbitHole.

[C1]: https://github.com/rohit661x/rabbithole-lab/tree/6d818f77edd4dbe647ee25992f1b082e03beef4b
[C2]: https://github.com/rohit661x/rabbithole/tree/6d818f77edd4dbe647ee25992f1b082e03beef4b
[C3]: https://github.com/rohit661x/rabbithole-lab/blob/6d818f77edd4dbe647ee25992f1b082e03beef4b/AGENTS.md
[C4]: https://rabbithole-psi-ten.vercel.app/?dig=66476075-dc8d-41d7-8e53-c06ea76764a1
[C5]: https://github.com/rohit661x/rabbithole-lab/blob/6d818f77edd4dbe647ee25992f1b082e03beef4b/README.md
[C6]: https://github.com/rohit661x/rabbithole-lab/blob/6d818f77edd4dbe647ee25992f1b082e03beef4b/supabase/functions/dig/index.ts
[C7]: https://github.com/rohit661x/rabbithole-lab/blob/6d818f77edd4dbe647ee25992f1b082e03beef4b/supabase/functions/dig/search.ts
[C8]: https://github.com/rohit661x/rabbithole-lab/blob/6d818f77edd4dbe647ee25992f1b082e03beef4b/src/data.ts
[C9]: https://github.com/rohit661x/rabbithole-lab/blob/6d818f77edd4dbe647ee25992f1b082e03beef4b/supabase/migrations/20261210220800_init.sql
[C10]: https://github.com/rohit661x/rabbithole-lab/blob/6d818f77edd4dbe647ee25992f1b082e03beef4b/supabase/migrations/20261210225000_rescue.sql
[C11]: https://github.com/rohit661x/rabbithole-lab/blob/6d818f77edd4dbe647ee25992f1b082e03beef4b/supabase/migrations/20261210231500_my_labs.sql
[C12]: https://github.com/rohit661x/rabbithole-lab/blob/6d818f77edd4dbe647ee25992f1b082e03beef4b/src/main.tsx
[C13]: https://github.com/rohit661x/rabbithole-lab/blob/6d818f77edd4dbe647ee25992f1b082e03beef4b/supabase/migrations/20261210223800_labs.sql
[E1]: https://docs.firecrawl.dev/mcp-server
[E2]: https://docs.firecrawl.dev/features/agent
[E3]: https://docs.parallel.ai/task-api/task-quickstart
[E4]: https://docs.parallel.ai/integrations/mcp/quickstart
[E5]: https://modelcontextprotocol.io/specification/2026-07-28/server/tools
[E6]: https://tasks.extensions.modelcontextprotocol.io/specification/2026-07-28/tasks
[E7]: https://supabase.com/docs/guides/queues
[E8]: https://supabase.com/docs/guides/functions/schedule-functions
[E9]: https://supabase.com/docs/guides/functions/limits

