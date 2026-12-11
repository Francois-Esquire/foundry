import type { Authorization } from "@foundry/authorization";
import type {
  AgentModel,
  HarnessPermissionCallback,
  HarnessPermissionProfile,
  ModelRoute,
} from "@foundry/core/agents";
import { routeOf } from "@foundry/core/agents";
import type { JsonValue } from "@foundry/lib/json";
import type { GenerateTextResult, Output, StreamTextResult, ToolSet } from "ai";
import { createMemoryAuthorization } from "../authorization/authorization";
import type { SessionStore } from "../store";
import type { HarnessAuthoritySettings } from "./harness-session";
import type {
  LoopAgentCallParameters,
  LoopAgentSettings,
  LoopAgentStreamParameters,
  TurnContext,
} from "./loop-agent";
import { LoopAgent } from "./loop-agent";
import type { ApprovalHook } from "./permission";
import { createHarnessPermission } from "./permission";
import { createProfileReconciler } from "./permission-profile";
import { bindDeniedReasonReader, type StreamPart } from "./stream-transform";
import {
  attachTurnPermitState,
  compileTools,
  createTurnPermitState,
  withToolCallRegistration,
} from "./tool-compiler";

const DEFAULT_AGENT_ID = "agent";

const DEFAULT_AGENT_PROFILE: HarnessPermissionProfile = {
  allowedTools: [],
  disallowedTools: [],
  maxSteps: 20,
  mode: "attended",
  unresolved: "ask",
};

export type AgentHarnessSettings = Omit<
  LoopAgentSettings,
  "toolApproval" | "toolsContext"
> & {
  agentGeneration?: number;
  agentId?: string;
  approvalHook?: ApprovalHook;
  authoritySessionId?: string;
  authorization?: Authorization;
  onApprovalRequest?: HarnessAuthoritySettings["onApprovalRequest"];
  permission?: HarnessPermissionCallback;
  principalAttributes?: Readonly<Record<string, JsonValue>>;
  profile?: HarnessPermissionProfile;
  sessionId?: string;
  skipProfileGrants?: boolean;
  store?: SessionStore;
  toolsContext?: Record<string, unknown>;
};

export interface AgentHarnessStream<OUTPUT extends Output.Output = never> {
  readonly parts: AsyncIterable<StreamPart>;
  readonly result: StreamTextResult<ToolSet, Record<string, unknown>, OUTPUT>;
}

export class AgentHarness {
  readonly agent: LoopAgent;
  readonly model: AgentModel;
  readonly route: ModelRoute;
  readonly authorization: Authorization;
  readonly agentId: string;
  readonly agentGeneration?: number;
  readonly sessionId: string;
  readonly #registrationFor: ReturnType<typeof compileTools>["registrationFor"];
  readonly #releasePendingPermits: ReturnType<
    typeof compileTools
  >["releasePendingPermits"];
  readonly #deniedCalls = new Map<string, string>();
  #activeStreams = 0;
  readonly #toolsContext: Record<string, unknown>;

  constructor(settings: AgentHarnessSettings, context?: TurnContext) {
    const {
      tools,
      authorization,
      authoritySessionId,
      agentId,
      agentGeneration,
      approvalHook,
      onApprovalRequest,
      principalAttributes,
      profile,
      sessionId,
      skipProfileGrants,
      store,
      toolsContext,
      permission,
      ...rest
    } = settings;

    this.model = settings.model;
    this.route = routeOf(settings.model);
    this.authorization = authorization ?? createMemoryAuthorization();
    this.agentId = agentId ?? DEFAULT_AGENT_ID;
    this.agentGeneration = agentGeneration;
    this.sessionId = sessionId || context?.sessionId || crypto.randomUUID();

    const { ensureProfile, resolvedPermission } = resolveCheckpoint({
      agentGeneration,
      agentId: this.agentId,
      approvalHook,
      authoritySessionId,
      authorization: this.authorization,
      onApprovalRequest,
      permission,
      principalAttributes,
      profile,
      skipProfileGrants,
      store,
    });

    const compiled = compileTools(tools ?? {}, {
      agentGeneration,
      agentId: this.agentId,
      authoritySessionId,
      authorization: this.authorization,
      ...(ensureProfile === undefined ? {} : { ensureProfile }),
      onDenied: (toolCallId, reason) => {
        this.#deniedCalls.set(toolCallId, reason);
      },
      ...(resolvedPermission === undefined
        ? {}
        : { permission: resolvedPermission }),
      ...(principalAttributes === undefined ? {} : { principalAttributes }),
      sessionId: this.sessionId,
    });
    this.#registrationFor = compiled.registrationFor;
    this.#releasePendingPermits = compiled.releasePendingPermits;

    this.#toolsContext = toolsContext ?? {};

    const agentSettings: LoopAgentSettings = {
      ...rest,
      toolApproval: compiled.toolApproval,
      tools: compiled.tools,
    };
    (agentSettings as { toolsContext?: Record<string, unknown> }).toolsContext =
      Object.fromEntries(
        Object.keys(compiled.tools).map((name) => [name, this.#toolsContext])
      );

    this.agent = new LoopAgent(agentSettings, { sessionId: this.sessionId });
  }

  async stream<OUTPUT extends Output.Output = never>(
    opts: LoopAgentStreamParameters<OUTPUT>
  ): Promise<AgentHarnessStream<OUTPUT>> {
    const turnController = new AbortController();
    const turnSignal = opts.abortSignal
      ? AbortSignal.any([turnController.signal, opts.abortSignal])
      : turnController.signal;
    const turnState = createTurnPermitState(turnSignal);
    const releaseTurn = () => {
      this.#releasePendingPermits(turnState.toolCallIds);
      turnState.toolCallIds.clear();
    };
    turnSignal.addEventListener("abort", releaseTurn, { once: true });
    this.#activeStreams += 1;
    let streamCleaned = false;
    const cleanup = () => {
      turnState.ended = true;
      turnSignal.removeEventListener("abort", releaseTurn);
      releaseTurn();
      if (!streamCleaned) {
        streamCleaned = true;
        this.#activeStreams = Math.max(0, this.#activeStreams - 1);
        if (this.#activeStreams === 0) {
          this.#deniedCalls.clear();
        }
      }
    };

    let result: StreamTextResult<ToolSet, Record<string, unknown>, OUTPUT>;
    try {
      result = await this.agent.stream({
        ...opts,
        abortSignal: turnSignal,
        onEnd: async (event) => {
          cleanup();
          await opts.onEnd?.(event);
        },
        onStepEnd: async (event) => {
          releaseTurn();
          await opts.onStepEnd?.(event);
        },
        runtimeContext: attachTurnPermitState(opts.runtimeContext, turnState),
      });
    } catch (error) {
      cleanup();
      throw error;
    }

    const parts = bindDeniedReasonReader(
      withStreamCleanup(
        withToolCallRegistration(result.stream, this.#registrationFor, {
          experimentalContext: this.#toolsContext,
          messages: opts.messages ?? [],
        }),
        () => {
          turnController.abort(new Error("Agent stream cancelled."));
        },
        cleanup
      ),
      (toolCallId) => {
        const reason = this.#deniedCalls.get(toolCallId);
        if (reason !== undefined) {
          this.#deniedCalls.delete(toolCallId);
        }
        return reason;
      }
    );

    return {
      parts,
      result,
    };
  }

  async generate<OUTPUT extends Output.Output = never>(
    opts: LoopAgentCallParameters<OUTPUT>
  ): Promise<GenerateTextResult<ToolSet, Record<string, unknown>, OUTPUT>> {
    const turnState = createTurnPermitState(opts.abortSignal);
    const releaseTurn = () => {
      this.#releasePendingPermits(turnState.toolCallIds);
      turnState.toolCallIds.clear();
    };
    opts.abortSignal?.addEventListener("abort", releaseTurn, { once: true });
    try {
      return await this.agent.generate({
        ...opts,
        onStepEnd: async (event) => {
          releaseTurn();
          await opts.onStepEnd?.(event);
        },
        runtimeContext: attachTurnPermitState(opts.runtimeContext, turnState),
      });
    } finally {
      turnState.ended = true;
      opts.abortSignal?.removeEventListener("abort", releaseTurn);
      releaseTurn();
    }
  }
}

async function* withStreamCleanup<T>(
  source: AsyncIterable<T>,
  onCancel: () => void,
  cleanup: () => void
): AsyncIterable<T> {
  let completed = false;
  try {
    for await (const item of source) {
      yield item;
    }
    completed = true;
  } finally {
    if (!completed) {
      onCancel();
    }
    cleanup();
  }
}

interface ResolveCheckpointInput {
  readonly agentGeneration?: number;
  readonly agentId: string;
  readonly approvalHook?: ApprovalHook;
  readonly authoritySessionId?: string;
  readonly authorization: Authorization;
  readonly onApprovalRequest?: HarnessAuthoritySettings["onApprovalRequest"];
  readonly permission?: HarnessPermissionCallback;
  readonly principalAttributes?: Readonly<Record<string, JsonValue>>;
  readonly profile?: HarnessPermissionProfile;
  readonly skipProfileGrants?: boolean;
  readonly store?: SessionStore;
}

function resolveCheckpoint(input: ResolveCheckpointInput): {
  readonly ensureProfile?: (authoritySessionId: string) => Promise<void>;
  readonly resolvedPermission?: HarnessPermissionCallback;
} {
  if (input.permission !== undefined && input.approvalHook !== undefined) {
    throw new Error("Cannot specify both permission and approvalHook.");
  }
  const needsCheckpoint =
    input.permission === undefined &&
    (input.profile !== undefined ||
      input.approvalHook !== undefined ||
      input.onApprovalRequest !== undefined ||
      input.principalAttributes !== undefined ||
      input.skipProfileGrants !== undefined);
  const resolvedProfile =
    input.profile ?? (needsCheckpoint ? DEFAULT_AGENT_PROFILE : undefined);
  if (resolvedProfile === undefined) {
    return { resolvedPermission: input.permission };
  }
  const ensureProfile = createProfileReconciler({
    agentGeneration: input.agentGeneration,
    agentId: input.agentId,
    authorization: input.authorization,
    profile: resolvedProfile,
    skipProfileGrants: input.skipProfileGrants,
  });
  const resolvedPermission =
    input.permission ??
    createHarnessPermission({
      agentGeneration: input.agentGeneration,
      agentId: input.agentId,
      ...(input.approvalHook === undefined
        ? {}
        : { approvalHook: input.approvalHook }),
      ...(input.authoritySessionId === undefined
        ? {}
        : { authoritySessionId: input.authoritySessionId }),
      authorization: input.authorization,
      ...(input.onApprovalRequest === undefined
        ? {}
        : { onApprovalRequest: input.onApprovalRequest }),
      ...(input.principalAttributes === undefined
        ? {}
        : { principalAttributes: input.principalAttributes }),
      profile: resolvedProfile,
      ...(input.skipProfileGrants === undefined
        ? {}
        : { skipProfileGrants: input.skipProfileGrants }),
      ...(input.store === undefined ? {} : { store: input.store }),
    });
  return { ensureProfile, resolvedPermission };
}
