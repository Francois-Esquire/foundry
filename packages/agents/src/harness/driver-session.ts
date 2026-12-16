import {
  canStopHarnessActivity,
  type HarnessActivity,
  type HarnessActivityPopulationSnapshot,
  type HarnessToolEvent,
  type HarnessTurnDriver,
  SessionExpiredError,
  stopUnavailable,
  validateHarnessProfile,
} from "@foundry/core/agents";
import { withAbort } from "@foundry/lib/abort";
import type { Output } from "ai";
import type { SessionMessage } from "../schema";
import {
  type NativeSessionBinding,
  NativeSessionBindings,
} from "../session/bindings";
import type { SessionInput, SessionStream } from "../session/events";
import { listActiveMessages, listActiveRoleMessages } from "../session/queries";
import { Sessions } from "../session/sessions";
import {
  createHarnessActivityRecorder,
  isActivityActive,
  type RecordHarnessActivityOptions,
  reduceHarnessActivities,
} from "./activity";
import type { EventQueue } from "./event-queue";
import { createEventQueue, validateMaxBuffer } from "./event-queue";
import { buildHarnessHandoff, prependHandoffToInput } from "./handoff";
import type { DriverSessionSettings, HarnessSession } from "./harness-session";
import {
  compactPartPolicy,
  mergePartPolicy,
  resolveTurnDeadline,
} from "./part-policy";
import { createHarnessPermission } from "./permission";
import { assertDriverEnforceable } from "./policy";
import { createHarnessQuestionCallback } from "./question";
import { redactHarnessSummary } from "./redact";
import type { TurnOptions } from "./session-harness";
import type { StreamPart } from "./stream-transform";
import { transformStream } from "./stream-transform";
import type { GatedTurn } from "./turn-gate";
import { createTurnGate, createTurnLeaseScope } from "./turn-gate";

const DRIVER_INTERRUPT_TIMEOUT_MS = 5000;

async function interruptDriverGracefully(
  interrupt: () => Promise<void>
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve()
        .then(interrupt)
        .catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, DRIVER_INTERRUPT_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

type DriverQueuePart = StreamPart | { type: "driver-error"; error: unknown };

export function createDriverSession(
  settings: DriverSessionSettings,
  driver: HarnessTurnDriver
): HarnessSession {
  validateHarnessProfile(settings.profile);
  const sessionId = settings.sessionId || crypto.randomUUID();
  const providerInstanceId =
    settings.providerInstanceId && settings.providerInstanceId.length > 0
      ? settings.providerInstanceId
      : undefined;
  const clock = settings.clock ?? Date.now;
  const gate = createTurnGate("Harness");
  const lifetime = new AbortController();
  const sessions = new Sessions({ clock, store: settings.store });
  const basePartPolicy = compactPartPolicy(settings);
  const persistActivity = createHarnessActivityRecorder({
    ...settings,
    clock,
    harness: driver.id,
    sessionId,
  });
  const recordActivity = async (
    activity: HarnessActivity,
    queue?: EventQueue<DriverQueuePart>,
    options?: RecordHarnessActivityOptions
  ) => {
    const event = await persistActivity(
      {
        ...activity,
        ...(activity.parentId === undefined &&
        activity.id !== settings.parentActivityId &&
        settings.parentActivityId !== undefined
          ? { parentId: settings.parentActivityId }
          : {}),
      },
      options
    );
    if (event) {
      await queue?.enqueue({ event, type: "harness-activity" });
    }
  };
  const reconcileActivitySnapshot = async (
    snapshot: HarnessActivityPopulationSnapshot,
    queue?: EventQueue<DriverQueuePart>
  ) => {
    for (const event of await persistActivity.reconcileSnapshot(snapshot)) {
      await queue?.enqueue({ event, type: "harness-activity" });
    }
  };

  const runTurn = <OUTPUT extends Output.Output>(
    turn: GatedTurn,
    input: SessionInput,
    options: TurnOptions<OUTPUT>,
    discardEvents: boolean
  ): SessionStream<OUTPUT> => {
    const consumerAbort = new AbortController();
    const signal = AbortSignal.any([turn.signal, consumerAbort.signal]);
    const maxBuffer = validateMaxBuffer(
      options.maxBuffer ?? settings.maxBuffer
    );
    const deadlineMs = resolveTurnDeadline(
      clock,
      options.deadlineMs,
      options.turnBudgetMs ?? settings.turnBudgetMs
    );
    const partPolicy = mergePartPolicy(basePartPolicy, options);
    const lease = createTurnLeaseScope(settings.turnLease, clock, (error) => {
      consumerAbort.abort(error);
    });
    const turnPermits = new Set<() => void>();
    const releaseTurnPermits = () => {
      for (const release of turnPermits) {
        release();
      }
      turnPermits.clear();
    };
    const queue = createEventQueue<DriverQueuePart>({
      ...(maxBuffer === undefined ? {} : { maxBuffer }),
      onCancel: () => {
        consumerAbort.abort(new Error("Harness stream cancelled by consumer."));
      },
    });

    const bindingCursor = createBindingCursor({
      driverId: driver.id,
      providerInstanceId,
      sessionId,
      sessions,
      store: settings.store,
    });

    const enforcePolicy = () =>
      assertDriverEnforceable(driver, {
        ...(settings.agentGeneration === undefined
          ? {}
          : { agentGeneration: settings.agentGeneration }),
        agentId: settings.agentId,
        attachedHostTools: settings.tools ? Object.keys(settings.tools) : [],
        ...(settings.authoritySessionId === undefined
          ? {}
          : { authoritySessionId: settings.authoritySessionId }),
        authorization: settings.authorization,
        hasCallerApprovalHook:
          settings.hasCallerApprovalHook ?? settings.approvalHook !== undefined,
        ...(settings.principalAttributes === undefined
          ? {}
          : { principalAttributes: settings.principalAttributes }),
        profile: settings.profile,
        sessionId,
      });

    const runDriverAttempt = async (
      attemptInput: SessionInput,
      nativeSessionId: string | undefined,
      responseFormat:
        | Extract<Awaited<Output.Output["responseFormat"]>, { type: "json" }>
        | undefined,
      progress: TurnProgress
    ): Promise<AsyncIterable<StreamPart>> => {
      await enforcePolicy();

      const recordTool = async (event: HarnessToolEvent) => {
        progress.emitted = true;
        const safe = {
          ...event,
          agentId: settings.agentId,
          harness: driver.id,
          inputSummary: redactHarnessSummary(event.inputSummary),
          sessionId,
          ...(event.reason
            ? { reason: redactHarnessSummary(event.reason) }
            : {}),
        };
        await sessions.appendMessage({
          parts: [{ event: safe, type: "harness_tool" }],
          role: "system",
          sessionId,
        });
        settings.onToolEvent?.(safe);
        await queue.enqueue({ event: safe, type: "harness-tool" });
      };

      return driver.run({
        ...(settings.agentGeneration === undefined
          ? {}
          : { agentGeneration: settings.agentGeneration }),
        input: attemptInput,
        nativeSessionId,
        onActivity: async (activity, activityOptions) => {
          progress.emitted = true;
          await recordActivity(activity, queue, activityOptions);
        },
        onActivitySnapshot: async (snapshot) => {
          progress.emitted = true;
          await reconcileActivitySnapshot(snapshot, queue);
        },
        onSessionId: (nextNativeSessionId) =>
          bindingCursor.recordSessionId(nextNativeSessionId),
        onToolEvent: recordTool,
        permission: trackTurnPermits(
          createHarnessPermission({
            ...settings,
            onApprovalRequest: async (request) => {
              progress.emitted = true;
              await settings.onApprovalRequest?.(request);
              const { sessionId: _sessionId, ...approval } = request;
              await queue.enqueue({
                ...approval,
                type: "harness-approval-request",
              });
            },
            sessionId,
          }),
          turnPermits
        ),
        profile: settings.profile,
        ...(responseFormat ? { responseFormat } : {}),
        question: withParentActivity(
          createHarnessQuestionCallback({
            ...(settings.questionMode === undefined
              ? {}
              : { mode: settings.questionMode }),
            onQuestionRequest: async (request) => {
              progress.emitted = true;
              await settings.onQuestionRequest?.(request);
              await queue.enqueue({
                ...request,
                type: "harness-question-request",
              });
            },
            question: settings.question,
            record: async (request, outcome, answerCount) => {
              await sessions.appendMessage({
                parts: [
                  {
                    activityId: request.activityId,
                    answerCount,
                    harness: driver.id,
                    outcome,
                    questionCount: request.questions.length,
                    toolCallId: request.toolCallId,
                    type: "harness_question",
                  },
                ],
                role: "system",
                sessionId,
              });
            },
            sessionId,
            signal: () =>
              turn.isActive()
                ? AbortSignal.any([signal, lifetime.signal])
                : lifetime.signal,
          }),
          settings.parentActivityId
        ),
        sessionId,
        signal,
        tools: settings.tools,
      });
    };

    const closeLateAttempt = (
      attemptPromise: Promise<AsyncIterable<StreamPart>>
    ): Promise<void> =>
      attemptPromise
        .then((lateSource) => lateSource[Symbol.asyncIterator]().return?.())
        .then(
          () => undefined,
          () => undefined
        );

    const startDriverAttempt = async (
      attemptInput: SessionInput,
      nativeSessionId: string | undefined,
      responseFormat:
        | Extract<Awaited<Output.Output["responseFormat"]>, { type: "json" }>
        | undefined,
      progress: TurnProgress
    ): Promise<AsyncIterable<StreamPart>> => {
      const attemptPromise = runDriverAttempt(
        attemptInput,
        nativeSessionId,
        responseFormat,
        progress
      );
      try {
        return await withAbort(attemptPromise, signal);
      } catch (error) {
        closeLateAttempt(attemptPromise);
        throw error;
      }
    };

    const executeWithRecovery = async (
      driverInput: SessionInput,
      nativeSessionId: string | undefined,
      priorMessages: readonly SessionMessage[],
      responseFormat:
        | Extract<Awaited<Output.Output["responseFormat"]>, { type: "json" }>
        | undefined
    ): Promise<void> => {
      const progress: TurnProgress = { emitted: false };
      try {
        const source = await startDriverAttempt(
          driverInput,
          nativeSessionId,
          responseFormat,
          progress
        );
        await pumpDriverParts(source, signal, queue, progress);
      } catch (error) {
        const canRecover =
          !progress.emitted &&
          nativeSessionId !== undefined &&
          settings.recoverExpiredSession !== false &&
          SessionExpiredError.is(error);
        if (!canRecover) {
          throw error;
        }
        const replacement = await settings.onSessionExpired?.({
          driverId: driver.id,
          error,
          nativeSessionId,
          sessionId,
        });
        signal.throwIfAborted();
        bindingCursor.reset();
        const recoveryInput =
          replacement ??
          prependHandoffToInput(
            buildHarnessHandoff(priorMessages, {
              ...(settings.handoffMaxBytes === undefined
                ? {}
                : { maxBytes: settings.handoffMaxBytes }),
            }),
            input
          );
        const freshProgress: TurnProgress = { emitted: false };
        const freshSource = await startDriverAttempt(
          recoveryInput,
          undefined,
          responseFormat,
          freshProgress
        );
        await pumpDriverParts(freshSource, signal, queue, freshProgress);
      }
    };

    let resolveStartup!: () => void;
    const startupDone = new Promise<void>((resolve) => {
      resolveStartup = resolve;
    });
    let appendedInput = false;

    const drive = async () => {
      try {
        signal.throwIfAborted();
        await lease.acquire(sessionId, signal);
        signal.throwIfAborted();
        if (!(await sessions.getSession(sessionId))) {
          await sessions.createSession({ id: sessionId });
        }
        const binding = await NativeSessionBindings.latest(settings.store, {
          harness: driver.id,
          ...(providerInstanceId === undefined ? {} : { providerInstanceId }),
          sessionId,
        });
        const priorMessages = await listActiveMessages(
          settings.store,
          sessionId
        );
        bindingCursor.adopt(binding, lastObservedMessageId(priorMessages));
        const driverInput = prepareDriverInput(
          priorMessages,
          binding,
          input,
          settings.handoffMaxBytes
        );
        lease.assertActive();
        const userMessage = await sessions.appendMessage({
          parts:
            typeof input === "string"
              ? [{ text: input, type: "text" }]
              : input.parts,
          role: "user",
          sessionId,
        });
        bindingCursor.recordUserMessage(userMessage.id);
        appendedInput = true;
        resolveStartup();
        const rawFormat = await options.output?.responseFormat;
        const responseFormat =
          rawFormat?.type === "json" ? rawFormat : undefined;
        await executeWithRecovery(
          driverInput,
          binding?.nativeSessionId,
          priorMessages,
          responseFormat
        );
      } catch (error) {
        resolveStartup();
        if (!queue.cancelled) {
          await queue.enqueue({ error, type: "driver-error" });
        }
      } finally {
        releaseTurnPermits();
        resolveStartup();
        queue.close();
      }
    };
    drive();
    const source: AsyncIterable<StreamPart> = {
      async *[Symbol.asyncIterator]() {
        const iterator = queue.iterator();
        let exhausted = false;
        try {
          for (
            let next = await iterator.next();
            !next.done;
            next = await iterator.next()
          ) {
            if (next.value.type === "driver-error") {
              exhausted = true;
              throw next.value.error;
            }
            yield next.value;
          }
          exhausted = true;
        } finally {
          if (!exhausted) {
            await iterator.return?.();
          }
        }
      },
    };
    const result = transformStream(source, {
      clock,
      commit: async (message) => {
        try {
          await startupDone;
          if (!appendedInput) {
            return { ...message, sessionId };
          }
          lease.assertActive();
          const committed = await sessions.appendMessage({
            metadata: message.metadata,
            parts: message.parts,
            role: "assistant",
            sessionId,
            status: message.status,
          });
          await bindingCursor.commit(committed);
          return committed;
        } finally {
          await lease.release();
        }
      },
      ...(deadlineMs !== undefined && driver.interrupt
        ? {
            deadlineMs,
            onDeadlineExceeded: () =>
              driver.interrupt?.().catch(() => undefined),
          }
        : {}),
      ...(discardEvents ? { discardEvents: true } : {}),
      handlers: options,
      ...(maxBuffer === undefined ? {} : { maxBuffer }),
      model: settings.model,
      onCancel: () => {
        consumerAbort.abort(new Error("Harness stream cancelled by consumer."));
      },
      ...(options.output ? { output: options.output } : {}),
      ...(partPolicy === undefined ? {} : { partPolicy }),
      sessionId,
      signal,
    });
    return result;
  };
  const stream = <OUTPUT extends Output.Output = never>(
    input: SessionInput,
    options: TurnOptions<OUTPUT> = {}
  ) => gate.run(options.signal, (turn) => runTurn(turn, input, options, false));
  const generate = <OUTPUT extends Output.Output = never>(
    input: SessionInput,
    options: TurnOptions<OUTPUT> = {}
  ) =>
    gate.run(options.signal, (turn) => runTurn(turn, input, options, true))
      .message;

  const markLostActivities = async (
    lifetimes: readonly ("session" | "sandbox")[]
  ): Promise<void> => {
    const history = await listActiveRoleMessages(
      settings.store,
      sessionId,
      "system"
    );
    for (const activity of reduceHarnessActivities(history).filter(
      (event) =>
        event.harness === driver.id && lifetimes.includes(event.lifetime)
    )) {
      if (isActivityActive(activity)) {
        await recordActivity(
          {
            ...activity,
            status: "unknown",
            stop: stopUnavailable("Harness session is no longer attached."),
          },
          undefined,
          {
            expectedRevision: activity.revision,
          }
        );
      }
    }
  };

  return {
    get activity() {
      if (gate.closed) {
        return "closed";
      }
      return gate.active ? "running" : "idle";
    },
    capabilities: { ...driver.capabilities, detach: true },
    ...(driver.stopActivity
      ? {
          stopActivity: async (id: string) => {
            const history = await listActiveRoleMessages(
              settings.store,
              sessionId,
              "system"
            );
            const activity = reduceHarnessActivities(history).find(
              (event) => event.harness === driver.id && event.id === id
            );
            if (!canStopHarnessActivity(activity)) {
              throw new Error("Activity does not support stopping.");
            }
            await driver.stopActivity?.(id);
          },
        }
      : {}),
    async close() {
      lifetime.abort(new Error("Harness session closed."));
      const terminal = gate.close();
      try {
        await driver.close?.();
      } finally {
        await terminal;
        await markLostActivities(["session", "sandbox"]);
      }
    },
    async detach() {
      lifetime.abort(new Error("Harness session detached."));
      const terminal = gate.close();
      try {
        await driver.detach?.();
      } finally {
        await terminal;
        await markLostActivities(["session"]);
      }
    },
    generate,
    async interrupt() {
      if (!driver.capabilities.interruption) {
        throw new Error(`${driver.id} does not support interruption.`);
      }
      const abortCapturedTurn = gate.captureInterrupt();
      if (abortCapturedTurn && driver.interrupt) {
        await interruptDriverGracefully(
          () => driver.interrupt?.() ?? Promise.resolve()
        );
      }
      abortCapturedTurn?.();
    },
    route: settings.model,
    sessionId,
    async steer(input) {
      if (!(driver.capabilities.steering && driver.steer)) {
        throw new Error(`${driver.id} does not support steering.`);
      }
      if (!gate.active) {
        throw new Error("Cannot steer a harness without an active turn.");
      }
      await driver.steer(input);
    },
    store: settings.store,
    stream,
  };
}

interface TurnProgress {
  emitted: boolean;
}

async function pumpDriverParts(
  source: AsyncIterable<StreamPart>,
  signal: AbortSignal,
  queue: EventQueue<DriverQueuePart>,
  progress: TurnProgress
): Promise<void> {
  const iterator = source[Symbol.asyncIterator]();
  let exhausted = false;
  let returned = false;
  const closeOnce = () => {
    if (returned) {
      return;
    }
    returned = true;
    return iterator.return?.().catch(() => undefined);
  };
  try {
    for (;;) {
      signal.throwIfAborted();
      const next = await withAbort(iterator.next(), signal);
      if (next.done) {
        exhausted = true;
        return;
      }
      signal.throwIfAborted();
      const part = next.value;
      if (part.type === "error") {
        throw part.error;
      }
      progress.emitted = true;
      const accepted = await queue.enqueue(part);
      if (!accepted) {
        await closeOnce();
        return;
      }
    }
  } finally {
    if (!exhausted) {
      const closing = closeOnce();
      if (!(signal.aborted || queue.cancelled)) {
        await closing;
      }
    }
  }
}

function createBindingCursor(options: {
  readonly driverId: string;
  readonly providerInstanceId?: string;
  readonly sessionId: string;
  readonly sessions: Sessions;
  readonly store: DriverSessionSettings["store"];
}) {
  let activeNativeSessionId: string | undefined;
  let activeThroughMessageId: string | undefined;
  let persistedNativeSessionId: string | undefined;
  let persistedProviderInstanceId: string | undefined;
  let previousThroughMessageId: string | undefined;
  let snapshotLastId: string | undefined;
  let userMessageId: string | undefined;

  const persistBinding = async (
    nativeSessionId: string,
    throughMessageId?: string
  ) => {
    await options.sessions.appendMessage({
      parts: [
        NativeSessionBindings.buildPart({
          harness: options.driverId,
          nativeSessionId,
          providerInstanceId: options.providerInstanceId,
          throughMessageId,
        }),
      ],
      role: "system",
      sessionId: options.sessionId,
    });
    persistedNativeSessionId = nativeSessionId;
    persistedProviderInstanceId = options.providerInstanceId;
  };

  return {
    adopt(
      binding: NativeSessionBinding | undefined,
      nextSnapshotLastId: string | undefined
    ) {
      activeNativeSessionId = binding?.nativeSessionId;
      activeThroughMessageId = binding?.throughMessageId;
      previousThroughMessageId = binding?.throughMessageId;
      persistedNativeSessionId = binding?.nativeSessionId;
      persistedProviderInstanceId = binding?.providerInstanceId;
      snapshotLastId = nextSnapshotLastId;
    },
    async commit(committed: SessionMessage) {
      if (
        committed.status !== "complete" ||
        activeNativeSessionId === undefined
      ) {
        return;
      }
      try {
        const watermarkId = await resolveCommittedWatermark(
          options.store,
          options.sessionId,
          {
            committedMessageId: committed.id,
            previousThroughMessageId,
            snapshotLastId,
            userMessageId,
          }
        );
        const unchangedPersisted =
          watermarkId === activeThroughMessageId &&
          activeNativeSessionId === persistedNativeSessionId &&
          options.providerInstanceId === persistedProviderInstanceId;
        if (watermarkId !== undefined && !unchangedPersisted) {
          await persistBinding(activeNativeSessionId, watermarkId);
          activeThroughMessageId = watermarkId;
        }
      } catch {
        activeThroughMessageId = previousThroughMessageId;
      }
    },
    async recordSessionId(nextNativeSessionId: string) {
      const carriedThrough =
        nextNativeSessionId === activeNativeSessionId
          ? activeThroughMessageId
          : "";
      const alreadyPersisted =
        nextNativeSessionId === persistedNativeSessionId &&
        options.providerInstanceId === persistedProviderInstanceId;
      activeNativeSessionId = nextNativeSessionId;
      activeThroughMessageId = carriedThrough;
      if (alreadyPersisted) {
        return;
      }
      await persistBinding(nextNativeSessionId, carriedThrough);
    },
    recordUserMessage(messageId: string) {
      userMessageId = messageId;
    },
    reset() {
      activeNativeSessionId = undefined;
      activeThroughMessageId = undefined;
      persistedNativeSessionId = undefined;
      persistedProviderInstanceId = undefined;
      previousThroughMessageId = undefined;
    },
  };
}

function isObservedRole(role: SessionMessage["role"]): boolean {
  return (
    role === "user" ||
    role === "assistant" ||
    role === "tool" ||
    role === "summary"
  );
}

function lastObservedMessageId(
  messages: readonly SessionMessage[]
): string | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message !== undefined && isObservedRole(message.role)) {
      return message.id;
    }
  }
  return undefined;
}

function hasObservedMessageInRange(
  messages: readonly SessionMessage[],
  start: number,
  end: number
): boolean {
  for (let i = start; i < end; i += 1) {
    const message = messages[i];
    if (message !== undefined && isObservedRole(message.role)) {
      return true;
    }
  }
  return false;
}

async function resolveCommittedWatermark(
  store: DriverSessionSettings["store"],
  sessionId: string,
  context: {
    readonly committedMessageId: string;
    readonly previousThroughMessageId: string | undefined;
    readonly snapshotLastId: string | undefined;
    readonly userMessageId: string | undefined;
  }
): Promise<string | undefined> {
  const {
    committedMessageId,
    previousThroughMessageId,
    snapshotLastId,
    userMessageId,
  } = context;
  const conservativeAnchor = previousThroughMessageId ?? snapshotLastId;
  if (userMessageId === undefined) {
    return conservativeAnchor;
  }
  const active = await listActiveMessages(store, sessionId);
  const userIndex = active.findIndex((message) => message.id === userMessageId);
  const committedIndex = active.findIndex(
    (message) => message.id === committedMessageId
  );
  if (userIndex === -1 || committedIndex <= userIndex) {
    return conservativeAnchor ?? userMessageId;
  }
  if (snapshotLastId !== undefined) {
    const snapshotIndex = active.findIndex(
      (message) => message.id === snapshotLastId
    );
    if (
      snapshotIndex === -1 ||
      snapshotIndex >= userIndex ||
      hasObservedMessageInRange(active, snapshotIndex + 1, userIndex)
    ) {
      return conservativeAnchor;
    }
  } else if (hasObservedMessageInRange(active, 0, userIndex)) {
    return previousThroughMessageId ?? "";
  }
  if (hasObservedMessageInRange(active, userIndex + 1, committedIndex)) {
    return userMessageId;
  }
  return committedMessageId;
}

function prepareDriverInput(
  priorMessages: readonly SessionMessage[],
  binding: NativeSessionBinding | undefined,
  input: SessionInput,
  handoffMaxBytes: number | undefined
): SessionInput {
  if (binding !== undefined && binding.throughMessageId === undefined) {
    return input;
  }
  const handoff = buildHarnessHandoff(priorMessages, {
    ...(binding === undefined
      ? {}
      : { afterMessageId: binding.throughMessageId }),
    ...(handoffMaxBytes === undefined ? {} : { maxBytes: handoffMaxBytes }),
  });
  return prependHandoffToInput(handoff, input);
}

function withParentActivity<Request extends { activityId?: string }, Result>(
  callback: (request: Request) => Promise<Result>,
  parentActivityId?: string
): (request: Request) => Promise<Result> {
  return (request) =>
    callback({
      ...request,
      ...(request.activityId === undefined && parentActivityId !== undefined
        ? { activityId: parentActivityId }
        : {}),
    });
}

function trackTurnPermits(
  callback: ReturnType<typeof createHarnessPermission>,
  turnPermits: Set<() => void>
): ReturnType<typeof createHarnessPermission> {
  return async (request) => {
    const result = await callback(request);
    if (result.behavior !== "allow" || result.release === undefined) {
      return result;
    }
    const { release } = result;
    const trackedRelease = () => {
      turnPermits.delete(trackedRelease);
      release();
    };
    turnPermits.add(trackedRelease);
    return { ...result, release: trackedRelease };
  };
}
