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
import { effectiveLimit, resolveBudget } from "../contexts/budget";
import { cacheDirectivesFor, mergeProviderOptions } from "../contexts/cache";
import { estimatingCounter } from "../contexts/counter";
import type { SessionWindowOptions, WindowModel } from "../contexts/types";
import type { SessionMessage, SessionPart, SessionRole } from "../schema";
import type { Summarizer } from "../session/compactor";
import { maybeCompact } from "../session/compactor";
import { toModelMessages } from "../session/converter";
import type { SessionInput, SessionStream } from "../session/events";
import { Sessions } from "../session/sessions";
import type { SessionStore } from "../store";
import { MemorySessionStore } from "../store/memory";
import type { AgentHarnessSettings } from "./agent-harness";
import { AgentHarness, STREAM_TURN } from "./agent-harness";
import {
  settleValidatedTurnResponses,
  validateTurnApprovalResponses,
} from "./approvals";
import { createDenialLog } from "./denials";
import { validateMaxBuffer } from "./event-queue";
import type { SessionActivity, TurnOptions } from "./harness-session";
import type { LoopAgent, TurnCallSettings, TurnContext } from "./loop-agent";
import { TURN_SETTINGS } from "./loop-agent";
import type { PartPolicy } from "./part-policy";
import {
  compactPartPolicy,
  mergePartPolicy,
  resolveTurnDeadline,
} from "./part-policy";
import { isDeferredQuestionResult, isHarnessQuestionTool } from "./question";
import type { StreamSource } from "./stream-transform";
import { transformStream } from "./stream-transform";
import type { TurnLease } from "./turn-gate";
import { createTurnLeaseScope } from "./turn-gate";

export type { TurnOptions } from "./harness-session";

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
const DEFAULT_MAX_STEPS = 20;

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
    if (this.#lifecycle !== "open") {
      throw new Error(`Session harness is ${this.#lifecycle}.`);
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
    const denials = createDenialLog();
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
      const inputParts: SessionPart[] =
        typeof input === "string"
          ? [{ text: input, type: "text" }]
          : input.parts;
      await this.#harness.reconcileProfile();
      const validatedResponses = await validateTurnApprovalResponses(
        this.store,
        this.sessionId,
        inputParts,
        this.authorization
      );
      const persistedApprovalIds = new Set(
        validatedResponses
          .filter((entry) => entry.alreadyPersisted)
          .map((entry) => entry.response.approvalId)
      );
      const partsToAppend =
        persistedApprovalIds.size === 0
          ? inputParts
          : inputParts.filter(
              (part) =>
                !(
                  part.type === "tool_approval_response" &&
                  persistedApprovalIds.has(part.approvalId)
                )
            );
      await this.#ensureSession();
      lease.assertActive();
      if (partsToAppend.length > 0) {
        await this.#sessions.appendMessage({
          parts: partsToAppend,
          role: inputRole(partsToAppend),
          sessionId: this.sessionId,
        });
      }
      appended = true;
      const settled = await settleValidatedTurnResponses(
        {
          agentGeneration: this.agentGeneration,
          agentId: this.agentId,
          authoritySessionId: this.#harness.authoritySessionId,
          authorization: this.authorization,
          ...(this.#harness.principalAttributes === undefined
            ? {}
            : { principalAttributes: this.#harness.principalAttributes }),
          store: this.store,
        },
        this.sessionId,
        validatedResponses
      );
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

      return await this.#harness[STREAM_TURN]<OUTPUT>(
        {
          abortSignal: signal,
          messages,
          ...callSettings,
          ...(stopWhen === undefined ? {} : { stopWhen }),
          ...(providerOptions ? { providerOptions } : {}),
        },
        { ...settled, denials, skipReconcile: true }
      );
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
          return (
            (await this.#sessions.updateMessage(checkpointedId, {
              metadata: snapshot.metadata,
              parts: snapshot.parts,
              status: "streaming",
            })) ?? undefined
          );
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
        const updated =
          checkpointedId === undefined
            ? null
            : await this.#sessions.updateMessage(checkpointedId, {
                metadata: message.metadata,
                parts: message.parts,
                status: message.status,
              });
        return (
          updated ??
          (await this.#sessions.appendMessage({
            metadata: message.metadata,
            parts: message.parts,
            role: "assistant",
            sessionId,
            status: message.status,
          }))
        );
      } finally {
        await lease.release();
      }
    };

    const sessionStream = transformStream(source, {
      ...(checkpoint === undefined ? {} : { checkpoint }),
      clock: this.#clock,
      commit,
      denials,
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
    const last = directives.breakpoint ? messages.at(-1) : undefined;
    if (last) {
      last.providerOptions = mergeProviderOptions(
        last.providerOptions,
        directives.breakpoint
      ) as ProviderMetadata | undefined;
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
      const budget = resolveBudget(
        c.model ?? { id: this.route.id, ...this.model.limits },
        c.window
      );
      await maybeCompact(this.store, c.summarizer, this.sessionId, {
        counter: c.window?.counter ?? estimatingCounter,
        keepTokens: c.keepTokens ?? Math.floor(budget.headroom * 0.5),
        limit: effectiveLimit(
          budget,
          c.window?.highWaterRatio ?? DEFAULT_COMPACTION_HIGH_WATER
        ),
      });
    } catch {
      return undefined;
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
  let list: StopCondition<ToolSet>[];
  if (existing === undefined) {
    list = [stepCountIs(DEFAULT_MAX_STEPS)];
  } else {
    list = Array.isArray(existing) ? [...existing] : [existing];
  }
  if (questionToolNames.size > 0) {
    list.push(
      ({ steps }) =>
        steps
          .at(-1)
          ?.toolResults?.some(
            (r) =>
              questionToolNames.has(r.toolName) &&
              isDeferredQuestionResult(r.output)
          ) ?? false
    );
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

function inputRole(parts: SessionPart[]): SessionRole {
  return parts.length > 0 &&
    parts.every(
      (p) => p.type === "tool_result" || p.type === "tool_approval_response"
    )
    ? "tool"
    : "user";
}
