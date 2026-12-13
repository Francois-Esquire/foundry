import { createHash } from "node:crypto";
import {
  ANTIGRAVITY_ACCEPTED_PROTOCOL_VERSIONS,
  type AntigravityAuthMethod,
  type AntigravityThinkingConfig,
  antigravityAcpArgv,
  buildAntigravityEnvironment,
  extractAntigravityThinkingConfig,
} from "../../drivers/antigravity";
import type { ProviderModelDefinition } from "../../model-definition";
import { runEphemeralAcp } from "../acp/ephemeral";
import type { AcpConnection } from "../acp/rpc";
import type { AcpProtocolCapabilities } from "../acp/types";
import type { CliSpawn } from "../harness/cli-process";
import { nonEmpty, record } from "../harness/payload";
import { resolveAntigravityGeminiHome } from "./driver";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_THOUGHT_LEVEL_CACHE_ENTRIES = 64;

export interface AntigravityModelsOptions {
  readonly authMethodId?: AntigravityAuthMethod;
  readonly binPath: string;
  readonly env: Readonly<Record<string, string>>;
  readonly geminiHome?: string;
  readonly probeThoughtLevels?: boolean;
  readonly signal?: AbortSignal;
  readonly spawn?: CliSpawn;
  readonly timeoutMs?: number;
}

export interface AntigravityThoughtLevelScope {
  readonly authMethodId?: AntigravityAuthMethod;
  readonly binPath: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly geminiHome: string;
}

interface ListedAntigravityModel {
  readonly name: string;
  readonly value: string;
}

interface ExtractedModelList {
  readonly currentModelId?: string;
  readonly entries: readonly ListedAntigravityModel[];
  readonly modelConfigId?: string;
}

const thoughtLevelCache = new Map<
  string,
  Map<string, AntigravityThinkingConfig | null>
>();

const AGENT_PLATFORM_CONTEXT_KEYS = [
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "AGY_ACP_CCPA_PROJECT",
] as const;

function agentPlatformFingerprint(
  env: Readonly<Record<string, string | undefined>> | undefined
): string {
  const hash = createHash("sha256");
  hash.update("agent-platform");
  for (const key of AGENT_PLATFORM_CONTEXT_KEYS) {
    hash.update(`\0${key}=${env?.[key]?.trim() ?? ""}`);
  }
  const cloudKeys = Object.keys(env ?? {})
    .filter((key) => key.toUpperCase().startsWith("GOOGLE_CLOUD_"))
    .sort();
  for (const key of cloudKeys) {
    const value = env?.[key]?.trim();
    if (value) {
      hash.update(`\0${key}=${value}`);
    }
  }
  return hash.digest("hex");
}

function credentialFingerprint(
  authMethodId: AntigravityAuthMethod,
  env: Readonly<Record<string, string | undefined>> | undefined
): string {
  if (authMethodId === "gemini-api-key") {
    return createHash("sha256")
      .update(`gemini-api-key:${env?.GEMINI_API_KEY?.trim() ?? ""}`)
      .digest("hex");
  }
  if (authMethodId === "agent-platform") {
    return agentPlatformFingerprint(env);
  }
  return authMethodId;
}

function cacheKeyOf(scope: AntigravityThoughtLevelScope): string {
  const authMethodId = scope.authMethodId ?? "oauth-personal";
  const fingerprint = credentialFingerprint(authMethodId, scope.env);
  return `${scope.binPath}\0${scope.geminiHome}\0${authMethodId}\0${fingerprint}`;
}

export function antigravityThoughtLevels(
  scope: AntigravityThoughtLevelScope
): ReadonlyMap<string, AntigravityThinkingConfig | null> {
  return new Map(thoughtLevelCache.get(cacheKeyOf(scope)) ?? []);
}

function flattenSelectOptions(
  rawOptions: unknown
): readonly ListedAntigravityModel[] {
  if (!Array.isArray(rawOptions)) {
    return [];
  }
  const result: ListedAntigravityModel[] = [];
  for (const entry of rawOptions) {
    const item = record(entry);
    const value = nonEmpty(item.value);
    if (value !== undefined) {
      result.push({ name: nonEmpty(item.name) ?? value, value });
      continue;
    }
    if (Array.isArray(item.options)) {
      result.push(...flattenSelectOptions(item.options));
    }
  }
  return result;
}

function extractConfigModelList(
  rawConfig: unknown
): ExtractedModelList | undefined {
  if (!Array.isArray(rawConfig)) {
    return undefined;
  }
  for (const candidate of rawConfig) {
    const option = record(candidate);
    const isModelSelect =
      (option.id === "model" || option.category === "model") &&
      option.type === "select";
    if (!isModelSelect) {
      continue;
    }
    const modelConfigId = nonEmpty(option.id);
    const currentModelId = nonEmpty(option.currentValue);
    return {
      ...(currentModelId === undefined ? {} : { currentModelId }),
      entries: flattenSelectOptions(option.options),
      ...(modelConfigId === undefined ? {} : { modelConfigId }),
    };
  }
  return undefined;
}

function extractListedModels(
  sessionResponse: Record<string, unknown>
): ExtractedModelList {
  const fromConfig = extractConfigModelList(sessionResponse.configOptions);
  if (fromConfig !== undefined) {
    return fromConfig;
  }
  const models = record(sessionResponse.models);
  const currentModelId = nonEmpty(models.currentModelId);
  const available = Array.isArray(models.availableModels)
    ? models.availableModels
    : [];
  const entries = available.flatMap((candidate) => {
    const item = record(candidate);
    const value = nonEmpty(item.modelId);
    return value === undefined
      ? []
      : [{ name: nonEmpty(item.name) ?? value, value }];
  });
  return {
    ...(currentModelId === undefined ? {} : { currentModelId }),
    entries,
  };
}

function thoughtCacheFor(
  scope: AntigravityThoughtLevelScope
): Map<string, AntigravityThinkingConfig | null> {
  const key = cacheKeyOf(scope);
  const existing = thoughtLevelCache.get(key);
  if (existing !== undefined) {
    thoughtLevelCache.delete(key);
    thoughtLevelCache.set(key, existing);
    return existing;
  }
  if (thoughtLevelCache.size >= MAX_THOUGHT_LEVEL_CACHE_ENTRIES) {
    const oldest = thoughtLevelCache.keys().next().value;
    if (oldest !== undefined) {
      thoughtLevelCache.delete(oldest);
    }
  }
  const created = new Map<string, AntigravityThinkingConfig | null>();
  thoughtLevelCache.set(key, created);
  return created;
}

async function probeUncachedThoughtLevels(params: {
  readonly cached: Map<string, AntigravityThinkingConfig | null>;
  readonly callerSignal?: AbortSignal;
  readonly connection: AcpConnection;
  readonly entries: readonly ListedAntigravityModel[];
  readonly modelConfigId: string;
  readonly probeSignal: AbortSignal;
  readonly sessionId: string;
  readonly timeoutMs: number;
}): Promise<void> {
  for (const entry of params.entries) {
    params.callerSignal?.throwIfAborted();
    if (params.probeSignal.aborted || params.connection.closed) {
      break;
    }
    if (params.cached.has(entry.value)) {
      continue;
    }
    try {
      const updated = record(
        await params.connection.request(
          "session/set_config_option",
          {
            configId: params.modelConfigId,
            sessionId: params.sessionId,
            value: entry.value,
          },
          { timeoutMs: params.timeoutMs }
        )
      );
      params.cached.set(
        entry.value,
        extractAntigravityThinkingConfig(updated.configOptions) ?? null
      );
    } catch {
      params.callerSignal?.throwIfAborted();
      if (params.probeSignal.aborted || params.connection.closed) {
        break;
      }
    }
  }
}

function buildModelDefinitions(
  entries: readonly ListedAntigravityModel[],
  currentModelId: string | undefined,
  capabilities: AcpProtocolCapabilities,
  cached: ReadonlyMap<string, AntigravityThinkingConfig | null>
): readonly ProviderModelDefinition[] {
  const seen = new Set<string>();
  const seenNames = new Set<string>();
  const rows: ProviderModelDefinition[] = [];
  for (const entry of entries) {
    if (seen.has(entry.value)) {
      continue;
    }
    seen.add(entry.value);
    const label = seenNames.has(entry.name)
      ? `${entry.name} (${entry.value})`
      : entry.name;
    seenNames.add(entry.name);
    const thinking = cached.get(entry.value);
    rows.push({
      capabilities: {
        ...(capabilities.promptEmbeddedContext ? { fileInput: true } : {}),
        functionCalling: true,
        ...(thinking !== undefined && thinking !== null
          ? { reasoning: true }
          : {}),
        ...(capabilities.promptImage ? { vision: true } : {}),
      },
      id: entry.value,
      kind: "text",
      label,
      modelId: entry.value,
    });
  }
  return rows.sort(
    (left, right) =>
      Number(right.id === currentModelId) - Number(left.id === currentModelId)
  );
}

async function querySessionModels(params: {
  readonly authMethodId: AntigravityAuthMethod;
  readonly binPath: string;
  readonly callerSignal?: AbortSignal;
  readonly capabilities: AcpProtocolCapabilities;
  readonly connection: AcpConnection;
  readonly env: Readonly<Record<string, string>>;
  readonly geminiHome: string;
  readonly probeSignal: AbortSignal;
  readonly probeThoughtLevels: boolean;
  readonly tempDir: string;
  readonly timeoutMs: number;
}): Promise<readonly ProviderModelDefinition[]> {
  await params.connection.request(
    "authenticate",
    { methodId: params.authMethodId },
    { timeoutMs: params.timeoutMs }
  );
  params.probeSignal.throwIfAborted();

  const sessionResponse = record(
    await params.connection.request(
      "session/new",
      { cwd: params.tempDir, mcpServers: [] },
      { timeoutMs: params.timeoutMs }
    )
  );
  const sessionId = nonEmpty(sessionResponse.sessionId);
  if (sessionId === undefined) {
    throw new Error("Antigravity ACP server did not return a session id.");
  }
  params.probeSignal.throwIfAborted();

  const { currentModelId, entries, modelConfigId } =
    extractListedModels(sessionResponse);
  const cached = thoughtCacheFor({
    authMethodId: params.authMethodId,
    binPath: params.binPath,
    env: params.env,
    geminiHome: params.geminiHome,
  });
  if (currentModelId !== undefined) {
    cached.set(
      currentModelId,
      extractAntigravityThinkingConfig(sessionResponse.configOptions) ?? null
    );
  }
  if (params.probeThoughtLevels && modelConfigId !== undefined) {
    await probeUncachedThoughtLevels({
      cached,
      ...(params.callerSignal === undefined
        ? {}
        : { callerSignal: params.callerSignal }),
      connection: params.connection,
      entries,
      modelConfigId,
      probeSignal: params.probeSignal,
      sessionId,
      timeoutMs: params.timeoutMs,
    });
  }
  return buildModelDefinitions(
    entries,
    currentModelId,
    params.capabilities,
    cached
  );
}

export async function antigravityModels(
  options: AntigravityModelsOptions
): Promise<readonly ProviderModelDefinition[]> {
  options.signal?.throwIfAborted();
  const authMethodId = options.authMethodId ?? "oauth-personal";
  if (!(options.geminiHome || options.env.GEMINI_HOME || options.env.HOME)) {
    throw new Error(
      "Antigravity discovery requires HOME or GEMINI_HOME in the provider environment"
    );
  }
  const geminiHome = resolveAntigravityGeminiHome(
    options.geminiHome,
    options.env
  );
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const childEnv = buildAntigravityEnvironment(options.env, {
    authMethodId,
    geminiHome,
  });
  try {
    return await runEphemeralAcp({
      acceptedProtocolVersions: ANTIGRAVITY_ACCEPTED_PROTOCOL_VERSIONS,
      argv: [options.binPath, ...antigravityAcpArgv(geminiHome)],
      env: childEnv,
      initializeTimeoutMs: timeoutMs,
      label: "antigravity",
      run: ({ capabilities, connection, signal, tempDir }) =>
        querySessionModels({
          authMethodId,
          binPath: options.binPath,
          ...(options.signal === undefined
            ? {}
            : { callerSignal: options.signal }),
          capabilities,
          connection,
          env: childEnv,
          geminiHome,
          probeSignal: signal,
          probeThoughtLevels: options.probeThoughtLevels !== false,
          tempDir,
          timeoutMs,
        }),
      signal: options.signal,
      spawn: options.spawn,
      spawnLabel: "Antigravity probe",
      tempPrefix: "foundry-agy-models-",
      timeoutMessage: "Antigravity ACP model discovery timed out.",
      timeoutMs,
    });
  } catch (error) {
    options.signal?.throwIfAborted();
    throw new Error("Antigravity ACP server could not list models", {
      cause: error,
    });
  }
}
