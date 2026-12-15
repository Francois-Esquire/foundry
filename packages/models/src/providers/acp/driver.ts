import {
  type HarnessCapabilities,
  type HarnessTurnDriver,
  type RuntimeMode,
  resolveRuntimeMode,
  SessionExpiredError,
  type StreamPart,
  validateHarnessProfile,
} from "@foundry/core/agents";
import { eventStream } from "../harness/event-stream";
import { JsonRpcError, type JsonRpcId } from "../harness/json-rpc";
import { inputText, nonEmpty, record } from "../harness/payload";
import { createPermitScope, type PermitScope } from "../harness/permit-scope";
import type { DriverRun } from "../harness/tool-report";
import { buildAcpFinishPart, createAcpEvents, parseAcpUsage } from "./events";
import { AcpToolCallLedger } from "./ledger";
import {
  handleAcpPermissionRequest,
  permissionOutcomeCancelled,
} from "./permissions";
import { isAcpSessionNotFoundError } from "./rpc";
import {
  AcpSession,
  buildAcpPromptText,
  clampQuietWindowMs,
  DEFAULT_INITIALIZE_TIMEOUT_MS,
  sanitizeAcpPromptError,
  supportedAcpRuntimeModes,
} from "./session";
import type {
  AcpDriverOptions,
  AcpMcpBridgeContext,
  AcpMcpBridgeSession,
  AcpMcpServerDescriptor,
} from "./types";

const DEFAULT_DRIVER_ID = "acp";
const DEFAULT_SERVER_NAME = "foundry";
const DEFAULT_GRACEFUL_CANCEL_TIMEOUT_MS = 1500;
const SERVER_ERROR_CODE = -32_000;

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
    return { reason: `${driverId} turn interrupted.`, type: "abort" };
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
  return stopReason === "cancelled"
    ? { reason: `${driverId} turn interrupted.`, type: "abort" }
    : buildAcpFinishPart(
        stopReason,
        parseAcpUsage(response.usage) ?? latestUsage
      );
}

async function invokeBridgeMethod(
  bridge: AcpMcpBridgeSession,
  method: string,
  params: Record<string, unknown>,
  isNotification: boolean
): Promise<{ readonly handled: boolean; readonly result?: unknown }> {
  if (method === "mcp/connect" && bridge.handleConnect) {
    return { handled: true, result: await bridge.handleConnect(params) };
  }
  if (method === "mcp/disconnect" && bridge.handleDisconnect) {
    return { handled: true, result: await bridge.handleDisconnect(params) };
  }
  if (method === "mcp/message" && bridge.handleMessage) {
    return {
      handled: true,
      result: (await bridge.handleMessage(params, isNotification)) ?? null,
    };
  }
  return { handled: false };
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
    enforcesApprovalHook: false,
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

  let session: AcpSession | undefined;
  let events: ReturnType<typeof createAcpEvents> | undefined;
  let processAbort: AbortController | undefined;
  let currentRun: DriverRun | undefined;
  let turnAbort: AbortController | undefined;
  let permits: PermitScope | undefined;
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
  let promptResponseDecoded = false;
  let promptResponseWatermark: number | undefined;
  let turnToken = 0;
  let activePromptDone: Promise<void> | undefined;
  let activePromptSettlement: Promise<void> | undefined;
  let resolvePromptDone: (() => void) | undefined;
  let removeRunAbort: (() => void) | undefined;
  const instructionsSentSessions = new Set<string>();
  const pendingPermissionReplies = new Map<JsonRpcId, () => boolean>();
  const bridgeClosePromises = new WeakMap<AcpMcpBridgeSession, Promise<void>>();
  const activeBridgeCloses = new Set<Promise<void>>();
  const settlingSessions = new Set<Promise<void>>();

  const trackSettling = (target: AcpSession | undefined): void => {
    if (!target) {
      return;
    }
    const settled = target.settled.catch(() => undefined);
    settlingSessions.add(settled);
    settled.finally(() => settlingSessions.delete(settled));
  };

  const ownedBridges = (detach = false): AcpMcpBridgeSession[] => {
    const bridges = new Set<AcpMcpBridgeSession>();
    if (activeMcpBridge) {
      bridges.add(activeMcpBridge);
      if (detach) {
        activeMcpBridge = undefined;
      }
    }
    if (reusableAcpBridge) {
      bridges.add(reusableAcpBridge);
      if (detach) {
        reusableAcpBridge = undefined;
        reusableBridgeOwnerToken = undefined;
      }
    }
    return [...bridges];
  };

  const suspendAllBridges = () => {
    for (const bridge of ownedBridges()) {
      bridge.suspend?.();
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

  const cancelAllPendingPermissions = (liveSession?: AcpSession) => {
    for (const [id, claim] of [...pendingPermissionReplies.entries()]) {
      if (claim()) {
        liveSession?.connection.respond(id, permissionOutcomeCancelled());
      }
    }
    pendingPermissionReplies.clear();
  };

  const closeBridge = (bridge?: AcpMcpBridgeSession): Promise<void> => {
    if (!bridge) {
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
    if (existing) {
      return existing;
    }
    const pending = Promise.resolve()
      .then(() => bridge.close())
      .catch(() => undefined);
    bridgeClosePromises.set(bridge, pending);
    activeBridgeCloses.add(pending);
    pending.finally(() => activeBridgeCloses.delete(pending));
    return pending;
  };

  const teardownTurnBridge = (
    bridge?: AcpMcpBridgeSession,
    ownerToken?: number
  ): Promise<void> => {
    if (!bridge) {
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

  const closeAllBridges = (): Promise<void> =>
    Promise.all([
      ...activeBridgeCloses,
      ...ownedBridges().map((bridge) => closeBridge(bridge)),
    ]).then(() => undefined);

  const deferClosingOwnedBridges = (settled: Promise<void>): void => {
    const targets = ownedBridges(true);
    if (targets.length === 0) {
      return;
    }
    for (const bridge of targets) {
      bridge.suspend?.();
    }
    const deferredClose = settled
      .catch(() => undefined)
      .then(() => Promise.all(targets.map((bridge) => closeBridge(bridge))))
      .then(() => undefined);
    activeBridgeCloses.add(deferredClose);
    deferredClose.finally(() => activeBridgeCloses.delete(deferredClose));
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
    activePromptSettlement = undefined;
    running = false;
    acceptingEvents = false;
    cancelRequested = false;
    deferredInterrupt = false;
    promptSettling = false;
    promptResponseDecoded = false;
    promptResponseWatermark = undefined;
    turnToken += 1;
    session?.cancelQuietWindow();
    session?.clearCancelTimers();
    cancelAllPendingPermissions(session);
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
    const targetSession = session;
    const promptDone = activePromptDone;
    if (!targetSession) {
      processAbort?.abort(new Error(reason));
      return;
    }
    cancelAllPendingPermissions(targetSession);
    await targetSession.cancel(activeSessionId, gracefulCancelTimeoutMs, {
      reason,
      shouldClose: () =>
        running && session === targetSession && turnToken === expectedToken,
      ...(waitForSettlement && promptDone !== undefined
        ? { waitForSettlement: promptDone }
        : {}),
    });
  };

  const fireCancel = (expectedToken: number, reason: string): void => {
    requestCancel(expectedToken, reason, false).catch(() => undefined);
  };

  const isPromptCompleted = (): boolean =>
    promptSettling || promptResponseWatermark !== undefined;

  const mcpRejection = (method: string): string | undefined => {
    if (method !== "mcp/message") {
      return undefined;
    }
    if (cancelRequested) {
      return "ACP turn cancelled.";
    }
    return isPromptCompleted() ? "ACP turn already completed." : undefined;
  };

  const handleMcpRequest = async (
    liveSession: AcpSession,
    method: string,
    params: Record<string, unknown>,
    id?: JsonRpcId
  ): Promise<void> => {
    const respondErr = (message: string, code = SERVER_ERROR_CODE) =>
      id === undefined
        ? Promise.resolve()
        : liveSession.connection.respondError(id, { code, message });
    const rejection = mcpRejection(method);
    if (rejection !== undefined) {
      await respondErr(rejection);
      return;
    }
    const bridge = activeMcpBridge;
    if (!bridge) {
      await respondErr("No active MCP bridge.");
      return;
    }
    try {
      const dispatched = await invokeBridgeMethod(
        bridge,
        method,
        params,
        id === undefined
      );
      if (id === undefined) {
        return;
      }
      await (dispatched.handled
        ? liveSession.connection.respond(id, dispatched.result)
        : liveSession.connection.rejectUnsupported(id, method));
    } catch (error) {
      const isRpc = error instanceof JsonRpcError;
      await respondErr(
        isRpc ? error.message : "MCP over ACP request failed.",
        isRpc ? error.code : SERVER_ERROR_CODE
      );
    }
  };

  const dispatchPermissionRequest = (
    liveSession: AcpSession,
    liveEvents: ReturnType<typeof createAcpEvents>,
    run: DriverRun,
    livePermits: PermitScope,
    liveTurnAbort: AbortController,
    params: Record<string, unknown>,
    id: JsonRpcId
  ): void => {
    const expectedToken = turnToken;
    handleAcpPermissionRequest({
      connection: liveSession.connection,
      drainUpdates: () => liveEvents.drain(),
      id,
      isSettled: () =>
        !running ||
        cancelRequested ||
        isPromptCompleted() ||
        turnToken !== expectedToken,
      ledger: liveEvents.ledger,
      onDeferredInterrupt: (toolCallId) => {
        if (turnToken !== expectedToken) {
          return;
        }
        deferredInterrupt = true;
        liveEvents.ledger.markDeferred(toolCallId);
        fireCancel(expectedToken, `${driverId} turn deferred for approval.`);
      },
      onPermitAbort: () => {
        if (turnToken === expectedToken) {
          fireCancel(expectedToken, `${driverId} tool permit revoked.`);
        }
      },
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
      signal: AbortSignal.any([run.signal, liveTurnAbort.signal]),
    }).catch(() => {
      if (pendingPermissionReplies.get(id)?.()) {
        liveSession.connection.respond(id, permissionOutcomeCancelled());
      }
    });
  };

  const receiveSessionUpdate = (
    liveSession: AcpSession,
    params: Record<string, unknown>,
    seq?: number
  ): void => {
    if (activeSessionId === undefined || params.sessionId !== activeSessionId) {
      return;
    }
    const update = record(params.update);
    const kind = nonEmpty(update.sessionUpdate);
    if (kind === "current_mode_update") {
      const reportedModeId =
        nonEmpty(update.currentModeId) ?? nonEmpty(update.modeId);
      if (reportedModeId !== undefined && reportedModeId !== activeModeId) {
        activeModeId = reportedModeId;
        if (
          options.resolveRuntimeModeId !== undefined ||
          options.runtimeModeMap !== undefined ||
          options.modeConfigOption !== undefined
        ) {
          appliedRuntimeMode = "unknown";
        }
      }
    }
    const afterPrompt =
      promptResponseWatermark !== undefined &&
      seq !== undefined &&
      seq > promptResponseWatermark;
    if (
      afterPrompt &&
      !(postPromptSettleMs > 0 && promptSettling && kind === "usage_update")
    ) {
      return;
    }
    liveSession.bumpQuietWindow(activeSessionId);
    events?.enqueueSessionUpdate(params);
  };

  const receive = (
    liveSession: AcpSession,
    method: string,
    params: Record<string, unknown>,
    id?: JsonRpcId,
    seq?: number
  ): void => {
    if (session !== liveSession) {
      return;
    }
    if (id === undefined) {
      if (method === "session/update") {
        receiveSessionUpdate(liveSession, params, seq);
      } else if (method === "mcp/message") {
        handleMcpRequest(liveSession, method, params).catch(() => undefined);
      }
      return;
    }
    if (isMcpBridgeMethod(method)) {
      handleMcpRequest(liveSession, method, params, id).catch(() => undefined);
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
          liveSession,
          events,
          currentRun,
          permits,
          turnAbort,
          params,
          id
        );
        return;
      }
      liveSession.connection.respond(id, permissionOutcomeCancelled());
      return;
    }
    liveSession.connection.rejectUnsupported(id, method);
  };

  const assertTurnActive = (
    run: DriverRun,
    expectedToken: number,
    expectedSession?: AcpSession
  ): void => {
    if (
      !running ||
      turnToken !== expectedToken ||
      cancelRequested ||
      run.signal.aborted ||
      (expectedSession !== undefined && session !== expectedSession)
    ) {
      throw abortReasonError(run.signal, `${driverId} turn canceled.`);
    }
  };

  const startProcess = async (
    run: DriverRun,
    expectedToken: number
  ): Promise<void> => {
    const initAbort = new AbortController();
    processAbort = initAbort;
    const onAbort = () => initAbort.abort(run.signal.reason);
    run.signal.addEventListener("abort", onAbort, { once: true });
    removeRunAbort = () => run.signal.removeEventListener("abort", onAbort);
    if (run.signal.aborted) {
      onAbort();
    }

    const child = await options.spawn(
      [options.binPath, ...(options.argv ?? [])],
      {
        cwd: options.cwd,
        env: options.env ?? {},
        signal: initAbort.signal,
      }
    );
    const liveLedger = new AcpToolCallLedger({
      dialect: options.toolCallDialect,
      matchFoundryMcpTool: options.matchFoundryMcpTool,
      serverName,
    });
    const liveEvents = createAcpEvents({
      agentId: options.agentId,
      driverId,
      hasActiveMcpBridge: () => activeMcpBridge !== undefined,
      isAccepting: () => acceptingEvents && events === liveEvents,
      ledger: liveLedger,
      onToolCompleted: (toolCallId) => {
        if (events === liveEvents) {
          permits?.release(toolCallId);
        }
      },
      push: (part) => {
        if (acceptingEvents && events === liveEvents) {
          queue?.push(part);
        }
      },
      run,
      stop: (error) => {
        if (events === liveEvents) {
          session?.close(error);
        }
      },
    });
    try {
      session = await AcpSession.connect(child, {
        acceptedProtocolVersions: options.acceptedProtocolVersions,
        assertActive: () => assertTurnActive(run, expectedToken),
        authenticateEagerly: options.authenticateEagerly,
        authMethodId: options.authMethodId,
        clientInfo: options.clientInfo,
        initializeTimeoutMs,
        label: driverId,
        onClose: (error, closedSession) => {
          trackSettling(closedSession);
          const pendingSettlement =
            running && session === closedSession && promptResponseDecoded
              ? activePromptSettlement
              : undefined;
          if (session === closedSession) {
            session = undefined;
            if (pendingSettlement === undefined) {
              events = undefined;
            }
            resetSessionBinding();
            instructionsSentSessions.clear();
            deferClosingOwnedBridges(closedSession.settled);
          }
          if (processAbort === initAbort) {
            initAbort.abort(error);
            processAbort = undefined;
          }
          const finishClosedTurn = (expectedCloseToken?: number) => {
            if (
              running &&
              (expectedCloseToken === undefined ||
                turnToken === expectedCloseToken)
            ) {
              if (!deferredInterrupt) {
                queue?.push(
                  cancelRequested || currentRun?.signal.aborted
                    ? { reason: `${driverId} turn interrupted.`, type: "abort" }
                    : { error, type: "error" }
                );
              }
              finishTurn(expectedCloseToken, undefined, true);
            }
            liveEvents.close().catch(() => undefined);
          };
          if (pendingSettlement !== undefined) {
            const expectedCloseToken = turnToken;
            pendingSettlement.finally(() => {
              if (events === liveEvents) {
                events = undefined;
              }
              finishClosedTurn(expectedCloseToken);
            });
            return;
          }
          finishClosedTurn();
        },
        onMessage: receive,
        protocolVersion: options.protocolVersion,
        signal: initAbort.signal,
      });
      events = liveEvents;
    } catch (error) {
      if (processAbort === initAbort) {
        processAbort = undefined;
      }
      await Promise.all([...settlingSessions]);
      throw error;
    }
  };

  const cleanupFailedRun = async (
    expectedToken: number,
    turnBridge?: AcpMcpBridgeSession,
    locallyCreatedBridge?: AcpMcpBridgeSession
  ): Promise<void> => {
    const deferBridgeClose = session === undefined && settlingSessions.size > 0;
    const shouldCloseReusable =
      !sessionConfigured && activeSessionId !== undefined;
    const capturedReusable = shouldCloseReusable
      ? reusableAcpBridge
      : undefined;
    const shouldTeardownTurn = turnToken === expectedToken;
    const pendingSettling = deferBridgeClose ? [...settlingSessions] : [];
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
    if (locallyCreatedBridge && locallyCreatedBridge !== reusableAcpBridge) {
      await closeBridge(locallyCreatedBridge);
    }
  };

  return {
    capabilities,
    async close() {
      const liveSession = session;
      const liveEvents = events;
      const liveProcessAbort = processAbort;
      suspendAllBridges();
      finishTurn(undefined, undefined, true);
      trackSettling(liveSession);
      liveSession?.close(new Error(`${driverId} connection closed.`));
      liveProcessAbort?.abort();
      try {
        await liveEvents?.close();
        await Promise.all([
          liveSession?.settled.catch(() => undefined),
          ...settlingSessions,
        ]);
      } finally {
        await closeAllBridges();
      }
    },
    id: driverId,
    async interrupt() {
      if (running) {
        await requestCancel(turnToken, `${driverId} turn interrupted.`, true);
      }
    },
    async run(run) {
      validateHarnessProfile(run.profile);
      const resolvedMode = resolveRuntimeMode({
        ...(run.profile.runtimeMode === undefined
          ? {}
          : { requested: run.profile.runtimeMode }),
        supported: supportedModes,
      });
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
      currentRun = run;
      const liveTurnAbort = new AbortController();
      turnAbort = liveTurnAbort;
      const turnSignal = AbortSignal.any([run.signal, liveTurnAbort.signal]);
      permits = createPermitScope({
        isActive: () => running && turnToken === expectedToken,
        signal: turnSignal,
      });
      const liveQueue = eventStream<StreamPart>();
      queue = liveQueue;
      const promptDeferred = Promise.withResolvers<void>();
      activePromptDone = promptDeferred.promise;
      resolvePromptDone = promptDeferred.resolve;

      const assertTurnCurrent = (expectedSession?: AcpSession): void =>
        assertTurnActive(run, expectedToken, expectedSession);

      let turnBridge: AcpMcpBridgeSession | undefined;
      let locallyCreatedBridge: AcpMcpBridgeSession | undefined;
      try {
        if (!session) {
          await startProcess(run, expectedToken);
        }
        const liveSession = session;
        const liveEvents = events;
        assertTurnCurrent(liveSession);
        if (!(liveSession && liveEvents)) {
          throw new Error(`${driverId} process exited during initialization.`);
        }
        const liveCapabilities = liveSession.capabilities;
        liveEvents.setRun(run);

        removeRunAbort?.();
        const onRunAbort = () =>
          fireCancel(expectedToken, `${driverId} turn canceled.`);
        run.signal.addEventListener("abort", onRunAbort, { once: true });
        removeRunAbort = () =>
          run.signal.removeEventListener("abort", onRunAbort);
        assertTurnCurrent(liveSession);

        const sameSessionRequested =
          sessionConfigured &&
          activeSessionId !== undefined &&
          run.nativeSessionId !== undefined &&
          run.nativeSessionId === activeSessionId &&
          activeFoundrySessionId === run.sessionId;

        const buildBridgeContext = (): AcpMcpBridgeContext => ({
          agentId: options.agentId,
          capabilities: liveCapabilities,
          mcpTransport: options.mcpTransport ?? "auto",
          onDeferredInterrupt: () => {
            if (turnToken === expectedToken) {
              deferredInterrupt = true;
              fireCancel(
                expectedToken,
                `${driverId} turn deferred for approval.`
              );
            }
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

        const prepareTurnBridge = async () => {
          if (!(run.tools && Object.keys(run.tools).length > 0)) {
            if (sameSessionRequested) {
              reusableAcpBridge?.suspend?.();
            } else {
              await closeBridge(reusableAcpBridge);
            }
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
            assertTurnCurrent(liveSession);
            reusableBridgeOwnerToken = expectedToken;
            return { bridge: reusableAcpBridge, reboundExisting: true };
          }
          if (options.createMcpBridge === undefined) {
            throw new Error(
              "ACP host tools require an MCP bridge adapter (use @foundry/models/providers/acp or supply createMcpBridge)."
            );
          }
          await closeBridge(reusableAcpBridge);
          assertTurnCurrent(liveSession);
          const created = await options.createMcpBridge(buildBridgeContext());
          locallyCreatedBridge = created;
          assertTurnCurrent(liveSession);
          return { bridge: created, reboundExisting: false };
        };

        const adoptSessionBridge = (bridge?: AcpMcpBridgeSession): void => {
          if (!bridge) {
            sessionMcpKind = "none";
            reusableBridgeOwnerToken = undefined;
            return;
          }
          const isTunnel =
            bridge.mcpServers.length > 0 &&
            bridge.mcpServers.every((server) => server.type === "acp");
          if (isTunnel) {
            sessionMcpKind = "acp";
            reusableAcpBridge = bridge.rebind ? bridge : undefined;
            reusableBridgeOwnerToken = bridge.rebind
              ? expectedToken
              : undefined;
            if (reusableAcpBridge === locallyCreatedBridge) {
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
          const canReuse =
            sameSessionRequested &&
            activeSessionId !== undefined &&
            (reboundExisting ||
              (servers.length === 0 && sessionMcpKind !== "ephemeral"));
          if (canReuse && activeSessionId !== undefined) {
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
          const opened = await liveSession.openOrLoad({
            allowResumeSession: options.allowResumeSession,
            assertActive: () => assertTurnCurrent(liveSession),
            cwd: options.cwd,
            instructions: options.instructions,
            mcpServers: servers,
            preferResumeSession: options.preferResumeSession,
            sessionId: run.nativeSessionId,
            sessionMeta: options.sessionMeta,
          });
          assertTurnCurrent(liveSession);
          activeSessionId = opened.sessionId;
          activeFoundrySessionId = run.sessionId;
          sessionConfigured = false;
          activeAvailableModes = undefined;
          activeModeId = undefined;
          appliedRuntimeMode = undefined;
          if (
            opened.metaApplied &&
            options.skipPromptInstructionsWhenMetaApplied
          ) {
            instructionsSentSessions.add(opened.sessionId);
          }
          adoptSessionBridge(bridge);
          return {
            loadedSession: opened.loaded,
            reused: false,
            sessionId: opened.sessionId,
            sessionResponse: opened.response,
          };
        };

        const buildModeConfig = (
          targetResponse: Record<string, unknown>,
          wasReused: boolean,
          previousMode: RuntimeMode | "unknown" | undefined,
          previousModeId: string | undefined
        ) => {
          const modeResponse = wasReused
            ? {
                ...targetResponse,
                modes: {
                  ...(activeAvailableModes === undefined
                    ? {}
                    : { availableModes: activeAvailableModes }),
                  ...(previousMode !== "unknown" && previousModeId !== undefined
                    ? { currentModeId: previousModeId }
                    : {}),
                },
              }
            : undefined;
          return {
            mode: resolvedMode,
            modeOptions: options,
            ...(modeResponse === undefined ? {} : { modeResponse }),
            previousMode,
          };
        };

        const configureTurnSession = async (
          targetId: string,
          targetResponse: Record<string, unknown>,
          wasReused: boolean
        ) => {
          if (!wasReused) {
            activeAvailableModes = record(targetResponse.modes).availableModes;
          }
          const needsModeChange = appliedRuntimeMode !== resolvedMode;
          if (wasReused && !needsModeChange) {
            return;
          }
          const previousMode = appliedRuntimeMode;
          const previousModeId = activeModeId;
          if (needsModeChange) {
            appliedRuntimeMode = "unknown";
            activeModeId = undefined;
          }
          const configured = await liveSession.configure({
            assertActive: () => assertTurnCurrent(liveSession),
            ...(wasReused
              ? {}
              : {
                  configOptions: options.configOptions,
                  modelConfigId: options.modelConfigId,
                  modelId: options.modelId,
                }),
            ...(needsModeChange
              ? {
                  runtimeMode: buildModeConfig(
                    targetResponse,
                    wasReused,
                    previousMode,
                    previousModeId
                  ),
                }
              : {}),
            sessionId: targetId,
            sessionResponse: targetResponse,
          });
          assertTurnCurrent(liveSession);
          if (needsModeChange) {
            appliedRuntimeMode = resolvedMode;
            activeModeId = configured.modeId;
          }
        };

        const releaseTurnBridgeForSettlement = async (
          bridge: AcpMcpBridgeSession | undefined,
          alsoCloseReusable = false
        ): Promise<boolean> => {
          const deferBridgeClose =
            session !== liveSession || liveSession.closed;
          if (deferBridgeClose) {
            if (alsoCloseReusable) {
              suspendAllBridges();
            }
            bridge?.suspend?.();
            return true;
          }
          if (alsoCloseReusable) {
            await closeBridge(reusableAcpBridge);
          }
          await teardownTurnBridge(bridge, expectedToken);
          return false;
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
            await liveSession.waitQuietWindow(
              postPromptSettleMs,
              turnSignal,
              activeSessionId,
              () => !cancelRequested && turnToken === expectedToken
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
          const deferBridgeClose =
            await releaseTurnBridgeForSettlement(turnBridge);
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
          finishTurn(expectedToken, turnBridge, deferBridgeClose);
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
            const deferBridgeClose = await releaseTurnBridgeForSettlement(
              turnBridge,
              true
            );
            liveQueue.push({
              error: new SessionExpiredError(expiredSessionId),
              type: "error",
            });
            finishTurn(expectedToken, turnBridge, deferBridgeClose);
            return;
          }
          const deferBridgeClose =
            await releaseTurnBridgeForSettlement(turnBridge);
          if (!deferredInterrupt) {
            liveQueue.push(
              cancelRequested || run.signal.aborted
                ? { reason: `${driverId} turn interrupted.`, type: "abort" }
                : {
                    error: sanitizeAcpPromptError(driverId, error),
                    type: "error",
                  }
            );
          }
          finishTurn(expectedToken, turnBridge, deferBridgeClose);
        };

        const prepared = await prepareTurnBridge();
        turnBridge = prepared.bridge;
        if (turnBridge) {
          activeMcpBridge = turnBridge;
        }
        const { loadedSession, reused, sessionId, sessionResponse } =
          await resolveTurnSession(turnBridge, prepared.reboundExisting);
        if (loadedSession && !reused && postLoadDrainMs > 0) {
          await liveSession.waitQuietWindow(
            postLoadDrainMs,
            turnSignal,
            sessionId,
            () => !cancelRequested && turnToken === expectedToken
          );
          assertTurnCurrent(liveSession);
        }
        await configureTurnSession(sessionId, sessionResponse, reused);
        assertTurnCurrent(liveSession);
        sessionConfigured = true;
        await run.onSessionId(sessionId);
        assertTurnCurrent(liveSession);

        const includeInstructions = !(
          loadedSession || instructionsSentSessions.has(sessionId)
        );
        if (includeInstructions) {
          instructionsSentSessions.add(sessionId);
        }
        const promptText = buildAcpPromptText(
          textInput,
          options.instructions,
          includeInstructions,
          run.responseFormat?.schema
        );
        await liveEvents.drain();
        assertTurnCurrent(liveSession);
        acceptingEvents = true;
        promptSettling = false;
        promptResponseDecoded = false;
        promptResponseWatermark = undefined;

        activePromptSettlement = liveSession
          .prompt(sessionId, promptText, {
            onResponseDecoded: (watermark) => {
              if (turnToken === expectedToken) {
                promptResponseDecoded = true;
                promptResponseWatermark = watermark;
                promptSettling = true;
                cancelAllPendingPermissions(liveSession);
              }
            },
          })
          .then(settlePromptSuccess, settlePromptFailure)
          .catch(() => undefined);

        let teardownTask: Promise<void> | undefined;
        const teardownStream = (): Promise<void> => {
          teardownTask ??= (async () => {
            if (running && turnToken === expectedToken) {
              await requestCancel(
                expectedToken,
                `${driverId} turn canceled.`,
                true
              );
            }
            liveQueue.close();
            if (session !== liveSession || liveSession.closed) {
              turnBridge?.suspend?.();
              await liveSession.settled.catch(() => undefined);
            }
            await teardownTurnBridge(turnBridge, expectedToken);
          })();
          return teardownTask;
        };

        return {
          [Symbol.asyncIterator](): AsyncIterator<StreamPart> {
            const inner = liveQueue.stream[Symbol.asyncIterator]();
            return {
              async next() {
                try {
                  const step = await inner.next();
                  if (step.done) {
                    await teardownStream();
                  }
                  return step;
                } catch (error) {
                  await teardownStream();
                  throw error;
                }
              },
              async return(value) {
                await teardownStream();
                try {
                  return (await inner.return?.(value)) ?? { done: true, value };
                } finally {
                  await teardownStream();
                }
              },
              async throw(error) {
                await teardownStream();
                try {
                  return (
                    (await inner.throw?.(error)) ?? {
                      done: true,
                      value: undefined,
                    }
                  );
                } finally {
                  await teardownStream();
                }
              },
            };
          },
        };
      } catch (error) {
        await cleanupFailedRun(expectedToken, turnBridge, locallyCreatedBridge);
        throw error;
      }
    },
  };
}
