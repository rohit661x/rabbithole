// Machine-readable errors shared by the HTTP API, SDK, MCP server and website.
// Every error body has the same shape: { error: { code, message, retryable, details? } }.

export const ERROR_CODES = [
  "invalid_request", // the body or a parameter is malformed
  "unsupported_constraint", // well-formed, but asks for something this version cannot do
  "unauthorized", // missing or invalid credential
  "not_found", // no such run, or it belongs to another workspace (never reveal which)
  "idempotency_conflict", // same Idempotency-Key, different request
  "idempotency_expired", // the key's protection window has passed; send a new key
  "quota_exceeded", // workspace allowance or global daily allowance used up
  "rate_limited", // too many requests or too many active runs right now
  "not_ready", // the result is not available yet
  "run_terminal", // the action needs a run that is still active
  "service_busy", // temporary capacity problem
  "internal_error",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export interface ApiError {
  code: ErrorCode;
  message: string;
  retryable: boolean;
  details?: Record<string, unknown>;
}
export interface ApiErrorBody {
  error: ApiError;
}

const RETRYABLE: ReadonlySet<ErrorCode> = new Set<ErrorCode>(["rate_limited", "not_ready", "service_busy", "internal_error"]);

const STATUS: Record<ErrorCode, number> = {
  invalid_request: 400,
  unsupported_constraint: 422,
  unauthorized: 401,
  not_found: 404,
  idempotency_conflict: 409,
  idempotency_expired: 409,
  quota_exceeded: 402,
  rate_limited: 429,
  not_ready: 409,
  run_terminal: 409,
  service_busy: 503,
  internal_error: 500,
};

export function apiError(code: ErrorCode, message: string, details?: Record<string, unknown>): ApiError {
  return { code, message, retryable: RETRYABLE.has(code), ...(details ? { details } : {}) };
}
export const httpStatusFor = (code: ErrorCode): number => STATUS[code];
export const isRetryable = (code: ErrorCode): boolean => RETRYABLE.has(code);
