import {
  type HarnessPermissionResult,
  type HarnessTurnDriver,
  SessionExpiredError,
  type StreamPart,
  validateHarnessProfile,
} from "@foundry/core/agents";
import type { CliSpawn } from "../harness/cli-process";
import { eventStream } from "../harness/event-stream";
import { inputText, record } from "../harness/payload";
import { createPermitScope } from "../harness/permit-scope";
import type { DriverRun } from "../harness/tool-report";
import { AppServerConnection, CodexThreadNotFoundError } from "./app-server";
import {
  assertCodexPolicyEnforceable,
  authenticate,
  CODEX_NATIVE_TOOLS,
  CODEX_SUPPORTED_RUNTIME_MODES,
  refreshSubscription,
  resolveCodexPosture,
} from "./authorization";
import { createCodexEvents } from "./events";
import { answerRequest, dynamicTools } from "./tools";

const CODEX_INTERRUPT_TIMEOUT_MS = 1000;

export interface CodexDriverOptions {
  agentId: string;
  apiKey?: string;
  binPath: string;
  chatgptAuthTokens?: CodexSubscriptionTokens;
  cwd: string;
  env?: Readonly<Record<string, string>>;
  instructions?: string;
  modelId: string;
  networkAccess?: boolean;
  refreshChatgptAuthTokens?: (request: {
    reason: string;
    previousAccountId?: string;
    signal: AbortSignal;
  }) => Promise<CodexSubscriptionTokens>;
  requireSubscription?: boolean;
  sandboxPolicy?: "workspace-write" | "read-only";
  spawn: CliSpawn;
}

export interface CodexSubscriptionTokens {
  accessToken: string;
  chatgptAccountId: string;
  chatgptPlanType?: string;
}

export function createCodexDriver(
  options: CodexDriverOptions
): HarnessTurnDriver {
  let connection: AppServerConnection | undefined;
  let events: ReturnType<typeof createCodexEvents> | undefined;
  let processAbort: AbortController | undefined;
  let turnAbort: AbortController | undefined;
  let currentRun: DriverRun | undefined;
  let queue: ReturnType<typeof eventStream<StreamPart>> | undefined;
  let parentThreadId: string | undefined;
  let resumingThreadId: string | undefined;
  let turnId: string | undefined;
  let running = false;
  let acceptingEvents = false;
  let deferredInterrupt = false;
  let turnToken = 0;
  let removeTurnAbort: (() => void) | undefined;
  const deferredToolCallIds = new Set<string>();
  const permits = createPermitScope<string | undefined>({
    isActive: () => running,
  });
  const childTurns = new Map<
    string,
    { turnId: string; abort: AbortController }
  >();
  const subscribedChildren = new Set<string>();
  const finishedTurns = new Set<string>();
  const settlingConnections = new Set<Promise<void>>();

  const trackSettling = (target: AppServerConnection | undefined): void => {
    if (target === undefined) {
      return;
    }
    const settled = target.settled.catch(() => undefined);
    settlingConnections.add(settled);
    settled.finally(() => {
      settlingConnections.delete(settled);
    });
  };

  const interruptTurn = (targetThreadId?: string) => {
    const liveConnection = connection;
    if (!liveConnection) {
      return;
    }
    if (
      targetThreadId !== undefined &&
      targetThreadId !== parentThreadId &&
      childTurns.has(targetThreadId)
    ) {
      const childTurn = childTurns.get(targetThreadId);
      if (childTurn) {
        liveConnection
          .request("turn/interrupt", {
            threadId: targetThreadId,
            turnId: childTurn.turnId,
          })
          .catch(() => undefined);
      }
      return;
    }
    if (parentThreadId && turnId) {
      liveConnection
        .request("turn/interrupt", {
          threadId: parentThreadId,
          turnId,
        })
        .catch(() => undefined);
    }
  };

  const holdPermit = (
    toolCallId: string,
    permit: Pick<
      Extract<HarnessPermissionResult, { behavior: "allow" }>,
      "release" | "signal"
    >,
    expectedToken: number,
    requestSignal: AbortSignal,
    targetThreadId?: string
  ): boolean => {
    if (turnToken !== expectedToken) {
      permit.release?.();
      return false;
    }
    return permits.hold(toolCallId, permit, {
      meta: targetThreadId,
      onAbort: () => interruptTurn(targetThreadId),
      signal: requestSignal,
    });
  };

  const finishTurn = (completedTurnId?: string) => {
    const endedTurnId = completedTurnId ?? turnId;
    if (endedTurnId) {
      finishedTurns.add(endedTurnId);
    }
    running = false;
    acceptingEvents = false;
    deferredInterrupt = false;
    turnToken += 1;
    turnAbort?.abort(new Error("Codex turn ended."));
    turnAbort = undefined;
    deferredToolCallIds.clear();
    turnId = undefined;
    permits.releaseAll();
    removeTurnAbort?.();
    removeTurnAbort = undefined;
    queue?.close();
  };

  const updateTurn = (params: Record<string, unknown>) => {
    const turn = record(params.turn);
    if (running && typeof turn.id === "string") {
      turnId = turn.id;
      finishedTurns.delete(turn.id);
      events?.setActiveTurnId(turn.id);
    }
  };

  const composeRequestSignal = (
    processSignal: AbortSignal,
    runSignal: AbortSignal,
    activeTurnSignal: AbortSignal | undefined,
    childTurnSignal: AbortSignal | undefined
  ): AbortSignal => {
    const signals = [
      processSignal,
      ...(running ? [runSignal] : []),
      ...(activeTurnSignal ? [activeTurnSignal] : []),
      ...(childTurnSignal ? [childTurnSignal] : []),
    ];
    return signals.length === 1 && signals[0]
      ? signals[0]
      : AbortSignal.any(signals);
  };

  const receive = async (
    method: string,
    params: Record<string, unknown>,
    id?: string | number
  ) => {
    const liveConnection = connection;
    const liveEvents = events;
    const run = currentRun;
    if (!(liveConnection && liveEvents && run && processAbort)) {
      return;
    }
    if (id === undefined) {
      await liveEvents.receive(method, params);
      return;
    }
    if (method === "account/chatgptAuthTokens/refresh") {
      await refreshSubscription(
        liveConnection,
        params,
        id,
        options,
        processAbort.signal
      );
      return;
    }
    const targetThreadId =
      typeof params.threadId === "string" ? params.threadId : undefined;
    const activityId = liveEvents.activityId(targetThreadId);
    const childTurn = targetThreadId
      ? childTurns.get(targetThreadId)
      : undefined;
    const expectedToken = turnToken;
    const activeTurnAbort = turnAbort;
    const requestSignal = composeRequestSignal(
      processAbort.signal,
      run.signal,
      activeTurnAbort?.signal,
      childTurn?.abort.signal
    );
    const onDeferredInterrupt = (toolCallId: string) => {
      if (turnToken !== expectedToken) {
        return;
      }
      deferredInterrupt = true;
      deferredToolCallIds.add(toolCallId);
      if (targetThreadId && targetThreadId !== parentThreadId) {
        interruptTurn(targetThreadId);
      }
      interruptTurn(parentThreadId);
    };
    try {
      await answerRequest(
        liveConnection,
        method,
        params,
        id,
        {
          ...run,
          permission: (request) => run.permission({ ...request, activityId }),
          question: (request) => run.question({ ...request, activityId }),
          signal: requestSignal,
        },
        async (report) => {
          if (turnToken === expectedToken) {
            await liveEvents.report({ ...report, activityId });
          }
        },
        {
          activityId,
          agentId: options.agentId,
          holdPermit: (toolCallId, permit) =>
            holdPermit(
              toolCallId,
              permit,
              expectedToken,
              requestSignal,
              targetThreadId
            ),
          onDeferredInterrupt,
          recordStep: (call) =>
            turnToken === expectedToken
              ? liveEvents.recordStep({ ...call, activityId })
              : Promise.resolve(false),
        }
      );
    } catch (error) {
      if (childTurn?.abort.signal.aborted) {
        liveConnection.respondError(id, "Codex subagent turn interrupted.");
        return;
      }
      if (activeTurnAbort?.signal.aborted) {
        liveConnection.respondError(id, "Codex turn interrupted.");
        return;
      }
      throw error;
    }
  };

  const startProcess = async (run: DriverRun) => {
    processAbort = new AbortController();
    const initializingAbort = processAbort;
    const abortInitialization = () =>
      initializingAbort.abort(run.signal.reason);
    run.signal.addEventListener("abort", abortInitialization, { once: true });
    removeTurnAbort = () =>
      run.signal.removeEventListener("abort", abortInitialization);
    if (run.signal.aborted) {
      abortInitialization();
    }
    const child = await options.spawn([options.binPath, "app-server"], {
      cwd: options.cwd,
      env: options.env ?? {},
      signal: processAbort.signal,
    });
    events = createCodexEvents({
      agentId: options.agentId,
      isActiveParentTurn: (eventTurnId) =>
        acceptingEvents &&
        (eventTurnId === undefined || !finishedTurns.has(eventTurnId)),
      isDeferredInterrupt: () => deferredInterrupt,
      isDeferredToolCall: (toolCallId) => deferredToolCallIds.has(toolCallId),
      isParentThread: (threadId) =>
        threadId === undefined ||
        threadId === parentThreadId ||
        (resumingThreadId !== undefined && threadId === resumingThreadId),
      onChildTurn: (threadId, turn) => {
        if (typeof turn.id === "string" && turn.status === "inProgress") {
          if (childTurns.get(threadId)?.turnId !== turn.id) {
            childTurns.get(threadId)?.abort.abort();
            permits.releaseWhere((held) => held === threadId);
            childTurns.set(threadId, {
              abort: new AbortController(),
              turnId: turn.id,
            });
          }
        } else {
          childTurns.get(threadId)?.abort.abort();
          childTurns.delete(threadId);
          permits.releaseWhere((held) => held === threadId);
        }
      },
      onComplete: finishTurn,
      onItemCompleted: (toolCallId) => {
        permits.release(toolCallId);
      },
      onTurn: updateTurn,
      push: (part) => {
        if (acceptingEvents) {
          queue?.push(part);
        }
      },
      run,
      stop: (error) => connection?.close(error),
      subscribeChild: async (threadId) => {
        if (threadId === parentThreadId || subscribedChildren.has(threadId)) {
          return;
        }
        subscribedChildren.add(threadId);
        const resumed = record(
          await connection?.request("thread/resume", {
            excludeTurns: true,
            initialTurnsPage: { itemsView: "notLoaded", limit: 1 },
            threadId,
          })
        );
        await events?.observeChildThread(threadId, record(resumed.thread));
        const turns = record(resumed.initialTurnsPage).data;
        if (!Array.isArray(turns)) {
          return;
        }
        for (const value of turns) {
          const turn = record(value);
          if (turn.status === "inProgress" && typeof turn.id === "string") {
            await events?.receive("turn/started", { threadId, turn });
          }
        }
      },
    });
    let liveConnection: AppServerConnection | undefined;
    let closedDuringConstruction = false;
    liveConnection = new AppServerConnection(
      child,
      processAbort.signal,
      receive,
      (error) => {
        if (liveConnection === undefined) {
          closedDuringConstruction = true;
        } else {
          trackSettling(liveConnection);
        }
        const closedEvents = events;
        processAbort?.abort(error);
        if (liveConnection !== undefined && connection === liveConnection) {
          connection = undefined;
          events = undefined;
        }
        subscribedChildren.clear();
        childTurns.clear();
        finishedTurns.clear();
        parentThreadId = undefined;
        if (running) {
          queue?.push({ error, type: "error" });
        }
        finishTurn();
        closedEvents?.close().catch(() => undefined);
      }
    );
    if (closedDuringConstruction) {
      trackSettling(liveConnection);
    } else {
      connection = liveConnection;
    }
    await liveConnection.request("initialize", {
      capabilities: { experimentalApi: true },
      clientInfo: { name: "foundry", title: "Foundry", version: "0.1.0" },
    });
    liveConnection.notify("initialized");
    await authenticate(liveConnection, options);
  };

  const interruptActiveTurn = async (
    targetTurnToken: number,
    reason: string
  ): Promise<void> => {
    if (!running || turnToken !== targetTurnToken) {
      return;
    }
    const targetConnection = connection;
    if (targetConnection && turnId && parentThreadId) {
      await targetConnection
        .request(
          "turn/interrupt",
          {
            threadId: parentThreadId,
            turnId,
          },
          { timeoutMs: CODEX_INTERRUPT_TIMEOUT_MS }
        )
        .catch(() => undefined);
    }
    if (
      targetConnection &&
      connection === targetConnection &&
      turnToken === targetTurnToken
    ) {
      targetConnection.close(new Error(reason));
    } else if (running && turnToken === targetTurnToken) {
      finishTurn();
    }
  };

  return {
    assertPolicyEnforceable: assertCodexPolicyEnforceable,
    capabilities: {
      deferredApprovals: true,
      interruption: true,
      nativeAutoReview: true,
      nativeCodingTools: true,
      nativeQuestions: true,
      nativeTools: CODEX_NATIVE_TOOLS,
      resume: true,
      steering: true,
      structuredOutput: true,
      supportedRuntimeModes: CODEX_SUPPORTED_RUNTIME_MODES,
    },
    async close() {
      const liveConnection = connection;
      const liveEvents = events;
      permits.releaseAll();
      trackSettling(liveConnection);
      liveConnection?.close();
      processAbort?.abort();
      try {
        await liveEvents?.close();
      } finally {
        await Promise.all([
          liveConnection?.settled.catch(() => undefined),
          ...settlingConnections,
        ]);
      }
    },
    id: "codex",
    async interrupt() {
      await interruptActiveTurn(turnToken, "Codex turn interrupted.");
    },
    async run(run) {
      validateHarnessProfile(run.profile);
      if (running) {
        throw new Error("Codex driver already has an active turn.");
      }
      run.signal.throwIfAborted();
      const posture = resolveCodexPosture(run.profile, {
        cwd: options.cwd,
        networkAccess: options.networkAccess,
        sandboxPolicy: options.sandboxPolicy,
      });
      const text = inputText(run.input);
      running = true;
      deferredInterrupt = false;
      turnToken += 1;
      turnAbort = new AbortController();
      deferredToolCallIds.clear();
      currentRun = run;
      queue = eventStream<StreamPart>();
      const turnConfig = {
        approvalPolicy: posture.approvalPolicy,
        ...(posture.approvalsReviewer === undefined
          ? {}
          : { approvalsReviewer: posture.approvalsReviewer }),
        cwd: options.cwd,
        model: options.modelId,
      };
      try {
        if (!connection) {
          await startProcess(run);
        }
        const liveConnection = connection;
        if (!liveConnection) {
          throw new Error("Codex app-server exited during initialization.");
        }
        events?.setRun(run);
        removeTurnAbort?.();
        const abort = () =>
          liveConnection.close(new Error("Codex turn canceled."));
        run.signal.addEventListener("abort", abort, { once: true });
        removeTurnAbort = () => run.signal.removeEventListener("abort", abort);
        if (run.signal.aborted) {
          abort();
        }
        const resumeId = parentThreadId ?? run.nativeSessionId;
        resumingThreadId = resumeId;
        let threadId: string;
        try {
          threadId = await openCodexThread({
            connection: liveConnection,
            instructions: options.instructions ?? "",
            onExpired: () => {
              parentThreadId = undefined;
            },
            resumeId,
            run,
            sandbox: posture.sandbox,
            turnConfig,
          });
        } finally {
          resumingThreadId = undefined;
        }
        parentThreadId = threadId;
        await run.onSessionId(threadId);
        acceptingEvents = true;
        const turn = record(
          await liveConnection.request("turn/start", {
            ...turnConfig,
            input: [{ text, text_elements: [], type: "text" }],
            ...structuredOutput(run),
            sandboxPolicy: posture.sandboxPolicy,
            threadId,
          })
        );
        updateTurn(turn);
        const expectedToken = turnToken;
        const turnQueue = queue;
        const cancelIfActive = () =>
          interruptActiveTurn(expectedToken, "Codex turn canceled.");
        return {
          [Symbol.asyncIterator](): AsyncIterator<StreamPart> {
            const inner = turnQueue.stream[Symbol.asyncIterator]();
            return {
              next: () => inner.next(),
              async return(value) {
                try {
                  await cancelIfActive();
                  return (await inner.return?.(value)) ?? { done: true, value };
                } finally {
                  await cancelIfActive();
                }
              },
              async throw(error) {
                try {
                  await cancelIfActive();
                  return (
                    (await inner.throw?.(error)) ?? {
                      done: true,
                      value: undefined,
                    }
                  );
                } finally {
                  await cancelIfActive();
                }
              },
            };
          },
        };
      } catch (error) {
        const liveConnection = connection;
        trackSettling(liveConnection);
        liveConnection?.close();
        finishTurn();
        await Promise.all([
          liveConnection?.settled.catch(() => undefined),
          ...settlingConnections,
        ]);
        throw error;
      }
    },
    async steer(input) {
      if (!(connection && turnId && parentThreadId && running)) {
        throw new Error("Codex has no active turn to steer.");
      }
      await connection.request("turn/steer", {
        expectedTurnId: turnId,
        input: [{ text: input, text_elements: [], type: "text" }],
        threadId: parentThreadId,
      });
    },
    async stopActivity(id) {
      const threadId = events?.stoppableNativeId(id);
      const childTurn = threadId ? childTurns.get(threadId) : undefined;
      if (!(connection && threadId && childTurn)) {
        throw new Error("Codex subagent has no controllable active turn.");
      }
      await connection.request("turn/interrupt", {
        threadId,
        turnId: childTurn.turnId,
      });
      childTurn.abort.abort(new Error("Codex subagent turn interrupted."));
    },
  };
}

async function openCodexThread(params: {
  readonly connection: AppServerConnection;
  readonly instructions: string;
  readonly onExpired: () => void;
  readonly resumeId?: string;
  readonly run: DriverRun;
  readonly sandbox: string;
  readonly turnConfig: Record<string, unknown>;
}): Promise<string> {
  const threadIdentity = await threadParameters(params.run, params.resumeId);
  let started: Record<string, unknown>;
  try {
    started = record(
      await params.connection.request(
        params.resumeId ? "thread/resume" : "thread/start",
        {
          ...params.turnConfig,
          developerInstructions: params.instructions,
          sandbox: params.sandbox,
          ...threadIdentity,
        }
      )
    );
  } catch (error) {
    if (
      params.resumeId !== undefined &&
      error instanceof CodexThreadNotFoundError
    ) {
      params.onExpired();
      // biome-ignore lint/style/useErrorCause: Raw app-server diagnostics are intentionally withheld.
      throw new SessionExpiredError(params.resumeId);
    }
    throw error;
  }
  const threadId = record(started.thread).id;
  if (typeof threadId !== "string" || !threadId) {
    throw new Error("Codex app-server did not return a thread id.");
  }
  return threadId;
}

async function threadParameters(run: DriverRun, resumeId?: string) {
  if (resumeId) {
    return {
      excludeTurns: true,
      threadId: resumeId,
    };
  }
  return {
    ephemeral: false,
    experimentalRawEvents: false,
    persistExtendedHistory: true,
    ...(run.tools ? { dynamicTools: await dynamicTools(run) } : {}),
  };
}

function structuredOutput(run: DriverRun) {
  const schema = run.responseFormat?.schema;
  return schema ? { outputSchema: sanitizeCodexOutputSchema(schema) } : {};
}

const UNSUPPORTED_SCHEMA_KEYS = new Set([
  "$id",
  "$schema",
  "default",
  "examples",
  "format",
  "pattern",
  "title",
]);

const SCHEMA_MAP_KEYS = new Set(["$defs", "definitions", "properties"]);

function isLocalJsonPointer(value: unknown): value is string {
  return typeof value === "string" && (value === "#" || value.startsWith("#/"));
}

export function sanitizeCodexOutputSchema(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sanitizeCodexOutputSchema);
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === "const" || key === "enum") {
      result[key] = entry;
    } else if (key === "$ref") {
      if (isLocalJsonPointer(entry)) {
        result[key] = entry;
      }
    } else if (
      SCHEMA_MAP_KEYS.has(key) &&
      typeof entry === "object" &&
      entry !== null &&
      !Array.isArray(entry)
    ) {
      result[key] = Object.fromEntries(
        Object.entries(entry).map(([name, schema]) => [
          name,
          sanitizeCodexOutputSchema(schema),
        ])
      );
    } else if (!UNSUPPORTED_SCHEMA_KEYS.has(key)) {
      result[key] = sanitizeCodexOutputSchema(entry);
    }
  }
  return result;
}
