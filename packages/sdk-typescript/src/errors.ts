import { type ApiError, type ErrorCode, isRetryable } from "../../contracts/src/index.ts";

/** API error codes plus the ones only a client can observe. */
export type SdkErrorCode =
  | ErrorCode
  | "network_error" // the request never got an HTTP answer (DNS, TLS, connection reset, offline)
  | "request_timeout" // one HTTP request took longer than timeoutMs
  | "wait_timeout" // waitForResult gave up waiting; the run carries on
  | "aborted" // the caller's AbortSignal fired
  | "invalid_response"; // the server answered with something that is not the documented shape

export interface RabbitholeErrorInit {
  code: SdkErrorCode;
  message: string;
  status?: number | null;
  retryable?: boolean;
  details?: Record<string, unknown>;
  runId?: string;
  idempotencyKey?: string;
  cause?: unknown;
}

/**
 * Every failure the SDK reports. `code` is stable and machine-readable; `status` is the HTTP status
 * (null when there was no HTTP answer). `runId` is set whenever the error concerns a known run, so a
 * caller can always resume; `idempotencyKey` is set on create failures, so a caller can retry safely.
 */
export class RabbitholeError extends Error {
  readonly code: SdkErrorCode;
  readonly status: number | null;
  readonly retryable: boolean;
  readonly details: Record<string, unknown>;
  runId?: string;
  idempotencyKey?: string;

  constructor(init: RabbitholeErrorInit) {
    super(init.message, init.cause === undefined ? undefined : { cause: init.cause });
    this.name = "RabbitholeError";
    this.code = init.code;
    this.status = init.status ?? null;
    this.retryable = init.retryable ?? false;
    this.details = init.details ?? {};
    if (init.runId) this.runId = init.runId;
    if (init.idempotencyKey) this.idempotencyKey = init.idempotencyKey;
  }

  static fromApi(e: ApiError, status: number): RabbitholeError {
    return new RabbitholeError({ code: e.code, message: e.message, status, retryable: e.retryable, details: e.details });
  }
}

const STATUS_CODE: Record<number, ErrorCode> = { 400: "invalid_request", 401: "unauthorized", 402: "quota_exceeded", 404: "not_found", 409: "idempotency_conflict", 422: "unsupported_constraint", 429: "rate_limited" };

/** For answers without our error body (a gateway page, an empty 502). */
export function errorFromStatus(status: number, text: string): RabbitholeError {
  const code: ErrorCode = STATUS_CODE[status] ?? (status === 500 ? "internal_error" : status >= 500 ? "service_busy" : "invalid_request");
  return new RabbitholeError({ code, message: `HTTP ${status}${text ? `: ${text.slice(0, 200)}` : ""}`, status, retryable: isRetryable(code) });
}
