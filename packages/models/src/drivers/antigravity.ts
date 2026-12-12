import type {
  HarnessCapabilities,
  HarnessTurnDriver,
  RuntimeMode,
} from "@foundry/core/agents";
import { createAcpDriver } from "../providers/acp/driver";
import { assertedServerTokens } from "../providers/acp/permissions";
import type {
  AcpConfigOptionValue,
  AcpDriverOptions,
  AcpPermissionToolCall,
  AcpSessionMetaContext,
} from "../providers/acp/types";
import { nonEmpty, record } from "../providers/harness/payload";

export type { CliProcess, CliSpawn } from "../providers/harness/cli-process";

export const ANTIGRAVITY_AUTH_METHODS = [
  "oauth-personal",
  "oauth-business",
  "gemini-api-key",
  "agent-platform",
] as const;

export type AntigravityAuthMethod = (typeof ANTIGRAVITY_AUTH_METHODS)[number];

export const ANTIGRAVITY_ACCEPTED_PROTOCOL_VERSIONS = [1, 2] as const;

export const ANTIGRAVITY_SUPPORTED_RUNTIME_MODES = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
] as const satisfies readonly RuntimeMode[];

export const ANTIGRAVITY_CAPABILITIES: HarnessCapabilities = {
  deferredApprovals: true,
  deferredQuestions: false,
  detach: false,
  interruption: true,
  nativeAutoReview: false,
  nativeCodingTools: true,
  nativeQuestions: false,
  resume: true,
  steering: false,
  structuredOutput: false,
  supportedRuntimeModes: ANTIGRAVITY_SUPPORTED_RUNTIME_MODES,
};

export const ANTIGRAVITY_APP_DATA_DIR = "antigravity-acp";

const DIRECT_MCP_TITLE_PATTERN = /^Run mcp_([A-Za-z0-9_-]+)\??$/;
const PROXIED_MCP_TITLE_PATTERN = /^MCP Tool ([A-Za-z0-9_-]+)\??$/;
const NATIVE_TOOL_KINDS = new Set([
  "delete",
  "edit",
  "execute",
  "fetch",
  "move",
  "read",
  "search",
]);
const CLOUD_STRIPPED_ENV_KEYS = new Set([
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "AGY_ACP_CCPA_PROJECT",
]);

export interface AntigravityThinkingOption {
  readonly description?: string;
  readonly name: string;
  readonly value: string;
}

export interface AntigravityThinkingConfig {
  readonly category: "thought_level";
  readonly currentValue?: string;
  readonly id: string;
  readonly name?: string;
  readonly options: readonly AntigravityThinkingOption[];
  readonly type: "select";
}

export interface AntigravityEnvironmentOptions {
  readonly apiKey?: string;
  readonly authMethodId?: AntigravityAuthMethod;
  readonly geminiHome?: string;
}

export interface PortableAntigravityDriverOptions
  extends Omit<
    AcpDriverOptions,
    | "acceptedProtocolVersions"
    | "authenticateEagerly"
    | "authMethodId"
    | "capabilities"
    | "resolveRuntimeModeId"
    | "runtimeModeMap"
  > {
  readonly authMethodId?: AntigravityAuthMethod;
  readonly geminiHome?: string;
  readonly thoughtLevel?: string;
}

export function isAntigravityOAuthMethod(
  authMethod: AntigravityAuthMethod
): boolean {
  return authMethod === "oauth-personal" || authMethod === "oauth-business";
}

export function antigravityAcpArgv(geminiHome?: string): readonly string[] {
  const dir = nonEmpty(geminiHome);
  return dir === undefined
    ? ["acp", "--app-data-dir", ANTIGRAVITY_APP_DATA_DIR]
    : ["acp", "--gemini-dir", dir, "--app-data-dir", ANTIGRAVITY_APP_DATA_DIR];
}

function shouldStripForAuthMethod(
  key: string,
  authMethod: AntigravityAuthMethod
): boolean {
  const upper = key.toUpperCase();
  if (isAntigravityOAuthMethod(authMethod)) {
    return (
      upper === "GEMINI_API_KEY" ||
      upper === "GOOGLE_API_KEY" ||
      CLOUD_STRIPPED_ENV_KEYS.has(upper) ||
      upper.startsWith("GOOGLE_CLOUD_")
    );
  }
  if (authMethod === "gemini-api-key") {
    return (
      upper === "GOOGLE_API_KEY" ||
      CLOUD_STRIPPED_ENV_KEYS.has(upper) ||
      upper.startsWith("GOOGLE_CLOUD_")
    );
  }
  return upper === "GEMINI_API_KEY";
}

export function buildAntigravityEnvironment(
  baseEnv: Readonly<Record<string, string | undefined>>,
  options: AntigravityEnvironmentOptions = {}
): Record<string, string> {
  const authMethod = options.authMethodId ?? "oauth-personal";
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined || shouldStripForAuthMethod(key, authMethod)) {
      continue;
    }
    env[key] = value;
  }
  const geminiHome = nonEmpty(options.geminiHome) ?? nonEmpty(env.GEMINI_HOME);
  if (geminiHome !== undefined) {
    env.GEMINI_HOME = geminiHome;
  }
  const apiKey = nonEmpty(options.apiKey);
  if (apiKey !== undefined) {
    if (authMethod === "gemini-api-key") {
      env.GEMINI_API_KEY = apiKey;
    } else if (authMethod === "agent-platform") {
      env.GOOGLE_API_KEY = apiKey;
    }
  }
  env.AGY_ACP_FORCE_FILE_STORAGE = "1";
  env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
  return env;
}

export function antigravitySupportsAutoMode(
  modes: Record<string, unknown> | undefined
): boolean {
  const available = modes?.availableModes;
  if (!Array.isArray(available)) {
    return false;
  }
  return available.some((entry) => record(entry).id === "auto");
}

export function resolveAntigravityRuntimeModeId(
  mode: RuntimeMode,
  modes?: Record<string, unknown>
): string {
  if (mode === "auto") {
    return antigravitySupportsAutoMode(modes) ? "auto" : "default";
  }
  return "default";
}

function normalizeThinkingOptions(
  rawOptions: unknown
): readonly AntigravityThinkingOption[] {
  if (!Array.isArray(rawOptions)) {
    return [];
  }
  const options: AntigravityThinkingOption[] = [];
  for (const entry of rawOptions) {
    const item = record(entry);
    const value = nonEmpty(item.value);
    if (value !== undefined) {
      const description = nonEmpty(item.description);
      options.push({
        ...(description === undefined ? {} : { description }),
        name: nonEmpty(item.name) ?? value,
        value,
      });
      continue;
    }
    if (Array.isArray(item.options)) {
      options.push(...normalizeThinkingOptions(item.options));
    }
  }
  return options;
}

export function extractAntigravityThinkingConfig(
  configOptions: unknown
): AntigravityThinkingConfig | undefined {
  if (!Array.isArray(configOptions)) {
    return undefined;
  }
  for (const candidate of configOptions) {
    const option = record(candidate);
    if (option.category !== "thought_level" || option.type !== "select") {
      continue;
    }
    const id = nonEmpty(option.id);
    if (id === undefined) {
      continue;
    }
    const currentValue = nonEmpty(option.currentValue);
    const name = nonEmpty(option.name);
    return {
      category: "thought_level",
      ...(currentValue === undefined ? {} : { currentValue }),
      id,
      ...(name === undefined ? {} : { name }),
      options: normalizeThinkingOptions(option.options),
      type: "select",
    };
  }
  return undefined;
}

export function antigravityThoughtLevelConfigOption(
  thoughtLevel: string | undefined
): readonly AcpConfigOptionValue[] {
  const value = nonEmpty(thoughtLevel);
  return value === undefined
    ? []
    : [{ category: "thought_level", validateOptions: true, value }];
}

export function antigravitySupportsSystemPromptAppend(
  initResult: Record<string, unknown>
): boolean {
  const capabilities = record(initResult.agentCapabilities);
  const meta = record(capabilities._meta);
  const antigravity = record(meta.antigravity);
  const systemPrompt = record(antigravity.systemPrompt);
  return systemPrompt.append === true;
}

export function buildAntigravitySessionMeta(
  context: AcpSessionMetaContext
): Readonly<Record<string, unknown>> | undefined {
  const { instructions } = context;
  if (
    instructions === undefined ||
    instructions.trim().length === 0 ||
    !antigravitySupportsSystemPromptAppend(context.initResult)
  ) {
    return undefined;
  }
  return {
    antigravity: {
      systemPrompt: {
        append: instructions,
      },
    },
  };
}

function normalizeServerToken(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "_");
}

function matchesServerName(candidate: string, serverName: string): boolean {
  return (
    candidate.trim() === serverName.trim() ||
    normalizeServerToken(candidate) === normalizeServerToken(serverName)
  );
}

function hasConflictingServerProvenance(
  toolCall: AcpPermissionToolCall,
  serverName: string
): boolean {
  const expected = normalizeServerToken(serverName);
  return assertedServerTokens(toolCall, serverName).some(
    (token) => token !== expected
  );
}

function directServerPrefixes(serverName: string): readonly string[] {
  const trimmed = serverName.trim();
  const normalized = normalizeServerToken(trimmed);
  return trimmed === normalized ? [trimmed] : [trimmed, normalized];
}

function matchesDirectQualifiedName(
  candidate: string,
  serverName: string,
  toolName: string
): boolean {
  for (const prefix of directServerPrefixes(serverName)) {
    if (
      candidate === `mcp_${prefix}_${toolName}` ||
      candidate === `mcp__${prefix}__${toolName}`
    ) {
      return true;
    }
  }
  return false;
}

function hasMatchingMetaServerProvenance(
  meta: Record<string, unknown>,
  serverName: string
): boolean {
  const kiro = record(meta.kiro);
  const gooseToolCall = record(record(meta.goose).toolCall);
  const candidates = [
    nonEmpty(meta.serverId),
    nonEmpty(meta.mcpServer),
    nonEmpty(meta.serverName),
    nonEmpty(meta.server),
    nonEmpty(kiro.serverName),
    nonEmpty(gooseToolCall.extensionName),
  ];
  return candidates.some(
    (candidate) =>
      candidate !== undefined && matchesServerName(candidate, serverName)
  );
}

function isCorroboratedDirectFoundryTool(
  toolCall: AcpPermissionToolCall,
  serverName: string,
  toolName: string
): boolean {
  const callName = nonEmpty(toolCall.name);
  const meta = record(toolCall._meta);
  const metaToolName = nonEmpty(meta.toolName);
  const hasMetaServer = hasMatchingMetaServerProvenance(meta, serverName);
  if (
    callName !== undefined &&
    !matchesDirectQualifiedName(callName, serverName, toolName)
  ) {
    return false;
  }
  if (
    metaToolName !== undefined &&
    !matchesDirectQualifiedName(metaToolName, serverName, toolName) &&
    !(hasMetaServer && metaToolName === toolName)
  ) {
    return false;
  }
  return callName !== undefined || metaToolName !== undefined || hasMetaServer;
}

function isMatchingProxiedName(
  candidate: string | undefined,
  toolName: string
): boolean {
  return (
    candidate === undefined ||
    candidate === "call_mcp_tool" ||
    candidate === toolName
  );
}

function matchProxiedFoundryTool(
  toolCall: AcpPermissionToolCall,
  rawInput: Record<string, unknown>,
  title: string,
  serverName: string,
  registeredTools: ReadonlySet<string>
): string | undefined {
  const toolName = nonEmpty(toolCall.name);
  const metaToolName = nonEmpty(record(toolCall._meta).toolName);
  const inputServer = nonEmpty(rawInput.ServerName);
  const inputTool = nonEmpty(rawInput.ToolName);
  const proxiedMatch = PROXIED_MCP_TITLE_PATTERN.exec(title);
  if (proxiedMatch !== null) {
    const [, proxiedTool] = proxiedMatch;
    return proxiedTool !== undefined &&
      inputServer !== undefined &&
      matchesServerName(inputServer, serverName) &&
      inputTool === proxiedTool &&
      (toolName === undefined || toolName === "call_mcp_tool") &&
      isMatchingProxiedName(metaToolName, proxiedTool) &&
      registeredTools.has(proxiedTool)
      ? proxiedTool
      : undefined;
  }
  if (toolName === "call_mcp_tool") {
    return inputServer !== undefined &&
      inputTool !== undefined &&
      matchesServerName(inputServer, serverName) &&
      isMatchingProxiedName(metaToolName, inputTool) &&
      registeredTools.has(inputTool)
      ? inputTool
      : undefined;
  }
  return undefined;
}

export function matchAntigravityFoundryMcpTool(
  toolCall: AcpPermissionToolCall,
  serverName: string,
  registeredTools: ReadonlySet<string>
): string | undefined {
  if (registeredTools.size === 0) {
    return undefined;
  }
  if (toolCall.kind !== undefined && NATIVE_TOOL_KINDS.has(toolCall.kind)) {
    return undefined;
  }
  const rawInput = record(toolCall.rawInput);
  if (typeof rawInput.CommandLine === "string") {
    return undefined;
  }
  if (hasConflictingServerProvenance(toolCall, serverName)) {
    return undefined;
  }
  const title = toolCall.title?.trim() ?? "";
  if (
    PROXIED_MCP_TITLE_PATTERN.test(title) ||
    nonEmpty(toolCall.name) === "call_mcp_tool"
  ) {
    return matchProxiedFoundryTool(
      toolCall,
      rawInput,
      title,
      serverName,
      registeredTools
    );
  }
  const directMatch = DIRECT_MCP_TITLE_PATTERN.exec(title);
  const directBody = directMatch?.[1];
  if (directBody === undefined) {
    return undefined;
  }
  for (const prefix of directServerPrefixes(serverName)) {
    const head = `${prefix}_`;
    if (!directBody.startsWith(head)) {
      continue;
    }
    const toolName = directBody.slice(head.length);
    if (
      toolName.length > 0 &&
      registeredTools.has(toolName) &&
      isCorroboratedDirectFoundryTool(toolCall, serverName, toolName)
    ) {
      return toolName;
    }
  }
  return undefined;
}

function mergeAntigravityConfigOptions(
  thoughtLevel: string | undefined,
  extra: readonly AcpConfigOptionValue[] | undefined
): readonly AcpConfigOptionValue[] | undefined {
  const existing = extra ?? [];
  const hasThoughtLevel = existing.some(
    (entry) => entry.category === "thought_level"
  );
  const thought = hasThoughtLevel
    ? []
    : antigravityThoughtLevelConfigOption(thoughtLevel);
  const merged = [...thought, ...existing];
  return merged.length > 0 ? merged : undefined;
}

export function createAntigravityDriver(
  options: PortableAntigravityDriverOptions
): HarnessTurnDriver {
  const {
    authMethodId = "oauth-personal",
    configOptions,
    env,
    geminiHome,
    thoughtLevel,
    ...rest
  } = options;
  const resolvedGeminiHome = nonEmpty(geminiHome) ?? nonEmpty(env?.GEMINI_HOME);
  const mergedConfig = mergeAntigravityConfigOptions(
    thoughtLevel,
    configOptions
  );
  return createAcpDriver({
    ...rest,
    acceptedProtocolVersions: ANTIGRAVITY_ACCEPTED_PROTOCOL_VERSIONS,
    argv: rest.argv ?? antigravityAcpArgv(resolvedGeminiHome),
    authenticateEagerly: true,
    authMethodId,
    capabilities: ANTIGRAVITY_CAPABILITIES,
    ...(mergedConfig === undefined ? {} : { configOptions: mergedConfig }),
    env: buildAntigravityEnvironment(env ?? {}, {
      authMethodId,
      ...(resolvedGeminiHome === undefined
        ? {}
        : { geminiHome: resolvedGeminiHome }),
    }),
    id: rest.id ?? "antigravity",
    matchFoundryMcpTool:
      rest.matchFoundryMcpTool ?? matchAntigravityFoundryMcpTool,
    mcpTransport: rest.mcpTransport ?? "http",
    preferResumeSession: rest.preferResumeSession ?? true,
    resolveRuntimeModeId: resolveAntigravityRuntimeModeId,
    sessionMeta: rest.sessionMeta ?? buildAntigravitySessionMeta,
    skipPromptInstructionsWhenMetaApplied:
      rest.skipPromptInstructionsWhenMetaApplied ?? true,
  });
}
