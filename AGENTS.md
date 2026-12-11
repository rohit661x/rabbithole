# Rabbithole: briefing for AI collaborators

Read this first, then [`docs/architecture.md`](docs/architecture.md) and the ADRs in [`docs/adr/`](docs/adr).

**Live app:** https://rabbithole-psi-ten.vercel.app
**API:** `https://vkgwylcynvnntirqfdbr.supabase.co/functions/v1/research-api` ([`docs/api.md`](docs/api.md))

## The product

Rabbithole is a callable research lab, in capped alpha. A person or an agent sends a research question through the website, HTTP, the TypeScript SDK or MCP. It runs as one durable research run: plan, explore, synthesize, review, then adapt and repeat, or assemble. The run returns a structured evidence report (`report.v1`). It is step one of a larger lab that will run on compute the company owns.

## Decisions that are settled

- One contract for every interface: `packages/contracts`. Change it first, in its own commit, with tests.
- The review contract (K1 prior work plus three criteria) is frozen and hashed before any candidate exists. A run may revise its strategy and team, never its criteria.
- Four separate facts per run: execution status, research outcome, report completeness, stop reason. Never merge them into one word.
- "Passed" means a candidate cleared AI review against the evidence inspected. Never call it proven, a discovery, globally novel or a breakthrough. Every report carries the standard limitations.
- Sources shown to people come only from search results, never from model text. Citations that do not resolve to a stored source are dropped and counted.
- Over-limit requests are refused (`unsupported_constraint`), never silently capped.
- Every paid call reserves its worst-case cost first and settles afterwards. Prices are OpenAI's published Standard rates for the deployed models (`packages/contracts/src/pricing.ts`); update them if the models change.
- The workspace always comes from the verified credential, never from the request body.
- Avoid the word "recursive" in product copy. Say the lab "revises its strategy".
- Plain words on screen. Warm, playful, soil and rabbits. No generic dark dashboard.

## Where things stand

- **Live and checked on the real backend:** runs over HTTP (full runs complete for $0.05 to $0.07), the report and Markdown, hosted MCP and the stdio MCP server through the official MCP client, two runs at once without interference, idempotent retries, cancel, and workspace isolation (another account gets 404).
- **Tested only offline:** heavy contention between many workers (PGlite has one connection; two live runs at once were fine), desktop MCP apps such as Claude Desktop and Cursor, and long runs near the 30-minute deadline.
- **Not built:** metered billing, organisations and team keys, webhooks, full-text reading.

## Working together

- Branches: `feat/<area>` from `main`, merged with `--no-ff` into `integration`, checked, then into `main`. Every push to `main` deploys the website.
- Collaborators do not push, deploy, run migrations or touch secrets. Claude Code integrates.
- To propose a change, hand over a patch based on the latest `main` and name its commit.
- Before proposing code: `npm ci`, `npm test`, `npm run typecheck`, and `npm run check:deno` if you touched Edge Functions. No keys are needed.
- A live run costs the owner money. Keep `max_cost_usd` small and launch at most one.
