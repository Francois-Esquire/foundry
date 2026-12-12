import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type {
  AgentOptions,
  Run,
  RunResult,
  SDKAgent,
  SDKCustomTool,
  SDKCustomToolContext,
  SDKJsonValue,
  SendOptions,
  SettingSource,
  SteerAckOutcome,
} from "@cursor/sdk";
import type {
  SqliteLocalAgentStore as SdkSqliteStoreHandle,
  SqliteLocalAgentStoreOptions,
} from "@cursor/sdk/sqlite";
import {
  CURSOR_METHOD_NOT_FOUND_CODE,
  CURSOR_SESSION_NOT_FOUND_CODE,
  type CursorSerializedError,
  type CursorWorkerCustomTool,
  type CursorWorkerToolCallResult,
} from "../../drivers/cursor/protocol";
import type { JsonRpcId } from "../harness/json-rpc";
import { nonEmpty, record } from "../harness/payload";

const SERVER_ERROR_CODE = -32_000;
const INVALID_PARAMS_CODE = -32_602;
const TOOL_CALL_TIMEOUT_MS = 10 * 60 * 1000;
const AGENT_NOT_FOUND_PATTERN = /agent[^.\n]*not found/i;
const SAFE_ERROR_CODE_PATTERN = /^[a-z0-9_.-]{1,64}$/i;
const VALID_SETTING_SOURCES = new Set<SettingSource>([
  "project",
  "user",
  "team",
  "mdm",
  "plugins",
  "all",
]);

interface WorkerSdkRunHandle {
  readonly agentId: string;
  cancel(): Promise<void>;
  readonly id: string;
  steer?(text: string): Promise<unknown>;
  wait(): Promise<{
    readonly durationMs?: number;
    readonly error?: { readonly code?: string; readonly message: string };
    readonly id: string;
    readonly result?: string;
    readonly status: "finished" | "error" | "cancelled";
    readonly usage?: unknown;
  }>;
}

interface WorkerSdkAgentHandle {
  readonly agentId: string;
  close(): void;
  send(
    message: string,
    options?: Record<string, unknown>
  ): Promise<WorkerSdkRunHandle>;
  [Symbol.asyncDispose]?(): Promise<void>;
}

interface WorkerSdkModule {
  readonly Agent: {
    create(options: Record<string, unknown>): Promise<WorkerSdkAgentHandle>;
    resume(
      agentId: string,
      options: Record<string, unknown>
    ): Promise<WorkerSdkAgentHandle>;
  };
}

interface WorkerSqliteStore {
  dispose(): Promise<void>;
  persistRunEvents?: boolean;
}

interface WorkerSqliteModule {
  readonly SqliteLocalAgentStore: {
    open(options: {
      readonly stateRoot?: string;
      readonly workspaceRef: string;
    }): Promise<WorkerSqliteStore>;
  };
}

interface TypedSdkRuntime {
  readonly Agent: {
    create(options: AgentOptions): Promise<SDKAgent>;
    resume(agentId: string, options: AgentOptions): Promise<SDKAgent>;
  };
}

interface TypedSqliteRuntime {
  readonly SqliteLocalAgentStore: {
    open(options: SqliteLocalAgentStoreOptions): Promise<SdkSqliteStoreHandle>;
  };
}

interface WorkerSession {
  activeSendId?: string;
  readonly agent: SDKAgent;
  readonly agentId: string;
  readonly sessionId: string;
  readonly store: SdkSqliteStoreHandle;
}

interface ActiveRun {
  readonly run: Run;
  readonly sessionId: string;
}

interface ActiveTextGenerate {
  agent?: SDKAgent;
  run?: Run;
  store?: SdkSqliteStoreHandle;
}

interface PendingHostRequest {
  readonly reject: (error: Error) => void;
  readonly resolve: (value: unknown) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export interface CursorWorkerIo {
  onClose(handler: () => void): void;
  onLine(handler: (line: string) => void): void;
  writeLine(line: string): void;
}

export interface CursorWorkerDependencies {
  readonly loadSdk?: () => Promise<WorkerSdkModule>;
  readonly loadSqlite?: () => Promise<WorkerSqliteModule>;
}

function safeErrorCode(value: unknown): string | undefined {
  const code = nonEmpty(value);
  return code !== undefined && SAFE_ERROR_CODE_PATTERN.test(code)
    ? code
    : undefined;
}

function sanitizeWorkerError(
  error: unknown,
  fallbackMessage: string
): CursorSerializedError {
  if (typeof error === "object" && error !== null) {
    const code = safeErrorCode(Reflect.get(error, "code"));
    const rawStatus = Reflect.get(error, "status");
    const status =
      typeof rawStatus === "number" &&
      Number.isInteger(rawStatus) &&
      rawStatus >= 100 &&
      rawStatus <= 599
        ? rawStatus
        : undefined;
    return {
      ...(code === undefined ? {} : { code }),
      message: fallbackMessage,
      ...(status === undefined ? {} : { status }),
    };
  }
  return {
    message: fallbackMessage,
  };
}

function isAgentNotFound(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const code = nonEmpty(Reflect.get(error, "code"));
  return (
    error.name === "AgentNotFoundError" ||
    code === "agent_not_found" ||
    AGENT_NOT_FOUND_PATTERN.test(error.message)
  );
}

function isSandboxUnsupported(error: unknown): boolean {
  const seen = new Set<object>();
  let current: unknown = error;
  while (
    typeof current === "object" &&
    current !== null &&
    !seen.has(current)
  ) {
    seen.add(current);
    if (
      current instanceof Error &&
      current.message.includes("sandboxing is not supported")
    ) {
      return true;
    }
    current = Reflect.get(current, "cause");
  }
  return false;
}

function jsonReplacer(_key: string, value: unknown): unknown {
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (value instanceof Uint8Array) {
    return Buffer.from(
      value.buffer,
      value.byteOffset,
      value.byteLength
    ).toString("base64");
  }
  return value;
}

function parseCustomTools(
  raw: unknown
): readonly CursorWorkerCustomTool[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) {
    return undefined;
  }
  const tools: CursorWorkerCustomTool[] = [];
  for (const entry of raw) {
    const item = record(entry);
    const name = nonEmpty(item.name);
    if (name === undefined) {
      continue;
    }
    const description = nonEmpty(item.description);
    const schema = record(item.inputSchema);
    tools.push({
      ...(description === undefined ? {} : { description }),
      ...(Object.keys(schema).length > 0 ? { inputSchema: schema } : {}),
      name,
    });
  }
  return tools.length > 0 ? tools : undefined;
}

function parseSettingSources(raw: unknown): SettingSource[] {
  if (!Array.isArray(raw)) {
    return ["user", "team", "mdm", "plugins"];
  }
  const sources: SettingSource[] = [];
  for (const entry of raw) {
    if (
      typeof entry === "string" &&
      VALID_SETTING_SOURCES.has(entry as SettingSource)
    ) {
      sources.push(entry as SettingSource);
    }
  }
  return sources;
}

function parseOpenRequest(params: Record<string, unknown>):
  | {
      readonly agentId?: string;
      readonly apiKey?: string;
      readonly autoReview: boolean;
      readonly customTools?: readonly CursorWorkerCustomTool[];
      readonly cwd: string;
      readonly modelId: string;
      readonly operation: "create" | "resume";
      readonly sandboxEnabled: boolean;
      readonly settingSources: SettingSource[];
      readonly stateRoot?: string;
    }
  | { readonly error: string } {
  const operation = params.operation === "resume" ? "resume" : "create";
  const cwd = nonEmpty(params.cwd);
  const modelId = nonEmpty(record(params.model).id);
  if (!(cwd && modelId)) {
    return { error: "open requires cwd and model.id." };
  }
  const agentId = nonEmpty(params.agentId);
  if (operation === "resume" && agentId === undefined) {
    return { error: "resume requires agentId." };
  }
  const apiKey = nonEmpty(params.apiKey);
  const stateRoot = nonEmpty(params.stateRoot);
  const customTools = parseCustomTools(params.customTools);
  return {
    ...(agentId === undefined ? {} : { agentId }),
    ...(apiKey === undefined ? {} : { apiKey }),
    autoReview: params.autoReview === true,
    ...(customTools === undefined ? {} : { customTools }),
    cwd,
    modelId,
    operation,
    sandboxEnabled: record(params.sandboxOptions).enabled === true,
    settingSources: parseSettingSources(params.settingSources),
    ...(stateRoot === undefined ? {} : { stateRoot }),
  };
}

function serializeRunResultPayload(result: RunResult): Record<string, unknown> {
  return {
    ...(result.durationMs === undefined
      ? {}
      : { durationMs: result.durationMs }),
    ...(result.error === undefined
      ? {}
      : { error: sanitizeWorkerError(result.error, "Cursor run failed.") }),
    id: result.id,
    ...(result.result === undefined ? {} : { result: result.result }),
    status: result.status,
    ...(result.usage === undefined ? {} : { usage: result.usage }),
  };
}

function normalizeSteerOutcome(
  result: SteerAckOutcome | unknown
): "complete_delivered" | "queued" | "revert_to_followup" {
  if (result === "complete_delivered" || result === "revert_to_followup") {
    return result;
  }
  if (
    typeof result === "object" &&
    result !== null &&
    Reflect.get(result, "outcome") === "queued"
  ) {
    return "queued";
  }
  return "revert_to_followup";
}

async function disposeSdkAgent(agent: SDKAgent): Promise<void> {
  try {
    const asyncDispose = agent[Symbol.asyncDispose];
    if (asyncDispose === undefined) {
      agent.close();
    } else {
      await asyncDispose.call(agent);
    }
  } catch {
    agent.close();
  }
}

export function createCursorWorkerServer(
  io: CursorWorkerIo,
  deps: CursorWorkerDependencies = {}
): { readonly done: Promise<void> } {
  const loadSdk: () => Promise<TypedSdkRuntime> = deps.loadSdk
    ? async () => (await deps.loadSdk?.()) as unknown as TypedSdkRuntime
    : async () => await import("@cursor/sdk");
  const loadSqlite: () => Promise<TypedSqliteRuntime> = deps.loadSqlite
    ? async () => (await deps.loadSqlite?.()) as unknown as TypedSqliteRuntime
    : async () => await import("@cursor/sdk/sqlite");

  const sessions = new Map<string, WorkerSession>();
  const activeRuns = new Map<string, ActiveRun>();
  const activeTextGenerates = new Set<ActiveTextGenerate>();
  const startingSendIds = new Set<string>();
  const pendingCancelledSendIds = new Set<string>();
  const pendingHostRequests = new Map<JsonRpcId, PendingHostRequest>();
  const doneDeferred = Promise.withResolvers<void>();
  let nextSessionCounter = 0;
  let nextSendCounter = 0;
  let nextHostReqId = 1;
  let shuttingDown = false;
  let closed = false;
  let shutdownPromise: Promise<void> | undefined;

  const sendFrame = (frame: unknown): void => {
    if (closed) {
      return;
    }
    io.writeLine(JSON.stringify(frame, jsonReplacer));
  };

  const respond = (id: JsonRpcId, result: unknown): void => {
    sendFrame({ id, jsonrpc: "2.0", result });
  };

  const respondError = (
    id: JsonRpcId,
    code: number,
    message: string,
    data?: unknown
  ): void => {
    sendFrame({
      error: {
        code,
        ...(data === undefined ? {} : { data }),
        message,
      },
      id,
      jsonrpc: "2.0",
    });
  };

  const notify = (method: string, params: Record<string, unknown>): void => {
    sendFrame({ jsonrpc: "2.0", method, params });
  };

  const callHost = (
    method: string,
    params: Record<string, unknown>
  ): Promise<unknown> => {
    if (closed || shuttingDown) {
      return Promise.reject(new Error("Cursor worker connection is closed."));
    }
    const id = `w-${nextHostReqId}`;
    nextHostReqId += 1;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingHostRequests.delete(id);
        reject(new Error(`Cursor worker host call ${method} timed out.`));
      }, TOOL_CALL_TIMEOUT_MS);
      pendingHostRequests.set(id, { reject, resolve, timer });
      sendFrame({ id, jsonrpc: "2.0", method, params });
    });
  };

  const buildSdkCustomTools = (
    tools: readonly CursorWorkerCustomTool[] | undefined,
    binding: {
      readonly getSendId: () => string | undefined;
      readonly sessionId: string;
    }
  ): Record<string, SDKCustomTool> | undefined => {
    if (tools === undefined || tools.length === 0) {
      return undefined;
    }
    let callCounter = 0;
    const map: Record<string, SDKCustomTool> = {};
    for (const tool of tools) {
      map[tool.name] = {
        ...(tool.description === undefined
          ? {}
          : { description: tool.description }),
        execute: async (
          args: Record<string, SDKJsonValue>,
          context?: SDKCustomToolContext
        ) => {
          callCounter += 1;
          const callId =
            nonEmpty(context?.toolCallId) ?? `cursor-tool-${callCounter}`;
          const sendId = binding.getSendId();
          const raw = record(
            await callHost("host/toolCall", {
              args: record(args),
              callId,
              ...(sendId === undefined ? {} : { sendId }),
              sessionId: binding.sessionId,
              toolName: tool.name,
            })
          ) as unknown as CursorWorkerToolCallResult;
          const text = typeof raw.text === "string" ? raw.text : "";
          return {
            content: [{ text, type: "text" as const }],
            ...(raw.isError ? { isError: true } : {}),
          };
        },
        ...(tool.inputSchema === undefined
          ? {}
          : {
              inputSchema: tool.inputSchema as Record<string, SDKJsonValue>,
            }),
      };
    }
    return map;
  };

  const closeSession = async (sessionId: string): Promise<void> => {
    const session = sessions.get(sessionId);
    if (session === undefined) {
      return;
    }
    sessions.delete(sessionId);
    session.activeSendId = undefined;
    for (const [sendId, entry] of activeRuns) {
      if (entry.sessionId === sessionId) {
        activeRuns.delete(sendId);
        await entry.run.cancel().catch(() => undefined);
      }
    }
    try {
      await disposeSdkAgent(session.agent);
    } finally {
      await session.store.dispose().catch(() => undefined);
    }
  };

  const cancelActiveTextGenerate = async (
    entry: ActiveTextGenerate
  ): Promise<void> => {
    if (entry.run !== undefined) {
      await entry.run.cancel().catch(() => undefined);
    }
    if (entry.agent !== undefined) {
      await disposeSdkAgent(entry.agent);
    }
    if (entry.store !== undefined) {
      await entry.store.dispose().catch(() => undefined);
    }
  };

  const shutdown = (): Promise<void> => {
    if (shutdownPromise !== undefined) {
      return shutdownPromise;
    }
    shuttingDown = true;
    shutdownPromise = (async () => {
      for (const entry of pendingHostRequests.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error("Cursor worker shut down."));
      }
      pendingHostRequests.clear();
      await Promise.allSettled([
        ...[...sessions.keys()].map((sessionId) => closeSession(sessionId)),
        ...[...activeTextGenerates].map((entry) =>
          cancelActiveTextGenerate(entry)
        ),
      ]);
      closed = true;
      doneDeferred.resolve();
    })();
    return shutdownPromise;
  };

  const openSdkAndStore = async (
    id: JsonRpcId,
    storeOptions: SqliteLocalAgentStoreOptions
  ): Promise<
    | {
        readonly Agent: TypedSdkRuntime["Agent"];
        readonly store: SdkSqliteStoreHandle;
      }
    | undefined
  > => {
    const [{ Agent }, { SqliteLocalAgentStore }] = await Promise.all([
      loadSdk(),
      loadSqlite(),
    ]);
    if (shuttingDown) {
      respondError(
        id,
        SERVER_ERROR_CODE,
        "Cursor SDK worker is shutting down."
      );
      return undefined;
    }
    const store = await SqliteLocalAgentStore.open(storeOptions);
    if (shuttingDown) {
      await store.dispose().catch(() => undefined);
      respondError(
        id,
        SERVER_ERROR_CODE,
        "Cursor SDK worker is shutting down."
      );
      return undefined;
    }
    Object.assign(store, { persistRunEvents: false });
    return { Agent, store };
  };

  const buildOpenAgentOptions = (
    parsed: Exclude<
      ReturnType<typeof parseOpenRequest>,
      { readonly error: string }
    >,
    sessionId: string,
    store: SdkSqliteStoreHandle
  ): AgentOptions => {
    const customTools = buildSdkCustomTools(parsed.customTools, {
      getSendId: () => sessions.get(sessionId)?.activeSendId,
      sessionId,
    });
    return {
      ...(parsed.apiKey === undefined ? {} : { apiKey: parsed.apiKey }),
      local: {
        autoReview: parsed.autoReview,
        ...(customTools === undefined ? {} : { customTools }),
        cwd: parsed.cwd,
        enableAgentRetries: true,
        sandboxOptions: { enabled: parsed.sandboxEnabled },
        settingSources: parsed.settingSources,
        store,
      },
      mode: "agent",
      model: { id: parsed.modelId },
    };
  };

  const handleOpen = async (
    id: JsonRpcId,
    params: Record<string, unknown>
  ): Promise<void> => {
    const parsed = parseOpenRequest(params);
    if ("error" in parsed) {
      respondError(id, INVALID_PARAMS_CODE, parsed.error);
      return;
    }
    const opened = await openSdkAndStore(id, {
      ...(parsed.stateRoot === undefined
        ? {}
        : { stateRoot: parsed.stateRoot }),
      workspaceRef: parsed.cwd,
    });
    if (opened === undefined) {
      return;
    }
    const { Agent, store } = opened;
    nextSessionCounter += 1;
    const sessionId = `session-${nextSessionCounter}`;
    const agentOptions = buildOpenAgentOptions(parsed, sessionId, store);
    try {
      const agent =
        parsed.operation === "resume" && parsed.agentId !== undefined
          ? await Agent.resume(parsed.agentId, agentOptions)
          : await Agent.create(agentOptions);
      if (shuttingDown) {
        await disposeSdkAgent(agent);
        await store.dispose().catch(() => undefined);
        respondError(
          id,
          SERVER_ERROR_CODE,
          "Cursor SDK worker is shutting down."
        );
        return;
      }
      sessions.set(sessionId, {
        agent,
        agentId: agent.agentId,
        sessionId,
        store,
      });
      respond(id, { agentId: agent.agentId, sessionId });
    } catch (error) {
      await store.dispose().catch(() => undefined);
      if (parsed.operation === "resume" && isAgentNotFound(error)) {
        const message = "Cursor agent session was not found or expired.";
        respondError(id, CURSOR_SESSION_NOT_FOUND_CODE, message, {
          code: "agent_not_found",
          message,
        });
        return;
      }
      const serialized = sanitizeWorkerError(
        error,
        "Cursor session open failed."
      );
      respondError(id, SERVER_ERROR_CODE, serialized.message, serialized);
    }
  };

  const observeRunCompletion = (
    session: WorkerSession,
    sendId: string,
    run: Run
  ): void => {
    run
      .wait()
      .then((result) => {
        activeRuns.delete(sendId);
        if (session.activeSendId === sendId) {
          session.activeSendId = undefined;
        }
        notify("cursor/runDone", {
          ok: true,
          result: serializeRunResultPayload(result),
          sendId,
        });
      })
      .catch((error: unknown) => {
        activeRuns.delete(sendId);
        if (session.activeSendId === sendId) {
          session.activeSendId = undefined;
        }
        notify("cursor/runDone", {
          error: sanitizeWorkerError(error, "Cursor run failed."),
          ok: false,
          sendId,
        });
      });
  };

  const clearActiveSendId = (session: WorkerSession, sendId: string): void => {
    if (session.activeSendId === sendId) {
      session.activeSendId = undefined;
    }
  };

  const buildSendOptions = (
    sessionId: string,
    sendId: string,
    params: Record<string, unknown>
  ): SendOptions => {
    const customTools = buildSdkCustomTools(
      parseCustomTools(params.customTools),
      {
        getSendId: () => sendId,
        sessionId,
      }
    );
    const modelId = nonEmpty(record(params.model).id);
    return {
      ...(customTools === undefined ? {} : { local: { customTools } }),
      ...(modelId === undefined ? {} : { model: { id: modelId } }),
      onDelta: ({ update }) => {
        if (sessions.has(sessionId) && !pendingCancelledSendIds.has(sendId)) {
          notify("cursor/delta", { sendId, update });
        }
      },
    };
  };

  const handleSend = async (
    id: JsonRpcId,
    params: Record<string, unknown>
  ): Promise<void> => {
    const sessionId = nonEmpty(params.sessionId);
    const session = sessionId ? sessions.get(sessionId) : undefined;
    if (!(sessionId && session)) {
      respondError(id, INVALID_PARAMS_CODE, "Cursor SDK session is not open.");
      return;
    }
    const message = typeof params.message === "string" ? params.message : "";
    nextSendCounter += 1;
    const sendId = nonEmpty(params.sendId) ?? `send-${nextSendCounter}`;
    startingSendIds.add(sendId);
    session.activeSendId = sendId;
    const sendOptions = buildSendOptions(sessionId, sendId, params);

    try {
      const run = await session.agent.send(message, sendOptions);
      startingSendIds.delete(sendId);
      const cancelled =
        shuttingDown ||
        !sessions.has(sessionId) ||
        pendingCancelledSendIds.delete(sendId);
      if (cancelled) {
        clearActiveSendId(session, sendId);
        await run.cancel().catch(() => undefined);
        respondError(
          id,
          SERVER_ERROR_CODE,
          "Cursor run was cancelled while starting."
        );
        return;
      }
      activeRuns.set(sendId, { run, sessionId });
      respond(id, { agentId: run.agentId, runId: run.id, sendId });
      observeRunCompletion(session, sendId, run);
    } catch (error) {
      startingSendIds.delete(sendId);
      pendingCancelledSendIds.delete(sendId);
      clearActiveSendId(session, sendId);
      const serialized = sanitizeWorkerError(error, "Cursor send failed.");
      respondError(id, SERVER_ERROR_CODE, serialized.message, serialized);
    }
  };

  const runTextGenerateAttempt = async (
    Agent: TypedSdkRuntime["Agent"],
    store: SdkSqliteStoreHandle,
    tracker: ActiveTextGenerate,
    input: {
      readonly apiKey?: string;
      readonly cwd: string;
      readonly fullPrompt: string;
      readonly modelId: string;
      readonly sandboxEnabled: boolean;
    }
  ): Promise<RunResult> => {
    if (shuttingDown) {
      throw new Error("Cursor SDK worker is shutting down.");
    }
    const agent = await Agent.create({
      ...(input.apiKey === undefined ? {} : { apiKey: input.apiKey }),
      local: {
        autoReview: false,
        cwd: input.cwd,
        enableAgentRetries: true,
        sandboxOptions: { enabled: input.sandboxEnabled },
        settingSources: [],
        store,
      },
      mode: "agent",
      model: { id: input.modelId },
      tools: [],
    });
    tracker.agent = agent;
    try {
      if (shuttingDown) {
        throw new Error("Cursor SDK worker is shutting down.");
      }
      const run = await agent.send(input.fullPrompt);
      tracker.run = run;
      if (shuttingDown) {
        await run.cancel().catch(() => undefined);
        throw new Error("Cursor SDK worker is shutting down.");
      }
      return await run.wait();
    } finally {
      tracker.run = undefined;
      tracker.agent = undefined;
      await disposeSdkAgent(agent);
    }
  };

  const handleTextGenerate = async (
    id: JsonRpcId,
    params: Record<string, unknown>
  ): Promise<void> => {
    const cwd = nonEmpty(params.cwd);
    const stateRoot = nonEmpty(params.stateRoot);
    const modelId = nonEmpty(record(params.model).id);
    if (!(cwd && stateRoot && modelId)) {
      respondError(
        id,
        INVALID_PARAMS_CODE,
        "textGenerate requires cwd, stateRoot, and model.id."
      );
      return;
    }
    const opened = await openSdkAndStore(id, {
      stateRoot,
      workspaceRef: cwd,
    });
    if (opened === undefined) {
      return;
    }
    const { Agent, store } = opened;
    const prompt = typeof params.prompt === "string" ? params.prompt : "";
    const system = nonEmpty(params.system);
    const apiKey = nonEmpty(params.apiKey);
    const fullPrompt = system === undefined ? prompt : `${system}\n\n${prompt}`;
    const tracker: ActiveTextGenerate = { store };
    activeTextGenerates.add(tracker);
    const baseInput = {
      ...(apiKey === undefined ? {} : { apiKey }),
      cwd,
      fullPrompt,
      modelId,
    };
    try {
      const preferSandbox = params.sandboxEnabled !== false;
      let result: RunResult;
      try {
        result = await runTextGenerateAttempt(Agent, store, tracker, {
          ...baseInput,
          sandboxEnabled: preferSandbox,
        });
      } catch (error) {
        if (!(preferSandbox && !shuttingDown && isSandboxUnsupported(error))) {
          throw error;
        }
        result = await runTextGenerateAttempt(Agent, store, tracker, {
          ...baseInput,
          sandboxEnabled: false,
        });
      }
      respond(id, serializeRunResultPayload(result));
    } catch (error) {
      const serialized = sanitizeWorkerError(
        error,
        "Cursor text generation failed."
      );
      respondError(id, SERVER_ERROR_CODE, serialized.message, serialized);
    } finally {
      activeTextGenerates.delete(tracker);
      tracker.store = undefined;
      await store.dispose().catch(() => undefined);
    }
  };

  const handleSteer = async (
    id: JsonRpcId,
    params: Record<string, unknown>
  ): Promise<void> => {
    const sendId = nonEmpty(params.sendId);
    const text = typeof params.text === "string" ? params.text : "";
    const entry = sendId ? activeRuns.get(sendId) : undefined;
    if (!entry?.run.steer) {
      respond(id, { outcome: "revert_to_followup" });
      return;
    }
    const rawOutcome = await entry.run.steer(text);
    respond(id, { outcome: normalizeSteerOutcome(rawOutcome) });
  };

  const handleCancel = async (
    id: JsonRpcId,
    params: Record<string, unknown>
  ): Promise<void> => {
    const sendId = nonEmpty(params.sendId);
    if (sendId === undefined) {
      respond(id, { ok: true });
      return;
    }
    const entry = activeRuns.get(sendId);
    if (entry === undefined) {
      if (startingSendIds.has(sendId)) {
        pendingCancelledSendIds.add(sendId);
      }
      respond(id, { ok: true });
      return;
    }
    await entry.run.cancel().catch(() => undefined);
    respond(id, { ok: true });
  };

  const handleRequest = async (
    id: JsonRpcId,
    method: string,
    params: Record<string, unknown>
  ): Promise<void> => {
    if (shuttingDown && method !== "close") {
      respondError(
        id,
        SERVER_ERROR_CODE,
        "Cursor SDK worker is shutting down."
      );
      return;
    }
    try {
      switch (method) {
        case "open":
          await handleOpen(id, params);
          return;
        case "send":
          await handleSend(id, params);
          return;
        case "steer":
          await handleSteer(id, params);
          return;
        case "cancel":
          await handleCancel(id, params);
          return;
        case "closeSession": {
          const sessionId = nonEmpty(params.sessionId);
          if (sessionId !== undefined) {
            await closeSession(sessionId);
          }
          respond(id, { ok: true });
          return;
        }
        case "textGenerate":
          await handleTextGenerate(id, params);
          return;
        case "close":
          respond(id, { ok: true });
          await shutdown();
          return;
        default:
          respondError(
            id,
            CURSOR_METHOD_NOT_FOUND_CODE,
            `Unsupported Cursor worker method: ${method}`
          );
      }
    } catch (error) {
      const serialized = sanitizeWorkerError(
        error,
        "Cursor worker request failed."
      );
      respondError(id, SERVER_ERROR_CODE, serialized.message, serialized);
    }
  };

  const settleHostResponse = (
    id: JsonRpcId,
    parsed: Record<string, unknown>
  ): void => {
    const pending = pendingHostRequests.get(id);
    if (pending === undefined) {
      return;
    }
    pendingHostRequests.delete(id);
    clearTimeout(pending.timer);
    if (parsed.error !== undefined && parsed.error !== null) {
      const err = record(parsed.error);
      pending.reject(
        new Error(nonEmpty(err.message) ?? "Cursor host tool call failed.")
      );
      return;
    }
    pending.resolve(parsed.result);
  };

  io.onLine((line) => {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      return;
    }
    let parsed: Record<string, unknown>;
    try {
      parsed = record(JSON.parse(trimmed));
    } catch {
      return;
    }
    const id =
      typeof parsed.id === "string" || typeof parsed.id === "number"
        ? parsed.id
        : undefined;
    if (id === undefined) {
      return;
    }
    if (typeof parsed.method === "string") {
      handleRequest(id, parsed.method, record(parsed.params)).catch(
        () => undefined
      );
      return;
    }
    settleHostResponse(id, parsed);
  });

  io.onClose(() => {
    shutdown().catch(() => undefined);
  });

  return { done: doneDeferred.promise };
}

export async function runCursorWorkerProcess(): Promise<void> {
  const rawStdoutWrite = process.stdout.write.bind(process.stdout);
  const stderrWrite = process.stderr.write.bind(process.stderr);
  process.stdout.on("error", () => undefined);
  process.stderr.on("error", () => undefined);
  process.stdout.write = stderrWrite as typeof process.stdout.write;
  console.log = console.error;
  console.info = console.error;
  console.debug = console.error;
  console.warn = console.error;

  const rl = createInterface({ input: process.stdin });
  const lineHandlers: ((line: string) => void)[] = [];
  const closeHandlers: (() => void)[] = [];
  rl.on("line", (line) => {
    for (const handler of lineHandlers) {
      handler(line);
    }
  });
  const emitClose = () => {
    for (const handler of closeHandlers) {
      handler();
    }
  };
  rl.on("close", emitClose);
  process.on("SIGTERM", emitClose);
  process.on("SIGINT", emitClose);

  const server = createCursorWorkerServer({
    onClose(handler) {
      closeHandlers.push(handler);
    },
    onLine(handler) {
      lineHandlers.push(handler);
    },
    writeLine(line) {
      try {
        rawStdoutWrite(`${line}\n`);
      } catch {
        emitClose();
      }
    },
  });

  await server.done;
  rl.close();
  process.exit(0);
}

function isMainModule(): boolean {
  const [, argvPath] = process.argv;
  if (!argvPath) {
    return false;
  }
  try {
    return (
      realpathSync(argvPath) === realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isMainModule()) {
  runCursorWorkerProcess().catch(() => {
    process.exit(1);
  });
}
