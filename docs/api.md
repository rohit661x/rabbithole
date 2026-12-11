# Rabbithole API

Give your agent a research lab. You send a research question. Rabbithole runs a bounded investigation in the background: hypotheses from scholarly abstracts, review against fixed criteria and prior work, and a proposed next test. You get back an evidence report.

There are four ways in, and they share one contract (`packages/contracts`) and one service (`supabase/functions/research-api`):

| Interface | Use it for |
| --- | --- |
| HTTP API, `/v1/...` | Any language, any runtime |
| TypeScript SDK, `@rabbithole/sdk` | Node 18+, Deno, browsers, edge runtimes |
| Hosted MCP, `POST /mcp` | MCP hosts that connect to remote servers (Claude Code, ...) |
| stdio MCP, `rabbithole-mcp` | MCP hosts that start local servers (Claude Desktop, Cursor, ...) |

Base URL: `https://vkgwylcynvnntirqfdbr.supabase.co/functions/v1/research-api`. The OpenAPI 3.1 description is served at `<base>/openapi.json`, and a copy is kept in [`openapi.json`](openapi.json).

This is a capped alpha. Costs are estimates (see Limits).

## Quickstart (curl)

```sh
export RH=https://vkgwylcynvnntirqfdbr.supabase.co/functions/v1/research-api
export RABBITHOLE_API_KEY=rh_live_...   # create one on the website: Connect your agent

# 1. Start a run. Keep the Idempotency-Key: send the same one if you retry.
curl -sS -X POST "$RH/v1/runs" \
  -H "Authorization: Bearer $RABBITHOLE_API_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: 7d1f6c1e-quickstart-1" \
  -d '{"question": "Which retrieval strategies reduce unsupported claims in research assistants?",
       "budget": {"max_cost_usd": "0.50", "max_cycles": 2}}'
# 202 {"run_id": "…", "status": "queued", "poll_after_seconds": 3, "created": true, "links": {…}}

# 2. Poll until poll_after_seconds is null (the run is finished).
curl -sS "$RH/v1/runs/$RUN_ID" -H "Authorization: Bearer $RABBITHOLE_API_KEY"

# 3. Read the report: JSON, or Markdown.
curl -sS "$RH/v1/runs/$RUN_ID/result" -H "Authorization: Bearer $RABBITHOLE_API_KEY"
curl -sS "$RH/v1/runs/$RUN_ID/report.md" -H "Authorization: Bearer $RABBITHOLE_API_KEY"

# Changed your mind? Cancel. Safe to repeat.
curl -sS -X POST "$RH/v1/runs/$RUN_ID/cancel" -H "Authorization: Bearer $RABBITHOLE_API_KEY"
```

Before the run finishes, `/result` answers `409 not_ready` with `details: { status, phase, poll_after_seconds }` and a `Retry-After` header.

## Quickstart (TypeScript SDK)

```ts
import { Rabbithole } from "@rabbithole/sdk";

const rh = new Rabbithole({ apiKey: process.env.RABBITHOLE_API_KEY });
const run = await rh.runs.create({ question: "Which retrieval strategies reduce unsupported claims in research assistants?" });
const { report } = await rh.runs.waitForResult(run.run_id, { timeoutMs: 20 * 60_000, onUpdate: (v) => console.log(v.status, v.phase) });
console.log(await rh.runs.markdown(run.run_id));
```

A runnable version is in [`examples/quickstart.ts`](../examples/quickstart.ts) (`node examples/quickstart.ts "your question"`).

SDK surface:

| Call | Does |
| --- | --- |
| `new Rabbithole({ apiKey?, accessToken?, baseUrl?, client?, fetch?, timeoutMs?, maxRetries? })` | `apiKey` defaults to `RABBITHOLE_API_KEY` in Node. `accessToken` may be a function returning a fresh website session token |
| `runs.create(request, { idempotencyKey? })` | Generates a key when you pass none and reuses it on its own retries |
| `runs.get(id)`, `runs.list({ limit, cursor })`, `runs.events(id, { after, limit })` | |
| `runs.result(id)` / `runs.result(id, { format: "markdown" })` / `runs.markdown(id)` | Throws `not_ready` while running |
| `runs.cancel(id)` | Idempotent |
| `runs.waitForResult(id, { timeoutMs, onUpdate, signal })` | Polls, honours `poll_after_seconds`. Never starts a run. On timeout throws `wait_timeout` with `runId` set; the run carries on |
| `keys.create({ name })`, `keys.list()`, `keys.revoke(id)` | Website sessions only |

Every failure is a `RabbitholeError` with `code`, `status` (null without an HTTP answer), `retryable`, `details`, and `runId` / `idempotencyKey` where known. Client-only codes: `network_error`, `request_timeout`, `wait_timeout`, `aborted`, `invalid_response`.

Build: `npm run build:sdk` writes plain ESM JavaScript and `.d.ts` files to `packages/sdk-typescript/dist/` (entry `dist/index.js`). It uses `tsc` with `rewriteRelativeImportExtensions`; the contracts are compiled in, so the package has no runtime dependencies. No bundler is involved.

## Authentication

Send `Authorization: Bearer <credential>` on every call except `/v1/health` and `/openapi.json`.

- **API keys** (`rh_live_…`) are for servers and agents. Create them on the website (Connect your agent), or with `POST /v1/keys` while signed in. The key is shown once; only its SHA-256 hash is stored. Revoking it takes effect on the next request.
- **Website session tokens** (a Supabase access token) are used by the website itself. They are the only credential that can create, list or revoke keys.

Your workspace comes from the credential, never from the request. Runs are private to that workspace: another workspace's run id returns `404 not_found`, exactly like an id that does not exist.

## Idempotency

`POST /v1/runs` takes an `Idempotency-Key` header (1 to 200 printable characters), scoped to your workspace.

| You send | You get |
| --- | --- |
| A new key | A new run, `202`, `created: true` |
| The same key and the same request (after normalization) | The same run, `202`, `created: false` |
| The same key and a different request | `409 idempotency_conflict` |
| A key older than 72 hours | `409 idempotency_expired`: send a new key |
| No key | A new run every time. The SDK always sends one |

An HTTP timeout never cancels an accepted run. If a create call fails without an answer, retry it with the same key: you either get the run that was accepted or a new one, never two.

## Errors

Every error has the same body:

```json
{ "error": { "code": "not_ready", "message": "The run is still running (phase: reviewing). Poll again later.", "retryable": true,
             "details": { "status": "running", "phase": "reviewing", "poll_after_seconds": 5 } } }
```

| Code | HTTP | Retryable | Meaning |
| --- | --- | --- | --- |
| `invalid_request` | 400 | no | Malformed body or parameter. `details.problems` lists every problem |
| `unauthorized` | 401 | no | Missing, invalid, expired or revoked credential (or an API key used to manage keys) |
| `quota_exceeded` | 402 | no | The workspace or global daily allowance is used up |
| `not_found` | 404 | no | No such run in your workspace |
| `idempotency_conflict` | 409 | no | Same key, different request |
| `idempotency_expired` | 409 | no | Key past its 72-hour window |
| `not_ready` | 409 | yes | The report is not ready; poll after `details.poll_after_seconds` |
| `run_terminal` | 409 | no | The run ended without a report (for example, forced to stop before any evidence) |
| `unsupported_constraint` | 422 | no | Well-formed, but not available in this version (`full_text`, a budget above the alpha cap, an unknown source) |
| `rate_limited` | 429 | yes | Too many active runs; wait for one to finish |
| `internal_error` | 500 | yes | Our fault. Safe to retry; reuse the Idempotency-Key |
| `service_busy` | 503 | yes | Temporary capacity or dependency problem |

Retry only retryable errors, with backoff. Unknown routes are `404 not_found`; a wrong method on a known route is `405` with an `Allow` header.

## Routes

| Method and path | Returns |
| --- | --- |
| `POST /v1/runs` | `202` AcceptResponse. Headers: `Idempotency-Key`, `X-Rabbithole-Client` (`api`, `sdk`, `mcp`, `web`; default `api`) |
| `GET /v1/runs?limit=&cursor=` | Your runs, newest first. `limit` 1 to 100 (default 20). Pass `next_cursor` as `cursor` for the next page |
| `GET /v1/runs/{id}` | RunView: status, phase, cycle, outcome, completeness, stop reason, effective limits, usage, deadline, `poll_after_seconds` (null once finished), links |
| `GET /v1/runs/{id}/result?format=json` | `{ report, current_usage }`, or `format=markdown` for `text/markdown` |
| `GET /v1/runs/{id}/report.md` | The report as Markdown |
| `GET /v1/runs/{id}/events?after=&limit=` | `{ events, next_cursor, done }`. Pass `next_cursor` as `after`. `done` means no more events will come |
| `POST /v1/runs/{id}/cancel` | RunView. Idempotent; a finished run is returned unchanged |
| `POST /v1/keys` `{ "name": "laptop" }` | `201` with the raw `key` (shown once) and its `prefix` |
| `GET /v1/keys` | `{ keys: [...] }`, never the secret |
| `DELETE /v1/keys/{id}` | `{ id, revoked: true }` |
| `POST /mcp` | Hosted MCP endpoint (below) |
| `GET /openapi.json`, `GET /v1/health` | No credential needed |

The API also answers under `/api/v1/...` when reached through a proxy that forwards that path. CORS allows any origin with `Authorization`, `Content-Type`, `Idempotency-Key` and `X-Rabbithole-Client`.

## Lifecycle

A run has four separate facts. Do not collapse them.

| Fact | Values |
| --- | --- |
| `status` | `queued` → `running` → (`cancelling`) → `completed`, `stopped`, `cancelled` or `failed` |
| `research_outcome` | `candidate_passed_checks`, `no_candidate_passed`, `insufficient_evidence`, `not_assessed` (null while pending) |
| `report_completeness` | `full`, `partial`, `none` |
| `stop_reason` | `objective_met`, `cycle_limit`, `budget_limit`, `deadline`, `user_cancelled`, `needs_clarification`, `policy_refusal`, `insufficient_evidence`, `provider_failure`, `internal_error` |

A completed run may have no passing candidate. A failed run may still carry a partial report. If planning finds the question too ambiguous, the run stops with `needs_clarification` and `clarification.questions`; start a new run with a sharper question.

What the words mean: a candidate that **passed review** cleared the recorded AI review checks against the abstracts inspected in this run. It is not proven, not experimentally verified and not certified novel. "No match in our search" is about these searches only. A proposed test is a proposal; v1 runs no experiments.

## Limits (alpha)

| Limit | Default | Range |
| --- | --- | --- |
| `budget.max_cost_usd` | 0.50 | 0.05 to 2.00 |
| `budget.max_duration_seconds` | 600 | 60 to 1800, counted from acceptance |
| `budget.max_cycles` | 2 | 1 to 3 |
| `budget.max_searches` | 24 | 4 to 40 |
| Daily spend per workspace | 2.00 USD | |
| Daily spend across the service | 15.00 USD | |
| Active runs per workspace | 2 | |
| Question | | 10 to 400 characters; `context` up to 4000 |

Asking for more than a limit is `422 unsupported_constraint`, never silently capped. Costs are estimates under a versioned price table (`usage.price_version`); a call whose cost is uncertain stays reserved (`reconciliation: "pending"`).

## Retention

- Idempotency keys protect a create for **72 hours**, then answer `idempotency_expired` for one more window instead of starting new work.
- Runs, events and reports are kept. There is no delete endpoint yet.

## MCP

Four tools, the same everywhere: `rabbithole_start_research`, `rabbithole_get_run`, `rabbithole_get_result` (format `summary` by default, `markdown` or `json`), `rabbithole_cancel_run`. Results carry both `structuredContent` and a text block. A report that is not ready yet is a normal result ("still running (phase X), poll again in N s"), not an error. Tool errors come back with `isError: true` and the API error code.

### Claude Code (hosted endpoint)

```sh
claude mcp add --transport http rabbithole \
  https://vkgwylcynvnntirqfdbr.supabase.co/functions/v1/research-api/mcp \
  --header "Authorization: Bearer $RABBITHOLE_API_KEY"
```

The hosted endpoint is stateless Streamable HTTP with JSON responses: `POST` only (`GET` and `DELETE` answer 405; there are no sessions or server-sent events). It negotiates protocol versions `2025-11-25`, `2025-06-18`, `2025-03-26` and `2024-11-05`, and accepts JSON-RPC batches. It authenticates with an API key in the `Authorization` header; there is no OAuth flow yet, so hosts that only support OAuth for remote servers cannot use it.

### Claude Desktop, Cursor and other stdio hosts

The stdio server is not published to npm yet. Build it from this repository (`npm ci && npm run build:mcp`), then point your host at the built file:

```json
{
  "mcpServers": {
    "rabbithole": {
      "command": "node",
      "args": ["/absolute/path/to/rabbithole/packages/mcp-server/dist/index.js"],
      "env": { "RABBITHOLE_API_KEY": "rh_live_..." }
    }
  }
}
```

Claude Desktop reads this from `claude_desktop_config.json`; Cursor from `.cursor/mcp.json` (project) or `~/.cursor/mcp.json`. Optional: `RABBITHOLE_BASE_URL` to point at another deployment. The server logs to stderr only, and starts without a key (tool calls then say the key is missing).

### Tested compatibility

What has actually been tested, and how:

| Client | Transport | Tested how | Result |
| --- | --- | --- | --- |
| `@modelcontextprotocol/sdk` 1.32.2 `Client` | Streamable HTTP, against the hosted endpoint's router served locally with a fake store | Automated (`tests/mcp/hosted.test.ts`): initialize, tools/list, tools/call, ping | Pass |
| `@modelcontextprotocol/sdk` 1.32.2 `Client` | stdio, spawning the built `dist/index.js` with plain `node` against the router served locally | Automated (`tests/mcp/stdio.test.ts`): initialize, tools/list, tools/call | Pass |
| `@rabbithole/sdk` | HTTP, against the router served locally | Automated (`tests/sdk/sdk.test.ts`) | Pass |
| Claude Code, Claude Desktop, Cursor | | Not yet tested against a deployed endpoint | Unknown |
| The deployed Supabase function | | Not yet tested end to end (needs the live database and worker) | Unknown |

Each host has its own connector, authentication and transport support, so treat anything not in the "Pass" rows as unverified.

## Building the packages

| Command | Output |
| --- | --- |
| `npm run build:sdk` | `packages/sdk-typescript/dist/index.js` + `.d.ts` (ESM, no runtime dependencies) |
| `npm run build:mcp` | `packages/mcp-server/dist/index.js` (executable; runtime dependency `@modelcontextprotocol/sdk`) |

Both compile with `tsc` (`rewriteRelativeImportExtensions`) and post-process `.d.ts` specifiers; see `packages/sdk-typescript/build.mjs`.
