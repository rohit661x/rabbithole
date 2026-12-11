# Rabbithole

**Give your agent a research lab.** Rabbithole turns research questions into competing hypotheses, literature-based critiques and practical next experiments. Its agents read real paper abstracts and try to knock down every idea against fixed review checks. If none pass, it revises its research strategy and tries again, until one passes or its cycles run out. A passing idea is a hypothesis that cleared AI review, not a proven result.

**Status:** today you can run it on the website. An HTTP API, TypeScript SDK and MCP server are in development; see `docs/product-direction.md`.

Built solo at Supabase Builder Day Toronto, 10 December 2026. Coding started at 5:08 PM, from the start time posted then, and the official start moved to 5:30 PM. A host approved keeping the early code. This project is published in two repos with the same full history: [rabbithole](https://github.com/rohit661x/rabbithole), the original, and [rabbithole-lab](https://github.com/rohit661x/rabbithole-lab), the copy used for submission.

## How a dig works

1. An **architect** designs the lab for your area: a team of specialists, a mission, and pass/fail checks that a reviewer in that field would insist on. The design is saved as a versioned config.
2. Each **specialist** searches OpenAlex, arXiv, Crossref or PubMed, reads the abstracts, reports a gap, and can spawn another specialist below it.
3. A **synthesizer** turns the gaps into three rival ideas.
4. Each idea gets its own **reviewer**, which hunts for prior work and runs the idea through every check, like CI for research. One failed check kills it.
5. If every idea dies, a **learner** works out why, adds rules to the lab's playbook, replaces specialists, and starts the next cycle as a new version. It can change its rules and its team, but never its own checks.
6. The lab stops when an idea passes everything, or when its cycles run out. Public labs get 3 cycles. The owner can launch one that runs for hours.

Passing means the idea cleared the lab's checks and no matching prior work turned up. It is a hypothesis to test, not a proven result. Agents read abstracts, not full papers.

## How it uses Supabase

- **Edge Functions**: every agent is its own invocation of `dig`, which calls itself to wake children and parents.
- **Database**: versioned lab configs, the agent tree, the papers, and the atomic spawn, claim and finish functions that make the recursion safe.
- **Realtime**: the tree grows live for everyone watching, with presence for who is here.
