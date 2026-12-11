// Limits for the controlled alpha. A request may ask for less than the maximum, never more.
// Money is carried as a decimal string in the API ("0.50") and as integer micro-dollars inside the service.

export const LIMITS = {
  max_cost_usd: { min: "0.05", default: "0.50", max: "2.00" },
  max_duration_seconds: { min: 60, default: 600, max: 1800 },
  max_cycles: { min: 1, default: 2, max: 3 },
  max_searches: { min: 4, default: 24, max: 40 },
} as const;

// Whole-service guards. The database holds the live values; these are the defaults it is seeded with.
export const SERVICE_DEFAULTS = {
  workspace_daily_usd: "2.00", // per workspace per UTC day
  global_daily_usd: "15.00", // across every workspace per UTC day
  max_active_runs_per_workspace: 2,
  idempotency_retention_hours: 72,
  max_job_attempts: 3,
  lease_seconds: 150, // an Edge Function invocation is cut off well before this
} as const;

export const toMicros = (usd: unknown): number => {
  if (typeof usd === "number" && !Number.isFinite(usd)) return NaN;
  if (typeof usd !== "number" && typeof usd !== "string") return NaN;
  const s = typeof usd === "number" ? usd.toFixed(6) : usd.trim();
  if (!/^\d+(\.\d{1,6})?$/.test(s)) return NaN;
  const [whole, frac = ""] = s.split(".");
  return Number(whole) * 1_000_000 + Number((frac + "000000").slice(0, 6));
};
export const fromMicros = (micros: number): string => (micros / 1_000_000).toFixed(2);
