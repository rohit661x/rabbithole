// @rabbithole/sdk: give your agent a research lab.
//
//   const rh = new Rabbithole({ apiKey: process.env.RABBITHOLE_API_KEY });
//   const run = await rh.runs.create({ question: "..." });
//   const { report } = await rh.runs.waitForResult(run.run_id);
export {
  type ApiKeyInfo,
  type CreatedKey,
  type CreateOptions,
  DEFAULT_BASE_URL,
  Keys,
  newIdempotencyKey,
  Rabbithole,
  type RabbitholeOptions,
  type RunResult,
  Runs,
  SDK_VERSION,
  type WaitOptions,
  type WaitResult,
} from "./client.ts";
export { RabbitholeError, type RabbitholeErrorInit, type SdkErrorCode } from "./errors.ts";

// The contract, re-exported so callers need one import.
export type {
  AcceptResponse,
  ApiError,
  ApiErrorBody,
  Candidate,
  ClientKind,
  Criterion,
  CriterionResult,
  EffectiveLimits,
  ErrorCode,
  EventPage,
  EventType,
  EvidenceLink,
  ExecutionStatus,
  NormalizedRequest,
  Phase,
  ProposedTest,
  Report,
  ReportCompleteness,
  ResearchOutcome,
  ResearchRequest,
  RunEvent,
  RunList,
  RunListItem,
  RunView,
  Source,
  SourceId,
  StopReason,
  StrategyVersion,
  UsageSnapshot,
} from "../../contracts/src/index.ts";
export {
  ERROR_CODES,
  EXECUTION_STATUSES,
  isTerminal,
  LIMITS,
  renderReportMarkdown,
  SOURCES,
  STANDARD_LIMITATIONS,
  validateRequest,
} from "../../contracts/src/index.ts";
