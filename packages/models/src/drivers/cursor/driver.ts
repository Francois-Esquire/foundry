import {
  type HarnessTurnDriver,
  SessionExpiredError,
  type StreamPart,
} from "@foundry/core/agents";
import { asSchema } from "ai";
import type { CliSpawn } from "../../providers/harness/cli-process";
import { eventStream } from "../../providers/harness/event-stream";
import { type JsonRpcId, JsonRpcPeer } from "../../providers/harness/json-rpc";
import { inputText, nonEmpty, record } from "../../providers/harness/payload";
import { executeAuthorizedTool } from "../../providers/harness/tool-exec";
import type { DriverRun } from "../../providers/harness/tool-report";
import { createCursorEvents } from "./events";
import {
  assertCursorPolicyEnforceable,
  CURSOR_CAPABILITIES,
  resolveCursorPosture,
} from "./policy";
import {
  CURSOR_METHOD_NOT_FOUND_CODE,
  type CursorWorkerCustomTool,
  type CursorWorkerToolCallResult,
  createCursorWorkerCodec,
  isCursorSessionExpiredError,
} from "./protocol";

const WORKER_CLOSE_TIMEOUT_MS = 1000;
const WORKER_CANCEL_GRACE_MS = 1000;
const WORKER_SERVER_ERROR_CODE = -32_000;

async function awaitWithTimeout(
  promise: Promise<void>,
  timeoutMs: number
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  try {
    await Promise.race([promise, deadline]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export interface CursorDriverOptions {
  readonly agentId: string;
  readonly apiKey?: string;
  readonly argv?: readonly string[];
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly executable: string;
  readonly hasCallerApprovalHook?: boolean;
  readonly inMicrosandbox?: boolean;
  readonly instructions?: string;
  readonly modelId: string;
  readonly nativeCodingTools?: boolean;
  readonly spawn: CliSpawn;
  readonly stateRoot?: string;
}

async function serializeHostTools(
  run: DriverRun
): Promise<readonly CursorWorkerCustomTool[] | undefined> {
  if (!run.tools) {
    return undefined;
  }
  const entries = Object.entries(run.tools);
  if (entries.length === 0) {
    return undefined;
  }
  const serialized: CursorWorkerCustomTool[] = [];
  for (const [name, tool] of entries) {
    if (!tool.execute) {
      throw new Error(`Cursor host tool ${name} requires an execute function.`);
    }
    const rawSchema = await asSchema(tool.inputSchema).jsonSchema;
    const inputSchema =
      typeof rawSchema === "object" &&
      rawSchema !== null &&
      !Array.isArray(rawSchema)
        ? (rawSchema as Record<string, unknown>)
        : { properties: {}, type: "object" };
    serialized.push({
      description:
        typeof tool.description === "string" ? tool.description : name,
      inputSchema,
      name,
    });
  }
  return serialized;
}

export function createCursorDriver(
  options: CursorDriverOptions
): HarnessTurnDriver {
  let peer: JsonRpcPeer | undefined;
  let events: ReturnType<typeof createCursorEvents> | undefined;
  let processAbort: AbortController | undefined;
  let turnAbort: AbortController | undefined;
  let currentRun: DriverRun | undefined;
  let queue: ReturnType<typeof eventStream<StreamPart>> | undefined;
  let workerSessionId: string | undefined;
  let nativeAgentId: string | undefined;
  let activeSendId: string | undefined;
  let lastPostureKey: string | undefined;
  let sendCounter = 0;
  let turnCounter = 0;
  let activeTurnToken = 0;
  let interruptedTurnToken = 0;
  let running = false;
  let acceptingEvents = false;
  let deferredInterrupt = false;
  let interruptRequested = false;
  let removeTurnAbort: (() => void) | undefined;
  let turnSettled: PromiseWithResolvers<void> | undefined;
  const seenHostToolCallIds = new Set<string>();

  const finishTurn = () => {
    running = false;
    activeTurnToken = 0;
    acceptingEvents = false;
    deferredInterrupt = false;
    interruptRequested = false;
    activeSendId = undefined;
    currentRun = undefined;
    seenHostToolCallIds.clear();
    turnAbort?.abort();
    turnAbort = undefined;
    removeTurnAbort?.();
    removeTurnAbort = undefined;
    turnSettled?.resolve();
    turnSettled = undefined;
    queue?.close();
  };

  const cancelActiveSend = () => {
    const livePeer = peer;
    const sendId = activeSendId;
    if (livePeer && sendId) {
      livePeer.request("cancel", { sendId }).catch(() => undefined);
    }
  };

  const handleHostToolCall = async (
    livePeer: JsonRpcPeer,
    liveEvents: ReturnType<typeof createCursorEvents>,
    run: DriverRun,
    signal: AbortSignal,
    expectedToken: number,
    params: Record<string, unknown>,
    id: JsonRpcId
  ) => {
    const reqSessionId = nonEmpty(params.sessionId);
    const reqSendId = nonEmpty(params.sendId);
    const callId = nonEmpty(params.callId);
    if (
      !(
        running &&
        acceptingEvents &&
        activeTurnToken === expectedToken &&
        workerSessionId !== undefined &&
        activeSendId !== undefined
      )
    ) {
      await livePeer
        .respondError(id, {
          code: WORKER_SERVER_ERROR_CODE,
          message: "No active Cursor turn is accepting host tool calls.",
        })
        .catch(() => undefined);
      return;
    }
    if (reqSessionId !== workerSessionId || reqSendId !== activeSendId) {
      await livePeer
        .respondError(id, {
          code: WORKER_SERVER_ERROR_CODE,
          message: "Cursor host tool call does not match the active turn.",
        })
        .catch(() => undefined);
      return;
    }
    if (callId === undefined || seenHostToolCallIds.has(callId)) {
      await livePeer
        .respondError(id, {
          code: WORKER_SERVER_ERROR_CODE,
          message: "Cursor host tool call has a missing or duplicate callId.",
        })
        .catch(() => undefined);
      return;
    }
    seenHostToolCallIds.add(callId);
    const toolName = nonEmpty(params.toolName) ?? "unknown";
    const args = record(params.args);
    const isCurrentTurn = (): boolean =>
      running && activeTurnToken === expectedToken;
    let response: CursorWorkerToolCallResult;
    try {
      const result = await executeAuthorizedTool({
        agentId: options.agentId,
        input: args,
        onDeferredInterrupt: () => {
          if (!isCurrentTurn()) {
            return;
          }
          deferredInterrupt = true;
          cancelActiveSend();
        },
        recordStep: (call) =>
          isCurrentTurn()
            ? liveEvents.recordStep(call)
            : Promise.resolve(false),
        report: async (event) => {
          if (!isCurrentTurn()) {
            return;
          }
          await liveEvents.report(event);
        },
        run,
        signal,
        streamingUnsupportedMessage:
          "Streaming host tools are not supported by Cursor.",
        toolCallId: callId,
        toolName,
      });
      response = {
        isError: !result.success,
        text: result.text,
      };
    } catch {
      if (!signal.aborted) {
        await livePeer
          .respondError(id, {
            code: WORKER_SERVER_ERROR_CODE,
            message: "Cursor host tool call failed.",
          })
          .catch(() => undefined);
        return;
      }
      response = {
        isError: true,
        text: "Cursor host tool call canceled.",
      };
    }
    await livePeer.respond(id, response).catch(() => undefined);
  };

  const isActiveSendNotification = (
    params: Record<string, unknown>
  ): boolean => {
    if (!acceptingEvents || activeSendId === undefined) {
      return false;
    }
    const sendId = nonEmpty(params.sendId);
    return sendId === undefined || sendId === activeSendId;
  };

  const handleWorkerRequest = async (
    livePeer: JsonRpcPeer,
    liveEvents: ReturnType<typeof createCursorEvents> | undefined,
    run: DriverRun | undefined,
    baseSignal: AbortSignal,
    method: string,
    params: Record<string, unknown>,
    id: JsonRpcId
  ): Promise<void> => {
    if (method === "host/toolCall") {
      if (!(liveEvents && run && running && acceptingEvents)) {
        await livePeer
          .respondError(id, {
            code: WORKER_SERVER_ERROR_CODE,
            message: "No active Cursor turn is accepting host tool calls.",
          })
          .catch(() => undefined);
        return;
      }
      const expectedToken = activeTurnToken;
      const signal = turnAbort
        ? AbortSignal.any([run.signal, baseSignal, turnAbort.signal])
        : AbortSignal.any([run.signal, baseSignal]);
      await handleHostToolCall(
        livePeer,
        liveEvents,
        run,
        signal,
        expectedToken,
        params,
        id
      );
      return;
    }
    await livePeer
      .respondError(id, {
        code: CURSOR_METHOD_NOT_FOUND_CODE,
        message: `Unsupported Cursor worker host request: ${method}`,
      })
      .catch(() => undefined);
  };

  const receive = async (
    method: string,
    params: Record<string, unknown>,
    id?: JsonRpcId
  ) => {
    if (!(peer && processAbort)) {
      return;
    }
    if (id !== undefined) {
      await handleWorkerRequest(
        peer,
        events,
        currentRun,
        processAbort.signal,
        method,
        params,
        id
      );
      return;
    }
    if (!(events && isActiveSendNotification(params))) {
      return;
    }
    if (method === "cursor/delta") {
      await events.receiveDelta(params.update);
    } else if (method === "cursor/runDone") {
      events.receiveRunDone(params);
      finishTurn();
    }
  };

  const startWorker = async (run: DriverRun) => {
    processAbort = new AbortController();
    const initAbort = processAbort;
    const onInitAbort = () => initAbort.abort(run.signal.reason);
    run.signal.addEventListener("abort", onInitAbort, { once: true });
    removeTurnAbort = () =>
      run.signal.removeEventListener("abort", onInitAbort);
    if (run.signal.aborted) {
      onInitAbort();
    }
    const child = await options.spawn(
      [options.executable, ...(options.argv ?? [])],
      {
        cwd: options.cwd,
        env: options.env ?? {},
        signal: processAbort.signal,
      }
    );
    if (interruptRequested || initAbort.signal.aborted || run.signal.aborted) {
      await awaitWithTimeout(
        Promise.resolve()
          .then(() => child.kill())
          .catch(() => undefined),
        WORKER_CLOSE_TIMEOUT_MS
      );
      return;
    }
    let createdPeer: JsonRpcPeer | undefined;
    let closedDuringConstruction = false;
    const liveEvents = createCursorEvents({
      agentId: options.agentId,
      isAccepting: () => acceptingEvents,
      isDeferredInterrupt: () => deferredInterrupt,
      push: (part) => {
        if (acceptingEvents) {
          queue?.push(part);
        }
      },
      run,
      stop: (error) => {
        createdPeer?.close(error);
      },
    });
    createdPeer = new JsonRpcPeer(child, {
      codec: createCursorWorkerCodec(),
      invalidLineMessage: "Cursor worker emitted invalid JSON-RPC 2.0 frame.",
      label: "Cursor worker",
      onClose: (error) => {
        if (createdPeer === undefined) {
          closedDuringConstruction = true;
        }
        if (processAbort === initAbort) {
          initAbort.abort(error);
        }
        if (createdPeer === undefined || peer === createdPeer) {
          peer = undefined;
          events = undefined;
          workerSessionId = undefined;
          nativeAgentId = undefined;
          lastPostureKey = undefined;
          if (running) {
            queue?.push(
              interruptRequested ? { type: "abort" } : { error, type: "error" }
            );
          }
          finishTurn();
        }
      },
      onMessage: receive,
      receiveErrorMessage: "Cursor worker host request failed.",
      signal: initAbort.signal,
    });
    if (closedDuringConstruction || createdPeer.closed) {
      await createdPeer.settled.catch(() => undefined);
      return;
    }
    peer = createdPeer;
    events = liveEvents;
  };

  const buildOpenPayload = (
    resumeId: string | undefined,
    posture: ReturnType<typeof resolveCursorPosture>,
    customTools: readonly CursorWorkerCustomTool[] | undefined
  ): Record<string, unknown> => ({
    ...(resumeId === undefined ? {} : { agentId: resumeId }),
    ...(options.apiKey === undefined ? {} : { apiKey: options.apiKey }),
    autoReview: posture.autoReview,
    ...(customTools === undefined ? {} : { customTools }),
    cwd: options.cwd,
    ...(options.instructions === undefined
      ? {}
      : { instructions: options.instructions }),
    model: { id: options.modelId },
    operation: resumeId === undefined ? "create" : "resume",
    sandboxOptions: posture.sandboxOptions,
    settingSources: posture.settingSources,
    ...(options.stateRoot === undefined
      ? {}
      : { stateRoot: options.stateRoot }),
  });

  const ensureSessionOpen = async (
    livePeer: JsonRpcPeer,
    run: DriverRun,
    posture: ReturnType<typeof resolveCursorPosture>,
    customTools: readonly CursorWorkerCustomTool[] | undefined
  ): Promise<boolean> => {
    const postureKey = `${posture.mode}:${String(posture.autoReview)}:${String(posture.sandboxOptions.enabled)}`;
    if (
      workerSessionId !== undefined &&
      lastPostureKey !== undefined &&
      lastPostureKey !== postureKey
    ) {
      await livePeer
        .request("closeSession", { sessionId: workerSessionId })
        .catch(() => undefined);
      workerSessionId = undefined;
    }
    if (workerSessionId !== undefined) {
      return false;
    }
    const resumeId = nativeAgentId ?? run.nativeSessionId;
    let opened: Record<string, unknown>;
    try {
      opened = record(
        await livePeer.request(
          "open",
          buildOpenPayload(resumeId, posture, customTools)
        )
      );
    } catch (error) {
      if (resumeId !== undefined && isCursorSessionExpiredError(error)) {
        nativeAgentId = undefined;
        workerSessionId = undefined;
        lastPostureKey = undefined;
        // biome-ignore lint/style/useErrorCause: Raw worker diagnostics are intentionally withheld.
        throw new SessionExpiredError(resumeId);
      }
      throw error;
    }
    const sessionId = nonEmpty(opened.sessionId);
    const agentId = nonEmpty(opened.agentId);
    if (!(sessionId && agentId)) {
      throw new Error("Cursor worker did not return a session and agent id.");
    }
    workerSessionId = sessionId;
    nativeAgentId = agentId;
    lastPostureKey = postureKey;
    return resumeId === undefined;
  };

  const formatPrompt = (text: string, createdSession: boolean): string => {
    const instructions = options.instructions?.trim();
    return createdSession && instructions ? `${instructions}\n\n${text}` : text;
  };

  const bindTurnAbort = (
    livePeer: JsonRpcPeer,
    signal: AbortSignal
  ): boolean => {
    removeTurnAbort?.();
    const onAbort = () => {
      if (running && acceptingEvents) {
        queue?.push({ type: "abort" });
      }
      cancelActiveSend();
      livePeer.close(new Error("Cursor turn canceled."));
      finishTurn();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    removeTurnAbort = () => signal.removeEventListener("abort", onAbort);
    if (signal.aborted) {
      onAbort();
      return true;
    }
    return false;
  };

  const resolveTurnPosture = (run: DriverRun) =>
    resolveCursorPosture(run.profile, {
      attachedHostTools: run.tools ? Object.keys(run.tools) : [],
      ...(options.hasCallerApprovalHook === undefined
        ? {}
        : { hasCallerApprovalHook: options.hasCallerApprovalHook }),
      ...(options.inMicrosandbox === undefined
        ? {}
        : { inMicrosandbox: options.inMicrosandbox }),
      ...(options.nativeCodingTools === undefined
        ? {}
        : { nativeCodingTools: options.nativeCodingTools }),
    });

  const abortForEarlyInterrupt = async (): Promise<boolean> => {
    if (!interruptRequested) {
      return false;
    }
    const livePeer = peer;
    queue?.push({ type: "abort" });
    livePeer?.close(new Error("Cursor turn interrupted."));
    processAbort?.abort();
    if (livePeer !== undefined) {
      await livePeer.settled.catch(() => undefined);
    }
    finishTurn();
    return true;
  };

  const cancelSentTurn = async (
    livePeer: JsonRpcPeer,
    sendId: string,
    token: number
  ): Promise<void> => {
    const settled = turnSettled?.promise;
    const cancelAccepted = await livePeer
      .request("cancel", { sendId }, { timeoutMs: WORKER_CLOSE_TIMEOUT_MS })
      .then(
        () => true,
        () => false
      );
    if (cancelAccepted && settled !== undefined && activeTurnToken === token) {
      await awaitWithTimeout(settled, WORKER_CANCEL_GRACE_MS);
    }
    if (peer === livePeer && activeTurnToken === token) {
      livePeer.close(new Error("Cursor turn interrupted."));
    }
  };

  const dispatchTurn = async (
    livePeer: JsonRpcPeer,
    run: DriverRun,
    posture: ReturnType<typeof resolveCursorPosture>,
    text: string,
    customTools: readonly CursorWorkerCustomTool[] | undefined,
    token: number
  ) => {
    const createdSession = await ensureSessionOpen(
      livePeer,
      run,
      posture,
      customTools
    );
    if (await abortForEarlyInterrupt()) {
      return;
    }
    await run.onSessionId(nativeAgentId as string);
    if (await abortForEarlyInterrupt()) {
      return;
    }
    sendCounter += 1;
    const requestedSendId = `send-${sendCounter}`;
    activeSendId = requestedSendId;
    acceptingEvents = true;
    const sent = record(
      await livePeer.request("send", {
        ...(customTools === undefined ? {} : { customTools }),
        message: formatPrompt(text, createdSession),
        model: { id: options.modelId },
        sendId: requestedSendId,
        sessionId: workerSessionId,
      })
    );
    if (activeTurnToken !== token) {
      return;
    }
    const finalSendId = nonEmpty(sent.sendId) ?? requestedSendId;
    activeSendId = finalSendId;
    if (interruptRequested) {
      await cancelSentTurn(livePeer, finalSendId, token);
    }
  };

  const beginTurnState = (): {
    readonly token: number;
    readonly turnQueue: ReturnType<typeof eventStream<StreamPart>>;
  } => {
    turnCounter += 1;
    const token = turnCounter;
    running = true;
    activeTurnToken = token;
    acceptingEvents = false;
    deferredInterrupt = false;
    interruptRequested = false;
    turnAbort = new AbortController();
    seenHostToolCallIds.clear();
    turnSettled = Promise.withResolvers<void>();
    const turnQueue = eventStream<StreamPart>();
    queue = turnQueue;
    return { token, turnQueue };
  };

  const handleRunError = (
    error: unknown,
    token: number,
    rpcTouched: boolean,
    turnQueue: ReturnType<typeof eventStream<StreamPart>>
  ): AsyncIterable<StreamPart> => {
    if (interruptedTurnToken === token) {
      if (activeTurnToken === token) {
        turnQueue.push({ type: "abort" });
        if (rpcTouched) {
          peer?.close(new Error("Cursor turn interrupted."));
        }
        finishTurn();
      }
      return turnQueue.stream;
    }
    if (rpcTouched) {
      peer?.close();
    }
    if (peer?.closed) {
      peer = undefined;
      events = undefined;
    }
    finishTurn();
    throw error;
  };

  const interruptTurnByToken = async (
    token: number,
    reason: string,
    finishIfNoPeer = false
  ): Promise<void> => {
    if (!running || activeTurnToken !== token || token === 0) {
      return;
    }
    interruptRequested = true;
    interruptedTurnToken = token;
    turnAbort?.abort(new Error(reason));
    const livePeer = peer;
    const sendId = activeSendId;
    if (livePeer && sendId) {
      await cancelSentTurn(livePeer, sendId, token);
      return;
    }
    if (livePeer && peer === livePeer && activeTurnToken === token) {
      livePeer.close(new Error(reason));
    } else if (finishIfNoPeer && activeTurnToken === token) {
      finishTurn();
    }
  };

  const wrapTurnStream = (
    turnQueue: ReturnType<typeof eventStream<StreamPart>>,
    token: number
  ): AsyncIterable<StreamPart> => ({
    [Symbol.asyncIterator](): AsyncIterator<StreamPart> {
      const inner = turnQueue.stream[Symbol.asyncIterator]();
      const cancelIfActive = () =>
        interruptTurnByToken(token, "Cursor turn canceled.", true);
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
              (await inner.throw?.(error)) ?? { done: true, value: undefined }
            );
          } finally {
            await cancelIfActive();
          }
        },
      };
    },
  });

  return {
    assertPolicyEnforceable: assertCursorPolicyEnforceable,
    capabilities: CURSOR_CAPABILITIES,
    async close() {
      const livePeer = peer;
      if (livePeer && !livePeer.closed) {
        await livePeer
          .request("close", {}, { timeoutMs: WORKER_CLOSE_TIMEOUT_MS })
          .catch(() => undefined);
      }
      livePeer?.close(new Error("Cursor driver closed."));
      processAbort?.abort();
      if (livePeer) {
        await livePeer.settled.catch(() => undefined);
      }
      finishTurn();
    },
    id: "cursor",
    async interrupt() {
      await interruptTurnByToken(activeTurnToken, "Cursor turn interrupted.");
    },
    async run(run) {
      if (running) {
        throw new Error("Cursor driver already has an active turn.");
      }
      run.signal.throwIfAborted();
      const { token, turnQueue } = beginTurnState();
      let rpcTouched = false;

      try {
        const posture = resolveTurnPosture(run);
        const text = inputText(run.input);
        const customTools = await serializeHostTools(run);
        if (await abortForEarlyInterrupt()) {
          return turnQueue.stream;
        }
        run.signal.throwIfAborted();
        currentRun = run;
        rpcTouched = true;

        if (!peer) {
          await startWorker(run);
        }
        if (await abortForEarlyInterrupt()) {
          return turnQueue.stream;
        }
        const livePeer = peer;
        if (!livePeer) {
          throw new Error("Cursor worker exited during initialization.");
        }
        events?.setRun(run);
        if (bindTurnAbort(livePeer, run.signal)) {
          return turnQueue.stream;
        }
        await dispatchTurn(livePeer, run, posture, text, customTools, token);
        return wrapTurnStream(turnQueue, token);
      } catch (error) {
        return handleRunError(error, token, rpcTouched, turnQueue);
      }
    },
    async steer(input) {
      if (!(peer && activeSendId && running)) {
        throw new Error("Cursor has no active turn to steer.");
      }
      const response = record(
        await peer.request("steer", { sendId: activeSendId, text: input })
      );
      if (response.outcome === "revert_to_followup") {
        throw new Error(
          "Cursor could not deliver steering input to the active turn; resend as a follow-up."
        );
      }
    },
  };
}
