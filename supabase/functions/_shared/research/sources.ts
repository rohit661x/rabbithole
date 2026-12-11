// The tools agents can pick up: four open paper indexes, and one index of open datasets.
// Shared by the legacy dig engine and the research worker. Runtime-neutral: env and fetch are injected,
// so Node tests and Deno Edge Functions import the same code.
import type { SourceId } from "../../../../packages/contracts/src/index.ts";
import type { Retrieval, SourceRecord } from "../execution/port.ts";

export type Paper = { key: string; title: string; year: number | null; url: string; source: string; abstract: string };
export type Source = SourceId;

export interface SourcesContext {
  /** Reads optional API keys (OPENALEX_API_KEY, NCBI_API_KEY). */
  env: (key: string) => string | undefined;
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  sleep?: (ms: number) => Promise<void>;
  warn?: (...args: unknown[]) => void;
}

const clean = (s: string) =>
  s.replace(/<[^>]+>/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();

export const toolName: Record<Source, string> = { arxiv: "arXiv", crossref: "Crossref", openalex: "OpenAlex", pubmed: "PubMed" };
/** The legacy fallback order after the agent's first choice. */
export const FALLBACK_ORDER: Source[] = ["crossref", "arxiv", "pubmed", "openalex"];

// Agents sometimes name the index inside the query.
const stripIndexNames = (q: string) => q.replace(/\b(arxiv|crossref|openalex|pubmed|datacite)\b:?/gi, " ").replace(/\s+/g, " ").trim();

export function createSources(ctx: SourcesContext) {
  const sleep = ctx.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const warn = ctx.warn ?? ((...a: unknown[]) => console.warn(...a));

  const get = async (url: string) => {
    const ask = () => ctx.fetch(url, { signal: AbortSignal.timeout(12000) });
    const r = await ask();
    if (r.status !== 429 || url.includes("openalex")) return r; // OpenAlex answers 429 when the day's allowance is gone, so waiting is no use
    await r.body?.cancel();
    await sleep(900 + Math.random() * 1600); // several reviewers search at once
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
    const key = ctx.env("OPENALEX_API_KEY");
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
    const base = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils", key = ctx.env("NCBI_API_KEY"), auth = key ? `&api_key=${key}` : "";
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
  async function datasets(q: string): Promise<Paper[]> {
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

  const tools: Record<Source, (q: string) => Promise<Paper[]>> = { arxiv, crossref, openalex, pubmed };

  /**
   * Try the agent's chosen index first, then the others if it fails or comes back empty.
   * `allowed` bounds the chain: it never falls back to an index outside it. Returns every error seen.
   */
  async function chain(q: string, first: Source, allowed: readonly Source[]) {
    q = stripIndexNames(q);
    const order = [first, ...FALLBACK_ORDER.filter((x) => x !== first)].filter((s) => allowed.includes(s));
    let answered: Source | null = null;
    const errors: string[] = [];
    for (const s of order) {
      try {
        const papers = (await tools[s](q)).filter((p) => p.abstract); // agents judge abstracts, so a bare title is no use
        answered ??= s;
        if (papers.length) return { used: s, papers, ok: true, query: q, errors, tried: order };
      } catch (e) {
        errors.push(`${toolName[s]}: ${String(e instanceof Error ? e.message : e)}`);
        warn("search failed", s, String(e));
      }
    }
    return { used: answered ?? order[order.length - 1] ?? first, papers: [] as Paper[], ok: answered !== null, query: q, errors, tried: order };
  }

  /** The legacy interface used by the dig engine: every index is allowed. */
  async function search(q: string, first: Source): Promise<{ used: Source; papers: Paper[]; ok: boolean }> {
    const r = await chain(q, first, [first, ...FALLBACK_ORDER]);
    return { used: r.ok ? r.used : first, papers: r.papers, ok: r.ok };
  }

  return { search, datasets, chain, tools };
}

export type Sources = ReturnType<typeof createSources>;

// ---- The research worker's view: normalized records plus a retrieval record for every search. ----

export interface SearchResult {
  retrieval: Retrieval;
  records: SourceRecord[];
}

/** What the research stages use to search. Tests pass a fake. */
export interface SearchClient {
  /** Papers, starting at `first` and never falling back outside `allowed`. */
  papers(query: string, first: Source, allowed: readonly Source[]): Promise<SearchResult>;
  /** Open datasets (DataCite). Discovery only. */
  datasets(query: string): Promise<SearchResult>;
}

const PROVIDER: Record<string, SourceRecord["provider"]> = { arXiv: "arxiv", Crossref: "crossref", OpenAlex: "openalex", PubMed: "pubmed", DataCite: "datacite" };

export function toRecord(p: Paper, kind: SourceRecord["kind"]): SourceRecord {
  const abstract = p.abstract ?? "";
  return {
    key: p.key,
    title: p.title,
    year: p.year,
    url: p.url,
    doi: p.key.startsWith("doi:") ? p.key.slice(4) : null,
    provider: PROVIDER[p.source] ?? "openalex",
    kind,
    access: abstract ? "abstract" : "metadata",
    abstract,
  };
}

/** Bind the adapters to the SearchClient interface. `now` stamps each retrieval. */
export function createSearchClient(sources: Sources, now: () => Date = () => new Date()): SearchClient {
  return {
    async papers(query, first, allowed) {
      const start = allowed.includes(first) ? first : allowed[0];
      if (!start) {
        return { records: [], retrieval: { provider: first, requested_provider: first, query, ok: false, count: 0, error: "no allowed source", at: now().toISOString() } };
      }
      const r = await sources.chain(query, start, allowed);
      const records = r.papers.map((p) => toRecord(p, "paper"));
      return {
        records,
        retrieval: {
          provider: r.used,
          requested_provider: start,
          query: r.query,
          ok: r.ok, // false only when every allowed index failed; true with count 0 means searched, nothing matched
          count: records.length,
          error: r.errors.length ? r.errors.join("; ").slice(0, 500) : null,
          at: now().toISOString(),
        },
      };
    },
    async datasets(query) {
      try {
        const records = (await sources.datasets(query)).map((p) => toRecord(p, "dataset"));
        return { records, retrieval: { provider: "datacite", requested_provider: "datacite", query, ok: true, count: records.length, error: null, at: now().toISOString() } };
      } catch (e) {
        return { records: [], retrieval: { provider: "datacite", requested_provider: "datacite", query, ok: false, count: 0, error: String(e instanceof Error ? e.message : e).slice(0, 500), at: now().toISOString() } };
      }
    },
  };
}
