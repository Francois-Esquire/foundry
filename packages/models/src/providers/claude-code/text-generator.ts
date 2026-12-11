import { mkdtemp, rm } from "node:fs/promises";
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
import { liveEnvironmentOverlay } from "../environment-overlay";
import { runCliOneShot } from "../harness/cli-one-shot";
import { record } from "../harness/payload";
import { validateFlexibleSchema } from "../harness/tool-exec";

const NO_SESSION_PERSISTENCE = "--no-session-persistence";
const NO_SESSION_PERSISTENCE_REJECTED = `unknown option '${NO_SESSION_PERSISTENCE}'`;
const CLAUDE_SETTINGS_JSON = '{"disableAllHooks":true}';

export interface ClaudeCodeTextGeneratorOptions {
  readonly binPath?: string;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly modelId?: string;
  readonly timeoutMs?: number;
}

function tryParseJson(
  raw: string
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false };
  }
}

function parseEnvelope(stdout: string): Record<string, unknown> {
  const parsedResult = tryParseJson(stdout);
  if (!parsedResult.ok) {
    throw new Error("Claude Code text generation returned invalid JSON.");
  }
  const parsed = parsedResult.value;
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

function parseUsage(value: unknown): LanguageModelUsage | undefined {
  const raw = record(value);
  const inputTokens =
    typeof raw.input_tokens === "number" ? raw.input_tokens : undefined;
  const outputTokens =
    typeof raw.output_tokens === "number" ? raw.output_tokens : undefined;
  const cacheReadTokens =
    typeof raw.cache_read_input_tokens === "number"
      ? raw.cache_read_input_tokens
      : undefined;
  const cacheWriteTokens =
    typeof raw.cache_creation_input_tokens === "number"
      ? raw.cache_creation_input_tokens
      : undefined;
  if (inputTokens === undefined && outputTokens === undefined) {
    return undefined;
  }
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
  readonly modelId?: string;
  readonly noSessionPersistence: boolean;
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
    ...(options.system === undefined
      ? []
      : ["--system-prompt", options.system]),
    "--tools",
    "",
    "--strict-mcp-config",
    "--settings",
    CLAUDE_SETTINGS_JSON,
    "--disable-slash-commands",
    "--permission-mode",
    "dontAsk",
    ...(options.noSessionPersistence ? [NO_SESSION_PERSISTENCE] : []),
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
    const cwd = config.cwd ?? (ephemeralCwd as string);
    const env = config.env
      ? liveEnvironmentOverlay(config.env, undefined)
      : process.env;
    const modelId = request.modelId ?? config.modelId;

    const runAttempt = (noSessionPersistence: boolean) =>
      runCliOneShot({
        args: buildArgs({
          modelId,
          noSessionPersistence,
          schemaJson,
          system: request.system,
        }),
        binPath,
        cwd,
        env,
        label: "Claude Code text generation",
        signal: request.signal,
        stdin: request.prompt,
        timeoutMs: config.timeoutMs,
      });

    try {
      let result = await runAttempt(true);
      if (
        result.exitCode !== 0 &&
        result.stderr.includes(NO_SESSION_PERSISTENCE_REJECTED)
      ) {
        result = await runAttempt(false);
      }
      if (result.exitCode !== 0) {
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
    async generateObject<OUTPUT>(
      request: StructuredGenerationOptions<OUTPUT>
    ): Promise<StructuredGenerationResult<OUTPUT>> {
      const rawSchema = await asSchema(request.schema).jsonSchema;
      const schemaJson = JSON.stringify(rawSchema);
      const envelope = await invoke(request, schemaJson);
      let candidate = envelope.structured_output;
      if (candidate === undefined && typeof envelope.result === "string") {
        const parsedResult = tryParseJson(envelope.result);
        if (!parsedResult.ok) {
          throw new Error(
            "Claude Code text generation returned invalid structured output."
          );
        }
        candidate = parsedResult.value;
      }
      const output = await validateFlexibleSchema(
        request.schema,
        candidate,
        "Claude Code text generation returned invalid structured output."
      );
      const usage = parseUsage(envelope.usage);
      return {
        output,
        text:
          typeof envelope.result === "string"
            ? envelope.result
            : JSON.stringify(output),
        ...(usage === undefined ? {} : { usage }),
      };
    },
  };
}
