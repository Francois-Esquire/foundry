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
import type { DriverSessionSettings, HarnessSession } from "./harness-session";
import {
  compactPartPolicy,
  mergePartPolicy,
  resolveTurnDeadline,
} from "./part-policy";
import { createHarnessPermission, redactHarnessSummary } from "./permission";
import { createHarnessQuestionCallback } from "./question";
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

    const runDriverAttempt = async (
      attemptInput: SessionInput,
      nativeSessionId: string | undefined,
      responseFormat:
        | Extract<Awaited<Output.Output["responseFormat"]>, { type: "json" }>
        | undefined,
      progress: TurnProgress
    ): Promise<AsyncIterable<StreamPart>> => {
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
        onSessionId: async (nextNativeSessionId) => {
          await sessions.appendMessage({
            parts: [
              {
                harness: driver.id,
                nativeSessionId: nextNativeSessionId,
                type: "harness_session",
              },
            ],
            role: "system",
            sessionId,
          });
        },
        onToolEvent: recordTool,
        permission: withParentActivity(
          trackTurnPermits(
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
            }),
            turnPermits
          ),
          settings.parentActivityId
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

    const executeWithRecovery = async (
      driverInput: SessionInput,
      nativeSessionId: string | undefined,
      responseFormat:
        | Extract<Awaited<Output.Output["responseFormat"]>, { type: "json" }>
        | undefined
    ): Promise<void> => {
      const progress: TurnProgress = { emitted: false };
      try {
        const source = await runDriverAttempt(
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
        const freshProgress: TurnProgress = { emitted: false };
        const freshSource = await runDriverAttempt(
          replacement ?? driverInput,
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
        const nativeSessionId = await latestNativeSessionId(
          settings.store,
          sessionId,
          driver.id
        );
        const driverInput = await prepareDriverInput(
          settings.store,
          sessionId,
          nativeSessionId,
          input
        );
        lease.assertActive();
        await sessions.appendMessage({
          parts:
            typeof input === "string"
              ? [{ text: input, type: "text" }]
              : input.parts,
          role: "user",
          sessionId,
        });
        appendedInput = true;
        resolveStartup();
        const rawFormat = await options.output?.responseFormat;
        const responseFormat =
          rawFormat?.type === "json" ? rawFormat : undefined;
        await executeWithRecovery(driverInput, nativeSessionId, responseFormat);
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
          return await sessions.appendMessage({
            metadata: message.metadata,
            parts: message.parts,
            role: "assistant",
            sessionId,
            status: message.status,
          });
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

function messageTranscriptText(message: SessionMessage): string {
  const chunks: string[] = [];
  for (const part of message.parts) {
    if (part.type === "text" && part.text.trim().length > 0) {
      chunks.push(part.text);
    }
  }
  return chunks.join("\n").trim();
}

async function prepareDriverInput(
  store: DriverSessionSettings["store"],
  sessionId: string,
  nativeSessionId: string | undefined,
  input: SessionInput
): Promise<SessionInput> {
  if (nativeSessionId !== undefined) {
    return input;
  }
  const priorMessages = await listActiveMessages(store, sessionId);
  return priorMessages.length > 0
    ? seedUnmappedInput(priorMessages, input)
    : input;
}

function seedUnmappedInput(
  priorMessages: readonly SessionMessage[],
  input: SessionInput
): SessionInput {
  const lines: string[] = [];
  for (const message of priorMessages) {
    if (message.role !== "user" && message.role !== "assistant") {
      continue;
    }
    const text = messageTranscriptText(message);
    if (text.length > 0) {
      lines.push(`${message.role === "user" ? "User" : "Assistant"}: ${text}`);
    }
  }
  if (lines.length === 0) {
    return input;
  }
  const preamble = [
    "Continue this existing conversation. Prior transcript:",
    ...lines,
    "",
    "Current user message:",
  ].join("\n");
  if (typeof input === "string") {
    return `${preamble}\n${input}`;
  }
  return {
    ...input,
    parts: [{ text: preamble, type: "text" }, ...input.parts],
  };
}

async function latestNativeSessionId(
  store: DriverSessionSettings["store"],
  sessionId: string,
  driverId: string
): Promise<string | undefined> {
  const systemHistory = await listActiveRoleMessages(
    store,
    sessionId,
    "system"
  );
  const mapping = systemHistory
    .flatMap((message) => message.parts)
    .reverse()
    .find(
      (part) => part.type === "harness_session" && part.harness === driverId
    );
  return mapping?.type === "harness_session"
    ? mapping.nativeSessionId
    : undefined;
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
