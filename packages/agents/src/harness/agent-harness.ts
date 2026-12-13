import type { Authorization } from "@foundry/authorization";
import type {
  AgentModel,
  HarnessPermissionProfile,
  ModelRoute,
} from "@foundry/core/agents";
import { routeOf, validateHarnessProfile } from "@foundry/core/agents";
import type { JsonValue } from "@foundry/lib/json";
import type { GenerateTextResult, Output, StreamTextResult, ToolSet } from "ai";
import { createMemoryAuthorization } from "../authorization/authorization";
import type { SessionStore } from "../store";
import type { ApprovalHook, ResumedApproval } from "./approvals";
import { createDenialLog, type DenialLog } from "./denials";
import type { HarnessAuthoritySettings } from "./harness-session";
import type {
  LoopAgentCallParameters,
  LoopAgentSettings,
  LoopAgentStreamParameters,
  TurnContext,
} from "./loop-agent";
import { LoopAgent } from "./loop-agent";
import { applyHarnessProfile } from "./permission-profile";
import type { StreamPart } from "./stream-transform";
import {
  attachTurnPermitState,
  compileTools,
  createTurnPermitState,
  normalizeGenerateApprovals,
  normalizeStreamResult,
  withToolCallRegistration,
} from "./tool-compiler";

const DEFAULT_AGENT_ID = "agent";

export const STREAM_TURN = Symbol("foundry.agents.stream-turn");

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
  parentActivityId?: string;
  principalAttributes?: Readonly<Record<string, JsonValue>>;
  profile?: HarnessPermissionProfile;
  sessionId?: string;
  skipProfileGrants?: boolean;
  store?: SessionStore;
  toolsContext?: Record<string, unknown>;
};

export interface InternalHarnessTurnOptions {
  readonly approvedToolCalls?: ReadonlyMap<string, ResumedApproval>;
  readonly denials?: DenialLog;
  readonly refusedToolCalls?: ReadonlyMap<string, string>;
  readonly skipReconcile?: boolean;
}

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
  readonly authoritySessionId: string;
  readonly sessionId: string;
  readonly #approvalSecret: string | Uint8Array | undefined;
  readonly #principalAttributes:
    | Readonly<Record<string, JsonValue>>
    | undefined;
  readonly #profile: HarnessPermissionProfile | undefined;
  readonly #skipProfileGrants: boolean;
  readonly #registrationFor: ReturnType<typeof compileTools>["registrationFor"];
  readonly #releasePendingPermits: ReturnType<
    typeof compileTools
  >["releasePendingPermits"];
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
      parentActivityId,
      principalAttributes,
      profile,
      sessionId,
      skipProfileGrants,
      store,
      toolsContext,
      ...rest
    } = settings;

    if (profile !== undefined) {
      validateHarnessProfile(profile);
    }

    this.model = settings.model;
    this.route = routeOf(settings.model);
    this.authorization = authorization ?? createMemoryAuthorization();
    this.agentId = agentId ?? DEFAULT_AGENT_ID;
    this.agentGeneration = agentGeneration;
    this.sessionId = sessionId || context?.sessionId || crypto.randomUUID();
    this.authoritySessionId = authoritySessionId ?? this.sessionId;
    this.#approvalSecret = rest.experimental_toolApprovalSecret;
    this.#principalAttributes = principalAttributes;
    this.#profile = profile;
    this.#skipProfileGrants = skipProfileGrants === true;

    const compiled = compileTools(tools ?? {}, {
      agentGeneration,
      agentId: this.agentId,
      approvalHook,
      authoritySessionId,
      authorization: this.authorization,
      onApprovalRequest,
      parentActivityId,
      principalAttributes,
      profile,
      sessionId: this.sessionId,
      store,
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

  get principalAttributes(): Readonly<Record<string, JsonValue>> | undefined {
    return this.#principalAttributes;
  }

  async reconcileProfile(): Promise<void> {
    if (this.#profile === undefined) {
      return;
    }
    await applyHarnessProfile(this.authorization, this.#profile, {
      agentGeneration: this.agentGeneration,
      agentId: this.agentId,
      includeGrants: !this.#skipProfileGrants,
      sessionId: this.authoritySessionId,
    });
  }

  stream<OUTPUT extends Output.Output = never>(
    opts: LoopAgentStreamParameters<OUTPUT>
  ): Promise<AgentHarnessStream<OUTPUT>> {
    return this[STREAM_TURN](opts);
  }

  #beginTurn(
    signal: AbortSignal | undefined,
    turn?: InternalHarnessTurnOptions
  ) {
    const turnState = createTurnPermitState({
      approvedToolCalls: turn?.approvedToolCalls,
      denials: turn?.denials ?? createDenialLog(),
      refusedToolCalls: turn?.refusedToolCalls,
      signal,
    });
    const releaseTurn = () => {
      this.#releasePendingPermits(turnState.toolCallIds);
      turnState.toolCallIds.clear();
    };
    signal?.addEventListener("abort", releaseTurn, { once: true });
    const cleanup = () => {
      turnState.ended = true;
      signal?.removeEventListener("abort", releaseTurn);
      releaseTurn();
    };
    return { cleanup, releaseTurn, turnState };
  }

  async [STREAM_TURN]<OUTPUT extends Output.Output = never>(
    opts: LoopAgentStreamParameters<OUTPUT>,
    turn?: InternalHarnessTurnOptions
  ): Promise<AgentHarnessStream<OUTPUT>> {
    if (turn?.skipReconcile !== true) {
      await this.reconcileProfile();
    }
    const turnController = new AbortController();
    const turnSignal = opts.abortSignal
      ? AbortSignal.any([turnController.signal, opts.abortSignal])
      : turnController.signal;
    const { cleanup, releaseTurn, turnState } = this.#beginTurn(
      turnSignal,
      turn
    );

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

    const parts = withStreamCleanup(
      withToolCallRegistration(
        result.stream,
        this.#registrationFor,
        {
          experimentalContext: this.#toolsContext,
          messages: opts.messages ?? [],
        },
        turnState.pendingApprovals,
        this.#approvalSecret
      ),
      () => {
        turnController.abort(new Error("Agent stream cancelled."));
      },
      cleanup
    );
    return {
      parts,
      result: normalizeStreamResult(
        result,
        turnState.pendingApprovals,
        this.#approvalSecret
      ),
    };
  }

  async generate<OUTPUT extends Output.Output = never>(
    opts: LoopAgentCallParameters<OUTPUT>
  ): Promise<GenerateTextResult<ToolSet, Record<string, unknown>, OUTPUT>> {
    await this.reconcileProfile();
    const { cleanup, releaseTurn, turnState } = this.#beginTurn(
      opts.abortSignal
    );
    try {
      const result = await this.agent.generate({
        ...opts,
        onStepEnd: async (event) => {
          releaseTurn();
          await opts.onStepEnd?.(event);
        },
        runtimeContext: attachTurnPermitState(opts.runtimeContext, turnState),
      });
      await normalizeGenerateApprovals(
        result,
        turnState.pendingApprovals,
        this.#approvalSecret
      );
      return result;
    } finally {
      cleanup();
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
