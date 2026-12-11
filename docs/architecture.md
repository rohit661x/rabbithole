# Architecture

Rabbithole is a research lab that agents and people can call. One service owns the research. Every interface is a thin client of it.

```
 website (Vite/React)   SDK (TypeScript)   MCP (stdio + hosted /mcp)   curl
          \                    |                    |                   /
           +--------------- research-api (Edge Function, /v1) ---------+
                                     |   RunStore port
                         Postgres: schema research (private)
                          runs, jobs, contracts, strategies,
                          sources, candidates, reports, usage
                                     |
            pg_cron tick (10 s) -> research-worker (Edge Function)
                                     |
                 research core: plan / explore / synthesize / review /
                 decide / adapt / assemble   ->  OpenAI, OpenAlex, arXiv,
                                                 Crossref, PubMed, DataCite
```

## Modules

| Path | Responsibility | Depends on |
| --- | --- | --- |
| `packages/contracts/` | Request, run, report, error, limit and pricing types; validation; Markdown rendering; MCP tool definitions | nothing |
| `supabase/functions/_shared/execution/` | `port.ts` (the `RunStore` interface), `supabase_store.ts` (Postgres RPCs), `memory_store.ts` (test fake) | contracts |
| `supabase/functions/_shared/research/` | Model adapter, source adapters, prompts, the stages, report assembly | contracts, execution port |
| `supabase/functions/research-worker/` | Claims jobs, runs one stage, wakes the next worker | research, execution |
| `supabase/functions/research-api/` | Authenticated HTTP API `/v1/...`, hosted MCP endpoint `/mcp`, request preparation, API keys | contracts, execution |
| `supabase/functions/dig/` | Legacy public demo labs and the guided questions; reuses the shared model and source adapters | research (adapters) |
| `supabase/migrations/` | Legacy public schema, plus the private `research` schema and `rh_*` functions | |
| `packages/sdk-typescript/` | `@rabbithole/sdk`: `runs.create/get/result/cancel/events/list/waitForResult` | contracts |
| `packages/mcp-server/` | `@rabbithole/mcp`: stdio MCP server, the four tools, backed by the SDK | contracts, SDK |
| `src/` | Website: homepage, request preparation, run report page, "Connect your agent" (API keys), legacy lab viewer | contracts, SDK |
| `evals/` | Fixed question set, runner and scorer | SDK, contracts |
| `tests/` | Contract tests, execution tests (PGlite), research stage tests with fakes, web logic tests | |

## Rules that hold everywhere

1. The workspace comes from a verified credential, never from a request field.
2. A worker write without a valid fence changes nothing.
3. The review contract is frozen before any candidate is reviewed and never changes during the run.
4. Every citation in a report points at a source retrieved in that run. Invalid citations are dropped before publishing.
5. "unknown" is never a pass. "No match in our search" is never "novel". A proposed test is never "run".
6. Admitted spend never exceeds the run's cap. Uncertain calls stay reserved.
7. Private runs never touch the legacy public tables.

## Team workflow

- One branch per workstream: `feat/contracts`, `feat/execution`, `feat/research-core`, `feat/api-sdk-mcp`, `feat/web`, `feat/evals`. Each lives in its own git worktree.
- Small commits that each build and pass tests. Messages say what changed and why, and end with the co-author line.
- Each workstream owns its paths (table above). A change outside them is limited to the minimum, and its commit message starts with the path it touches.
- Changes to `packages/contracts` are additive and called out in the commit subject (`contracts: ...`).
- The integration owner merges in dependency order (contracts, execution, research core, API, web, evals), runs the full test suite after each merge, and is the only one who applies migrations, sets secrets or deploys.
