// biome-ignore-all lint/performance/noBarrelFile: This is the exported @foundry/agents/harness public API.
export type {
  AgentModel,
  DeferredQuestionRequest,
  HarnessActivity,
  HarnessActivityEvent,
  HarnessActivityObservationOptions,
  HarnessActivityPopulationSnapshot,
  HarnessActivityStop,
  HarnessCapabilities,
  HarnessPermissionCallback,
  HarnessPermissionProfile,
  HarnessPermissionRequest,
  HarnessPermissionResult,
  HarnessPolicyPreflightContext,
  HarnessPolicyRestriction,
  HarnessPolicyScope,
  HarnessPolicyTarget,
  HarnessQuestion,
  HarnessQuestionCallback,
  HarnessQuestionRequest,
  HarnessQuestionResult,
  HarnessResponseFormat,
  HarnessToolEvent,
  HarnessToolOutcome,
  HarnessTurnDriver,
  ModelLimits,
  ModelRoute,
  ObserveTurn,
  ResolveRuntimeModeOptions,
  RuntimeMode,
  ToolResultSessionPart,
  ToolResultStatus,
  TurnObservation,
} from "@foundry/core/agents";
export {
  RUNTIME_MODES,
  resolveRuntimeMode,
  SessionExpiredError,
  validateHarnessProfile,
} from "@foundry/core/agents";
export {
  harnessActivityEventSchema,
  harnessActivitySchema,
  harnessActivityStopSchema,
  toolResultStatus,
} from "../schema";
export type {
  HarnessActivityRecorder,
  RecordHarnessActivityOptions,
} from "./activity";
export {
  createHarnessActivityRecorder,
  reduceHarnessActivities,
} from "./activity";
export type { AgentHarnessSettings } from "./agent-harness";
export { AgentHarness } from "./agent-harness";
export type { BuiltinCodingSettings } from "./builtin-coding";
export {
  CODING_INSTRUCTIONS,
  createBuiltinCodingHarness,
} from "./builtin-coding";
export { composeTools } from "./compose-tools";
export { createDriverSession } from "./driver-session";
export type { EventQueue, EventQueueOptions } from "./event-queue";
export { createEventQueue } from "./event-queue";
export type { HarnessHandoffOptions } from "./handoff";
export {
  buildHarnessHandoff,
  DEFAULT_HANDOFF_MAX_BYTES,
  prependHandoffToInput,
} from "./handoff";
export type {
  DriverSessionSettings,
  HarnessAuthoritySettings,
  HarnessSession,
  SessionActivity,
  SessionExpiredContext,
} from "./harness-session";
export type {
  LoopAgent,
  SmoothStreamSettings,
  TurnCallSettings,
  TurnContext,
  TurnSettings,
} from "./loop-agent";
export type {
  ExternalizePartContext,
  PartPolicy,
  ToolSessionPart,
} from "./part-policy";
export type {
  ApprovalContext,
  ApprovalHook,
  ApprovalHookResult,
  HarnessPermissionSettings,
} from "./permission";
export {
  composeApprovalHooks,
  createHarnessPermission,
  resolveHarnessApproval,
} from "./permission";
export type {
  CompiledHarnessProfile,
  CompileHarnessProfileOptions,
} from "./permission-profile";
export {
  applyHarnessProfile,
  compileHarnessProfile,
  compileHarnessRule,
  createDefaultHarnessProfile,
  DEFAULT_ALLOWED_SKILL_TOOLS,
} from "./permission-profile";
export type { DriverPolicyCheckOptions } from "./policy";
export { assertDriverEnforceable } from "./policy";
export type {
  HarnessQuestionToolSettings,
  ResolveHarnessQuestionSettings,
} from "./question";
export {
  createHarnessQuestionTool,
  isDeferredQuestionResult,
  isHarnessQuestionTool,
  resolveHarnessQuestion,
} from "./question";
export {
  redactHarnessDetail,
  redactHarnessSummary,
  summarizeHarnessInput,
} from "./redact";
export type {
  CompactionSettings,
  SessionHarnessSettings,
  TurnOptions,
} from "./session-harness";
export { SessionHarness } from "./session-harness";
export type {
  HarnessStreamPart,
  StreamPart,
  StreamSource,
  TransformOptions,
} from "./stream-transform";
export { transformStream } from "./stream-transform";
export type { CompiledTools, ToolAccessRequestArgs } from "./tool-compiler";
export {
  compileTools,
  deriveInvocationId,
  registerToolCall,
  toolAccessRequest,
} from "./tool-compiler";
export type {
  AgentInvocationContext,
  RegisteredToolCall,
  ToolEffectLocation,
  ToolMeta,
} from "./tool-registration";
export {
  metaOf,
  TOOL_META,
  tagTool,
  tagTools,
} from "./tool-registration";
export type { TurnLease, TurnLeaseHandle } from "./turn-gate";
