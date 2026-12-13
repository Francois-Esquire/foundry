import {
  type StructuredGenerationOptions,
  structuredFromText,
  type TextGenerationOptions,
  type TextGenerationResult,
  type TextGenerator,
} from "../../text-generator";
import type { CliSpawn } from "../harness/cli-process";
import { nonEmpty, record } from "../harness/payload";
import { runEphemeralAcp } from "./ephemeral";
import {
  type AcpUsageCounters,
  parseAcpUsage,
  toLanguageModelUsage,
} from "./events";
import {
  buildAcpPromptText,
  clampQuietWindowMs,
  DEFAULT_INITIALIZE_TIMEOUT_MS,
  sanitizeAcpPromptError,
} from "./session";
import type {
  AcpClientInfo,
  AcpConfigOptionValue,
  AcpDriverOptions,
} from "./types";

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
    let acceptingEvents = false;
    let activeSessionId: string | undefined;
    let latestUsage: AcpUsageCounters | undefined;
    let promptResponseWatermark: number | undefined;
    const chunks: string[] = [];

    const consumeUpdate = (update: Record<string, unknown>): void => {
      const kind = nonEmpty(update.sessionUpdate);
      if (kind === "agent_message_chunk") {
        const block = record(update.content);
        if (
          block.type === "text" &&
          typeof block.text === "string" &&
          block.text
        ) {
          chunks.push(block.text);
        }
      } else if (kind === "usage_update") {
        latestUsage = parseAcpUsage(update.usage ?? update) ?? latestUsage;
      }
    };

    return runEphemeralAcp({
      acceptedProtocolVersions: config.acceptedProtocolVersions,
      argv: [config.executable, ...(config.argv ?? [])],
      authenticateEagerly: config.authenticateEagerly,
      authMethodId: config.authMethodId,
      clientInfo: config.clientInfo,
      configOptions: config.configOptions,
      env: resolveGeneratorEnv(config.env),
      initializeTimeoutMs,
      instructions: request.system,
      label,
      modelConfigId: config.modelConfigId,
      modelId: request.modelId ?? config.modelId,
      onMessage: (session, method, params, _id, seq) => {
        if (
          method !== "session/update" ||
          !acceptingEvents ||
          activeSessionId === undefined ||
          params.sessionId !== activeSessionId
        ) {
          return;
        }
        session.bumpQuietWindow(activeSessionId);
        if (
          promptResponseWatermark !== undefined &&
          seq !== undefined &&
          seq > promptResponseWatermark
        ) {
          return;
        }
        consumeUpdate(record(params.update));
      },
      protocolVersion: config.protocolVersion,
      run: async ({ opened, session, signal }) => {
        const promptText = buildAcpPromptText(
          request.prompt,
          request.system,
          !(opened.metaApplied && config.skipPromptInstructionsWhenMetaApplied),
          schema
        );
        activeSessionId = opened.sessionId;
        acceptingEvents = true;
        try {
          const rawResponse = await session
            .prompt(
              opened.sessionId,
              promptText,
              postPromptSettleMs > 0
                ? undefined
                : {
                    onResponseDecoded: (watermark) => {
                      promptResponseWatermark = watermark;
                    },
                  }
            )
            .catch((error: unknown) => {
              throw sanitizeAcpPromptError(label, error);
            });
          await session.waitQuietWindow(
            postPromptSettleMs,
            signal,
            opened.sessionId
          );
          acceptingEvents = false;
          signal.throwIfAborted();
          const promptResponse = record(rawResponse);
          if (
            promptResponse.error !== undefined &&
            promptResponse.error !== null
          ) {
            throw new Error(
              `${label} failed; raw CLI diagnostics are withheld.`
            );
          }
          if (nonEmpty(promptResponse.stopReason) === "cancelled") {
            throw new Error(`${label} interrupted.`);
          }
          const rawUsage = parseAcpUsage(promptResponse.usage) ?? latestUsage;
          return {
            text: chunks.join(""),
            ...(rawUsage === undefined
              ? {}
              : { usage: toLanguageModelUsage(rawUsage) }),
          };
        } finally {
          session.cancelQuietWindow();
        }
      },
      sessionMeta: config.sessionMeta,
      signal: request.signal,
      spawn: config.spawn,
      spawnLabel: "ACP text generator",
      tempPrefix: "foundry-acp-text-",
      timeoutMs: config.timeoutMs,
    });
  };

  return {
    generate: (request) => invoke(request),
    generateObject: <OUTPUT>(request: StructuredGenerationOptions<OUTPUT>) =>
      structuredFromText(label, request, (schema) => invoke(request, schema), {
        includeCause: false,
        unwrapFence: true,
      }),
  };
}
