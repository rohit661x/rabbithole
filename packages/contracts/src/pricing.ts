// Prices used to reserve budget before each paid call and to report usage, versioned so a report
// can say which table it used. Defaults are OpenAI's published Standard, short-context rates
// (developers.openai.com/api/docs/pricing, read 2026-12-10) for the deployed models:
// small = gpt-6.1-terra ($1 in / $5 out), big = gpt-6.2-sol ($2 in / $10 out), USD per million tokens.
// They are not a price quote: until metered billing exists, the service stays a capped alpha.

export const PRICE_VERSION = "openai-standard-2026-12-10";

export interface ModelPrice {
  input_per_mtok_micros: number; // micro-dollars per million input tokens
  output_per_mtok_micros: number;
}

// If the deployed models change, update these. A deployment may override them with RH_PRICE_<SMALL|BIG>_<IN|OUT> (USD per million tokens).
export const DEFAULT_PRICES: Record<"small" | "big", ModelPrice> = {
  small: { input_per_mtok_micros: 1_000_000, output_per_mtok_micros: 5_000_000 },
  big: { input_per_mtok_micros: 2_000_000, output_per_mtok_micros: 10_000_000 },
};

/** Worst-case cost of one call, reserved before the call is admitted. */
export function reserveMicros(price: ModelPrice, inputChars: number, maxOutputTokens: number): number {
  const inputTokens = Math.ceil(inputChars / 3) + 1500; // generous: instructions and schema overhead
  return Math.ceil((inputTokens * price.input_per_mtok_micros + maxOutputTokens * price.output_per_mtok_micros) / 1_000_000);
}

/** Actual cost of one call from the provider's reported usage. */
export function actualMicros(price: ModelPrice, inputTokens: number, outputTokens: number): number {
  return Math.ceil((inputTokens * price.input_per_mtok_micros + outputTokens * price.output_per_mtok_micros) / 1_000_000);
}
