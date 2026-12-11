import {
  type HarnessCapabilities,
  type HarnessTurnDriver,
  type RuntimeMode,
  SessionExpiredError,
  type StreamPart,
  validateHarnessProfile,
} from "@foundry/core/agents";
import { eventStream } from "../harness/event-stream";
import { JsonRpcError, type JsonRpcId } from "../harness/json-rpc";
import { inputText, nonEmpty, record } from "../harness/payload";
import type { DriverRun } from "../harness/tool-report";
import { buildAcpFinishPart, createAcpEvents, parseAcpUsage } from "./events";
import {
  type AcpPermitTracker,
  applyAcpModelSelection,
  applyAcpRuntimeMode,
  createAcpPermitTracker,
  handleAcpPermissionRequest,
  permissionOutcomeCancelled,
  resolveAcpRuntimeMode,
  supportedAcpRuntimeModes,
} from "./permissions";
import {
  AcpConnection,
  isAcpSessionNotFoundError,
  parseAcpCapabilities,
} from "./rpc";
import type {
  AcpDriverOptions,
  AcpMcpBridgeSession,
  AcpMcpServerDescriptor,
  AcpProtocolCapabilities,
} from "./types";

const DEFAULT_DRIVER_ID = "acp";
const DEFAULT_SERVER_NAME = "foundry";
const DEFAULT_PROTOCOL_VERSION = 1;
const DEFAULT_GRACEFUL_CANCEL_TIMEOUT_MS = 1500;
const METHOD_NOT_FOUND_CODE = -32_601;
const SERVER_ERROR_CODE = -32_000;

function hasHostTools(tools: DriverRun["tools"]): boolean {
  return tools !== undefined && Object.keys(tools).length > 0;
}

function buildPromptText(
  run: DriverRun,
  instructions: string | undefined,
  includeInstructions: boolean
): string {
  const base = inputText(run.input);
  const withInstructions =
    includeInstructions && instructions && instructions.trim().length > 0
      ? `${instructions}\n\n${base}`
      : base;
  if (!run.responseFormat) {
    return withInstructions;
  }
  return `${withInstructions}\n\nReturn only JSON matching this schema: ${JSON.stringify(run.responseFormat.schema)}`;
}

function sessionLoadMethods(
  capabilities: AcpProtocolCapabilities,
  preferResume: boolean | undefined
): readonly ("session/load" | "session/resume")[] {
  if (preferResume && capabilities.resumeSession) {
    return capabilities.loadSession
      ? ["session/resume", "session/load"]
      : ["session/resume"];
  }
  if (capabilities.loadSession || !capabilities.resumeSession) {
    return capabilities.resumeSession
      ? ["session/load", "session/resume"]
      : ["session/load"];
  }
  return ["session/resume"];
}

function loadSessionAttempt(
  connection: AcpConnection,
  method: "session/load" | "session/resume",
  params: Record<string, unknown>,
  targetSessionId: string,
  label: string,
  canFallback: boolean
): Promise<
  | {
      readonly fallback: false;
      readonly response: Record<string, unknown>;
      readonly sessionId: string;
    }
  | { readonly fallback: true }
> {
  return connection.requestRaw(method, params).then(
    (raw) => {
      const response = record(raw);
      return {
        fallback: false as const,
        response,
        sessionId: nonEmpty(response.sessionId) ?? targetSessionId,
      };
    },
    (error: unknown) => {
      if (isAcpSessionNotFoundError(error)) {
        throw new SessionExpiredError(targetSessionId);
      }
      if (
        error instanceof JsonRpcError &&
        error.code === METHOD_NOT_FOUND_CODE &&
        canFallback
      ) {
        return { fallback: true as const };
      }
      if (error instanceof JsonRpcError) {
        throw new Error(`${label} request ${method} failed.`);
      }
      throw error;
    }
  );
}

async function openOrLoadSession(
  connection: AcpConnection,
  capabilities: AcpProtocolCapabilities,
  options: AcpDriverOptions,
  mcpServers: readonly AcpMcpServerDescriptor[],
  targetSessionId: string | undefined
): Promise<{
  readonly loaded: boolean;
  readonly response: Record<string, unknown>;
  readonly sessionId: string;
}> {
  const label = options.id ?? DEFAULT_DRIVER_ID;
  const meta =
    options.sessionMeta === undefined ? {} : { _meta: options.sessionMeta };
  if (targetSessionId === undefined) {
    const response = record(
      await connection.request("session/new", {
        cwd: options.cwd,
        mcpServers,
        ...meta,
      })
    );
    const sessionId = nonEmpty(response.sessionId);
    if (sessionId === undefined) {
      throw new Error(`${label} did not return a session id.`);
    }
    return { loaded: false, response, sessionId };
  }

  const methods = sessionLoadMethods(capabilities, options.preferResumeSession);
  for (let index = 0; index < methods.length; index += 1) {
    const method = methods[index];
    if (method === undefined) {
      continue;
    }
    const attempt = await loadSessionAttempt(
      connection,
      method,
      {
        cwd: options.cwd,
        mcpServers,
        sessionId: targetSessionId,
        ...meta,
      },
      targetSessionId,
      label,
      index + 1 < methods.length
    );
    if (!attempt.fallback) {
      return {
        loaded: true,
        response: attempt.response,
        sessionId: attempt.sessionId,
      };
    }
  }
  throw new SessionExpiredError(targetSessionId);
}

function isMcpBridgeMethod(method: string): boolean {
  return (
    method === "mcp/connect" ||
    method === "mcp/message" ||
    method === "mcp/disconnect"
  );
}

function promptResultStreamPart(
  rawResponse: unknown,
  driverId: string,
  deferredInterrupt: boolean,
  latestUsage: ReturnType<typeof parseAcpUsage>
): StreamPart | undefined {
  if (deferredInterrupt) {
    return undefined;
  }
  const response = record(rawResponse);
  if (response.error !== undefined && response.error !== null) {
    return {
      error: new Error(
        `${driverId} turn failed; raw CLI diagnostics are withheld.`
      ),
      type: "error",
    };
  }
  const stopReason = nonEmpty(response.stopReason);
  if (stopReason === "cancelled") {
    return {
      reason: `${driverId} turn interrupted.`,
      type: "abort",
    };
  }
  const usage = parseAcpUsage(response.usage) ?? latestUsage;
  return buildAcpFinishPart(stopReason, usage);
}

function safePromptFailure(driverId: string, error: unknown): Error {
  if (error instanceof JsonRpcError) {
    return new Error(
      `${driverId} turn failed; raw CLI diagnostics are withheld.`
    );
  }
  return error instanceof Error ? error : new Error(`${driverId} turn failed.`);
}

async function dispatchMcpBridgeMethod(
  bridge: AcpMcpBridgeSession,
  method: string,
  params: Record<string, unknown>,
  isNotification: boolean
): Promise<
  | { readonly handled: true; readonly result: unknown }
  | { readonly handled: false }
> {
  if (method === "mcp/connect") {
    return bridge.handleConnect
      ? { handled: true, result: await bridge.handleConnect(params) }
      : { handled: false };
  }
  if (method === "mcp/disconnect") {
    return bridge.handleDisconnect
      ? { handled: true, result: await bridge.handleDisconnect(params) }
      : { handled: false };
  }
  if (method === "mcp/message") {
    return bridge.handleMessage
      ? {
          handled: true,
          result: (await bridge.handleMessage(params, isNotification)) ?? null,
        }
      : { handled: false };
  }
  return { handled: false };
}

export function createAcpDriver(options: AcpDriverOptions): HarnessTurnDriver {
  const driverId = options.id ?? DEFAULT_DRIVER_ID;
  const serverName = options.mcpServerName ?? DEFAULT_SERVER_NAME;
  const gracefulCancelTimeoutMs =
    options.gracefulCancelTimeoutMs ?? DEFAULT_GRACEFUL_CANCEL_TIMEOUT_MS;
  const supportedModes = supportedAcpRuntimeModes(options);

  const capabilities: HarnessCapabilities = {
    deferredApprovals: true,
    deferredQuestions: false,
    detach: false,
    interruption: true,
    nativeAutoReview: false,
    nativeCodingTools: true,
    nativeQuestions: false,
    resume: true,
    steering: false,
    structuredOutput: false,
    ...options.capabilities,
    supportedRuntimeModes: supportedModes,
  };

  let connection: AcpConnection | undefined;
  let protocolCapabilities: AcpProtocolCapabilities | undefined;
  let events: ReturnType<typeof createAcpEvents> | undefined;
  let processAbort: AbortController | undefined;
  let currentRun: DriverRun | undefined;
  let turnAbort: AbortController | undefined;
  let permits: AcpPermitTracker | undefined;
  let activeMcpBridge: AcpMcpBridgeSession | undefined;
  let queue: ReturnType<typeof eventStream<StreamPart>> | undefined;
  let activeSessionId: string | undefined;
  let appliedRuntimeMode: RuntimeMode | undefined;
  let sessionHadHttpOrStdioMcp = false;
  let running = false;
  let acceptingEvents = false;
  let cancelRequested = false;
  let deferredInterrupt = false;
  let promptResponseWatermark: number | undefined;
  let turnToken = 0;
  let activePromptDone: Promise<void> | undefined;
  let resolvePromptDone: (() => void) | undefined;
  let removeRunAbort: (() => void) | undefined;
  const instructionsSentSessions = new Set<string>();
  const deferredToolCallIds = new Set<string>();
  const pendingPermissionReplies = new Map<JsonRpcId, () => boolean>();
  const cancelTimers = new Set<ReturnType<typeof setTimeout>>();

  const clearCancelTimers = () => {
    for (const timer of cancelTimers) {
      clearTimeout(timer);
    }
    cancelTimers.clear();
  };

  const cancelAllPendingPermissions = (liveConnection?: AcpConnection) => {
    for (const [id, claim] of [...pendingPermissionReplies.entries()]) {
      if (claim()) {
        liveConnection?.respond(id, permissionOutcomeCancelled());
      }
    }
    pendingPermissionReplies.clear();
  };

  const closeBridge = async (
    bridge: AcpMcpBridgeSession | undefined
  ): Promise<void> => {
    if (bridge === undefined) {
      return;
    }
    if (activeMcpBridge === bridge) {
      activeMcpBridge = undefined;
    }
    await bridge.close().catch(() => undefined);
  };

  const closeActiveMcpBridge = (): Promise<void> =>
    closeBridge(activeMcpBridge);

  const finishTurn = (
    expectedToken?: number,
    bridgeToClose?: AcpMcpBridgeSession
  ) => {
    if (expectedToken !== undefined && turnToken !== expectedToken) {
      return;
    }
    const done = resolvePromptDone;
    resolvePromptDone = undefined;
    activePromptDone = undefined;
    running = false;
    acceptingEvents = false;
    cancelRequested = false;
    deferredInterrupt = false;
    promptResponseWatermark = undefined;
    turnToken += 1;
    deferredToolCallIds.clear();
    clearCancelTimers();
    cancelAllPendingPermissions(connection);
    permits?.releaseAll();
    permits = undefined;
    turnAbort?.abort();
    turnAbort = undefined;
    removeRunAbort?.();
    removeRunAbort = undefined;
    const closingQueue = queue;
    queue = undefined;
    closingQueue?.close();
    done?.();
    closeBridge(bridgeToClose ?? activeMcpBridge).catch(() => undefined);
  };

  const scheduleCancelFallback = (
    targetConnection: AcpConnection,
    expectedToken: number,
    reason: string
  ) => {
    const timer = setTimeout(() => {
      cancelTimers.delete(timer);
      if (
        running &&
        connection === targetConnection &&
        turnToken === expectedToken
      ) {
        targetConnection.close(new Error(reason));
      }
    }, gracefulCancelTimeoutMs);
    cancelTimers.add(timer);
  };

  const requestCancel = async (
    expectedToken: number,
    reason: string,
    waitForSettlement: boolean
  ): Promise<void> => {
    const targetConnection = connection;
    const targetSessionId = activeSessionId;
    const promptDone = activePromptDone;
    if (!running || turnToken !== expectedToken || !targetConnection) {
      return;
    }
    cancelRequested = true;
    cancelAllPendingPermissions(targetConnection);
    if (targetSessionId !== undefined) {
      await targetConnection.notify("session/cancel", {
        sessionId: targetSessionId,
      });
    }
    if (!waitForSettlement) {
      scheduleCancelFallback(targetConnection, expectedToken, reason);
      return;
    }
    if (promptDone !== undefined) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        promptDone,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, gracefulCancelTimeoutMs);
          cancelTimers.add(timer);
        }),
      ]);
      if (timer !== undefined) {
        clearTimeout(timer);
        cancelTimers.delete(timer);
      }
    }
    if (
      running &&
      connection === targetConnection &&
      turnToken === expectedToken
    ) {
      targetConnection.close(new Error(reason));
    }
  };

  const handleMcpRequest = async (
    liveConnection: AcpConnection,
    method: string,
    params: Record<string, unknown>,
    id?: JsonRpcId
  ): Promise<void> => {
    const bridge = activeMcpBridge;
    if (!bridge) {
      if (id !== undefined) {
        await liveConnection.respondError(id, {
          code: SERVER_ERROR_CODE,
          message: "No active MCP bridge.",
        });
      }
      return;
    }
    try {
      const dispatched = await dispatchMcpBridgeMethod(
        bridge,
        method,
        params,
        id === undefined
      );
      if (id === undefined) {
        return;
      }
      if (!dispatched.handled) {
        await liveConnection.rejectUnsupported(id, method);
        return;
      }
      await liveConnection.respond(id, dispatched.result);
    } catch (error) {
      if (id === undefined) {
        return;
      }
      await liveConnection.respondError(
        id,
        error instanceof JsonRpcError
          ? { code: error.code, message: error.message }
          : { code: SERVER_ERROR_CODE, message: "MCP over ACP request failed." }
      );
    }
  };

  const fireCancel = (expectedToken: number, reason: string): void => {
    requestCancel(expectedToken, reason, false).catch(() => undefined);
  };

  const dispatchPermissionRequest = (
    liveConnection: AcpConnection,
    liveEvents: ReturnType<typeof createAcpEvents>,
    run: DriverRun,
    livePermits: AcpPermitTracker,
    liveTurnAbort: AbortController,
    params: Record<string, unknown>,
    id: JsonRpcId
  ): void => {
    const expectedToken = turnToken;
    const requestSignal = AbortSignal.any([run.signal, liveTurnAbort.signal]);
    const onDeferredInterrupt = (toolCallId: string) => {
      if (turnToken !== expectedToken) {
        return;
      }
      deferredInterrupt = true;
      deferredToolCallIds.add(toolCallId);
      fireCancel(expectedToken, `${driverId} turn deferred for approval.`);
    };
    const onPermitAbort = () => {
      if (turnToken !== expectedToken) {
        return;
      }
      fireCancel(expectedToken, `${driverId} tool permit revoked.`);
    };
    handleAcpPermissionRequest({
      connection: liveConnection,
      id,
      isSettled: () => !running || turnToken !== expectedToken,
      markDeniedToolCall: (toolCallId) =>
        liveEvents.markDeniedToolCall(toolCallId),
      markFoundryMcpToolCall: (toolCallId) =>
        liveEvents.markFoundryMcpToolCall(toolCallId),
      matchFoundryMcpTool: options.matchFoundryMcpTool,
      onDeferredInterrupt,
      onPermitAbort,
      params,
      permits: livePermits,
      recordStep: (call) => liveEvents.recordStep(call),
      registerPendingReply: (requestId) => {
        let replied = false;
        const claim = () => {
          if (replied) {
            return false;
          }
          replied = true;
          pendingPermissionReplies.delete(requestId);
          return true;
        };
        pendingPermissionReplies.set(requestId, claim);
        return claim;
      },
      report: liveEvents.report,
      run,
      serverName,
      signal: requestSignal,
    }).catch(() => {
      const claim = pendingPermissionReplies.get(id);
      if (claim?.()) {
        liveConnection.respond(id, permissionOutcomeCancelled());
      }
    });
  };

  const receiveNotification = (
    liveConnection: AcpConnection,
    method: string,
    params: Record<string, unknown>,
    seq?: number
  ): void => {
    if (method === "session/update") {
      const afterPrompt =
        promptResponseWatermark !== undefined &&
        seq !== undefined &&
        seq > promptResponseWatermark;
      if (!afterPrompt) {
        events?.enqueueSessionUpdate(params);
      }
      return;
    }
    if (method === "mcp/message") {
      handleMcpRequest(liveConnection, method, params, undefined).catch(
        () => undefined
      );
    }
  };

  const receive = (
    method: string,
    params: Record<string, unknown>,
    id?: JsonRpcId,
    seq?: number
  ): void => {
    const liveConnection = connection;
    if (!liveConnection) {
      return;
    }
    if (id === undefined) {
      receiveNotification(liveConnection, method, params, seq);
      return;
    }
    if (isMcpBridgeMethod(method)) {
      handleMcpRequest(liveConnection, method, params, id).catch(
        () => undefined
      );
      return;
    }
    if (
      method === "session/request_permission" &&
      events &&
      currentRun &&
      permits &&
      turnAbort
    ) {
      dispatchPermissionRequest(
        liveConnection,
        events,
        currentRun,
        permits,
        turnAbort,
        params,
        id
      );
      return;
    }
    liveConnection.rejectUnsupported(id, method);
  };

  const startProcess = async (run: DriverRun): Promise<void> => {
    const initAbort = new AbortController();
    processAbort = initAbort;
    const onRunAbortDuringInit = () => initAbort.abort(run.signal.reason);
    run.signal.addEventListener("abort", onRunAbortDuringInit, { once: true });
    removeRunAbort = () =>
      run.signal.removeEventListener("abort", onRunAbortDuringInit);
    if (run.signal.aborted) {
      onRunAbortDuringInit();
    }

    const argv = [options.binPath, ...(options.argv ?? [])];
    const child = await options.spawn(argv, {
      cwd: options.cwd,
      env: options.env ?? {},
      signal: initAbort.signal,
    });

    events = createAcpEvents({
      agentId: options.agentId,
      driverId,
      isAccepting: () => acceptingEvents,
      isDeferredToolCall: (toolCallId) => deferredToolCallIds.has(toolCallId),
      matchFoundryMcpTool: options.matchFoundryMcpTool,
      onToolCompleted: (toolCallId) => permits?.release(toolCallId),
      push: (part) => {
        if (acceptingEvents) {
          queue?.push(part);
        }
      },
      run,
      serverName,
      stop: (error) => connection?.close(error),
    });

    const liveConnection = new AcpConnection(child, {
      label: driverId,
      onClose: (error) => {
        const closedEvents = events;
        if (connection === liveConnection) {
          connection = undefined;
          protocolCapabilities = undefined;
          activeSessionId = undefined;
          appliedRuntimeMode = undefined;
          sessionHadHttpOrStdioMcp = false;
          instructionsSentSessions.clear();
        }
        if (processAbort === initAbort) {
          initAbort.abort(error);
          processAbort = undefined;
        }
        if (running) {
          if (deferredInterrupt) {
            finishTurn();
          } else if (cancelRequested || currentRun?.signal.aborted) {
            queue?.push({
              reason: `${driverId} turn interrupted.`,
              type: "abort",
            });
            finishTurn();
          } else {
            queue?.push({ error, type: "error" });
            finishTurn();
          }
        }
        closedEvents?.close().catch(() => undefined);
      },
      onMessage: receive,
      signal: initAbort.signal,
    });
    connection = liveConnection;

    const requestedVersion =
      options.protocolVersion ?? DEFAULT_PROTOCOL_VERSION;
    const initResponse = await liveConnection.request("initialize", {
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: options.clientInfo ?? {
        name: "foundry",
        title: "Foundry",
        version: "0.1.0",
      },
      protocolVersion: requestedVersion,
    });
    protocolCapabilities = parseAcpCapabilities(initResponse, requestedVersion);
  };

  return {
    capabilities,
    async close() {
      const liveConnection = connection;
      const liveEvents = events;
      const liveProcessAbort = processAbort;
      finishTurn();
      liveConnection?.close(new Error(`${driverId} connection closed.`));
      liveProcessAbort?.abort();
      await closeActiveMcpBridge();
      await liveEvents?.close();
      await liveConnection?.settled.catch(() => undefined);
    },
    id: driverId,
    async interrupt() {
      if (!running) {
        return;
      }
      await requestCancel(turnToken, `${driverId} turn interrupted.`, true);
    },
    async run(run) {
      validateHarnessProfile(run.profile);
      const resolvedMode = resolveAcpRuntimeMode(
        run.profile.runtimeMode,
        supportedModes
      );
      if (running) {
        throw new Error(`${driverId} driver already has an active turn.`);
      }
      run.signal.throwIfAborted();

      const textInput = inputText(run.input);
      running = true;
      acceptingEvents = false;
      cancelRequested = false;
      deferredInterrupt = false;
      turnToken += 1;
      const expectedToken = turnToken;
      deferredToolCallIds.clear();
      currentRun = run;
      const liveTurnAbort = new AbortController();
      turnAbort = liveTurnAbort;
      const turnSignal = AbortSignal.any([run.signal, liveTurnAbort.signal]);
      permits = createAcpPermitTracker(
        () => running && turnToken === expectedToken,
        turnSignal
      );
      const liveQueue = eventStream<StreamPart>();
      queue = liveQueue;
      const promptDeferred = Promise.withResolvers<void>();
      activePromptDone = promptDeferred.promise;
      resolvePromptDone = promptDeferred.resolve;

      let turnBridge: AcpMcpBridgeSession | undefined;
      try {
        if (!connection) {
          await startProcess(run);
        }
        const liveConnection = connection;
        const liveCapabilities = protocolCapabilities;
        const liveEvents = events;
        if (!(liveConnection && liveCapabilities && liveEvents)) {
          throw new Error(`${driverId} process exited during initialization.`);
        }
        liveEvents.setRun(run);

        const prepareTurnBridge = async (): Promise<
          AcpMcpBridgeSession | undefined
        > => {
          if (!hasHostTools(run.tools)) {
            return undefined;
          }
          if (options.createMcpBridge === undefined) {
            throw new Error(
              "ACP host tools require an MCP bridge adapter (use @foundry/models/providers/acp or supply createMcpBridge)."
            );
          }
          return await options.createMcpBridge({
            agentId: options.agentId,
            capabilities: liveCapabilities,
            mcpTransport: options.mcpTransport ?? "auto",
            onDeferredInterrupt: () => {
              if (turnToken !== expectedToken) {
                return;
              }
              deferredInterrupt = true;
              fireCancel(
                expectedToken,
                `${driverId} turn deferred for approval.`
              );
            },
            recordStep: (call) => liveEvents.recordStep(call),
            report: liveEvents.report,
            run: { ...run, signal: turnSignal },
            serverName,
          });
        };

        const resolveTurnSession = async (
          servers: readonly AcpMcpServerDescriptor[]
        ) => {
          const usesHttpOrStdioMcp = servers.some(
            (server) => server.type !== "acp"
          );
          const requestedSessionId = run.nativeSessionId;
          const canReuse =
            activeSessionId !== undefined &&
            (requestedSessionId === undefined ||
              requestedSessionId === activeSessionId) &&
            !usesHttpOrStdioMcp &&
            !(sessionHadHttpOrStdioMcp && servers.length > 0);
          if (canReuse && activeSessionId !== undefined) {
            return {
              loadedSession: true,
              reused: true,
              sessionId: activeSessionId,
              sessionResponse: {} as Record<string, unknown>,
            };
          }
          const loadTarget =
            requestedSessionId ??
            (activeSessionId !== undefined &&
            (liveCapabilities.loadSession || liveCapabilities.resumeSession)
              ? activeSessionId
              : undefined);
          const {
            loaded: loadedSession,
            response: sessionResponse,
            sessionId,
          } = await openOrLoadSession(
            liveConnection,
            liveCapabilities,
            options,
            servers,
            loadTarget
          );
          activeSessionId = sessionId;
          appliedRuntimeMode = undefined;
          sessionHadHttpOrStdioMcp = usesHttpOrStdioMcp;
          return { loadedSession, reused: false, sessionId, sessionResponse };
        };

        const settlePromptSuccess = async (rawResponse: unknown) => {
          await liveEvents.drain();
          if (!running || turnToken !== expectedToken) {
            return;
          }
          await closeBridge(turnBridge);
          const terminalPart = promptResultStreamPart(
            rawResponse,
            driverId,
            deferredInterrupt,
            liveEvents.latestUsage()
          );
          if (terminalPart !== undefined) {
            liveQueue.push(terminalPart);
          }
          finishTurn(expectedToken, turnBridge);
        };

        const settlePromptFailure = async (error: unknown) => {
          await liveEvents.drain();
          if (!running || turnToken !== expectedToken) {
            return;
          }
          await closeBridge(turnBridge);
          if (!deferredInterrupt) {
            liveQueue.push(
              cancelRequested || run.signal.aborted
                ? { reason: `${driverId} turn interrupted.`, type: "abort" }
                : { error: safePromptFailure(driverId, error), type: "error" }
            );
          }
          finishTurn(expectedToken, turnBridge);
        };

        const attachRunAbort = () => {
          removeRunAbort?.();
          const onRunAbort = () => {
            fireCancel(expectedToken, `${driverId} turn canceled.`);
          };
          run.signal.addEventListener("abort", onRunAbort, { once: true });
          removeRunAbort = () =>
            run.signal.removeEventListener("abort", onRunAbort);
          if (run.signal.aborted) {
            throw run.signal.reason instanceof Error
              ? run.signal.reason
              : new Error(`${driverId} turn canceled.`);
          }
        };

        const configureSession = async (
          targetId: string,
          targetResponse: Record<string, unknown>,
          wasReused: boolean
        ) => {
          if (appliedRuntimeMode !== resolvedMode) {
            await applyAcpRuntimeMode(
              liveConnection,
              targetId,
              resolvedMode,
              targetResponse,
              options
            );
            appliedRuntimeMode = resolvedMode;
          }
          if (!wasReused) {
            await applyAcpModelSelection(
              liveConnection,
              targetId,
              options.modelId,
              targetResponse,
              options.modelConfigId
            );
          }
        };

        attachRunAbort();

        turnBridge = await prepareTurnBridge();
        if (turnBridge !== undefined) {
          activeMcpBridge = turnBridge;
        }
        const mcpServers = turnBridge?.mcpServers ?? [];
        const { loadedSession, reused, sessionId, sessionResponse } =
          await resolveTurnSession(mcpServers);
        await configureSession(sessionId, sessionResponse, reused);
        await run.onSessionId(sessionId);

        const includeInstructions = !(
          loadedSession || instructionsSentSessions.has(sessionId)
        );
        const promptText = buildPromptText(
          { ...run, input: textInput },
          options.instructions,
          includeInstructions
        );
        if (includeInstructions) {
          instructionsSentSessions.add(sessionId);
        }

        acceptingEvents = true;
        promptResponseWatermark = undefined;
        liveConnection
          .requestRaw(
            "session/prompt",
            {
              prompt: [{ text: promptText, type: "text" }],
              sessionId,
            },
            {
              onResponseDecoded: (watermark) => {
                if (turnToken === expectedToken) {
                  promptResponseWatermark = watermark;
                }
              },
            }
          )
          .then(settlePromptSuccess, settlePromptFailure);

        return {
          async *[Symbol.asyncIterator]() {
            try {
              yield* liveQueue.stream;
            } finally {
              if (running && turnToken === expectedToken) {
                await requestCancel(
                  expectedToken,
                  `${driverId} turn canceled.`,
                  true
                );
              }
              await closeBridge(turnBridge);
            }
          },
        };
      } catch (error) {
        finishTurn(expectedToken, turnBridge);
        await closeBridge(turnBridge);
        throw error;
      }
    },
  };
}
