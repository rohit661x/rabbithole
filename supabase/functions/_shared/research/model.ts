// The model adapter: OpenAI Responses API with strict JSON-schema output, plus budget metering.
// Runtime-neutral: the API key, model names and fetch are injected by the entry point.
import { actualMicros, DEFAULT_PRICES, type ModelPrice, reserveMicros } from "../../../../packages/contracts/src/index.ts";
import type { Fence, Json, Reservation, RunStore } from "../execution/port.ts";

export type ModelSize = "small" | "big";
export type Prices = Record<ModelSize, ModelPrice>;

export interface ModelCall {
  /** Which stage asks; used for the usage ledger and by test fakes. */
  label: string;
  instructions: string;
  task: string;
  schema: Json;
  size: ModelSize;
  maxOutputTokens?: number;
}

export interface ModelUsage {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
}

export interface ModelResult<T = Json> {
  output: T;
  usage: ModelUsage;
  model: string;
}

export interface ModelClient {
  /** The model name used for each size, for provenance. */
  models: Record<ModelSize, string>;
  call<T = Json>(c: ModelCall): Promise<ModelResult<T>>;
}

/** Output caps per size. */
// Live runs (2026-12-10) peaked at 215 output tokens on small calls and 1,533 on big ones, reasoning included.
// These caps keep at least 2.6x headroom; a cut-off answer fails as malformed JSON, is charged, and retries.
export const MAX_OUTPUT_TOKENS: Record<ModelSize, number> = { small: 2000, big: 4000 };

/**
 * A model call that did not produce usable output.
 * - `uncertain`: the provider may have done (and billed) the work, but we lost the answer (timeout, dropped connection).
 * - `usage`: the provider answered and reported usage, but the output was unusable.
 * - neither: the provider refused cleanly (an HTTP error status), so nothing was spent.
 */
export class ModelError extends Error {
  status: number | null;
  retryable: boolean;
  uncertain: boolean;
  usage: ModelUsage | null;
  constructor(message: string, o: { status: number | null; retryable: boolean; uncertain: boolean; usage?: ModelUsage | null }) {
    super(message);
    this.name = "ModelError";
    this.status = o.status;
    this.retryable = o.retryable;
    this.uncertain = o.uncertain;
    this.usage = o.usage ?? null;
  }
}

export interface OpenAIOptions {
  apiKey: string;
  model: string;
  /** The stronger model for big calls; falls back to `model`. */
  modelBig?: string | null;
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  /** Total time a call may take, including retries. The legacy engine used 90 seconds. */
  budgetMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

// deno-lint-ignore no-explicit-any
type Any = any;

/** OpenAI Responses API. Retries 429 and 5xx with backoff while it fits the time budget, like the legacy think(). */
export function createOpenAIModel(o: OpenAIOptions): ModelClient {
  const now = o.now ?? (() => Date.now());
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((ok) => setTimeout(ok, ms)));
  const models = { small: o.model, big: o.modelBig || o.model };
  return {
    models,
    async call<T = Json>(c: ModelCall): Promise<ModelResult<T>> {
      if (!o.apiKey || !models[c.size]) throw new ModelError("model is not configured", { status: null, retryable: false, uncertain: false });
      const model = models[c.size];
      const until = now() + (o.budgetMs ?? 90_000);
      for (let attempt = 0; ; attempt++) {
        let r: Response;
        try {
          r = await o.fetch("https://api.openai.com/v1/responses", {
            method: "POST",
            signal: AbortSignal.timeout(Math.ceil(Math.max(1000, until - now()))),
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${o.apiKey}` },
            body: JSON.stringify({
              model, instructions: c.instructions, input: c.task, store: false,
              reasoning: { effort: "low" }, max_output_tokens: c.maxOutputTokens ?? MAX_OUTPUT_TOKENS[c.size],
              text: { format: { type: "json_schema", name: "reply", strict: true, schema: c.schema } },
            }),
          });
        } catch (e) {
          // Timed out or the connection dropped: the provider may have done the work.
          throw new ModelError(`model request lost: ${String(e instanceof Error ? e.message : e)}`, { status: null, retryable: true, uncertain: true });
        }
        if (r.ok) {
          let b: Any;
          try { b = await r.json(); } catch (e) {
            throw new ModelError(`model response lost: ${String(e instanceof Error ? e.message : e)}`, { status: r.status, retryable: true, uncertain: true });
          }
          const input_tokens = Number(b.usage?.input_tokens) || 0, output_tokens = Number(b.usage?.output_tokens) || 0;
          const usage: ModelUsage = { input_tokens, output_tokens, total_tokens: Number(b.usage?.total_tokens) || input_tokens + output_tokens };
          const text = b.output?.flatMap((x: Any) => x.content ?? []).find((x: Any) => x.type === "output_text")?.text;
          if (!text) throw new ModelError(`model returned no text (${b.status})`, { status: r.status, retryable: true, uncertain: false, usage });
          try {
            return { output: JSON.parse(text) as T, usage, model };
          } catch {
            throw new ModelError("model returned malformed JSON", { status: r.status, retryable: true, uncertain: false, usage });
          }
        }
        if (r.status === 429 || r.status >= 500) {
          const ms = Math.max(Number(r.headers.get("retry-after")) * 1000 || 0, 1500 * 2 ** attempt) * (1 + Math.random() / 2);
          if (now() + ms < until - 25_000) { await r.body?.cancel(); await sleep(ms); continue; }
        }
        throw new ModelError(`model ${r.status}: ${(await r.text().catch(() => "")).slice(0, 200)}`, { status: r.status, retryable: r.status === 429 || r.status >= 500, uncertain: false });
      }
    },
  };
}

// ---- Budget metering ----

export type DenialReason = Extract<Reservation, { ok: false }>["reason"];

/** A reservation was refused. The stage must not make the call; the worker asks the run to stop. */
export class BudgetDenied extends Error {
  reason: DenialReason;
  constructor(reason: DenialReason) {
    super(`reservation denied: ${reason}`);
    this.name = "BudgetDenied";
    this.reason = reason;
  }
}

/** Prices from RH_PRICE_<SMALL|BIG>_<IN|OUT> (USD per million tokens), else the defaults in pricing.ts. */
export function pricesFromEnv(env: (key: string) => string | undefined): Prices {
  const one = (size: ModelSize, dir: "IN" | "OUT", fallback: number) => {
    const v = Number(env(`RH_PRICE_${size.toUpperCase()}_${dir}`));
    return Number.isFinite(v) && v > 0 ? Math.round(v * 1_000_000) : fallback;
  };
  const p = (size: ModelSize): ModelPrice => ({
    input_per_mtok_micros: one(size, "IN", DEFAULT_PRICES[size].input_per_mtok_micros),
    output_per_mtok_micros: one(size, "OUT", DEFAULT_PRICES[size].output_per_mtok_micros),
  });
  return { small: p("small"), big: p("big") };
}

/**
 * Wrap a model client so every call reserves its worst-case cost first and settles afterwards:
 * actual usage on an answer (even an unusable one), `uncertain` when the answer was lost,
 * `released` when the provider refused cleanly. A denied reservation throws BudgetDenied and no call is made.
 */
export function metered(model: ModelClient, store: RunStore, fence: Fence, prices: Prices = DEFAULT_PRICES): ModelClient {
  return {
    models: model.models,
    async call<T = Json>(c: ModelCall): Promise<ModelResult<T>> {
      const price = prices[c.size];
      const maxOut = c.maxOutputTokens ?? MAX_OUTPUT_TOKENS[c.size];
      const chars = c.instructions.length + c.task.length + JSON.stringify(c.schema).length;
      const res = await store.reserve(fence, { kind: "model", micros: reserveMicros(price, chars, maxOut), model: model.models[c.size], label: c.label });
      if (!res.ok) throw new BudgetDenied(res.reason);
      let out: ModelResult<T>;
      try {
        out = await model.call<T>({ ...c, maxOutputTokens: maxOut });
      } catch (e) {
        if (e instanceof ModelError && e.usage) {
          await store.settle(res.reservation_id, { micros: actualMicros(price, e.usage.input_tokens, e.usage.output_tokens), input_tokens: e.usage.input_tokens, output_tokens: e.usage.output_tokens });
        } else if (e instanceof ModelError && !e.uncertain) {
          await store.settle(res.reservation_id, { released: true });
        } else {
          await store.settle(res.reservation_id, { uncertain: true });
        }
        throw e;
      }
      await store.settle(res.reservation_id, { micros: actualMicros(price, out.usage.input_tokens, out.usage.output_tokens), input_tokens: out.usage.input_tokens, output_tokens: out.usage.output_tokens });
      return out;
    },
  };
}

/** Searches are free but counted against max_searches, so each one is admitted like a call. */
export async function reserveSearch(store: RunStore, fence: Fence, label: string): Promise<number> {
  const res = await store.reserve(fence, { kind: "search", micros: 0, model: null, label });
  if (!res.ok) throw new BudgetDenied(res.reason);
  return res.reservation_id;
}
