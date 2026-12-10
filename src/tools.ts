// The tools agents really have. The homepage shows this list, so nothing goes here until the engine uses it.
export const TOOLS = [
  { id: "openalex", name: "OpenAlex", does: "Searches research papers across every field" },
  { id: "arxiv", name: "arXiv", does: "Finds new work in physics, maths and computing" },
  { id: "crossref", name: "Crossref", does: "Looks up journal articles and their records" },
  { id: "europepmc", name: "Europe PMC", does: "Searches biology and medicine" },
  { id: "datacite", name: "DataCite", does: "Finds open datasets an idea could be tested on" },
] as const;
// What the lab does with what they find.
export const ABILITIES = [
  { id: "team", name: "Builds a team", does: "Picks specialists for your exact question" },
  { id: "review", name: "Tries to break ideas", does: "Checks each idea against earlier work and the field's own tests" },
  { id: "learn", name: "Learns from failure", does: "Writes itself new rules and swaps specialists, but can never change its own checks" },
] as const;
