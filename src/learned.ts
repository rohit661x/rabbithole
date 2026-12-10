import type { Node } from "./data";

const words = (s: string) => new Set(s.toLowerCase().match(/[a-z]{4,}/g) ?? []);

// What changed between the first cycle and the last: the check that improved most, and the rule closest to it.
export function learned(nodes: Node[]) {
  const reviewed = nodes.filter((n) => n.role === "skeptic" && n.output?.checks?.length);
  const rounds = reviewed.map((n) => n.round), first = Math.min(...rounds), last = Math.max(...rounds);
  if (!reviewed.length || first === last) return null;
  const score = (round: number, name: string) => {
    const all = reviewed.filter((n) => n.round === round).flatMap((n) => n.output!.checks!.filter((c) => c.name === name));
    return { pass: all.filter((c) => c.pass).length, of: all.length };
  };
  const names = [...new Set(reviewed.flatMap((n) => n.output!.checks!.map((c) => c.name)))];
  const best = names.map((name) => ({ name, before: score(first, name), after: score(last, name) }))
    .filter((c) => c.before.of && c.after.of).map((c) => ({ ...c, rise: c.after.pass / c.after.of - c.before.pass / c.before.of }))
    .sort((a, b) => b.rise - a.rise)[0];
  if (!best || best.rise <= 0) return null;
  const about = words(best.name + " " + reviewed.filter((n) => n.round < last).flatMap((n) => n.output!.checks!.filter((c) => c.name === best.name && !c.pass).map((c) => c.note)).join(" "));
  const rule = nodes.filter((n) => n.role === "learner" && n.round < last).flatMap((n) => n.output?.lessons ?? [])
    .map((text) => ({ text, hits: [...words(text)].filter((w) => about.has(w)).length })).sort((a, b) => b.hits - a.hits)[0]?.text;
  return rule ? { ...best, first, last, rule } : null;
}
