import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_PRICES } from "../../packages/contracts/src/index.ts";
import { BudgetDenied, createOpenAIModel, metered, ModelError, pricesFromEnv, type ModelCall } from "../../supabase/functions/_shared/research/model.ts";
import { FakeModel, FakeStore, request } from "./fakes.ts";

const CALL: ModelCall = { label: "plan", instructions: "house rules", task: "do it", schema: { type: "object" }, size: "big" };
const reply = (text: string, usage = { input_tokens: 10, output_tokens: 5, total_tokens: 15 }) =>
  new Response(JSON.stringify({ status: "completed", usage, output: [{ type: "message", content: [{ type: "output_text", text }] }] }));

function openai(responses: (() => Response | Promise<Response>)[], o: { budgetMs?: number } = {}) {
  const bodies: Record<string, unknown>[] = [];
  let i = 0, clock = 0;
  const model = createOpenAIModel({
    apiKey: "k", model: "small-m", modelBig: "big-m", budgetMs: o.budgetMs ?? 90_000,
    now: () => clock, sleep: async (ms) => { clock += ms; },
    fetch: async (_url, init) => { bodies.push(JSON.parse(String(init?.body))); return responses[Math.min(i++, responses.length - 1)](); },
  });
  return { model, bodies };
}

test("sends a strict json_schema request to the big model and parses the reply with usage", async () => {
  const { model, bodies } = openai([() => reply('{"a":1}')]);
  const r = await model.call(CALL);
  assert.deepEqual(r, { output: { a: 1 }, usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 }, model: "big-m" });
  const b = bodies[0] as { model: string; instructions: string; store: boolean; max_output_tokens: number; text: { format: { type: string; strict: boolean } } };
  assert.equal(b.model, "big-m");
  assert.equal(b.instructions, "house rules");
  assert.equal(b.store, false);
  assert.equal(b.max_output_tokens, 8000);
  assert.deepEqual([b.text.format.type, b.text.format.strict], ["json_schema", true]);
});

test("retries 429 and 5xx within the time budget, then gives up with a retryable error", async () => {
  const busy = () => new Response("slow down", { status: 429 });
  const ok = openai([busy, () => new Response("oops", { status: 502 }), () => reply('{"ok":true}')]);
  assert.deepEqual((await ok.model.call({ ...CALL, size: "small" })).output, { ok: true });
  assert.equal(ok.bodies.length, 3);
  const never = openai([busy], { budgetMs: 30_000 });
  await assert.rejects(never.model.call(CALL), (e: unknown) => e instanceof ModelError && e.status === 429 && e.retryable && !e.uncertain);
});

test("a lost connection is uncertain; a 400 is a clean refusal", async () => {
  const lost = openai([() => { throw new TypeError("network down"); }]);
  await assert.rejects(lost.model.call(CALL), (e: unknown) => e instanceof ModelError && e.uncertain);
  const bad = openai([() => new Response("bad schema", { status: 400 })]);
  await assert.rejects(bad.model.call(CALL), (e: unknown) => e instanceof ModelError && !e.uncertain && !e.retryable && e.status === 400);
});

test("RH_PRICE_* overrides prices, in USD per million tokens", () => {
  const p = pricesFromEnv((k) => ({ RH_PRICE_BIG_OUT: "12.5", RH_PRICE_SMALL_IN: "nonsense" })[k]);
  assert.equal(p.big.output_per_mtok_micros, 12_500_000);
  assert.equal(p.big.input_per_mtok_micros, DEFAULT_PRICES.big.input_per_mtok_micros);
  assert.equal(p.small.input_per_mtok_micros, DEFAULT_PRICES.small.input_per_mtok_micros);
});

async function running() {
  const store = new FakeStore();
  store.seedRun(request({}, { max_cost_usd: "2.00" }));
  const [job] = await store.claim(1, 150);
  return { store, fence: { job_id: job.id, attempt: job.attempt } };
}

test("metered reserves the worst case, then settles to actual usage", async () => {
  const { store, fence } = await running();
  const m = metered(new FakeModel(() => ({ x: 1 })), store, fence);
  await m.call(CALL);
  const [l] = store.ledger;
  assert.equal(l.kind, "model");
  assert.ok(l.micros > 8000 * 10, "reserved at least the output cap at the big price");
  assert.equal(l.state, "settled");
  const u = store.run().usage;
  assert.equal(u.reserved_micros, 0);
  assert.equal(u.settled_micros, Math.ceil((1000 * 2_000_000 + 200 * 10_000_000) / 1_000_000));
});

test("metered keeps an uncertain call reserved as pending, and releases a clean refusal", async () => {
  const { store, fence } = await running();
  const lost = metered(new FakeModel(() => new ModelError("timeout", { status: null, retryable: true, uncertain: true })), store, fence);
  await assert.rejects(lost.call(CALL));
  assert.equal(store.ledger[0].state, "pending");
  assert.equal(store.run().usage.pending, true);
  assert.ok(store.run().usage.reserved_micros > 0);
  const refused = metered(new FakeModel(() => new ModelError("400", { status: 400, retryable: false, uncertain: false })), store, fence);
  await assert.rejects(refused.call(CALL));
  assert.equal(store.ledger[1].state, "released");
});

test("metered throws BudgetDenied with the reason and makes no call", async () => {
  const { store, fence } = await running();
  store.deny = () => "budget_limit";
  const fake = new FakeModel(() => ({}));
  await assert.rejects(metered(fake, store, fence).call(CALL), (e: unknown) => e instanceof BudgetDenied && e.reason === "budget_limit");
  assert.equal(fake.calls.length, 0);
});
