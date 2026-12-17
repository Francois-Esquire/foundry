import type {
  AgentApprovalRequest,
  DeferredQuestionRequest,
  HarnessActivityEvent,
  HarnessToolEvent,
  ToolResultStatus,
} from "@foundry/core/agents";
import type {
  InferGenerateOutput,
  InferStreamOutput,
  LanguageModelUsage,
  Output,
  ProviderMetadata,
  StreamTextResult,
  ToolSet,
} from "ai";
import type { SessionMessage, SessionUsage, ToolProvenance } from "../schema";

export type { AgentApprovalRequest, SessionInput } from "@foundry/core/agents";

export interface AgentApprovalResponse {
  approvalId: string;
  approved: boolean;
  reason?: string;
  scope?: "once" | "always";
}

export type SessionTurnOutcome =
  | "complete"
  | "awaiting-approval"
  | "awaiting-question"
  | "yielded"
  | "failed";

export interface ToolResultSessionEvent {
  isError?: boolean;
  output: unknown;
  preliminary?: boolean;
  reason?: string;
  status?: ToolResultStatus;
  toolCallId: string;
  type: "tool-result";
}

export type SessionEvent =
  | { type: "harness-activity"; event: HarnessActivityEvent }
  | { type: "harness-tool"; event: HarnessToolEvent }
  | ({ type: "harness-question-request" } & DeferredQuestionRequest)
  | { type: "text-delta"; delta: string }
  | { type: "reasoning-delta"; delta: string }
  | {
      type: "tool-call";
      toolCallId: string;
      name: string;
      input: unknown;
      provenance?: ToolProvenance;
    }
  | ToolResultSessionEvent
  | ({ type: "tool-approval-request" } & AgentApprovalRequest)
  | { type: "error"; error: Error }
  | { type: "finish"; message: SessionMessage; usage: SessionUsage };

export interface StreamHandlers {
  onApprovalRequest?: (event: AgentApprovalRequest) => void;
  onError?: (error: Error) => void;
  onFinish?: (event: { message: SessionMessage; usage: SessionUsage }) => void;
  onHarnessActivity?: (event: HarnessActivityEvent) => void;
  onHarnessTool?: (event: HarnessToolEvent) => void;
  onQuestionRequest?: (event: DeferredQuestionRequest) => void;
  onReasoning?: (delta: string) => void;
  onText?: (delta: string) => void;
  onToolCall?: (event: {
    toolCallId: string;
    name: string;
    input: unknown;
    provenance?: ToolProvenance;
  }) => void;
  onToolResult?: (event: Omit<ToolResultSessionEvent, "type">) => void;
}

export interface TurnCall {
  readonly providerMetadata?: ProviderMetadata;
  readonly usage: LanguageModelUsage;
}

export interface TurnEnding {
  readonly calls: readonly TurnCall[];
  readonly error?: Error;
  readonly status: "complete" | "failed" | "cancelled";
}

export interface SessionStream<OUTPUT extends Output.Output = never>
  extends AsyncIterable<SessionEvent> {
  readonly ending: Promise<TurnEnding>;
  readonly message: Promise<SessionMessage>;
  readonly outcome: Promise<SessionTurnOutcome>;
  readonly output: Promise<InferGenerateOutput<OUTPUT>>;
  readonly partialOutputStream: AsyncIterable<InferStreamOutput<OUTPUT>>;
  readonly result: Promise<
    StreamTextResult<ToolSet, Record<string, unknown>, OUTPUT> | undefined
  >;
  readonly text: Promise<string>;
  readonly usage: Promise<SessionUsage>;
}

export interface ToolCallResult {
  readonly isError?: boolean;
  readonly output: unknown;
  readonly toolCallId: string;
}
