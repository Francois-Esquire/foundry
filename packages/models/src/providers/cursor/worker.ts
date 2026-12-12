import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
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

interface SdkModule {
  readonly Agent: {
    create(options: Record<string, unknown>): Promise<SdkAgentHandle>;
    resume(
      agentId: string,
      options: Record<string, unknown>
    ): Promise<SdkAgentHandle>;
  };
}

interface SdkSqliteStore {
  dispose(): Promise<void>;
  persistRunEvents?: boolean;
}

interface SdkSqliteModule {
  readonly SqliteLocalAgentStore: {
    open(options: {
      readonly stateRoot?: string;
      readonly workspaceRef: string;
    }): Promise<SdkSqliteStore>;
  };
}

interface SdkRunHandle {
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
    readonly usage?: Record<string, unknown>;
  }>;
}

interface SdkAgentHandle {
  readonly agentId: string;
  close(): void;
  send(
    message: string,
    options?: Record<string, unknown>
  ): Promise<SdkRunHandle>;
  [Symbol.asyncDispose]?(): Promise<void>;
}

interface WorkerSession {
  readonly agent: SdkAgentHandle;
  readonly agentId: string;
  readonly store: SdkSqliteStore;
}

interface ActiveRun {
  readonly run: SdkRunHandle;
  readonly sessionId: string;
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
  readonly loadSdk?: () => Promise<SdkModule>;
  readonly loadSqlite?: () => Promise<SdkSqliteModule>;
}

function serializeError(error: unknown): CursorSerializedError {
  if (error instanceof Error) {
    const code = nonEmpty(Reflect.get(error, "code"));
    const rawStatus = Reflect.get(error, "status");
    const status =
      typeof rawStatus === "number" && Number.isFinite(rawStatus)
        ? rawStatus
        : undefined;
    return {
      ...(code === undefined ? {} : { code }),
      message: error.message || "Cursor SDK operation failed.",
      name: error.name || "Error",
      ...(status === undefined ? {} : { status }),
    };
  }
  return {
    message: String(error),
    name: "Error",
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
      readonly settingSources: string[];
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
  const settingSources = Array.isArray(params.settingSources)
    ? params.settingSources.filter(
        (entry): entry is string => typeof entry === "string"
      )
    : ["user", "team", "mdm", "plugins"];
  return {
    ...(agentId === undefined ? {} : { agentId }),
    ...(apiKey === undefined ? {} : { apiKey }),
    autoReview: params.autoReview === true,
    ...(customTools === undefined ? {} : { customTools }),
    cwd,
    modelId,
    operation,
    sandboxEnabled: record(params.sandboxOptions).enabled === true,
    settingSources,
    ...(stateRoot === undefined ? {} : { stateRoot }),
  };
}

function serializeRunResultPayload(
  result: Awaited<ReturnType<SdkRunHandle["wait"]>>
): Record<string, unknown> {
  return {
    ...(result.durationMs === undefined
      ? {}
      : { durationMs: result.durationMs }),
    ...(result.error === undefined
      ? {}
      : { error: serializeError(result.error) }),
    id: result.id,
    ...(result.result === undefined ? {} : { result: result.result }),
    status: result.status,
    ...(result.usage === undefined ? {} : { usage: result.usage }),
  };
}

async function disposeSdkAgent(agent: SdkAgentHandle): Promise<void> {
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
  const loadSdk: () => Promise<SdkModule> =
    deps.loadSdk ??
    (async () => (await import("@cursor/sdk")) as unknown as SdkModule);
  const loadSqlite: () => Promise<SdkSqliteModule> =
    deps.loadSqlite ??
    (async () =>
      (await import("@cursor/sdk/sqlite")) as unknown as SdkSqliteModule);

  const sessions = new Map<string, WorkerSession>();
  const activeRuns = new Map<string, ActiveRun>();
  const startingSendIds = new Set<string>();
  const pendingCancelledSendIds = new Set<string>();
  const pendingHostRequests = new Map<JsonRpcId, PendingHostRequest>();
  const doneDeferred = Promise.withResolvers<void>();
  let nextSessionCounter = 0;
  let nextSendCounter = 0;
  let nextHostReqId = 1;
  let shuttingDown = false;
  let closed = false;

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
    if (closed) {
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
    tools: readonly CursorWorkerCustomTool[] | undefined
  ): Record<string, Record<string, unknown>> | undefined => {
    if (tools === undefined || tools.length === 0) {
      return undefined;
    }
    let callCounter = 0;
    const map: Record<string, Record<string, unknown>> = {};
    for (const tool of tools) {
      map[tool.name] = {
        ...(tool.description === undefined
          ? {}
          : { description: tool.description }),
        execute: async (
          args: Record<string, unknown>,
          context?: {
            readonly sessionId?: string;
            readonly toolCallId?: string;
          }
        ) => {
          callCounter += 1;
          const callId =
            nonEmpty(context?.toolCallId) ?? `cursor-tool-${callCounter}`;
          const raw = record(
            await callHost("host/toolCall", {
              args: record(args),
              callId,
              ...(context?.sessionId === undefined
                ? {}
                : { sessionId: context.sessionId }),
              toolName: tool.name,
            })
          ) as unknown as CursorWorkerToolCallResult;
          const text = typeof raw.text === "string" ? raw.text : "";
          return {
            content: [{ text, type: "text" }],
            ...(raw.isError ? { isError: true } : {}),
          };
        },
        ...(tool.inputSchema === undefined
          ? {}
          : { inputSchema: tool.inputSchema }),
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

  const shutdown = async (): Promise<void> => {
    if (closed) {
      return;
    }
    shuttingDown = true;
    for (const entry of pendingHostRequests.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("Cursor worker shut down."));
    }
    pendingHostRequests.clear();
    await Promise.allSettled(
      [...sessions.keys()].map((sessionId) => closeSession(sessionId))
    );
    closed = true;
    doneDeferred.resolve();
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
    const [{ Agent }, { SqliteLocalAgentStore }] = await Promise.all([
      loadSdk(),
      loadSqlite(),
    ]);
    const store = await SqliteLocalAgentStore.open({
      ...(parsed.stateRoot === undefined
        ? {}
        : { stateRoot: parsed.stateRoot }),
      workspaceRef: parsed.cwd,
    });
    store.persistRunEvents = false;
    const customTools = buildSdkCustomTools(parsed.customTools);
    const agentOptions: Record<string, unknown> = {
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
    try {
      const agent =
        parsed.operation === "resume" && parsed.agentId !== undefined
          ? await Agent.resume(parsed.agentId, agentOptions)
          : await Agent.create(agentOptions);
      nextSessionCounter += 1;
      const sessionId = `session-${nextSessionCounter}`;
      sessions.set(sessionId, { agent, agentId: agent.agentId, store });
      respond(id, { agentId: agent.agentId, sessionId });
    } catch (error) {
      await store.dispose().catch(() => undefined);
      const serialized = serializeError(error);
      const code =
        parsed.operation === "resume" && isAgentNotFound(error)
          ? CURSOR_SESSION_NOT_FOUND_CODE
          : SERVER_ERROR_CODE;
      respondError(id, code, serialized.message, serialized);
    }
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
    const customTools = buildSdkCustomTools(
      parseCustomTools(params.customTools)
    );
    const model = record(params.model);
    const modelId = nonEmpty(model.id);
    const sendOptions: Record<string, unknown> = {
      ...(customTools === undefined ? {} : { local: { customTools } }),
      ...(modelId === undefined ? {} : { model: { id: modelId } }),
      onDelta: ({ update }: { readonly update: unknown }) => {
        if (sessions.has(sessionId) && !pendingCancelledSendIds.has(sendId)) {
          notify("cursor/delta", { sendId, update });
        }
      },
    };

    try {
      const run = await session.agent.send(message, sendOptions);
      startingSendIds.delete(sendId);
      if (!sessions.has(sessionId) || pendingCancelledSendIds.delete(sendId)) {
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
      run
        .wait()
        .then((result) => {
          activeRuns.delete(sendId);
          notify("cursor/runDone", {
            ok: true,
            result: {
              ...(result.durationMs === undefined
                ? {}
                : { durationMs: result.durationMs }),
              ...(result.error === undefined
                ? {}
                : { error: serializeError(result.error) }),
              id: result.id,
              ...(result.result === undefined ? {} : { result: result.result }),
              status: result.status,
              ...(result.usage === undefined ? {} : { usage: result.usage }),
            },
            sendId,
          });
        })
        .catch((error: unknown) => {
          activeRuns.delete(sendId);
          notify("cursor/runDone", {
            error: serializeError(error),
            ok: false,
            sendId,
          });
        });
    } catch (error) {
      startingSendIds.delete(sendId);
      pendingCancelledSendIds.delete(sendId);
      const serialized = serializeError(error);
      respondError(id, SERVER_ERROR_CODE, serialized.message, serialized);
    }
  };

  const runTextGenerateAttempt = async (
    Agent: SdkModule["Agent"],
    store: SdkSqliteStore,
    input: {
      readonly apiKey?: string;
      readonly cwd: string;
      readonly fullPrompt: string;
      readonly modelId: string;
      readonly sandboxEnabled: boolean;
    }
  ) => {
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
    try {
      const run = await agent.send(input.fullPrompt);
      return await run.wait();
    } finally {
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
    const prompt = typeof params.prompt === "string" ? params.prompt : "";
    const system = nonEmpty(params.system);
    const apiKey = nonEmpty(params.apiKey);
    const fullPrompt = system === undefined ? prompt : `${system}\n\n${prompt}`;
    const [{ Agent }, { SqliteLocalAgentStore }] = await Promise.all([
      loadSdk(),
      loadSqlite(),
    ]);
    const store = await SqliteLocalAgentStore.open({
      stateRoot,
      workspaceRef: cwd,
    });
    store.persistRunEvents = false;
    const baseInput = {
      ...(apiKey === undefined ? {} : { apiKey }),
      cwd,
      fullPrompt,
      modelId,
    };
    try {
      const preferSandbox = params.sandboxEnabled !== false;
      let result: Awaited<ReturnType<SdkRunHandle["wait"]>>;
      try {
        result = await runTextGenerateAttempt(Agent, store, {
          ...baseInput,
          sandboxEnabled: preferSandbox,
        });
      } catch (error) {
        if (!(preferSandbox && isSandboxUnsupported(error))) {
          throw error;
        }
        result = await runTextGenerateAttempt(Agent, store, {
          ...baseInput,
          sandboxEnabled: false,
        });
      }
      respond(id, serializeRunResultPayload(result));
    } catch (error) {
      const serialized = serializeError(error);
      respondError(id, SERVER_ERROR_CODE, serialized.message, serialized);
    } finally {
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
    const outcome = await entry.run.steer(text);
    respond(id, { outcome });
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
      const serialized = serializeError(error);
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
