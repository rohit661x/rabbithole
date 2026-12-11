// Quickstart: start a research run, wait for it, print the report as Markdown.
//
//   export RABBITHOLE_API_KEY=rh_live_...
//   node examples/quickstart.ts "Which retrieval strategies reduce unsupported claims in research assistants?"
//
// Node 22.18+ runs .ts directly. Outside this repo, import from "@rabbithole/sdk" instead.
// Starting a run spends from your allowance (default cap $0.50). Run it once.
import { Rabbithole, RabbitholeError } from "../packages/sdk-typescript/src/index.ts";

const question = process.argv[2] ?? "Which retrieval strategies reduce unsupported claims in research assistants?";
const rh = new Rabbithole({ apiKey: process.env.RABBITHOLE_API_KEY, baseUrl: process.env.RABBITHOLE_BASE_URL });

// One operation, one idempotency key: if this script is retried, it gets the same run back.
const idempotencyKey = process.env.RABBITHOLE_IDEMPOTENCY_KEY ?? crypto.randomUUID();

try {
  const run = await rh.runs.create({ question, budget: { max_cost_usd: "0.50", max_cycles: 2 } }, { idempotencyKey });
  console.error(`run ${run.run_id} ${run.created ? "started" : "already existed"}; watch it at ${run.links.web}`);

  let last = "";
  const { run: final } = await rh.runs.waitForResult(run.run_id, {
    timeoutMs: 20 * 60_000,
    onUpdate: (v) => {
      const line = `${v.status} / ${v.phase} / cycle ${v.cycle} / $${v.usage.estimated_cost_usd}`;
      if (line !== last) console.error((last = line));
    },
  });
  console.error(`finished: ${final.status}, ${final.research_outcome ?? "not assessed"}, ${final.report_completeness} report`);
  console.log(await rh.runs.markdown(run.run_id));
} catch (e) {
  if (e instanceof RabbitholeError) {
    // A timeout or abort never loses the run: resume with waitForResult(e.runId).
    console.error(`${e.code}: ${e.message}${e.runId ? ` (run ${e.runId})` : ""}${e.idempotencyKey ? ` (retry with RABBITHOLE_IDEMPOTENCY_KEY=${e.idempotencyKey})` : ""}`);
    process.exit(1);
  }
  throw e;
}
