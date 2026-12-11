import type { Authorization } from "@foundry/authorization";
import type { AgentModel, ModelRoute } from "@foundry/core/agents";
import type {
  ModelMessage,
  Output,
  ProviderMetadata,
  StopCondition,
  ToolSet,
} from "ai";
import { stepCountIs } from "ai";
import { HOST_APPROVER } from "../authorization/authorization";
import { effectiveLimit, resolveBudget } from "../contexts/budget";
import { cacheDirectivesFor, mergeProviderOptions } from "../contexts/cache";
import { estimatingCounter } from "../contexts/counter";
import type { SessionWindowOptions, WindowModel } from "../contexts/types";
import type { SessionMessage, SessionPart, SessionRole } from "../schema";
import type { Summarizer } from "../session/compactor";
import { maybeCompact } from "../session/compactor";
import {
  InvalidApprovalResponseError,
  toModelMessages,
  validateApprovalResponse,
} from "../session/converter";
import type {
  SessionInput,
  SessionStream,
  StreamHandlers,
} from "../session/events";
import { listActiveMessages } from "../session/queries";
import { Sessions } from "../session/sessions";
import type { SessionStore } from "../store";
import { MemorySessionStore } from "../store/memory";
import type { AgentHarnessSettings } from "./agent-harness";
import { AgentHarness } from "./agent-harness";
import { validateMaxBuffer } from "./event-queue";
import type { SessionActivity } from "./harness-session";
import type { LoopAgent, TurnCallSettings, TurnContext } from "./loop-agent";
import { TURN_SETTINGS } from "./loop-agent";
import type { PartPolicy } from "./part-policy";
import {
  compactPartPolicy,
  mergePartPolicy,
  resolveTurnDeadline,
} from "./part-policy";
import { grantBelongsToAgent } from "./permission";
import { isDeferredQuestionResult, isHarnessQuestionTool } from "./question";
import type { StreamSource } from "./stream-transform";
import { transformStream } from "./stream-transform";
import { deriveInvocationId } from "./tool-compiler";
import type { TurnLease } from "./turn-gate";
import { createTurnLeaseScope } from "./turn-gate";

export type SessionHarnessSettings = AgentHarnessSettings &
  PartPolicy & {
    checkpointSteps?: boolean;
    clock?: () => number;
    compaction?: CompactionSettings;
    maxBuffer?: number;
    store?: SessionStore;
    turnBudgetMs?: number;
    turnLease?: TurnLease;
  };

export interface CompactionSettings {
  keepTokens?: number;
  model?: WindowModel;
  summarizer: Summarizer;
  window?: SessionWindowOptions;
}

const DEFAULT_COMPACTION_HIGH_WATER = 0.8;

export type TurnOptions<OUTPUT extends Output.Output = never> =
  TurnCallSettings<OUTPUT> &
    StreamHandlers &
    PartPolicy & {
      deadlineMs?: number;
      maxBuffer?: number;
      signal?: AbortSignal;
      turnBudgetMs?: number;
    };

export class SessionHarness {
  readonly agent: LoopAgent;
  readonly model: AgentModel;
  readonly route: ModelRoute;
  readonly authorization: Authorization;
  readonly agentId: string;
  readonly agentGeneration?: number;
  readonly sessionId: string;
  readonly store: SessionStore;
  readonly #harness: AgentHarness;
  readonly #sessions: Sessions;
  readonly #compaction: CompactionSettings | undefined;
  readonly #checkpointSteps: boolean;
  readonly #clock: () => number;
  readonly #maxBuffer: number | undefined;
  readonly #partPolicy: PartPolicy | undefined;
  readonly #turnBudgetMs: number | undefined;
  readonly #turnLease: TurnLease | undefined;
  readonly #activeTurns = new Set<{
    readonly controller: AbortController;
    readonly done: Promise<unknown>;
  }>();
  #lifecycle: "open" | "detached" | "closed" = "open";
  #sessionReady: Promise<void> | undefined;
  readonly #baseStopWhen:
    | StopCondition<ToolSet>
    | StopCondition<ToolSet>[]
    | undefined;
  readonly #questionToolNames: ReadonlySet<string>;
  readonly #baseProviderOptions:
    | Record<string, Record<string, unknown>>
    | undefined;

  constructor(settings: SessionHarnessSettings, context?: TurnContext) {
    const {
      checkpointSteps = false,
      clock = Date.now,
      compaction,
      externalizePart,
      maxBuffer,
      maxPartBytes,
      redactToolPart,
      store = new MemorySessionStore(),
      turnBudgetMs,
      turnLease,
      ...harnessSettings
    } = settings;

    const harness = new AgentHarness(
      { ...harnessSettings, allowSystemInMessages: true, store },
      context
    );
    this.#harness = harness;
    this.agent = harness.agent;
    this.model = harness.model;
    this.route = harness.route;
    this.authorization = harness.authorization;
    this.agentId = harness.agentId;
    this.agentGeneration = harness.agentGeneration;
    this.sessionId = harness.sessionId;
    this.store = store;
    this.#sessions = new Sessions({ clock, store });
    this.#compaction = compaction;
    this.#checkpointSteps = checkpointSteps;
    this.#clock = clock;
    this.#maxBuffer = maxBuffer;
    this.#partPolicy = compactPartPolicy({
      externalizePart,
      maxPartBytes,
      redactToolPart,
    });
    this.#turnBudgetMs = turnBudgetMs;
    this.#turnLease = turnLease;
    this.#baseStopWhen = settings.stopWhen;
    this.#questionToolNames = new Set(
      Object.entries(settings.tools ?? {})
        .filter(([, tool]) => isHarnessQuestionTool(tool))
        .map(([name]) => name)
    );
    this.#baseProviderOptions = settings.providerOptions;
  }

  get activity(): SessionActivity {
    if (this.#lifecycle !== "open") {
      return "closed";
    }
    return this.#activeTurns.size > 0 ? "running" : "idle";
  }

  stream<OUTPUT extends Output.Output = never>(
    input: SessionInput,
    options: TurnOptions<OUTPUT> = {}
  ): SessionStream<OUTPUT> {
    return this.#streamTurn(input, options, false);
  }

  generate<OUTPUT extends Output.Output = never>(
    input: SessionInput,
    options: TurnOptions<OUTPUT> = {}
  ): Promise<SessionMessage> {
    return this.#streamTurn(input, options, true).message;
  }

  #streamTurn<OUTPUT extends Output.Output = never>(
    input: SessionInput,
    options: TurnOptions<OUTPUT>,
    discardEvents: boolean
  ): SessionStream<OUTPUT> {
    if (this.#lifecycle === "closed") {
      throw new Error("Session harness is closed.");
    }
    if (this.#lifecycle === "detached") {
      throw new Error("Session harness is detached.");
    }

    const turnController = new AbortController();
    const signal = options.signal
      ? AbortSignal.any([turnController.signal, options.signal])
      : turnController.signal;
    const deadlineMs = resolveTurnDeadline(
      this.#clock,
      options.deadlineMs,
      options.turnBudgetMs ?? this.#turnBudgetMs
    );
    const partPolicy = mergePartPolicy(this.#partPolicy, options);
    const maxBuffer = validateMaxBuffer(options.maxBuffer ?? this.#maxBuffer);

    let appended = false;
    let budgetYielded = false;
    let checkpointedId: string | undefined;
    const lease = createTurnLeaseScope(
      this.#turnLease,
      this.#clock,
      (error) => {
        turnController.abort(error);
      }
    );

    const started = (async () => {
      signal.throwIfAborted();
      await lease.acquire(this.sessionId, signal);
      const inputParts = normalizeInput(input);
      await this.#validateApprovalResponses(inputParts);
      await this.#ensureSession();
      lease.assertActive();
      await this.#sessions.appendMessage({
        parts: inputParts,
        role: inputRole(inputParts),
        sessionId: this.sessionId,
      });
      appended = true;
      if (!signal.aborted) {
        await this.#maybeCompact();
      }
      const history = await this.#sessions.activeMessages(this.sessionId);
      const messages = await toModelMessages(history, this.agent.tools);
      const providerOptions = this.#applyCacheDirectives(
        messages,
        options.providerOptions
      );
      const callSettings = turnSettings(options);
      const stopWhen = composeStopConditions(
        callSettings.stopWhen ?? this.#baseStopWhen,
        this.#clock,
        deadlineMs,
        this.#questionToolNames,
        () => {
          budgetYielded = true;
        }
      );

      return await this.#harness.stream<OUTPUT>({
        abortSignal: signal,
        messages,
        ...callSettings,
        ...(stopWhen === undefined ? {} : { stopWhen }),
        ...(providerOptions ? { providerOptions } : {}),
      });
    })();
    const source: StreamSource = started.then(({ parts }) => parts);

    const checkpoint = this.#checkpointSteps
      ? async (
          snapshot: SessionMessage
        ): Promise<SessionMessage | undefined> => {
          if (!appended) {
            return undefined;
          }
          lease.assertActive();
          if (checkpointedId === undefined) {
            const saved = await this.#sessions.appendMessage({
              metadata: snapshot.metadata,
              parts: snapshot.parts,
              role: "assistant",
              sessionId: this.sessionId,
              status: "streaming",
            });
            checkpointedId = saved.id;
            return saved;
          }
          const updated = await this.#sessions.updateMessage(checkpointedId, {
            metadata: snapshot.metadata,
            parts: snapshot.parts,
            status: "streaming",
          });
          return updated ?? undefined;
        }
      : undefined;

    const commit = async (message: SessionMessage): Promise<SessionMessage> => {
      const { sessionId } = this;
      try {
        await started.catch(() => undefined);
        if (!appended) {
          return { ...message, sessionId };
        }
        lease.assertActive();
        if (checkpointedId !== undefined) {
          const updated = await this.#sessions.updateMessage(checkpointedId, {
            metadata: message.metadata,
            parts: message.parts,
            status: message.status,
          });
          if (updated !== null) {
            return updated;
          }
        }
        return await this.#sessions.appendMessage({
          metadata: message.metadata,
          parts: message.parts,
          role: "assistant",
          sessionId,
          status: message.status,
        });
      } finally {
        await lease.release();
      }
    };

    const sessionStream = transformStream(source, {
      ...(checkpoint === undefined ? {} : { checkpoint }),
      clock: this.#clock,
      commit,
      ...(discardEvents ? { discardEvents: true } : {}),
      handlers: options,
      isQuestionTool: (toolName) => this.#questionToolNames.has(toolName),
      isYielded: () => budgetYielded,
      ...(maxBuffer === undefined ? {} : { maxBuffer }),
      model: this.route,
      onCancel: () => {
        turnController.abort(new Error("Session stream cancelled."));
      },
      ...(options.output ? { output: options.output } : {}),
      ...(partPolicy === undefined ? {} : { partPolicy }),
      result: started.then(
        ({ result }) => result,
        () => undefined
      ),
      sessionId: this.sessionId,
      signal,
    });

    const active = {
      controller: turnController,
      done: sessionStream.message.then(
        () => undefined,
        () => undefined
      ),
    };
    this.#activeTurns.add(active);
    active.done.finally(() => {
      this.#activeTurns.delete(active);
    });

    return sessionStream;
  }

  async detach(): Promise<void> {
    if (this.#lifecycle === "open") {
      this.#lifecycle = "detached";
    }
    await this.#drainTurns("Session harness detached.");
  }

  async close(): Promise<void> {
    this.#lifecycle = "closed";
    await this.#drainTurns("Session harness closed.");
  }

  async #drainTurns(reason: string): Promise<void> {
    const active = [...this.#activeTurns];
    for (const turn of active) {
      turn.controller.abort(new Error(reason));
    }
    await Promise.allSettled(active.map((turn) => turn.done));
  }

  #applyCacheDirectives(
    messages: ModelMessage[],
    turn: ProviderMetadata | undefined
  ): ProviderMetadata | undefined {
    const directives = cacheDirectivesFor({
      modelId: this.route.id,
      provider: this.route.provider,
      sessionId: this.sessionId,
    });

    if (directives.breakpoint) {
      const last = messages.at(-1);
      if (last) {
        last.providerOptions = mergeProviderOptions(
          last.providerOptions,
          directives.breakpoint
        ) as ProviderMetadata | undefined;
      }
    }

    const base = turn
      ? mergeProviderOptions(this.#baseProviderOptions, turn)
      : this.#baseProviderOptions;
    if (!directives.request) {
      return turn ? (base as ProviderMetadata | undefined) : undefined;
    }
    return mergeProviderOptions(base, directives.request) as
      | ProviderMetadata
      | undefined;
  }

  async #maybeCompact(): Promise<void> {
    const c = this.#compaction;
    if (!c) {
      return;
    }
    try {
      const counter = c.window?.counter ?? estimatingCounter;
      const budget = resolveBudget(
        c.model ?? { id: this.route.id, ...this.model.limits },
        c.window
      );
      const limit = effectiveLimit(
        budget,
        c.window?.highWaterRatio ?? DEFAULT_COMPACTION_HIGH_WATER
      );
      const keepTokens = c.keepTokens ?? Math.floor(budget.headroom * 0.5);
      await maybeCompact(this.store, c.summarizer, this.sessionId, {
        counter,
        keepTokens,
        limit,
      });
    } catch {
      return undefined;
    }
  }

  async #validateApprovalResponses(parts: SessionPart[]): Promise<void> {
    const responses = parts.filter(
      (p): p is Extract<SessionPart, { type: "tool_approval_response" }> =>
        p.type === "tool_approval_response"
    );
    if (responses.length === 0) {
      return;
    }
    const active = await listActiveMessages(this.store, this.sessionId);
    let full: SessionMessage[] | undefined;
    for (const response of responses) {
      let source = active;
      try {
        validateApprovalResponse(active, response);
      } catch (error) {
        if (
          error instanceof InvalidApprovalResponseError &&
          error.message.startsWith("No pending approval request")
        ) {
          full ??= await this.store.listMessages(this.sessionId);
          validateApprovalResponse(full, response);
          source = full;
        } else {
          throw error;
        }
      }
      if (!response.approved) {
        await this.#settleDeniedApprovalGrant(source, response);
      }
    }
  }

  async #settleDeniedApprovalGrant(
    history: SessionMessage[],
    response: Extract<SessionPart, { type: "tool_approval_response" }>
  ): Promise<void> {
    const request = history
      .flatMap((message) => message.parts)
      .find(
        (
          part
        ): part is Extract<SessionPart, { type: "tool_approval_request" }> =>
          part.type === "tool_approval_request" &&
          part.approvalId === response.approvalId
      );
    if (request === undefined) {
      return;
    }
    const invocationId = deriveInvocationId(
      {
        agentGeneration: this.agentGeneration,
        agentId: this.agentId,
        sessionId: this.sessionId,
      },
      request.toolCallId
    );
    const pendingGrants = await this.authorization.listGrants({
      invocationId,
      state: "pending",
    });
    for (const grant of pendingGrants) {
      if (grantBelongsToAgent(grant, this.agentId, this.agentGeneration)) {
        await this.authorization
          .deny(grant.id, {
            approver: HOST_APPROVER,
            reason: response.reason?.trim() || "Denied by approver.",
          })
          .catch(() => undefined);
      }
    }
  }

  #ensureSession(): Promise<void> {
    this.#sessionReady ??= this.#createSessionIfMissing().catch(
      (error: unknown) => {
        this.#sessionReady = undefined;
        throw error;
      }
    );
    return this.#sessionReady;
  }

  async #createSessionIfMissing(): Promise<void> {
    if (!(await this.#sessions.getSession(this.sessionId))) {
      await this.#sessions.createSession({ id: this.sessionId });
    }
  }
}

const DEFAULT_MAX_STEPS = 20;

function initialStopConditions(
  existing: StopCondition<ToolSet> | StopCondition<ToolSet>[] | undefined
): StopCondition<ToolSet>[] {
  if (existing === undefined) {
    return [stepCountIs(DEFAULT_MAX_STEPS)];
  }
  return Array.isArray(existing) ? [...existing] : [existing];
}

function composeStopConditions(
  existing: StopCondition<ToolSet> | StopCondition<ToolSet>[] | undefined,
  clock: () => number,
  deadlineMs: number | undefined,
  questionToolNames: ReadonlySet<string>,
  onBudgetYield: () => void
): StopCondition<ToolSet> | StopCondition<ToolSet>[] | undefined {
  if (deadlineMs === undefined && questionToolNames.size === 0) {
    return existing;
  }
  const list = initialStopConditions(existing);
  if (questionToolNames.size > 0) {
    list.push(({ steps }) => {
      const last = steps.at(-1);
      return (
        last?.toolResults?.some(
          (result) =>
            questionToolNames.has(result.toolName) &&
            isDeferredQuestionResult(result.output)
        ) ?? false
      );
    });
  }
  if (deadlineMs !== undefined) {
    list.push(() => {
      if (clock() >= deadlineMs) {
        onBudgetYield();
        return true;
      }
      return false;
    });
  }
  return list.length === 1 ? list[0] : list;
}

function turnSettings<OUTPUT extends Output.Output>(
  options: TurnOptions<OUTPUT>
): TurnCallSettings<OUTPUT> {
  const settings: Record<string, unknown> = {};
  for (const key of [...TURN_SETTINGS, "output"] as const) {
    if (options[key] !== undefined) {
      settings[key] = options[key];
    }
  }
  return settings as TurnCallSettings<OUTPUT>;
}

function normalizeInput(input: SessionInput): SessionPart[] {
  return typeof input === "string"
    ? [{ text: input, type: "text" }]
    : input.parts;
}

function inputRole(parts: SessionPart[]): SessionRole {
  return parts.length > 0 &&
    parts.every(
      (p) => p.type === "tool_result" || p.type === "tool_approval_response"
    )
    ? "tool"
    : "user";
}
