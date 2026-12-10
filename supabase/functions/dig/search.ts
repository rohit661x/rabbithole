// The tools agents can pick up: four open paper indexes, and one index of open datasets.
export type Paper = { key: string; title: string; year: number | null; url: string; source: string; abstract: string };
export type Source = "arxiv" | "crossref" | "openalex" | "pubmed";

const clean = (s: string) =>
  s.replace(/<[^>]+>/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();

const get = async (url: string) => {
  const ask = () => fetch(url, { signal: AbortSignal.timeout(12000) });
  const r = await ask();
  if (r.status !== 429 || url.includes("openalex")) return r; // OpenAlex answers 429 when the day's allowance is gone, so waiting is no use
  await r.body?.cancel();
  await new Promise((done) => setTimeout(done, 900 + Math.random() * 1600)); // several reviewers search at once
  return ask();
};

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

async function pubmed(q: string): Promise<Paper[]> {
  const base = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils", key = Deno.env.get("NCBI_API_KEY"), auth = key ? `&api_key=${key}` : "";
  const found = await get(`${base}/esearch.fcgi?db=pubmed&retmode=json&retmax=8&sort=relevance&term=${encodeURIComponent(`${q} AND hasabstract`)}${auth}`);
  if (!found.ok) throw new Error(`PubMed ${found.status}`);
  const ids: string[] = (await found.json()).esearchresult?.idlist ?? [];
  if (!ids.length) return [];
  const r = await get(`${base}/efetch.fcgi?db=pubmed&retmode=xml&id=${ids.join(",")}${auth}`);
  if (!r.ok) throw new Error(`PubMed ${r.status}`);
  return (await r.text()).split("<PubmedArticle>").slice(1).map((e) => {
    const head = e.split("<ReferenceList>")[0]; // cited papers carry ids and titles of their own
    const tag = (t: string) => clean(head.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`))?.[1] ?? "");
    const id = tag("PMID"), doi = head.match(/<ArticleId IdType="doi">([^<]+)</)?.[1]?.toLowerCase();
    const abstract = clean([...head.matchAll(/<AbstractText[^>]*>([\s\S]*?)<\/AbstractText>/g)].map((m) => m[1]).join(" "));
    return { key: doi ? `doi:${doi}` : `pmid:${id}`, title: tag("ArticleTitle"), year: Number(tag("PubDate").match(/\d{4}/)?.[0]) || null, url: `https://pubmed.ncbi.nlm.nih.gov/${id}/`, source: "PubMed", abstract };
  }).filter((p) => p.title && p.url.match(/\d\/$/));
}

// Open datasets an idea could be tested on. Not prior work, so it never stands in for a paper search.
export async function datasets(q: string): Promise<Paper[]> {
  // Asking for every word finds nothing, so ask for the subject and any of the rest.
  const [subject, ...rest] = q.replace(/[^\p{L}\p{N}\s-]/gu, " ").split(/\s+/).filter((w) => w.length > 2 && !/^(and|or|not|the|data|dataset|datacite)$/i.test(w));
  if (!subject) return [];
  const query = rest.length ? `${subject} AND (${rest.join(" OR ")})` : subject;
  const r = await get(`https://api.datacite.org/dois?query=${encodeURIComponent(query)}&resource-type-id=dataset&page%5Bsize%5D=6`);
  if (!r.ok) throw new Error(`DataCite ${r.status}`);
  // deno-lint-ignore no-explicit-any
  const found = ((await r.json()).data as any[]).map((d) => d.attributes).filter((a) => a.titles?.[0]?.title);
  return [...new Map(found.map((a) => [a.titles[0].title, a])).values()].map((a) => ({ // versions share a title
    key: `doi:${a.doi.toLowerCase()}`, title: clean(a.titles[0].title), year: a.publicationYear ?? null,
    url: `https://doi.org/${a.doi}`, source: "DataCite", abstract: clean(a.descriptions?.[0]?.description ?? ""),
  }));
}

const tools = { arxiv, crossref, openalex, pubmed };
export const toolName: Record<Source, string> = { arxiv: "arXiv", crossref: "Crossref", openalex: "OpenAlex", pubmed: "PubMed" };

// Try the agent's chosen index first, then the others if it fails or comes back empty.
export async function search(q: string, first: Source): Promise<{ used: Source; papers: Paper[]; ok: boolean }> {
  q = q.replace(/\b(arxiv|crossref|openalex|pubmed|datacite)\b:?/gi, " ").replace(/\s+/g, " ").trim(); // agents sometimes name the index inside the query
  let answered: Source | null = null;
  for (const s of [first, ...(["crossref", "arxiv", "pubmed", "openalex"] as Source[]).filter((x) => x !== first)]) {
    try {
      const papers = (await tools[s](q)).filter((p) => p.abstract); // agents judge abstracts, so a bare title is no use
      answered ??= s;
      if (papers.length) return { used: s, papers, ok: true };
    } catch (e) { console.warn("search failed", s, String(e)); }
  }
  return { used: answered ?? first, papers: [], ok: answered !== null };
}
