# Rabbithole

Ask one research question. AI agents spawn more agents and dig through real papers until one new idea survives.

Built solo at Supabase Builder Day Toronto, 10 December 2026.

## How a dig works

1. A **director** splits the question into three angles and spawns an explorer for each.
2. Each **explorer** searches arXiv, Crossref or OpenAlex, reads the abstracts, reports a gap, and can spawn more explorers below it.
3. A **synthesizer** connects the gaps into one falsifiable idea.
4. A **skeptic** runs fresh searches and tries to kill it. If it dies, the director starts a deeper round with what it learned.
5. The dig ends when an idea survives, or when the round and agent budget runs out.

Surviving means the skeptic found no prior work that already says it. It is a hypothesis to test, not a proven result.

## How it uses Supabase

- **Edge Functions**: every agent is its own invocation of `dig`, which calls itself to wake children and parents.
- **Database**: the agent tree, the papers, and the atomic spawn, claim and finish functions that make the recursion safe.
- **Realtime**: the tree grows live for everyone watching, with presence for who is here.
