import type { Output, TextStreamPart, ToolSet } from "ai";
import type {
  HarnessActivity,
  HarnessActivityEvent,
  HarnessActivityObservationOptions,
  HarnessActivityPopulationSnapshot,
  HarnessToolEvent,
} from "./activity";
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
  interruption: boolean;
  nativeAutoReview?: boolean;
  nativeCodingTools?: boolean;
  nativeQuestions?: boolean;
  resume?: boolean;
  steering: boolean;
  structuredOutput?: boolean;
  supportedRuntimeModes?: readonly RuntimeMode[];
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
