import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LanguageModelUsage } from "ai";
import {
  type StructuredGenerationOptions,
  type StructuredGenerationResult,
  structuredFromText,
  type TextGenerationOptions,
  type TextGenerationResult,
  type TextGenerator,
} from "../../text-generator";
import { runCliOneShot } from "../harness/cli-one-shot";
import { resolveSafeProcessEnv } from "../harness/node-cli-process";
import { record } from "../harness/payload";

const NO_SESSION_PERSISTENCE = "--no-session-persistence";
const CLAUDE_SETTINGS_JSON = '{"disableAllHooks":true}';
const CLAUDE_CODE_EXTRA_ENV_KEYS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_BEDROCK_BASE_URL",
  "ANTHROPIC_FOUNDRY_API_KEY",
  "ANTHROPIC_FOUNDRY_BASE_URL",
  "ANTHROPIC_FOUNDRY_RESOURCE",
  "ANTHROPIC_VERTEX_PROJECT_ID",
  "AWS_ACCESS_KEY_ID",
  "AWS_BEARER_TOKEN_BEDROCK",
  "AWS_CONFIG_FILE",
  "AWS_DEFAULT_REGION",
  "AWS_PROFILE",
  "AWS_REGION",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_SHARED_CREDENTIALS_FILE",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CONFIG_DIR",
  "CLOUD_ML_REGION",
  "GOOGLE_APPLICATION_CREDENTIALS",
] as const;

export type ClaudeCodeEffort = "low" | "medium" | "high" | "xhigh" | "max";

export interface ClaudeCodeTextGeneratorOptions {
  readonly binPath?: string;
  readonly cwd?: string;
  readonly effort?: ClaudeCodeEffort;
  readonly env?: Readonly<Record<string, string>>;
  readonly modelId?: string;
  readonly system?: string;
  readonly timeoutMs?: number;
}

function parseEnvelope(stdout: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (cause) {
    throw new Error("Claude Code text generation returned invalid JSON.", {
      cause,
    });
  }
  if (Array.isArray(parsed)) {
    const lastResult = [...parsed]
      .reverse()
      .find(
        (item) =>
          typeof item === "object" &&
          item !== null &&
          (item as Record<string, unknown>).type === "result"
      );
    if (lastResult && typeof lastResult === "object") {
      return lastResult as Record<string, unknown>;
    }
    throw new Error("Claude Code text generation returned no result envelope.");
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("Claude Code text generation returned invalid output.");
  }
  return parsed as Record<string, unknown>;
}

const optionalNumber = (value: unknown): number | undefined =>
  typeof value === "number" ? value : undefined;

function parseUsage(value: unknown): LanguageModelUsage | undefined {
  const raw = record(value);
  const inputTokens = optionalNumber(raw.input_tokens);
  const outputTokens = optionalNumber(raw.output_tokens);
  if (inputTokens === undefined && outputTokens === undefined) {
    return undefined;
  }
  const cacheReadTokens = optionalNumber(raw.cache_read_input_tokens);
  const cacheWriteTokens = optionalNumber(raw.cache_creation_input_tokens);
  const totalInput =
    (inputTokens ?? 0) + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
  const totalOutput = outputTokens ?? 0;
  return {
    inputTokenDetails: {
      cacheReadTokens,
      cacheWriteTokens,
      noCacheTokens: inputTokens,
    },
    inputTokens: totalInput,
    outputTokenDetails: {
      reasoningTokens: undefined,
      textTokens: outputTokens,
    },
    outputTokens: totalOutput,
    totalTokens: totalInput + totalOutput,
  };
}

function buildArgs(options: {
  readonly effort?: ClaudeCodeEffort;
  readonly modelId?: string;
  readonly schemaJson?: string;
  readonly system?: string;
}): string[] {
  return [
    "-p",
    "--output-format",
    "json",
    ...(options.schemaJson === undefined
      ? []
      : ["--json-schema", options.schemaJson]),
    ...(options.modelId ? ["--model", options.modelId] : []),
    ...(options.effort ? ["--effort", options.effort] : []),
    ...(options.system === undefined
      ? []
      : ["--system-prompt", options.system]),
    "--tools",
    "",
    "--setting-sources",
    "",
    "--strict-mcp-config",
    "--settings",
    CLAUDE_SETTINGS_JSON,
    "--disable-slash-commands",
    "--permission-mode",
    "dontAsk",
    NO_SESSION_PERSISTENCE,
  ];
}

export function createClaudeCodeTextGenerator(
  config: ClaudeCodeTextGeneratorOptions = {}
): TextGenerator {
  const binPath = config.binPath ?? "claude";

  const invoke = async (
    request: TextGenerationOptions,
    schemaJson?: string
  ): Promise<Record<string, unknown>> => {
    request.signal?.throwIfAborted();
    const ephemeralCwd =
      config.cwd === undefined
        ? await mkdtemp(join(tmpdir(), "foundry-claude-text-"))
        : undefined;
    const cwd = config.cwd ?? ephemeralCwd ?? tmpdir();
    const env = resolveSafeProcessEnv(config.env, CLAUDE_CODE_EXTRA_ENV_KEYS);
    const modelId = request.modelId ?? config.modelId;

    try {
      const result = await runCliOneShot({
        args: buildArgs({
          effort: config.effort,
          modelId,
          schemaJson,
          system: request.system ?? config.system,
        }),
        binPath,
        cwd,
        env,
        label: "Claude Code text generation",
        signal: request.signal,
        stdin: request.prompt,
        timeoutMs: config.timeoutMs,
      });
      if (result.exitCode !== 0) {
        if (
          result.stderr.includes(`unknown option '${NO_SESSION_PERSISTENCE}'`)
        ) {
          throw new Error(
            `Claude Code CLI does not support ${NO_SESSION_PERSISTENCE}.`
          );
        }
        throw new Error(
          `Claude Code text generation failed with exit code ${String(result.exitCode ?? "unknown")}.`
        );
      }
      const envelope = parseEnvelope(result.stdout);
      if (envelope.is_error === true) {
        throw new Error("Claude Code text generation returned an error.");
      }
      return envelope;
    } finally {
      if (ephemeralCwd !== undefined) {
        await rm(ephemeralCwd, { force: true, recursive: true }).catch(
          () => undefined
        );
      }
    }
  };

  return {
    async generate(
      request: TextGenerationOptions
    ): Promise<TextGenerationResult> {
      const envelope = await invoke(request);
      if (typeof envelope.result !== "string") {
        throw new Error(
          "Claude Code text generation returned missing text result."
        );
      }
      const usage = parseUsage(envelope.usage);
      return {
        text: envelope.result,
        ...(usage === undefined ? {} : { usage }),
      };
    },
    generateObject<OUTPUT>(
      request: StructuredGenerationOptions<OUTPUT>
    ): Promise<StructuredGenerationResult<OUTPUT>> {
      return structuredFromText(
        "Claude Code text generation",
        request,
        async (rawSchema) => {
          const envelope = await invoke(request, JSON.stringify(rawSchema));
          const usage = parseUsage(envelope.usage);
          return {
            candidate: envelope.structured_output,
            ...(typeof envelope.result === "string"
              ? { text: envelope.result }
              : {}),
            ...(usage === undefined ? {} : { usage }),
          };
        }
      );
    },
  };
}
