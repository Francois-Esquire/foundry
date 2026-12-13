import type { LanguageModelUsage } from "ai";
import {
  type StructuredGenerationOptions,
  type StructuredGenerationResult,
  structuredFromText,
  type TextGenerationOptions,
  type TextGenerationResult,
  type TextGenerator,
} from "../../text-generator";
import type { CliSpawn } from "../harness/cli-process";
import { JsonRpcError, JsonRpcTimeoutError } from "../harness/json-rpc";
import { nonEmpty, record } from "../harness/payload";
import { runEphemeralAcp } from "./ephemeral";
import { type AcpUsageCounters, parseAcpUsage } from "./events";
import {
  applyAcpConfigOptions,
  applyAcpModelSelection,
  resolveAcpSessionMeta,
} from "./permissions";
import {
  type AcpConnection,
  clampQuietWindowMs,
  type QuietWindowHandle,
  startQuietWindow,
} from "./rpc";
import type {
  AcpClientInfo,
  AcpConfigOptionValue,
  AcpDriverOptions,
} from "./types";

const DEFAULT_INITIALIZE_TIMEOUT_MS = 30_000;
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
  return Object.fromEntries(
    SAFE_INHERITED_ENV_KEYS.flatMap((key) => {
      const value = process.env[key];
      return value === undefined ? [] : [[key, value]];
    })
  );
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
    const block = record(update.content);
    if (
      block.type === "text" &&
      typeof block.text === "string" &&
      block.text.length > 0
    ) {
      state.chunks.push(block.text);
    }
    return;
  }
  if (kind === "usage_update") {
    state.latestUsage =
      parseAcpUsage(update.usage ?? update) ?? state.latestUsage;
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

function sanitizePromptError(label: string, error: unknown): never {
  if (error instanceof JsonRpcError) {
    throw new Error(`${label} turn failed; raw CLI diagnostics are withheld.`);
  }
  if (error instanceof JsonRpcTimeoutError) {
    throw new Error(`${label} request session/prompt timed out.`);
  }
  throw error;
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

export function createAcpTextGenerator(
  config: AcpTextGeneratorOptions
): TextGenerator {
  const label = config.id ?? "ACP text generation";
  const initializeTimeoutMs =
    config.initializeTimeoutMs ?? DEFAULT_INITIALIZE_TIMEOUT_MS;
  const postPromptSettleMs = clampQuietWindowMs(config.postPromptSettleMs);

  const invoke = (
    request: TextGenerationOptions,
    schema?: unknown
  ): Promise<TextGenerationResult> => {
    const state: TextSessionState = {
      acceptingEvents: false,
      activeSessionId: undefined,
      activeSettle: undefined,
      chunks: [],
      latestUsage: undefined,
      promptResponseWatermark: undefined,
    };
    return runEphemeralAcp({
      acceptedProtocolVersions: config.acceptedProtocolVersions,
      argv: [config.executable, ...(config.argv ?? [])],
      clientInfo: config.clientInfo,
      env: resolveGeneratorEnv(config.env),
      initializeTimeoutMs,
      label,
      onClose: () => {
        state.activeSettle?.cancel();
      },
      onMessage: (_connection, method, params, _id, seq) => {
        if (method === "session/update") {
          handleSessionUpdate(state, params, seq);
        }
      },
      protocolVersion: config.protocolVersion,
      run: async ({ connection, initResult, signal, tempDir }) => {
        try {
          const authMethodId = nonEmpty(config.authMethodId);
          if (
            authMethodId !== undefined &&
            config.authenticateEagerly !== false
          ) {
            await connection.request(
              "authenticate",
              { methodId: authMethodId },
              { timeoutMs: initializeTimeoutMs }
            );
            signal.throwIfAborted();
          }
          const resolvedMeta = resolveAcpSessionMeta(config.sessionMeta, {
            initResult,
            ...(request.system === undefined
              ? {}
              : { instructions: request.system }),
          });
          const sessionResponse = record(
            await connection.request("session/new", {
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
            connection,
            sessionId,
            request.modelId ?? config.modelId,
            sessionResponse,
            config.modelConfigId
          );
          signal.throwIfAborted();
          await applyAcpConfigOptions(
            connection,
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
          const rawPromptResponse = await connection
            .requestRaw(
              "session/prompt",
              { prompt: [{ text: promptText, type: "text" }], sessionId },
              postPromptSettleMs > 0
                ? undefined
                : {
                    onResponseDecoded: (watermark) => {
                      state.promptResponseWatermark = watermark;
                    },
                  }
            )
            .catch((error: unknown) => sanitizePromptError(label, error));
          await waitSettleWindow(state, connection, postPromptSettleMs, signal);
          state.acceptingEvents = false;
          signal.throwIfAborted();
          return extractPromptResult(rawPromptResponse, state, label);
        } finally {
          state.activeSettle?.cancel();
        }
      },
      signal: request.signal,
      spawn: config.spawn,
      spawnLabel: "ACP text generator",
      tempPrefix: "foundry-acp-text-",
      timeoutMs: config.timeoutMs,
    });
  };

  return {
    generate(request: TextGenerationOptions): Promise<TextGenerationResult> {
      return invoke(request);
    },
    generateObject<OUTPUT>(
      request: StructuredGenerationOptions<OUTPUT>
    ): Promise<StructuredGenerationResult<OUTPUT>> {
      return structuredFromText(
        label,
        request,
        (schema) => invoke(request, schema),
        { includeCause: false, unwrapFence: true }
      );
    },
  };
}
