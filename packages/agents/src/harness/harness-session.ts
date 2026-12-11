import type { Authorization } from "@foundry/authorization";
import type {
  DeferredQuestionRequest,
  HarnessActivityEvent,
  HarnessCapabilities,
  HarnessPermissionProfile,
  HarnessQuestionCallback,
  HarnessToolEvent,
  ModelRoute,
  SessionExpiredError,
} from "@foundry/core/agents";
import type { JsonValue } from "@foundry/lib/json";
import type { Output, ToolSet } from "ai";
import type { ApprovalResolution } from "../authorization/authorization";
import type { SessionMessage } from "../schema";
import type {
  AgentApprovalRequest,
  SessionInput,
  SessionStream,
} from "../session/events";
import type { SessionStore } from "../store";
import type { PartPolicy } from "./part-policy";
import type { ApprovalHook } from "./permission";
import type { TurnOptions } from "./session-harness";
import type { TurnLease } from "./turn-gate";

export type SessionActivity = "idle" | "running" | "closed";

export interface HarnessSession {
  readonly activity?: SessionActivity;
  readonly capabilities: HarnessCapabilities;
  close?(): Promise<void>;
  detach?(): Promise<void>;
  generate<OUTPUT extends Output.Output = never>(
    input: SessionInput,
    options?: TurnOptions<OUTPUT>
  ): Promise<SessionMessage>;
  interrupt(): Promise<void>;
  readonly route: ModelRoute;
  readonly sessionId: string;
  steer(input: string): Promise<void>;
  stopActivity?(id: string): Promise<void>;
  readonly store: SessionStore;
  stream<OUTPUT extends Output.Output = never>(
    input: SessionInput,
    options?: TurnOptions<OUTPUT>
  ): SessionStream<OUTPUT>;
}

export interface SessionExpiredContext {
  readonly driverId: string;
  readonly error: SessionExpiredError;
  readonly nativeSessionId: string;
  readonly sessionId: string;
}

export interface HarnessAuthoritySettings {
  agentGeneration?: number;
  agentId: string;
  approvalHook?: ApprovalHook;
  approve?: (
    request: AgentApprovalRequest & {
      inputSummary?: string;
      sessionId: string;
      signal: AbortSignal;
      title?: string;
      suggestions?: unknown;
    }
  ) => Promise<ApprovalResolution>;
  authoritySessionId?: string;
  authorization: Authorization;
  onApprovalRequest?: (
    request: AgentApprovalRequest & {
      sessionId: string;
      approvalMode: "live" | "deferred";
    }
  ) => void | Promise<void>;
  principalAttributes?: Readonly<Record<string, JsonValue>>;
  profile: HarnessPermissionProfile;
  skipProfileGrants?: boolean;
  store: SessionStore;
}

export interface DriverSessionSettings
  extends HarnessAuthoritySettings,
    PartPolicy {
  allowLegacySessionBindingFallback?: boolean;
  clock?: () => number;
  handoffMaxBytes?: number;
  maxBuffer?: number;
  model: ModelRoute;
  onActivity?: (event: HarnessActivityEvent) => void | Promise<void>;
  onQuestionRequest?: (
    request: DeferredQuestionRequest
  ) => void | Promise<void>;
  onSessionExpired?: (
    context: SessionExpiredContext
  ) => SessionInput | undefined | Promise<SessionInput | undefined>;
  onToolEvent?: (event: HarnessToolEvent) => void;
  parentActivityId?: string;
  providerInstanceId?: string;
  question?: HarnessQuestionCallback;
  questionMode?: "live" | "deferred";
  recoverExpiredSession?: boolean;
  sessionId?: string;
  tools?: ToolSet;
  turnBudgetMs?: number;
  turnLease?: TurnLease;
}
