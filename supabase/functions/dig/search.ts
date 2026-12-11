// The legacy engine's search tools. The adapters live in _shared/research/sources.ts so the
// research worker uses exactly the same code; this file binds them to Deno's env and fetch.
import { createSources, type Paper, type Source, toolName } from "../_shared/research/sources.ts";

export type { Paper, Source };
export { toolName };

const sources = createSources({ env: (k) => Deno.env.get(k), fetch: (url, init) => fetch(url, init) });
export const search = sources.search;
export const datasets = sources.datasets;
