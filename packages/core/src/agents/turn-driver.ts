import type { Output, TextStreamPart, ToolSet } from "ai";
import type {
  HarnessActivity,
  HarnessActivityEvent,
  HarnessActivityObservationOptions,
  HarnessActivityPopulationSnapshot,
  HarnessToolEvent,
} from "./activity";
import type { ToolSource } from "./capability";
import type {
  HarnessPermissionCallback,
  HarnessPermissionProfile,
  RuntimeMode,
} from "./permission";
import type {
  DeferredQuestionRequest,
  HarnessQuestionCallback,
} from "./question";
import type {
  AgentApprovalRequest,
  SessionInput,
  ToolProvenance,
} from "./session-part";

export interface HarnessCapabilities {
  deferredApprovals?: boolean;
  deferredQuestions?: boolean;
  detach?: boolean;
  enforcesApprovalHook?: boolean;
  interruption: boolean;
  nativeAutoReview?: boolean;
  nativeCodingTools?: boolean;
  nativeQuestions?: boolean;
  nativeTools?: readonly string[];
  resume?: boolean;
  steering: boolean;
  structuredOutput?: boolean;
  supportedRuntimeModes?: readonly RuntimeMode[];
}

export type HarnessPolicyTarget =
  | { readonly kind: "any" }
  | { readonly kind: "exact"; readonly value: string }
  | { readonly kind: "prefix"; readonly value: string }
  | { readonly kind: "in"; readonly values: readonly string[] };

export interface HarnessPolicyScope {
  readonly action: string;
  readonly source?: ToolSource;
  readonly target: HarnessPolicyTarget;
  readonly tool?: string;
}

export interface HarnessPolicyRestriction {
  readonly id?: string;
  readonly kind: "deny" | "require-direct-grant";
  readonly reason: string;
  readonly scope: HarnessPolicyScope;
}

export interface HarnessPolicyPreflightContext {
  readonly attachedHostTools?: readonly string[];
  readonly hasCallerApprovalHook: boolean;
  readonly profile: HarnessPermissionProfile;
  readonly restrictionsAffecting: (
    scopes: readonly HarnessPolicyScope[]
  ) => Promise<readonly HarnessPolicyRestriction[]>;
}

export type HarnessResponseFormat = Extract<
  Awaited<Output.Output["responseFormat"]>,
  { type: "json" }
>;

type SdkStreamPart = TextStreamPart<ToolSet>;

type RegisteredToolCallPart = Extract<SdkStreamPart, { type: "tool-call" }> & {
  provenance?: ToolProvenance;
};

type RegisteredApprovalRequestPart = Extract<
  SdkStreamPart,
  { type: "tool-approval-request" }
> &
  Partial<
    Pick<AgentApprovalRequest, "agentGeneration" | "agentId" | "capability">
  >;

type FinishPart = Extract<SdkStreamPart, { type: "finish" }> & {
  providerMetadata?: Record<string, Record<string, unknown>>;
};

export type HarnessStreamPart =
  | { type: "harness-activity"; event: HarnessActivityEvent }
  | { type: "harness-tool"; event: HarnessToolEvent }
  | ({ type: "harness-approval-request" } & AgentApprovalRequest)
  | ({ type: "harness-question-request" } & DeferredQuestionRequest);

export type StreamPart =
  | Exclude<
      SdkStreamPart,
      { type: "finish" | "tool-call" | "tool-approval-request" }
    >
  | FinishPart
  | RegisteredToolCallPart
  | RegisteredApprovalRequestPart
  | HarnessStreamPart;

export interface HarnessTurnDriver {
  assertPolicyEnforceable?: (
    context: HarnessPolicyPreflightContext
  ) => Promise<void> | void;
  capabilities: HarnessCapabilities;
  close?: () => Promise<void>;
  detach?: () => Promise<void>;
  id: string;
  interrupt?: () => Promise<void>;
  run(options: {
    agentGeneration?: number;
    input: SessionInput;
    sessionId: string;
    nativeSessionId?: string;
    signal: AbortSignal;
    profile: HarnessPermissionProfile;
    permission: HarnessPermissionCallback;
    question: HarnessQuestionCallback;
    tools?: ToolSet;
    onActivity: (
      activity: HarnessActivity,
      options?: HarnessActivityObservationOptions
    ) => Promise<void>;
    onActivitySnapshot?: (
      snapshot: HarnessActivityPopulationSnapshot
    ) => Promise<void>;
    onToolEvent: (event: HarnessToolEvent) => Promise<void>;
    onSessionId: (nativeSessionId: string) => Promise<void>;
    responseFormat?: HarnessResponseFormat;
  }): Promise<AsyncIterable<StreamPart>>;
  steer?: (input: string) => Promise<void>;
  stopActivity?: (id: string) => Promise<void>;
}
