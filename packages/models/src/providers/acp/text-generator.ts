import { spawn } from "node:child_process";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asSchema, type LanguageModelUsage } from "ai";
import type {
  StructuredGenerationOptions,
  StructuredGenerationResult,
  TextGenerationOptions,
  TextGenerationResult,
  TextGenerator,
} from "../../text-generator";
import type { CliProcess, CliSpawn } from "../harness/cli-process";
import {
  JsonRpcError,
  type JsonRpcId,
  JsonRpcTimeoutError,
} from "../harness/json-rpc";
import { nodeCliProcess } from "../harness/node-cli-process";
import { nonEmpty, record } from "../harness/payload";
import { recordManagedProcess } from "../harness/record-process";
import { validateFlexibleSchema } from "../harness/tool-exec";
import { type AcpUsageCounters, parseAcpUsage } from "./events";
import {
  applyAcpConfigOptions,
  applyAcpModelSelection,
  permissionOutcomeCancelled,
  resolveAcpSessionMeta,
} from "./permissions";
import {
  AcpConnection,
  clampQuietWindowMs,
  parseAcpCapabilities,
  type QuietWindowHandle,
  startQuietWindow,
} from "./rpc";
import type {
  AcpClientInfo,
  AcpConfigOptionValue,
  AcpDriverOptions,
} from "./types";

const DEFAULT_PROTOCOL_VERSION = 1;
const DEFAULT_INITIALIZE_TIMEOUT_MS = 30_000;
const PROCESS_EXIT_WAIT_MS = 2000;
const SINGLE_JSON_FENCE_PATTERN =
  /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i;
const SAFE_INHERITED_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TMPDIR",
  "TEMP",
  "TMP",
  "TERM",
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
] as const;

function resolveGeneratorEnv(
  configured: Readonly<Record<string, string>> | undefined
): Record<string, string> {
  if (configured !== undefined) {
    return { ...configured };
  }
  const inherited: Record<string, string> = {};
  for (const key of SAFE_INHERITED_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) {
      inherited[key] = value;
    }
  }
  return inherited;
}

export interface AcpTextGeneratorOptions {
  readonly acceptedProtocolVersions?: readonly number[];
  readonly argv?: readonly string[];
  readonly authenticateEagerly?: boolean;
  readonly authMethodId?: string;
  readonly clientInfo?: AcpClientInfo;
  readonly configOptions?: readonly AcpConfigOptionValue[];
  readonly env?: Readonly<Record<string, string>>;
  readonly executable: string;
  readonly id?: string;
  readonly initializeTimeoutMs?: number;
  readonly modelConfigId?: string;
  readonly modelId?: string;
  readonly postPromptSettleMs?: number;
  readonly protocolVersion?: number;
  readonly sessionMeta?: AcpDriverOptions["sessionMeta"];
  readonly skipPromptInstructionsWhenMetaApplied?: boolean;
  readonly spawn?: CliSpawn;
  readonly timeoutMs?: number;
}

interface TextSessionState {
  acceptingEvents: boolean;
  activeSessionId: string | undefined;
  activeSettle: QuietWindowHandle | undefined;
  readonly chunks: string[];
  latestUsage: AcpUsageCounters | undefined;
  promptResponseWatermark: number | undefined;
}

function defaultSpawn(): CliSpawn {
  return async (argv, { cwd, env, signal }) => {
    signal.throwIfAborted();
    const [command, ...args] = argv;
    if (!command) {
      throw new Error("ACP text generator argv must be non-empty.");
    }
    const child = spawn(command, args, {
      cwd,
      detached: process.platform !== "win32",
      env: { ...env },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const stop = recordManagedProcess(child, { signal });
    const handle = nodeCliProcess(child);
    return {
      ...handle,
      kill: async () => {
        await stop();
      },
    };
  };
}

function toLanguageModelUsage(
  usage: AcpUsageCounters | undefined
): LanguageModelUsage | undefined {
  if (usage === undefined) {
    return undefined;
  }
  return {
    inputTokenDetails: {
      cacheReadTokens: usage.cachedReadTokens,
      cacheWriteTokens: usage.cachedWriteTokens,
      noCacheTokens: undefined,
    },
    inputTokens: usage.inputTokens,
    outputTokenDetails: {
      reasoningTokens: usage.thoughtTokens,
      textTokens: undefined,
    },
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
  };
}

function buildTextPrompt(
  prompt: string,
  system: string | undefined,
  includeSystem: boolean,
  schema: unknown
): string {
  const withSystem =
    includeSystem && system && system.trim().length > 0
      ? `${system}\n\n${prompt}`
      : prompt;
  if (schema === undefined) {
    return withSystem;
  }
  return `${withSystem}\n\nReturn only JSON matching this schema: ${JSON.stringify(schema)}`;
}

function extractTextChunk(content: unknown): string | undefined {
  const block = record(content);
  if (
    block.type === "text" &&
    typeof block.text === "string" &&
    block.text.length > 0
  ) {
    return block.text;
  }
  return undefined;
}

function unwrapJsonOutput(raw: string): string {
  const trimmed = raw.trim();
  const match = SINGLE_JSON_FENCE_PATTERN.exec(trimmed);
  return match?.[1] === undefined ? trimmed : match[1].trim();
}

function handleSessionUpdate(
  state: TextSessionState,
  params: Record<string, unknown>,
  seq: number | undefined
): void {
  if (
    !state.acceptingEvents ||
    state.activeSessionId === undefined ||
    params.sessionId !== state.activeSessionId
  ) {
    return;
  }
  state.activeSettle?.bump();
  if (
    state.promptResponseWatermark !== undefined &&
    seq !== undefined &&
    seq > state.promptResponseWatermark
  ) {
    return;
  }
  const update = record(params.update);
  const kind = nonEmpty(update.sessionUpdate);
  if (kind === "agent_message_chunk") {
    const text = extractTextChunk(update.content);
    if (text !== undefined) {
      state.chunks.push(text);
    }
    return;
  }
  if (kind === "usage_update") {
    const parsed = parseAcpUsage(update.usage ?? update);
    if (parsed !== undefined) {
      state.latestUsage = parsed;
    }
  }
}

function handleIncomingRpc(
  connection: AcpConnection,
  state: TextSessionState,
  method: string,
  params: Record<string, unknown>,
  id: JsonRpcId | undefined,
  seq: number | undefined
): void {
  if (id !== undefined) {
    if (method === "session/request_permission") {
      connection.respond(id, permissionOutcomeCancelled());
      return;
    }
    connection.rejectUnsupported(id, method);
    return;
  }
  if (method === "session/update") {
    handleSessionUpdate(state, params, seq);
  }
}

async function waitSettleWindow(
  state: TextSessionState,
  connection: AcpConnection,
  quietMs: number,
  signal: AbortSignal
): Promise<void> {
  if (quietMs <= 0 || signal.aborted || connection.closed) {
    return;
  }
  const handle = startQuietWindow(quietMs, signal);
  state.activeSettle = handle;
  try {
    await handle.done;
  } finally {
    if (state.activeSettle === handle) {
      state.activeSettle = undefined;
    }
  }
}

function createRunAbort(
  signal: AbortSignal | undefined,
  timeoutMs: number | undefined,
  label: string
): { readonly cleanup: () => void; readonly controller: AbortController } {
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) {
    onAbort();
  }
  const timer =
    timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? setTimeout(() => {
          controller.abort(new Error(`${label} timed out.`));
        }, timeoutMs)
      : undefined;
  return {
    cleanup: () => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      signal?.removeEventListener("abort", onAbort);
    },
    controller,
  };
}

function sanitizePromptError(label: string, error: unknown): never {
  if (error instanceof JsonRpcError) {
    throw new Error(`${label} turn failed; raw CLI diagnostics are withheld.`);
  }
  if (error instanceof JsonRpcTimeoutError) {
    throw new Error(`${label} request session/prompt timed out.`);
  }
  throw error;
}

async function awaitWithDeadline(
  task: Promise<unknown>,
  timeoutMs: number
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  try {
    await Promise.race([
      task.then(
        () => undefined,
        () => undefined
      ),
      deadline,
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function extractPromptResult(
  rawPromptResponse: unknown,
  state: TextSessionState,
  label: string
): TextGenerationResult {
  const promptResponse = record(rawPromptResponse);
  if (promptResponse.error !== undefined && promptResponse.error !== null) {
    throw new Error(`${label} failed; raw CLI diagnostics are withheld.`);
  }
  if (nonEmpty(promptResponse.stopReason) === "cancelled") {
    throw new Error(`${label} interrupted.`);
  }
  const usage = toLanguageModelUsage(
    parseAcpUsage(promptResponse.usage) ?? state.latestUsage
  );
  return {
    text: state.chunks.join(""),
    ...(usage === undefined ? {} : { usage }),
  };
}

async function terminateGeneratorProcess(options: {
  readonly child: CliProcess | undefined;
  readonly connection: AcpConnection | undefined;
  readonly killChild: (() => Promise<void>) | undefined;
  readonly usingDefaultSpawn: boolean;
}): Promise<void> {
  const { child, connection, killChild, usingDefaultSpawn } = options;
  const pending: Promise<unknown>[] = [];
  if (usingDefaultSpawn) {
    await killChild?.();
  } else if (killChild !== undefined) {
    pending.push(killChild());
  }
  if (connection !== undefined) {
    pending.push(connection.settled.catch(() => undefined));
  }
  if (child !== undefined) {
    pending.push(child.exited.catch(() => undefined));
  }
  if (pending.length > 0) {
    await awaitWithDeadline(Promise.all(pending), PROCESS_EXIT_WAIT_MS);
  }
}

export function createAcpTextGenerator(
  config: AcpTextGeneratorOptions
): TextGenerator {
  const label = config.id ?? "ACP text generation";
  const usingDefaultSpawn = config.spawn === undefined;
  const spawnFn = config.spawn ?? defaultSpawn();
  const initializeTimeoutMs =
    config.initializeTimeoutMs ?? DEFAULT_INITIALIZE_TIMEOUT_MS;
  const requestedVersion = config.protocolVersion ?? DEFAULT_PROTOCOL_VERSION;
  const postPromptSettleMs = clampQuietWindowMs(config.postPromptSettleMs);

  const runSession = async (
    liveConnection: AcpConnection,
    state: TextSessionState,
    tempDir: string,
    request: TextGenerationOptions,
    schema: unknown,
    signal: AbortSignal
  ): Promise<TextGenerationResult> => {
    const initResponse = await liveConnection.request(
      "initialize",
      {
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: config.clientInfo ?? {
          name: "foundry",
          title: "Foundry",
          version: "0.1.0",
        },
        protocolVersion: requestedVersion,
      },
      { timeoutMs: initializeTimeoutMs }
    );
    parseAcpCapabilities(
      initResponse,
      requestedVersion,
      config.acceptedProtocolVersions
    );
    const initResult = record(initResponse);
    signal.throwIfAborted();

    const authMethodId = nonEmpty(config.authMethodId);
    if (authMethodId !== undefined && config.authenticateEagerly !== false) {
      await liveConnection.request(
        "authenticate",
        { methodId: authMethodId },
        { timeoutMs: initializeTimeoutMs }
      );
      signal.throwIfAborted();
    }

    const resolvedMeta = resolveAcpSessionMeta(config.sessionMeta, {
      initResult,
      ...(request.system === undefined ? {} : { instructions: request.system }),
    });
    const sessionResponse = record(
      await liveConnection.request("session/new", {
        cwd: tempDir,
        mcpServers: [],
        ...(resolvedMeta === undefined ? {} : { _meta: resolvedMeta }),
      })
    );
    const sessionId = nonEmpty(sessionResponse.sessionId);
    if (sessionId === undefined) {
      throw new Error(`${label} did not return a session id.`);
    }
    signal.throwIfAborted();

    const refreshedConfigOptions = await applyAcpModelSelection(
      liveConnection,
      sessionId,
      request.modelId ?? config.modelId,
      sessionResponse,
      config.modelConfigId
    );
    signal.throwIfAborted();
    await applyAcpConfigOptions(
      liveConnection,
      sessionId,
      config.configOptions,
      refreshedConfigOptions,
      () => signal.throwIfAborted()
    );

    const includeSystem = !(
      resolvedMeta !== undefined &&
      config.skipPromptInstructionsWhenMetaApplied === true
    );
    const promptText = buildTextPrompt(
      request.prompt,
      request.system,
      includeSystem,
      schema
    );

    state.activeSessionId = sessionId;
    state.acceptingEvents = true;
    state.promptResponseWatermark = undefined;
    const rawPromptResponse = await liveConnection
      .requestRaw(
        "session/prompt",
        {
          prompt: [{ text: promptText, type: "text" }],
          sessionId,
        },
        postPromptSettleMs > 0
          ? undefined
          : {
              onResponseDecoded: (watermark) => {
                state.promptResponseWatermark = watermark;
              },
            }
      )
      .catch((error: unknown) => sanitizePromptError(label, error));
    await waitSettleWindow(state, liveConnection, postPromptSettleMs, signal);
    state.acceptingEvents = false;
    signal.throwIfAborted();

    return extractPromptResult(rawPromptResponse, state, label);
  };

  const invoke = async (
    request: TextGenerationOptions,
    schema?: unknown
  ): Promise<TextGenerationResult> => {
    request.signal?.throwIfAborted();
    const tempDir = await mkdtemp(join(tmpdir(), "foundry-acp-text-"));
    try {
      await chmod(tempDir, 0o700);
      const { cleanup, controller } = createRunAbort(
        request.signal,
        config.timeoutMs,
        label
      );
      const state: TextSessionState = {
        acceptingEvents: false,
        activeSessionId: undefined,
        activeSettle: undefined,
        chunks: [],
        latestUsage: undefined,
        promptResponseWatermark: undefined,
      };
      let child: CliProcess | undefined;
      let killChild: (() => Promise<void>) | undefined;
      let connection: AcpConnection | undefined;

      try {
        const rawChild = await spawnFn(
          [config.executable, ...(config.argv ?? [])],
          {
            cwd: tempDir,
            env: resolveGeneratorEnv(config.env),
            signal: controller.signal,
          }
        );
        let killPromise: Promise<void> | undefined;
        const killOnce = (): Promise<void> => {
          if (killPromise === undefined) {
            killPromise = Promise.resolve()
              .then(() => rawChild.kill())
              .catch(() => undefined);
          }
          return killPromise;
        };
        killChild = killOnce;
        child = {
          ...rawChild,
          kill: killOnce,
        };
        const liveConnection = new AcpConnection(child, {
          label,
          onClose: () => {
            state.activeSettle?.cancel();
          },
          onMessage: (method, params, id, seq) => {
            handleIncomingRpc(liveConnection, state, method, params, id, seq);
          },
          signal: controller.signal,
        });
        connection = liveConnection;
        return await runSession(
          liveConnection,
          state,
          tempDir,
          request,
          schema,
          controller.signal
        );
      } catch (error) {
        if (
          controller.signal.aborted &&
          controller.signal.reason instanceof Error
        ) {
          throw controller.signal.reason;
        }
        throw error;
      } finally {
        state.activeSettle?.cancel();
        cleanup();
        connection?.close(new Error(`${label} completed.`));
        await terminateGeneratorProcess({
          child,
          connection,
          killChild,
          usingDefaultSpawn,
        });
      }
    } finally {
      await rm(tempDir, { force: true, recursive: true }).catch(
        () => undefined
      );
    }
  };

  return {
    generate(request: TextGenerationOptions): Promise<TextGenerationResult> {
      return invoke(request);
    },
    async generateObject<OUTPUT>(
      request: StructuredGenerationOptions<OUTPUT>
    ): Promise<StructuredGenerationResult<OUTPUT>> {
      const rawSchema = await asSchema(request.schema).jsonSchema;
      const { text, usage } = await invoke(request, rawSchema);
      let parsed: unknown;
      let validJson = true;
      try {
        parsed = JSON.parse(unwrapJsonOutput(text));
      } catch {
        validJson = false;
      }
      if (!validJson) {
        throw new Error(`${label} returned invalid structured output.`);
      }
      const output = await validateFlexibleSchema(
        request.schema,
        parsed,
        `${label} returned invalid structured output.`
      );
      return {
        output,
        text,
        ...(usage === undefined ? {} : { usage }),
      };
    },
  };
}
