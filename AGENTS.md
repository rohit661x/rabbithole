# Rabbithole: briefing for AI collaborators

Read this first. It is everything you need to review or change this project.

**Live app:** https://rabbithole-psi-ten.vercel.app
**Event:** Supabase Builder Day Toronto, 10 December 2026. Building and voting close at 7:00 PM Toronto time. People in the room vote on it after seeing a short preview, then judges ask three things: does it work, would you show it to a friend, is it clear in a few seconds?

## The product

You say what you are curious about. Rabbithole narrows it with two questions, writes a research spec, then opens a lab of AI agents built for that spec. Specialists read real paper abstracts, a synthesizer proposes three rival ideas, and each idea goes through the lab's pass/fail checks. If all fail, the lab learns: it adds rules to its playbook, changes its team and starts another cycle as a new version. It stops when an idea passes every check, or when its cycles run out.

## Decisions that are settled

- A lab may rewrite its team and playbook, never its own checks. Otherwise it could cheat its way to a pass.
- "Passed" means a hypothesis cleared the checks and no match turned up in the papers searched. Never call it proven, a discovery or a breakthrough.
- Papers shown to people come only from search results, never from model text.
- Plain words on screen. Warm, playful, soil and rabbits. No generic dark dashboard.

## Map

| Path | What it does |
| --- | --- |
| `supabase/functions/dig/index.ts` | The engine. Every agent is one invocation, and it wakes its children and parent by calling itself. Also serves `narrow`, `spec`, `open` and `nudge` |
| `supabase/functions/dig/search.ts` | Paper search: arXiv, Crossref, OpenAlex, with fallback |
| `supabase/migrations/` | Tables, public read-only access, and the atomic spawn, claim, finish and rescue functions |
| `src/Start.tsx`, `src/Spec.tsx` | The guided questions and the spec document |
| `src/Hole.tsx`, `src/layout.ts` | The tree of agents and the finding card |
| `src/Telemetry.tsx` | Trace, stats and activity feed |
| `src/main.tsx`, `src/data.ts` | Page shell, realtime, replay of a finished run on the home page |

Flow: `narrow` twice, `spec` saves a draft run, `open` starts it, then the director loops through explore, synth, attack and learn.

## Working together

- `main` deploys to a live audience. Reviewers do not push, deploy, run migrations or touch secrets. Claude Code integrates changes.
- Put a review in `reviews/<your-model>.md` (ignored by git), or paste it back to the owner.
- For each point give: what is wrong, where (file and line, or screen), how you know, the smallest fix, and minutes to do it. Rank by effect on a first-time voter or a judge. Say what you did not check.
- Opening a lab costs the owner money. Launch one at most.
- Run `npm ci`, `npm test` and `npm run typecheck` before proposing code. No keys are needed for those.
