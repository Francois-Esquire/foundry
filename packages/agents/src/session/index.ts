// biome-ignore-all lint/performance/noBarrelFile: This is the exported @foundry/agents/session public API.

export { SessionExpiredError } from "@foundry/core/agents";
export {
  MessageNotFoundError,
  SESSION_ERROR_CODES,
  SessionConflictError,
  SessionError,
  type SessionErrorCode,
  SessionNotFoundError,
  SessionRevisionError,
  SessionValidationError,
} from "../errors";
export type {
  HarnessToolOutcome,
  MessageMetadata,
  MessageStatus,
  SessionChangeEvent,
  SessionMessage,
  SessionPart,
  SessionRecord,
  SessionRole,
  SessionStatus,
  SessionUsage,
  ToolProvenance,
  ToolResultSessionPart,
  ToolResultStatus,
} from "../schema";
export { toolResultStatus } from "../schema";
export type { HarnessSessionPart, NativeSessionBinding } from "./bindings";
export { NativeSessionBindings } from "./bindings";
export type {
  CompactionOptions,
  ModelSummarizerOptions,
  Summarizer,
} from "./compactor";
export {
  compact,
  createModelSummarizer,
  maybeCompact,
  renderTranscript,
  selectMarker,
} from "./compactor";
export {
  MESSAGE_STATUSES,
  SESSION_ROLES,
  SESSION_STATUSES,
} from "./constants";
export { toModelMessages } from "./converter";
export type {
  AgentApprovalRequest,
  AgentApprovalResponse,
  SessionEvent,
  SessionInput,
  SessionStream,
  SessionTurnOutcome,
  StreamHandlers,
  ToolCallResult,
  ToolResultSessionEvent,
  TurnCall,
  TurnEnding,
} from "./events";
export type { RawMessageMetadata, RawUsage } from "./metadata";
export { normalizeMessageMetadata } from "./metadata";
export type {
  CreateMessageInput,
  CreateSessionInput,
  MessageMetadataPatch,
  SessionsOptions,
  SummarizeInput,
  SummarizeResult,
  UpdateMessageInput,
  UpdateSessionInput,
} from "./sessions";
export { foldSet, messagesToSummarize, Sessions } from "./sessions";
