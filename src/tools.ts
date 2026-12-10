// The tools agents really have. The homepage shows this list, so nothing goes here until the engine uses it.
export const TOOLS = [
  { id: "openalex", name: "OpenAlex", does: "Searches research papers across every field" },
  { id: "arxiv", name: "arXiv", does: "Finds new work in physics, maths and computing" },
  { id: "crossref", name: "Crossref", does: "Looks up journal articles and their records" },
  { id: "pubmed", name: "PubMed", does: "Searches biology and medicine" },
  { id: "datacite", name: "DataCite", does: "Finds open datasets an idea could be tested on" },
] as const;
// What the environment does with what they find.
export const ABILITIES = [
  { id: "team", name: "Builds around you", does: "Picks the specialists, sources and checks your question needs" },
  { id: "review", name: "Tries to break every idea", does: "Reviews each one against earlier work and the field's own checks" },
  { id: "learn", name: "Recursively adapts", does: "After a failure it writes new rules, swaps specialists and runs again, but it can never change its own checks" },
] as const;
