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
  applyAcpConfigOptions,
  applyAcpModelSelection,
  applyAcpRuntimeMode,
  createAcpPermitTracker,
  handleAcpPermissionRequest,
  permissionOutcomeCancelled,
  resolveAcpRuntimeMode,
  resolveAcpSessionMeta,
  supportedAcpRuntimeModes,
} from "./permissions";
import {
  AcpConnection,
  clampQuietWindowMs,
  isAcpSessionNotFoundError,
  parseAcpCapabilities,
  type QuietWindowHandle,
  startQuietWindow,
} from "./rpc";
import type {
  AcpDriverOptions,
  AcpMcpBridgeContext,
  AcpMcpBridgeSession,
  AcpMcpServerDescriptor,
  AcpProtocolCapabilities,
} from "./types";

const DEFAULT_DRIVER_ID = "acp";
const DEFAULT_SERVER_NAME = "foundry";
const DEFAULT_PROTOCOL_VERSION = 1;
const DEFAULT_GRACEFUL_CANCEL_TIMEOUT_MS = 1500;
const DEFAULT_INITIALIZE_TIMEOUT_MS = 30_000;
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
  preferResume: boolean | undefined,
  allowResume: boolean | undefined
): readonly ("session/load" | "session/resume")[] {
  const canResume = allowResume !== false && capabilities.resumeSession;
  if (!(capabilities.loadSession || canResume)) {
    return [];
  }
  if (preferResume && canResume) {
    return capabilities.loadSession
      ? ["session/resume", "session/load"]
      : ["session/resume"];
  }
  if (capabilities.loadSession) {
    return canResume ? ["session/load", "session/resume"] : ["session/load"];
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
      if (raw === null || raw === undefined) {
        throw new SessionExpiredError(targetSessionId);
      }
      const response = record(raw);
      const returnedSessionId = nonEmpty(response.sessionId);
      if (
        returnedSessionId !== undefined &&
        returnedSessionId !== targetSessionId
      ) {
        throw new SessionExpiredError(targetSessionId);
      }
      return {
        fallback: false as const,
        response,
        sessionId: returnedSessionId ?? targetSessionId,
      };
    },
    (error: unknown) => {
      if (isAcpSessionNotFoundError(error)) {
        throw new SessionExpiredError(targetSessionId);
      }
      if (
        error instanceof JsonRpcError &&
        error.code === METHOD_NOT_FOUND_CODE
      ) {
        if (canFallback) {
          return { fallback: true as const };
        }
        throw new SessionExpiredError(targetSessionId);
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
  initResult: Record<string, unknown>,
  options: AcpDriverOptions,
  mcpServers: readonly AcpMcpServerDescriptor[],
  targetSessionId: string | undefined
): Promise<{
  readonly loaded: boolean;
  readonly metaApplied: boolean;
  readonly response: Record<string, unknown>;
  readonly sessionId: string;
}> {
  const label = options.id ?? DEFAULT_DRIVER_ID;
  const resolvedMeta = resolveAcpSessionMeta(options.sessionMeta, {
    initResult,
    ...(options.instructions === undefined
      ? {}
      : { instructions: options.instructions }),
  });
  const meta = resolvedMeta === undefined ? {} : { _meta: resolvedMeta };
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
    return {
      loaded: false,
      metaApplied: resolvedMeta !== undefined,
      response,
      sessionId,
    };
  }

  const methods = sessionLoadMethods(
    capabilities,
    options.preferResumeSession,
    options.allowResumeSession
  );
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
        metaApplied: resolvedMeta !== undefined,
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
  interrupted: boolean,
  latestUsage: ReturnType<typeof parseAcpUsage>
): StreamPart | undefined {
  if (deferredInterrupt) {
    return undefined;
  }
  if (interrupted) {
    return {
      reason: `${driverId} turn interrupted.`,
      type: "abort",
    };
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

function isAcpTunnelBridge(bridge: AcpMcpBridgeSession): boolean {
  return (
    bridge.mcpServers.length > 0 &&
    bridge.mcpServers.every((server) => server.type === "acp")
  );
}

function abortReasonError(signal: AbortSignal, fallbackMessage: string): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error(fallbackMessage);
}

export function createAcpDriver(options: AcpDriverOptions): HarnessTurnDriver {
  const driverId = options.id ?? DEFAULT_DRIVER_ID;
  const serverName = options.mcpServerName ?? DEFAULT_SERVER_NAME;
  const gracefulCancelTimeoutMs =
    options.gracefulCancelTimeoutMs ?? DEFAULT_GRACEFUL_CANCEL_TIMEOUT_MS;
  const initializeTimeoutMs =
    options.initializeTimeoutMs ?? DEFAULT_INITIALIZE_TIMEOUT_MS;
  const postLoadDrainMs = clampQuietWindowMs(options.postLoadDrainMs);
  const postPromptSettleMs = clampQuietWindowMs(options.postPromptSettleMs);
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
  let initResult: Record<string, unknown> = {};
  let events: ReturnType<typeof createAcpEvents> | undefined;
  let processAbort: AbortController | undefined;
  let currentRun: DriverRun | undefined;
  let turnAbort: AbortController | undefined;
  let permits: AcpPermitTracker | undefined;
  let activeMcpBridge: AcpMcpBridgeSession | undefined;
  let reusableAcpBridge: AcpMcpBridgeSession | undefined;
  let reusableBridgeOwnerToken: number | undefined;
  let queue: ReturnType<typeof eventStream<StreamPart>> | undefined;
  let activeSessionId: string | undefined;
  let activeFoundrySessionId: string | undefined;
  let sessionConfigured = false;
  let activeAvailableModes: unknown;
  let activeModeId: string | undefined;
  let appliedRuntimeMode: RuntimeMode | "unknown" | undefined;
  let sessionMcpKind: "none" | "acp" | "ephemeral" = "none";
  let running = false;
  let acceptingEvents = false;
  let cancelRequested = false;
  let deferredInterrupt = false;
  let promptSettling = false;
  let promptResponseWatermark: number | undefined;
  let turnToken = 0;
  let activePromptDone: Promise<void> | undefined;
  let resolvePromptDone: (() => void) | undefined;
  let removeRunAbort: (() => void) | undefined;
  let activeQuietWindow:
    | {
        readonly handle: QuietWindowHandle;
        readonly sessionId: string;
      }
    | undefined;
  const instructionsSentSessions = new Set<string>();
  const deferredToolCallIds = new Set<string>();
  const pendingPermissionReplies = new Map<JsonRpcId, () => boolean>();
  const cancelTimers = new Set<ReturnType<typeof setTimeout>>();
  const bridgeClosePromises = new WeakMap<AcpMcpBridgeSession, Promise<void>>();
  const activeBridgeCloses = new Set<Promise<void>>();
  const settlingConnections = new Set<Promise<void>>();

  const trackSettling = (target: AcpConnection | undefined): void => {
    if (target === undefined) {
      return;
    }
    const settled = target.settled.catch(() => undefined);
    settlingConnections.add(settled);
    settled.finally(() => {
      settlingConnections.delete(settled);
    });
  };

  const suspendAllBridges = (): void => {
    activeMcpBridge?.suspend?.();
    reusableAcpBridge?.suspend?.();
  };

  const clearCancelTimers = () => {
    for (const timer of cancelTimers) {
      clearTimeout(timer);
    }
    cancelTimers.clear();
  };

  const cancelQuietWindow = () => {
    activeQuietWindow?.handle.cancel();
    activeQuietWindow = undefined;
  };

  const waitQuietWindow = async (
    targetSessionId: string,
    quietMs: number,
    expectedToken: number,
    liveConnection: AcpConnection,
    signal: AbortSignal
  ): Promise<void> => {
    if (
      quietMs <= 0 ||
      cancelRequested ||
      signal.aborted ||
      liveConnection.closed ||
      turnToken !== expectedToken
    ) {
      return;
    }
    cancelQuietWindow();
    const handle = startQuietWindow(quietMs, signal);
    const entry = { handle, sessionId: targetSessionId };
    activeQuietWindow = entry;
    try {
      await handle.done;
    } finally {
      if (activeQuietWindow === entry) {
        activeQuietWindow = undefined;
      }
    }
  };

  const resetSessionBinding = () => {
    activeSessionId = undefined;
    activeFoundrySessionId = undefined;
    sessionConfigured = false;
    activeAvailableModes = undefined;
    activeModeId = undefined;
    appliedRuntimeMode = undefined;
    sessionMcpKind = "none";
    reusableBridgeOwnerToken = undefined;
  };

  const cancelAllPendingPermissions = (liveConnection?: AcpConnection) => {
    for (const [id, claim] of [...pendingPermissionReplies.entries()]) {
      if (claim()) {
        liveConnection?.respond(id, permissionOutcomeCancelled());
      }
    }
    pendingPermissionReplies.clear();
  };

  const closeBridge = (
    bridge: AcpMcpBridgeSession | undefined
  ): Promise<void> => {
    if (bridge === undefined) {
      return Promise.resolve();
    }
    if (activeMcpBridge === bridge) {
      activeMcpBridge = undefined;
    }
    if (reusableAcpBridge === bridge) {
      reusableAcpBridge = undefined;
      reusableBridgeOwnerToken = undefined;
    }
    const existing = bridgeClosePromises.get(bridge);
    if (existing !== undefined) {
      return existing;
    }
    const pending = Promise.resolve()
      .then(() => bridge.close())
      .catch(() => undefined);
    bridgeClosePromises.set(bridge, pending);
    activeBridgeCloses.add(pending);
    pending.finally(() => {
      activeBridgeCloses.delete(pending);
    });
    return pending;
  };

  const teardownTurnBridge = (
    bridge: AcpMcpBridgeSession | undefined,
    ownerToken?: number
  ): Promise<void> => {
    if (bridge === undefined) {
      return Promise.resolve();
    }
    if (bridge === reusableAcpBridge) {
      if (ownerToken === undefined || reusableBridgeOwnerToken === ownerToken) {
        bridge.suspend?.();
      }
      return Promise.resolve();
    }
    return closeBridge(bridge);
  };

  const closeAllBridges = (): Promise<void> => {
    const targets = new Set<AcpMcpBridgeSession>();
    if (activeMcpBridge !== undefined) {
      targets.add(activeMcpBridge);
    }
    if (reusableAcpBridge !== undefined) {
      targets.add(reusableAcpBridge);
    }
    const tasks: Promise<void>[] = [...activeBridgeCloses];
    for (const bridge of targets) {
      tasks.push(closeBridge(bridge));
    }
    return Promise.all(tasks).then(() => undefined);
  };

  const deferClosingOwnedBridges = (settled: Promise<void>): void => {
    const targets = new Set<AcpMcpBridgeSession>();
    if (activeMcpBridge !== undefined) {
      targets.add(activeMcpBridge);
      activeMcpBridge = undefined;
    }
    if (reusableAcpBridge !== undefined) {
      targets.add(reusableAcpBridge);
      reusableAcpBridge = undefined;
      reusableBridgeOwnerToken = undefined;
    }
    if (targets.size === 0) {
      return;
    }
    for (const bridge of targets) {
      bridge.suspend?.();
    }
    const deferredClose = settled
      .catch(() => undefined)
      .then(() =>
        Promise.all([...targets].map((bridge) => closeBridge(bridge)))
      )
      .then(() => undefined);
    activeBridgeCloses.add(deferredClose);
    deferredClose.finally(() => {
      activeBridgeCloses.delete(deferredClose);
    });
  };

  const finishTurn = (
    expectedToken?: number,
    bridgeToTeardown?: AcpMcpBridgeSession,
    deferBridgeClose = false
  ) => {
    if (expectedToken !== undefined && turnToken !== expectedToken) {
      return;
    }
    const owningToken = expectedToken ?? turnToken;
    const done = resolvePromptDone;
    resolvePromptDone = undefined;
    activePromptDone = undefined;
    running = false;
    acceptingEvents = false;
    cancelRequested = false;
    deferredInterrupt = false;
    promptSettling = false;
    promptResponseWatermark = undefined;
    turnToken += 1;
    deferredToolCallIds.clear();
    cancelQuietWindow();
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
    if (deferBridgeClose) {
      suspendAllBridges();
      return;
    }
    teardownTurnBridge(bridgeToTeardown ?? activeMcpBridge, owningToken).catch(
      () => undefined
    );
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
    if (!running || turnToken !== expectedToken) {
      return;
    }
    cancelRequested = true;
    turnAbort?.abort(new Error(reason));
    const targetConnection = connection;
    const targetSessionId = activeSessionId;
    const promptDone = activePromptDone;
    if (!targetConnection) {
      processAbort?.abort(new Error(reason));
      return;
    }
    cancelAllPendingPermissions(targetConnection);
    if (!waitForSettlement) {
      scheduleCancelFallback(targetConnection, expectedToken, reason);
      if (targetSessionId !== undefined) {
        targetConnection.notify("session/cancel", {
          sessionId: targetSessionId,
        });
      }
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, gracefulCancelTimeoutMs);
      cancelTimers.add(timer);
    });
    if (targetSessionId !== undefined) {
      targetConnection.notify("session/cancel", {
        sessionId: targetSessionId,
      });
    }
    if (promptDone !== undefined) {
      await Promise.race([promptDone, deadline]);
    }
    if (timer !== undefined) {
      clearTimeout(timer);
      cancelTimers.delete(timer);
    }
    if (
      running &&
      connection === targetConnection &&
      turnToken === expectedToken
    ) {
      targetConnection.close(new Error(reason));
    }
  };

  const fireCancel = (expectedToken: number, reason: string): void => {
    requestCancel(expectedToken, reason, false).catch(() => undefined);
  };

  const respondMcpError = async (
    liveConnection: AcpConnection,
    id: JsonRpcId | undefined,
    message: string,
    code = SERVER_ERROR_CODE
  ): Promise<void> => {
    if (id !== undefined) {
      await liveConnection.respondError(id, { code, message });
    }
  };

  const isPromptCompleted = (): boolean =>
    promptSettling || promptResponseWatermark !== undefined;

  const mcpMessageRejection = (): string | undefined => {
    if (cancelRequested) {
      return "ACP turn cancelled.";
    }
    if (isPromptCompleted()) {
      return "ACP turn already completed.";
    }
    return undefined;
  };

  const handleMcpRequest = async (
    liveConnection: AcpConnection,
    method: string,
    params: Record<string, unknown>,
    id?: JsonRpcId
  ): Promise<void> => {
    const rejection =
      method === "mcp/message" ? mcpMessageRejection() : undefined;
    if (rejection !== undefined) {
      await respondMcpError(liveConnection, id, rejection);
      return;
    }
    const bridge = activeMcpBridge;
    if (!bridge) {
      await respondMcpError(liveConnection, id, "No active MCP bridge.");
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
      await respondMcpError(
        liveConnection,
        id,
        error instanceof JsonRpcError
          ? error.message
          : "MCP over ACP request failed.",
        error instanceof JsonRpcError ? error.code : SERVER_ERROR_CODE
      );
    }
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
      drainUpdates: () => liveEvents.drain(),
      getAssertedServers: (toolCallId) =>
        liveEvents.getAssertedServers(toolCallId),
      getTrackedToolCall: (toolCallId) => liveEvents.getToolCall(toolCallId),
      id,
      isContradictedToolCall: (toolCallId) =>
        liveEvents.isContradictedToolCall(toolCallId),
      isNativeToolCall: (toolCallId) => liveEvents.isNativeToolCall(toolCallId),
      isSettled: () =>
        !running ||
        cancelRequested ||
        isPromptCompleted() ||
        turnToken !== expectedToken,
      markDeniedToolCall: (toolCallId) =>
        liveEvents.markDeniedToolCall(toolCallId),
      markFoundryMcpToolCall: (toolCallId) =>
        liveEvents.markFoundryMcpToolCall(toolCallId),
      markNativeToolCall: (toolCall) => liveEvents.markNativeToolCall(toolCall),
      matchFoundryMcpTool: options.matchFoundryMcpTool,
      onDeferredInterrupt,
      onPermitAbort,
      params,
      permits: livePermits,
      recordStep: (call, stepOptions) =>
        liveEvents.recordStep(call, stepOptions),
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

  const bumpActiveQuietWindow = (): void => {
    if (
      activeSessionId !== undefined &&
      activeQuietWindow?.sessionId === activeSessionId
    ) {
      activeQuietWindow.handle.bump();
    }
  };

  const observeModeUpdate = (params: Record<string, unknown>): void => {
    const update = record(params.update);
    if (nonEmpty(update.sessionUpdate) !== "current_mode_update") {
      return;
    }
    const reportedModeId =
      nonEmpty(update.currentModeId) ?? nonEmpty(update.modeId);
    if (reportedModeId === undefined || reportedModeId === activeModeId) {
      return;
    }
    activeModeId = reportedModeId;
    if (
      options.resolveRuntimeModeId !== undefined ||
      options.runtimeModeMap !== undefined ||
      options.modeConfigOption !== undefined
    ) {
      appliedRuntimeMode = "unknown";
    }
  };

  const receiveSessionUpdate = (
    params: Record<string, unknown>,
    seq?: number
  ): void => {
    if (activeSessionId === undefined || params.sessionId !== activeSessionId) {
      return;
    }
    observeModeUpdate(params);
    const afterPrompt =
      promptResponseWatermark !== undefined &&
      seq !== undefined &&
      seq > promptResponseWatermark;
    if (afterPrompt) {
      const isTrailingUsage =
        postPromptSettleMs > 0 &&
        promptSettling &&
        nonEmpty(record(params.update).sessionUpdate) === "usage_update";
      if (isTrailingUsage) {
        bumpActiveQuietWindow();
        events?.enqueueSessionUpdate(params);
      }
      return;
    }
    bumpActiveQuietWindow();
    events?.enqueueSessionUpdate(params);
  };

  const receiveNotification = (
    liveConnection: AcpConnection,
    method: string,
    params: Record<string, unknown>,
    seq?: number
  ): void => {
    if (method === "session/update") {
      receiveSessionUpdate(params, seq);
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
    if (method === "session/request_permission") {
      const matchingSession =
        running &&
        !cancelRequested &&
        !isPromptCompleted() &&
        activeSessionId !== undefined &&
        params.sessionId === activeSessionId;
      if (matchingSession && events && currentRun && permits && turnAbort) {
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
      liveConnection.respond(id, permissionOutcomeCancelled());
      return;
    }
    liveConnection.rejectUnsupported(id, method);
  };

  const assertInitCurrent = (run: DriverRun, expectedToken: number): void => {
    if (
      !running ||
      turnToken !== expectedToken ||
      cancelRequested ||
      run.signal.aborted
    ) {
      throw abortReasonError(run.signal, `${driverId} turn canceled.`);
    }
  };

  const authenticateIfConfigured = async (
    liveConnection: AcpConnection,
    run: DriverRun,
    expectedToken: number
  ): Promise<void> => {
    const authMethodId = nonEmpty(options.authMethodId);
    if (authMethodId === undefined || options.authenticateEagerly === false) {
      return;
    }
    await liveConnection.request(
      "authenticate",
      { methodId: authMethodId },
      { timeoutMs: initializeTimeoutMs }
    );
    assertInitCurrent(run, expectedToken);
  };

  const startProcess = async (
    run: DriverRun,
    expectedToken: number
  ): Promise<void> => {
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

    const liveEvents = createAcpEvents({
      agentId: options.agentId,
      driverId,
      hasActiveMcpBridge: () => activeMcpBridge !== undefined,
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

    let liveConnection: AcpConnection | undefined;
    let closedDuringConstruction = false;
    liveConnection = new AcpConnection(child, {
      label: driverId,
      onClose: (error) => {
        if (liveConnection === undefined) {
          closedDuringConstruction = true;
        } else {
          trackSettling(liveConnection);
        }
        const closedEvents = events;
        if (liveConnection !== undefined && connection === liveConnection) {
          connection = undefined;
          protocolCapabilities = undefined;
          initResult = {};
          resetSessionBinding();
          instructionsSentSessions.clear();
          deferClosingOwnedBridges(liveConnection.settled);
        }
        cancelQuietWindow();
        if (processAbort === initAbort) {
          initAbort.abort(error);
          processAbort = undefined;
        }
        if (running) {
          if (deferredInterrupt) {
            finishTurn(undefined, undefined, true);
          } else if (cancelRequested || currentRun?.signal.aborted) {
            queue?.push({
              reason: `${driverId} turn interrupted.`,
              type: "abort",
            });
            finishTurn(undefined, undefined, true);
          } else {
            queue?.push({ error, type: "error" });
            finishTurn(undefined, undefined, true);
          }
        }
        closedEvents?.close().catch(() => undefined);
      },
      onMessage: receive,
      signal: initAbort.signal,
    });
    if (closedDuringConstruction) {
      trackSettling(liveConnection);
    }

    try {
      const requestedVersion =
        options.protocolVersion ?? DEFAULT_PROTOCOL_VERSION;
      const initResponse = await liveConnection.request(
        "initialize",
        {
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
        },
        { timeoutMs: initializeTimeoutMs }
      );
      const parsedCapabilities = parseAcpCapabilities(
        initResponse,
        requestedVersion,
        options.acceptedProtocolVersions
      );
      const parsedInitResult = record(initResponse);
      assertInitCurrent(run, expectedToken);
      await authenticateIfConfigured(liveConnection, run, expectedToken);
      connection = liveConnection;
      events = liveEvents;
      protocolCapabilities = parsedCapabilities;
      initResult = parsedInitResult;
    } catch (error) {
      trackSettling(liveConnection);
      liveConnection.close(new Error(`${driverId} initialization failed.`));
      if (processAbort === initAbort) {
        processAbort = undefined;
      }
      await Promise.all([
        liveConnection.settled.catch(() => undefined),
        ...settlingConnections,
      ]);
      throw error;
    }
  };

  const cleanupFailedRun = async (
    expectedToken: number,
    turnBridge: AcpMcpBridgeSession | undefined,
    locallyCreatedBridge: AcpMcpBridgeSession | undefined
  ): Promise<void> => {
    const deferBridgeClose =
      connection === undefined && settlingConnections.size > 0;
    const shouldCloseReusable =
      !sessionConfigured && activeSessionId !== undefined;
    const capturedReusable = shouldCloseReusable
      ? reusableAcpBridge
      : undefined;
    const shouldTeardownTurn = turnToken === expectedToken;
    const pendingSettling = deferBridgeClose ? [...settlingConnections] : [];
    if (shouldCloseReusable) {
      resetSessionBinding();
    }
    if (deferBridgeClose) {
      suspendAllBridges();
      turnBridge?.suspend?.();
      locallyCreatedBridge?.suspend?.();
    }
    if (shouldTeardownTurn) {
      finishTurn(expectedToken, turnBridge, deferBridgeClose);
    }
    if (pendingSettling.length > 0) {
      await Promise.all(pendingSettling);
    }
    await closeBridge(capturedReusable);
    if (shouldTeardownTurn || deferBridgeClose) {
      await teardownTurnBridge(turnBridge, expectedToken);
    }
    if (
      locallyCreatedBridge !== undefined &&
      locallyCreatedBridge !== reusableAcpBridge
    ) {
      await closeBridge(locallyCreatedBridge);
    }
  };

  return {
    capabilities,
    async close() {
      const liveConnection = connection;
      const liveEvents = events;
      const liveProcessAbort = processAbort;
      suspendAllBridges();
      finishTurn(undefined, undefined, true);
      trackSettling(liveConnection);
      liveConnection?.close(new Error(`${driverId} connection closed.`));
      liveProcessAbort?.abort();
      try {
        await liveEvents?.close();
        await Promise.all([
          liveConnection?.settled.catch(() => undefined),
          ...settlingConnections,
        ]);
      } finally {
        await closeAllBridges();
      }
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

      const isTurnCurrent = (expectedConnection?: AcpConnection): boolean =>
        running &&
        turnToken === expectedToken &&
        !cancelRequested &&
        !run.signal.aborted &&
        (expectedConnection === undefined || connection === expectedConnection);

      const assertTurnCurrent = (expectedConnection?: AcpConnection): void => {
        if (!isTurnCurrent(expectedConnection)) {
          throw abortReasonError(run.signal, `${driverId} turn canceled.`);
        }
      };

      let turnBridge: AcpMcpBridgeSession | undefined;
      let locallyCreatedBridge: AcpMcpBridgeSession | undefined;
      try {
        if (!connection) {
          await startProcess(run, expectedToken);
        }
        const liveConnection = connection;
        const liveCapabilities = protocolCapabilities;
        const liveEvents = events;
        assertTurnCurrent(liveConnection);
        if (!(liveConnection && liveCapabilities && liveEvents)) {
          throw new Error(`${driverId} process exited during initialization.`);
        }
        liveEvents.setRun(run);

        const buildBridgeContext = (): AcpMcpBridgeContext => ({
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
          recordStep: (call, stepOptions) =>
            !running || turnToken !== expectedToken
              ? Promise.resolve(false)
              : liveEvents.recordStep(call, stepOptions),
          report: (event) =>
            !running || turnToken !== expectedToken
              ? Promise.resolve()
              : liveEvents.report(event),
          run: { ...run, signal: turnSignal },
          serverName,
        });

        const sameSessionRequested =
          sessionConfigured &&
          activeSessionId !== undefined &&
          run.nativeSessionId !== undefined &&
          run.nativeSessionId === activeSessionId &&
          activeFoundrySessionId === run.sessionId;

        const releaseUnusedReusableBridge = async (): Promise<void> => {
          if (sameSessionRequested) {
            reusableAcpBridge?.suspend?.();
            return;
          }
          await closeBridge(reusableAcpBridge);
        };

        const prepareTurnBridge = async (): Promise<{
          readonly bridge: AcpMcpBridgeSession | undefined;
          readonly reboundExisting: boolean;
        }> => {
          if (!hasHostTools(run.tools)) {
            await releaseUnusedReusableBridge();
            return { bridge: undefined, reboundExisting: false };
          }
          if (
            (options.mcpTransport ?? "auto") === "acp" &&
            !liveCapabilities.mcpAcp
          ) {
            throw new Error(
              `${driverId} does not support MCP-over-ACP (mcpCapabilities.acp); host tools cannot be bridged with mcpTransport "acp".`
            );
          }
          if (
            sameSessionRequested &&
            sessionMcpKind === "acp" &&
            reusableAcpBridge?.rebind !== undefined
          ) {
            await reusableAcpBridge.rebind(buildBridgeContext());
            assertTurnCurrent(liveConnection);
            reusableBridgeOwnerToken = expectedToken;
            return { bridge: reusableAcpBridge, reboundExisting: true };
          }
          if (options.createMcpBridge === undefined) {
            throw new Error(
              "ACP host tools require an MCP bridge adapter (use @foundry/models/providers/acp or supply createMcpBridge)."
            );
          }
          await closeBridge(reusableAcpBridge);
          assertTurnCurrent(liveConnection);
          const created = await options.createMcpBridge(buildBridgeContext());
          locallyCreatedBridge = created;
          assertTurnCurrent(liveConnection);
          return { bridge: created, reboundExisting: false };
        };

        const recordSessionBridgeKind = (
          bridge: AcpMcpBridgeSession | undefined
        ): void => {
          if (bridge === undefined) {
            sessionMcpKind = "none";
            reusableBridgeOwnerToken = undefined;
            return;
          }
          if (isAcpTunnelBridge(bridge)) {
            sessionMcpKind = "acp";
            reusableAcpBridge =
              bridge.rebind === undefined ? undefined : bridge;
            reusableBridgeOwnerToken =
              bridge.rebind === undefined ? undefined : expectedToken;
            if (
              reusableAcpBridge === bridge &&
              locallyCreatedBridge === bridge
            ) {
              locallyCreatedBridge = undefined;
            }
            return;
          }
          sessionMcpKind = "ephemeral";
          reusableBridgeOwnerToken = undefined;
        };

        const resolveTurnSession = async (
          bridge: AcpMcpBridgeSession | undefined,
          reboundExisting: boolean
        ) => {
          const servers: readonly AcpMcpServerDescriptor[] =
            bridge?.mcpServers ?? [];
          const canReuseWithoutReload =
            sameSessionRequested &&
            (reboundExisting ||
              (servers.length === 0 && sessionMcpKind !== "ephemeral"));
          if (canReuseWithoutReload && activeSessionId !== undefined) {
            return {
              loadedSession: true,
              reused: true,
              sessionId: activeSessionId,
              sessionResponse: {} as Record<string, unknown>,
            };
          }
          const canReload =
            liveCapabilities.loadSession ||
            (options.allowResumeSession !== false &&
              liveCapabilities.resumeSession);
          if (sameSessionRequested && servers.length > 0 && !canReload) {
            throw new Error(
              `${driverId} cannot attach MCP servers to an existing session without loadSession or resume support.`
            );
          }
          const opened = await openOrLoadSession(
            liveConnection,
            liveCapabilities,
            initResult,
            options,
            servers,
            run.nativeSessionId
          );
          assertTurnCurrent(liveConnection);
          activeSessionId = opened.sessionId;
          activeFoundrySessionId = run.sessionId;
          sessionConfigured = false;
          activeAvailableModes = undefined;
          activeModeId = undefined;
          appliedRuntimeMode = undefined;
          if (
            opened.metaApplied &&
            options.skipPromptInstructionsWhenMetaApplied === true
          ) {
            instructionsSentSessions.add(opened.sessionId);
          }
          recordSessionBridgeKind(bridge);
          return {
            loadedSession: opened.loaded,
            reused: false,
            sessionId: opened.sessionId,
            sessionResponse: opened.response,
          };
        };

        const settlePromptSuccess = async (rawResponse: unknown) => {
          if (turnToken === expectedToken) {
            promptSettling = true;
          }
          if (
            postPromptSettleMs > 0 &&
            !deferredInterrupt &&
            !cancelRequested &&
            !run.signal.aborted &&
            activeSessionId !== undefined
          ) {
            await waitQuietWindow(
              activeSessionId,
              postPromptSettleMs,
              expectedToken,
              liveConnection,
              turnSignal
            );
          }
          if (turnToken === expectedToken) {
            promptSettling = false;
            promptResponseWatermark = 0;
          }
          await liveEvents.drain();
          if (!running || turnToken !== expectedToken) {
            return;
          }
          acceptingEvents = false;
          await teardownTurnBridge(turnBridge, expectedToken);
          const terminalPart = promptResultStreamPart(
            rawResponse,
            driverId,
            deferredInterrupt,
            cancelRequested || run.signal.aborted,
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
          if (
            !(deferredInterrupt || cancelRequested || run.signal.aborted) &&
            isAcpSessionNotFoundError(error)
          ) {
            const expiredSessionId = activeSessionId;
            resetSessionBinding();
            await closeBridge(reusableAcpBridge);
            await teardownTurnBridge(turnBridge, expectedToken);
            liveQueue.push({
              error: new SessionExpiredError(expiredSessionId),
              type: "error",
            });
            finishTurn(expectedToken, turnBridge);
            return;
          }
          await teardownTurnBridge(turnBridge, expectedToken);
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
          assertTurnCurrent(liveConnection);
        };

        const buildReusedModeResponse = (
          base: Record<string, unknown>,
          previousMode: RuntimeMode | "unknown" | undefined,
          previousModeId: string | undefined
        ): Record<string, unknown> => ({
          ...base,
          modes: {
            ...(activeAvailableModes === undefined
              ? {}
              : { availableModes: activeAvailableModes }),
            ...(previousMode !== "unknown" && previousModeId !== undefined
              ? { currentModeId: previousModeId }
              : {}),
          },
        });

        const configureSession = async (
          targetId: string,
          targetResponse: Record<string, unknown>,
          wasReused: boolean
        ) => {
          let effectiveResponse = targetResponse;
          if (!wasReused) {
            activeAvailableModes = record(targetResponse.modes).availableModes;
            const refreshedAfterModel = await applyAcpModelSelection(
              liveConnection,
              targetId,
              options.modelId,
              targetResponse,
              options.modelConfigId
            );
            assertTurnCurrent(liveConnection);
            const refreshedAfterConfig = await applyAcpConfigOptions(
              liveConnection,
              targetId,
              options.configOptions,
              refreshedAfterModel,
              () => assertTurnCurrent(liveConnection),
              options.modeConfigOption?.configId
            );
            effectiveResponse =
              refreshedAfterConfig.length > 0
                ? { ...targetResponse, configOptions: refreshedAfterConfig }
                : targetResponse;
          }
          if (appliedRuntimeMode === resolvedMode) {
            return;
          }
          const previousMode = appliedRuntimeMode;
          const previousModeId = activeModeId;
          appliedRuntimeMode = "unknown";
          activeModeId = undefined;
          const modeResponse = wasReused
            ? buildReusedModeResponse(
                effectiveResponse,
                previousMode,
                previousModeId
              )
            : effectiveResponse;
          const nextModeId = await applyAcpRuntimeMode(
            liveConnection,
            targetId,
            resolvedMode,
            modeResponse,
            options,
            previousMode
          );
          assertTurnCurrent(liveConnection);
          appliedRuntimeMode = resolvedMode;
          activeModeId = nextModeId;
        };

        const nextPromptText = (
          targetSessionId: string,
          wasLoaded: boolean
        ): string => {
          const includeInstructions = !(
            wasLoaded || instructionsSentSessions.has(targetSessionId)
          );
          if (includeInstructions) {
            instructionsSentSessions.add(targetSessionId);
          }
          return buildPromptText(
            { ...run, input: textInput },
            options.instructions,
            includeInstructions
          );
        };

        const drainLoadedHistory = async (
          wasLoaded: boolean,
          wasReused: boolean,
          targetSessionId: string
        ): Promise<void> => {
          if (!(wasLoaded && !wasReused && postLoadDrainMs > 0)) {
            return;
          }
          await waitQuietWindow(
            targetSessionId,
            postLoadDrainMs,
            expectedToken,
            liveConnection,
            turnSignal
          );
          assertTurnCurrent(liveConnection);
        };

        const sendPromptRequest = (
          targetSessionId: string,
          text: string
        ): void => {
          liveConnection
            .requestRaw(
              "session/prompt",
              {
                prompt: [{ text, type: "text" }],
                sessionId: targetSessionId,
              },
              {
                onResponseDecoded: (watermark) => {
                  if (turnToken === expectedToken) {
                    promptResponseWatermark = watermark;
                    promptSettling = true;
                    cancelAllPendingPermissions(liveConnection);
                  }
                },
              }
            )
            .then(settlePromptSuccess, settlePromptFailure);
        };

        attachRunAbort();

        const prepared = await prepareTurnBridge();
        turnBridge = prepared.bridge;
        if (turnBridge !== undefined) {
          activeMcpBridge = turnBridge;
        }
        const { loadedSession, reused, sessionId, sessionResponse } =
          await resolveTurnSession(turnBridge, prepared.reboundExisting);
        await drainLoadedHistory(loadedSession, reused, sessionId);
        await configureSession(sessionId, sessionResponse, reused);
        sessionConfigured = true;
        await run.onSessionId(sessionId);
        assertTurnCurrent(liveConnection);

        const promptText = nextPromptText(sessionId, loadedSession);

        await liveEvents.drain();
        assertTurnCurrent(liveConnection);
        acceptingEvents = true;
        promptSettling = false;
        promptResponseWatermark = undefined;
        sendPromptRequest(sessionId, promptText);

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
              if (connection !== liveConnection || liveConnection.closed) {
                turnBridge?.suspend?.();
                await liveConnection.settled.catch(() => undefined);
              }
              await teardownTurnBridge(turnBridge, expectedToken);
            }
          },
        };
      } catch (error) {
        await cleanupFailedRun(expectedToken, turnBridge, locallyCreatedBridge);
        throw error;
      }
    },
  };
}
