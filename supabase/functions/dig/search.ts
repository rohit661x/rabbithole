// The tools agents can pick up: three open paper indexes.
export type Paper = { key: string; title: string; year: number | null; url: string; source: string; abstract: string };
export type Source = "arxiv" | "crossref" | "openalex";

const clean = (s: string) =>
  s.replace(/<[^>]+>/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();

const get = (url: string) => fetch(url, { signal: AbortSignal.timeout(12000) });

async function arxiv(q: string): Promise<Paper[]> {
  const terms = q.replace(/[^\p{L}\p{N}\s-]/gu, " ").split(/\s+/).filter((w) => w.length > 2).slice(0, 6);
  const url = `https://export.arxiv.org/api/query?search_query=${encodeURIComponent(terms.map((t) => `all:${t}`).join(" AND "))}&max_results=8&sortBy=relevance`;
  const r = await get(url);
  if (!r.ok) throw new Error(`arXiv ${r.status}`);
  const xml = await r.text();
  return xml.split("<entry>").slice(1).map((e) => {
    const tag = (t: string) => clean(e.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`))?.[1] ?? "");
    const id = (tag("id").match(/abs\/(.+?)(v\d+)?$/)?.[1]) ?? "";
    return { key: `arxiv:${id}`, title: tag("title"), year: Number(tag("published").slice(0, 4)) || null, url: `https://arxiv.org/abs/${id}`, source: "arXiv", abstract: tag("summary") };
  }).filter((p) => p.key !== "arxiv:" && p.title);
}

async function crossref(q: string): Promise<Paper[]> {
  const r = await get(`https://api.crossref.org/works?query.bibliographic=${encodeURIComponent(q)}&rows=8&filter=has-abstract:true,type:journal-article&select=DOI,title,abstract,issued`);
  if (!r.ok) throw new Error(`Crossref ${r.status}`);
  // deno-lint-ignore no-explicit-any
  return ((await r.json()).message.items as any[]).filter((i) => i.title?.[0]).map((i) => ({
    key: `doi:${i.DOI.toLowerCase()}`, title: clean(i.title[0]), year: i.issued?.["date-parts"]?.[0]?.[0] ?? null,
    url: `https://doi.org/${i.DOI}`, source: "Crossref", abstract: clean(i.abstract ?? ""),
  }));
}

async function openalex(q: string): Promise<Paper[]> {
  const key = Deno.env.get("OPENALEX_API_KEY");
  const r = await get(`https://api.openalex.org/works?search=${encodeURIComponent(q)}&per-page=8&select=id,doi,title,publication_year,abstract_inverted_index${key ? `&api_key=${key}` : ""}`);
  if (!r.ok) throw new Error(`OpenAlex ${r.status}`);
  // deno-lint-ignore no-explicit-any
  return ((await r.json()).results as any[]).filter((w) => w.title).map((w) => {
    const words: string[] = [];
    for (const [word, at] of Object.entries(w.abstract_inverted_index ?? {})) for (const i of at as number[]) words[i] = word;
    return { key: w.doi ? `doi:${w.doi.replace("https://doi.org/", "").toLowerCase()}` : w.id, title: clean(w.title), year: w.publication_year ?? null, url: w.doi ?? w.id, source: "OpenAlex", abstract: clean(words.join(" ")) };
  });
}

const tools = { arxiv, crossref, openalex };
export const toolName: Record<Source, string> = { arxiv: "arXiv", crossref: "Crossref", openalex: "OpenAlex" };

// Try the agent's chosen index first, then the others if it fails or comes back empty.
export async function search(q: string, first: Source): Promise<{ used: Source; papers: Paper[]; ok: boolean }> {
  q = q.replace(/\b(arxiv|crossref|openalex)\b:?/gi, " ").replace(/\s+/g, " ").trim(); // agents sometimes name the index inside the query
  let answered: Source | null = null;
  for (const s of [first, ...(["crossref", "arxiv", "openalex"] as Source[]).filter((x) => x !== first)]) {
    try {
      const papers = (await tools[s](q)).filter((p) => p.abstract); // agents judge abstracts, so a bare title is no use
      answered ??= s;
      if (papers.length) return { used: s, papers, ok: true };
    } catch (e) { console.warn("search failed", s, String(e)); }
  }
  return { used: answered ?? first, papers: [], ok: answered !== null };
}
