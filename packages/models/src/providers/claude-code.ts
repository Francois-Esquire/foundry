import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options, Query, WarmQuery } from "@anthropic-ai/claude-agent-sdk";
import { claudeCodeCallCost } from "../claude-code-cost";
import type { ModelKind, ProviderModelDefinition } from "../model-definition";
import type { Provider } from "../provider";
import { fromClaudeCodeListing } from "./claude-code/listing";
import { spawnRecordedCli, trackRecordedCliSpawner } from "./claude-code/spawn";
import {
  type ClaudeCodeEffort,
  createClaudeCodeTextGenerator,
} from "./claude-code/text-generator";
import { liveEnvironmentOverlay } from "./environment-overlay";

export type {
  ClaudeCodeDriverOptions,
  ClaudeCodePromptCacheTtl,
  ClaudeCodeQueryFactory,
} from "./claude-code/driver";
// biome-ignore lint/performance/noBarrelFile: Existing provider subpath also exposes its native turn driver and text generator.
export { createClaudeCodeDriver } from "./claude-code/driver";
export { spawnRecordedCli } from "./claude-code/spawn";
export type {
  ClaudeCodeEffort,
  ClaudeCodeTextGeneratorOptions,
} from "./claude-code/text-generator";
export { createClaudeCodeTextGenerator } from "./claude-code/text-generator";

export interface ClaudeCodeProviderConfig {
  available?: boolean;
  defaultSettings?: object;
}

export interface ClaudeCodeProviderOptions {
  assertAccount?: (cwd?: string) => Promise<void>;
  config?: ClaudeCodeProviderConfig;
  defaults?: Partial<Record<ModelKind, string>>;
  env: Readonly<Record<string, string>>;
  id?: string;
  models?: ProviderModelDefinition[];
}

export const CLAUDE_CODE_DEFAULT_MODELS: ProviderModelDefinition[] = [
  { id: "sonnet", label: "Claude Sonnet (via Claude Code)" },
  { id: "opus", label: "Claude Opus (via Claude Code)" },
  { id: "haiku", label: "Claude Haiku (via Claude Code)" },
  { id: "fable", label: "Claude Fable (via Claude Code)" },
].map(({ id, label }) => ({
  capabilities: { functionCalling: true, reasoning: true, vision: true },
  id,
  kind: "text" as const,
  label,
  limits: { maxInputTokens: 200_000 },
  modelId: id,
  vendor: "anthropic",
}));

export async function claudeCodeModels({
  binPath,
  env,
  signal,
}: {
  readonly binPath: string;
  readonly env: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}): Promise<ProviderModelDefinition[]> {
  signal?.throwIfAborted();
  if (!(env.CLAUDE_CONFIG_DIR || env.HOME)) {
    throw new Error(
      "Claude Code discovery requires HOME or CLAUDE_CONFIG_DIR in the provider environment"
    );
  }
  const cwd = await mkdtemp(join(tmpdir(), "claude-code-models-"));
  const abortController = new AbortController();
  const abort = () => abortController.abort(signal?.reason);
  const recordedSpawner = trackRecordedCliSpawner(spawnRecordedCli);
  let warm: WarmQuery | undefined;
  let query: Query | undefined;
  try {
    signal?.throwIfAborted();
    signal?.addEventListener("abort", abort, { once: true });
    const { startup } = await import("@anthropic-ai/claude-agent-sdk");
    signal?.throwIfAborted();
    warm = await startup({
      initializeTimeoutMs: 4000,
      options: {
        abortController,
        allowedTools: [],
        cwd,
        env: liveEnvironmentOverlay(env, undefined),
        mcpServers: {},
        pathToClaudeCodeExecutable: binPath,
        permissionMode: "dontAsk",
        persistSession: false,
        settingSources: [],
        settings: { disableAllHooks: true },
        spawnClaudeCodeProcess: recordedSpawner.spawn,
        strictMcpConfig: true,
        tools: [],
      },
    });
    signal?.throwIfAborted();
    query = warm.query(noMessages(abortController.signal));
    const offered = await query.supportedModels();
    signal?.throwIfAborted();
    return fromClaudeCodeListing(offered);
  } catch (error) {
    signal?.throwIfAborted();
    throw new Error("Claude Code SDK could not list models", { cause: error });
  } finally {
    signal?.removeEventListener("abort", abort);
    abortController.abort();
    try {
      query?.close();
    } finally {
      try {
        warm?.close();
      } finally {
        try {
          await recordedSpawner.stopAll();
        } finally {
          await rm(cwd, { force: true, recursive: true });
        }
      }
    }
  }
}

function noMessages(signal: AbortSignal): AsyncIterable<never> {
  return {
    [Symbol.asyncIterator]: () => ({
      async next() {
        if (!signal.aborted) {
          await once(signal, "abort");
        }
        return { done: true, value: undefined };
      },
    }),
  };
}

function isClaudeCodeEffort(value: unknown): value is ClaudeCodeEffort {
  return (
    value === "low" ||
    value === "medium" ||
    value === "high" ||
    value === "xhigh" ||
    value === "max"
  );
}

export function claudeCodeProvider(
  options: ClaudeCodeProviderOptions
): Provider {
  const config = withoutEnvironment(options.config ?? {});
  const defaultSettings = config.defaultSettings as
    | Partial<Options>
    | undefined;
  const binPath = defaultSettings?.pathToClaudeCodeExecutable;
  const effort = isClaudeCodeEffort(defaultSettings?.effort)
    ? defaultSettings.effort
    : undefined;
  const system =
    typeof defaultSettings?.systemPrompt === "string"
      ? defaultSettings.systemPrompt
      : undefined;
  const baseGenerator = createClaudeCodeTextGenerator({
    ...(binPath ? { binPath } : {}),
    ...(effort === undefined ? {} : { effort }),
    env: options.env,
    ...(system === undefined ? {} : { system }),
  });
  const textGenerator = options.assertAccount
    ? {
        generate: async (
          request: Parameters<typeof baseGenerator.generate>[0]
        ) => {
          await options.assertAccount?.();
          return await baseGenerator.generate(request);
        },
        generateObject: async <OUTPUT>(
          request: Parameters<typeof baseGenerator.generateObject<OUTPUT>>[0]
        ) => {
          await options.assertAccount?.();
          return await baseGenerator.generateObject(request);
        },
      }
    : baseGenerator;

  return {
    get available() {
      return config.available ?? false;
    },
    ...(options.defaults ? { defaults: options.defaults } : {}),
    id: options.id ?? "claude-code",
    models: options.models ?? [],
    reportedCallCost(metadata) {
      const amount = claudeCodeCallCost(metadata);
      return amount === undefined
        ? undefined
        : { amount, estimate: true, reference: "claude-code total_cost_usd" };
    },
    textGenerator,
    turnLimit: "native",
  };
}

function withoutEnvironment(
  config: ClaudeCodeProviderConfig
): ClaudeCodeProviderConfig {
  const settings = config.defaultSettings as
    | (Partial<Options> & {
        readonly sdkOptions?: {
          readonly env?: unknown;
          readonly spawnClaudeCodeProcess?: unknown;
        };
      })
    | undefined;
  if (
    settings?.env !== undefined ||
    settings?.spawnClaudeCodeProcess !== undefined ||
    settings?.sdkOptions?.env !== undefined ||
    settings?.sdkOptions?.spawnClaudeCodeProcess !== undefined
  ) {
    throw new Error(
      "Claude Code takes its environment only from the provider's env option"
    );
  }
  return config;
}
