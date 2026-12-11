import assert from "node:assert/strict";
import { test } from "node:test";
import { createSearchClient, createSources } from "../../supabase/functions/_shared/research/sources.ts";

const ARXIV = "export.arxiv.org", CROSSREF = "api.crossref.org", OPENALEX = "api.openalex.org", PUBMED = "eutils.ncbi.nlm.nih.gov", DATACITE = "api.datacite.org";
const AT = new Date("2026-12-10T12:00:00Z");

const FEED = `<feed><entry><id>http://arxiv.org/abs/2101.00001v2</id><published>2021-01-01T00:00:00Z</published><title>A paper</title><summary>An abstract.</summary></entry></feed>`;
const EMPTY_FEED = `<feed></feed>`;

// A fake network: answers by host and records the order of calls. A host with no reply fails like a dead network.
function client(replies: Record<string, (url: string) => Response>) {
  const called: string[] = [];
  const sources = createSources({
    env: () => undefined,
    sleep: async () => {},
    warn: () => {},
    fetch: async (url: string) => {
      const { host } = new URL(url);
      called.push(host);
      if (!replies[host]) throw new TypeError("fetch failed");
      return replies[host](url);
    },
  });
  return { called, search: createSearchClient(sources, () => AT) };
}

test("fallback never leaves allowed_sources", async () => {
  const { called, search } = client({ [ARXIV]: () => new Response("down", { status: 503 }) });
  const r = await search.papers("sleep spindles memory", "arxiv", ["arxiv", "pubmed"]);
  assert.deepEqual([...new Set(called)], [ARXIV, PUBMED]);
  assert.ok(!called.includes(CROSSREF) && !called.includes(OPENALEX));
  assert.equal(r.retrieval.ok, false, "every allowed index failed: provider unavailable");
  assert.equal(r.retrieval.count, 0);
  assert.match(r.retrieval.error ?? "", /arXiv 503/);
});

test("a requested index outside allowed_sources is never called", async () => {
  const { called, search } = client({ [ARXIV]: () => new Response(FEED) });
  const r = await search.papers("anything", "crossref", ["arxiv"]);
  assert.deepEqual(called, [ARXIV]);
  assert.equal(r.retrieval.requested_provider, "arxiv");
  assert.equal(r.retrieval.provider, "arxiv");
});

test("searched with nothing matching is ok with count 0, not a failure", async () => {
  const { search } = client({ [ARXIV]: () => new Response(EMPTY_FEED), [PUBMED]: (u) => new Response(JSON.stringify({ esearchresult: { idlist: [] } })) });
  const r = await search.papers("nothing at all", "arxiv", ["arxiv", "pubmed"]);
  assert.equal(r.retrieval.ok, true);
  assert.equal(r.retrieval.count, 0);
  assert.equal(r.retrieval.provider, "arxiv", "the first index that answered");
  assert.deepEqual(r.records, []);
});

test("returns normalized records with abstract access and a stamped retrieval", async () => {
  const { search } = client({ [ARXIV]: () => new Response(FEED) });
  const r = await search.papers("arxiv: a paper", "arxiv", ["arxiv"]);
  assert.deepEqual(r.records, [{ key: "arxiv:2101.00001", title: "A paper", year: 2021, url: "https://arxiv.org/abs/2101.00001", doi: null, provider: "arxiv", kind: "paper", access: "abstract", abstract: "An abstract." }]);
  assert.deepEqual(r.retrieval, { provider: "arxiv", requested_provider: "arxiv", query: "a paper", ok: true, count: 1, error: null, at: AT.toISOString() });
});

test("datasets without a description are metadata-only, and a DataCite outage is ok:false", async () => {
  const body = { data: [{ attributes: { doi: "10.5/DS", titles: [{ title: "Sleep set" }], publicationYear: 2020, descriptions: [] } }] };
  const up = client({ [DATACITE]: () => new Response(JSON.stringify(body)) });
  const r = await up.search.datasets("sleep spindles");
  assert.equal(r.records[0].kind, "dataset");
  assert.equal(r.records[0].access, "metadata");
  assert.equal(r.records[0].doi, "10.5/ds");
  assert.equal(r.retrieval.provider, "datacite");
  const down = client({});
  const d = await down.search.datasets("sleep spindles");
  assert.equal(d.retrieval.ok, false);
  assert.equal(d.records.length, 0);
});
