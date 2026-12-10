import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import { search } from "../supabase/functions/dig/search.ts";

const ARXIV = "export.arxiv.org", CROSSREF = "api.crossref.org", OPENALEX = "api.openalex.org";

const FEED = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>http://arxiv.org/api/feed-id</id>
  <title type="html">ArXiv Query: all:attention</title>
  <entry>
    <id>http://arxiv.org/abs/1706.03762v7</id>
    <updated>2023-08-02T00:41:18Z</updated>
    <published>2017-06-12T17:57:34Z</published>
    <title>Attention Is All
  You Need</title>
    <summary>  Encoders &amp; decoders, with p &lt; 0.05.
  Nothing else. </summary>
    <author><name>Ashish Vaswani</name></author>
  </entry>
</feed>`;
const EMPTY_FEED = `<feed xmlns="http://www.w3.org/2005/Atom"><title>ArXiv Query</title></feed>`;
const WORK = { DOI: "10.1000/ABC", title: ["A <i>real</i> paper"], abstract: "<jats:p>Some text.</jats:p>", issued: { "date-parts": [[2021, 3]] } };

const json = (body: unknown) => () => new Response(JSON.stringify(body));
const status = (code: number) => () => new Response("no", { status: code });

// Answers by host and records the order of calls. A host with no reply fails the way a dead network does.
function network(replies: Record<string, () => Response>) {
  const called: string[] = [];
  mock.method(globalThis, "fetch", async (url: string) => {
    const { host } = new URL(url);
    called.push(host);
    if (!replies[host]) throw new TypeError("fetch failed");
    return replies[host]();
  });
  return called;
}

beforeEach(() => {
  (globalThis as Record<string, unknown>).Deno = { env: { get: () => undefined } };
  mock.method(console, "warn", () => {});
});
afterEach(() => {
  mock.restoreAll();
  delete (globalThis as Record<string, unknown>).Deno;
});

test("parses an arXiv entry", async () => {
  const called = network({ [ARXIV]: () => new Response(FEED) });
  assert.deepEqual(await search("attention transformers", "arxiv"), {
    used: "arxiv", ok: true,
    papers: [{
      key: "arxiv:1706.03762", title: "Attention Is All You Need", year: 2017,
      url: "https://arxiv.org/abs/1706.03762", source: "arXiv",
      abstract: "Encoders & decoders, with p < 0.05. Nothing else.",
    }],
  });
  assert.deepEqual(called, [ARXIV]);
});

test("falls back to the next index when the first returns an error", async () => {
  const called = network({ [ARXIV]: status(503), [CROSSREF]: json({ message: { items: [WORK] } }) });
  const r = await search("anything", "arxiv");
  assert.deepEqual(called, [ARXIV, CROSSREF]);
  assert.equal(r.used, "crossref");
  assert.equal(r.ok, true);
  assert.deepEqual(r.papers, [{
    key: "doi:10.1000/abc", title: "A real paper", year: 2021,
    url: "https://doi.org/10.1000/ABC", source: "Crossref", abstract: "Some text.",
  }]);
});

test("reaches OpenAlex when the other two fail, and rebuilds its abstract in order", async () => {
  network({ [OPENALEX]: json({ results: [{ id: "https://openalex.org/W1", doi: null, title: "T", publication_year: 2020, abstract_inverted_index: { world: [1], hello: [0, 2] } }] }) });
  const r = await search("anything", "crossref");
  assert.equal(r.used, "openalex");
  assert.equal(r.papers[0].key, "https://openalex.org/W1");
  assert.equal(r.papers[0].abstract, "hello world hello");
});

test("reports ok:false when every index fails", async () => {
  const called = network({ [ARXIV]: status(500), [OPENALEX]: status(429) });
  assert.deepEqual(await search("anything", "openalex"), { used: "openalex", papers: [], ok: false });
  assert.deepEqual(called, [OPENALEX, CROSSREF, ARXIV, "eutils.ncbi.nlm.nih.gov"]);
});

test("an index that answers with nothing is not a failure", async () => {
  network({ [ARXIV]: () => new Response(EMPTY_FEED) });
  assert.deepEqual(await search("anything", "crossref"), { used: "arxiv", papers: [], ok: true });
});

test("reads a PubMed record without picking up the papers it cites", async () => {
  const PUBMED = "eutils.ncbi.nlm.nih.gov";
  mock.method(globalThis, "fetch", async (url: string) => {
    assert.equal(new URL(url).host, PUBMED);
    return url.includes("esearch") ? new Response(JSON.stringify({ esearchresult: { idlist: ["42"] } }))
      : new Response(`<PubmedArticle><PMID Version="1">42</PMID><PubDate><Year>2019</Year></PubDate><ArticleTitle>Dream <i>recall</i>.</ArticleTitle><Abstract><AbstractText Label="AIM">One.</AbstractText><AbstractText>Two.</AbstractText></Abstract><ArticleIdList><ArticleId IdType="doi">10.1/ABC</ArticleId></ArticleIdList><ReferenceList><ArticleId IdType="doi">10.9/other</ArticleId></ReferenceList></PubmedArticle>`);
  });
  const { used, papers } = await search("pubmed: dream recall", "pubmed");
  assert.equal(used, "pubmed");
  assert.deepEqual(papers, [{ key: "doi:10.1/abc", title: "Dream recall .", year: 2019, url: "https://pubmed.ncbi.nlm.nih.gov/42/", source: "PubMed", abstract: "One. Two." }]);
});
