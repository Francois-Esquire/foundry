import {
  type HarnessCapabilities,
  type HarnessPermissionProfile,
  type HarnessPolicyPreflightContext,
  type HarnessTurnDriver,
  validateHarnessProfile,
} from "@foundry/core/agents";
import { createAcpDriver } from "../acp/driver";
import {
  hasConflictingAcpServerProvenance,
  matchFoundryMcpToolCall,
  normalizeAcpServerToken,
  registerAcpToolMatcherDialect,
} from "../acp/ledger";
import type {
  AcpDriverOptions,
  AcpPermissionToolCall,
  AcpToolCallDialect,
} from "../acp/types";
import {
  assertNativeBypassPolicyEnforceable,
  baseHarnessRuleToolName,
} from "../harness/policy";

export const HERMES_DEFAULT_POST_PROMPT_SETTLE_MS = 250;
export const HERMES_DEFAULT_POST_LOAD_DRAIN_MS = 100;
export const HERMES_MCP_SERVER_NAME = "foundry";

const HERMES_ACP_BIN_PATTERN = /(?:^|[\\/])hermes-acp(?:\.(?:exe|cmd|bat))?$/i;
const HERMES_MCP_SANITIZE_PATTERN = /[^A-Za-z0-9_]/g;
const HERMES_EDITOR_HEX_PATTERN = /^[0-9a-f]{8}$/i;
const HERMES_PREFIX_PATTERN = /^editor_([a-z0-9_]+)_[0-9a-f]{8}$/i;
const WHITESPACE_PATTERN = /\s/;

const HERMES_TOOL_CALL_DIALECT: AcpToolCallDialect = {
  canonicalizeServerToken(candidate, serverName) {
    const match = HERMES_PREFIX_PATTERN.exec(candidate.trim());
    return match?.[1] !== undefined &&
      normalizeAcpServerToken(match[1]) === normalizeAcpServerToken(serverName)
      ? serverName
      : undefined;
  },
};

export const HERMES_KNOWN_PROVIDER_NAMES: ReadonlySet<string> = new Set([
  "ai-gateway",
  "aigateway",
  "alibaba",
  "alibaba-cloud",
  "aliyun",
  "amazon-bedrock",
  "anthropic",
  "arcee",
  "arcee-ai",
  "arceeai",
  "aws",
  "aws-bedrock",
  "azure-foundry",
  "bedrock",
  "claude",
  "claude-code",
  "copilot",
  "copilot-acp",
  "copilot-acp-agent",
  "custom",
  "dashscope",
  "deep-seek",
  "deepseek",
  "gemini",
  "gemini-cli",
  "gemini-oauth",
  "github",
  "github-copilot",
  "github-copilot-acp",
  "github-model",
  "github-models",
  "glm",
  "gmi",
  "gmi-cloud",
  "gmicloud",
  "go",
  "google",
  "google-ai-studio",
  "google-gemini",
  "google-gemini-cli",
  "hf",
  "hugging-face",
  "huggingface",
  "huggingface-hub",
  "kilo",
  "kilo-code",
  "kilo-gateway",
  "kilocode",
  "kimi",
  "kimi-cn",
  "kimi-coding",
  "kimi-coding-cn",
  "lmstudio",
  "mimo",
  "minimax",
  "minimax-china",
  "minimax-cn",
  "minimax-global",
  "minimax-oauth",
  "minimax-portal",
  "minimax_cn",
  "minimax_oauth",
  "moonshot",
  "moonshot-cn",
  "nous",
  "nvidia",
  "ollama-cloud",
  "openai",
  "openai-codex",
  "opencode",
  "opencode-go",
  "opencode-go-sub",
  "opencode-zen",
  "openrouter",
  "qwen",
  "qwen-oauth",
  "qwen-portal",
  "step",
  "stepfun",
  "stepfun-coding-plan",
  "tencent",
  "tencent-cloud",
  "tencent-tokenhub",
  "tencentmaas",
  "tokenhub",
  "vercel",
  "vercel-ai-gateway",
  "xai",
  "xiaomi",
  "xiaomi-mimo",
  "z-ai",
  "z.ai",
  "zai",
  "zen",
  "zhipu",
]);

export const HERMES_NATIVE_CODING_TOOLS = [
  "terminal",
  "process",
  "execute_code",
  "read_file",
  "write_file",
  "patch",
  "search_files",
  "Bash",
  "shell",
  "Edit",
  "Write",
  "Read",
  "Glob",
  "Grep",
] as const;

export const HERMES_CAPABILITIES = {
  deferredApprovals: false,
  deferredQuestions: false,
  detach: false,
  enforcesApprovalHook: false,
  interruption: true,
  nativeAutoReview: false,
  nativeCodingTools: true,
  nativeQuestions: false,
  nativeTools: HERMES_NATIVE_CODING_TOOLS,
  resume: true,
  steering: false,
  structuredOutput: false,
  supportedRuntimeModes: ["approval-required"],
} as const satisfies HarnessCapabilities;

export type HermesDriverOptions = Omit<
  AcpDriverOptions,
  | "allowResumeSession"
  | "binPath"
  | "capabilities"
  | "modeConfigOption"
  | "preferResumeSession"
  | "runtimeModeMap"
  | "toolCallDialect"
> & {
  readonly binPath?: string;
  readonly upstreamProvider?: string;
};

export function encodeHermesModelId(
  modelId: string,
  provider?: string
): string {
  const rawModel = modelId.trim();
  if (rawModel.length === 0) {
    return "";
  }
  const rawProvider = provider?.trim().toLowerCase() ?? "";
  if (rawProvider.length === 0) {
    return rawModel;
  }
  const colon = rawModel.indexOf(":");
  if (colon > 0) {
    const existingProvider = rawModel.slice(0, colon).trim().toLowerCase();
    const rest = rawModel.slice(colon + 1);
    if (existingProvider === rawProvider) {
      return `${rawProvider}:${rest}`;
    }
    if (HERMES_KNOWN_PROVIDER_NAMES.has(existingProvider)) {
      return rawModel;
    }
  }
  return `${rawProvider}:${rawModel}`;
}

export function resolveHermesArgv(
  binPath: string,
  argv?: readonly string[]
): readonly string[] {
  if (argv !== undefined) {
    return argv;
  }
  return HERMES_ACP_BIN_PATTERN.test(binPath.trim()) ? [] : ["acp"];
}

function sanitizeHermesMcpComponent(value: string): string {
  return value.replaceAll(HERMES_MCP_SANITIZE_PATTERN, "_");
}

function matchRegisteredHermesTool(
  candidateTool: string,
  registeredTools: ReadonlySet<string>
): string | undefined {
  if (registeredTools.has(candidateTool)) {
    return candidateTool;
  }
  let matched: string | undefined;
  for (const toolName of registeredTools) {
    if (sanitizeHermesMcpComponent(toolName) === candidateTool) {
      if (matched !== undefined) {
        return undefined;
      }
      matched = toolName;
    }
  }
  return matched;
}

function extractHermesSingleUnderscoreTool(
  candidate: string,
  serverName: string
): string | undefined {
  const sanitizedServer = sanitizeHermesMcpComponent(serverName);
  const directPrefix = `mcp_${sanitizedServer}_`;
  if (candidate.startsWith(directPrefix)) {
    const suffix = candidate.slice(directPrefix.length);
    return suffix.length > 0 ? suffix : undefined;
  }
  const editorPrefix = `mcp_editor_${sanitizedServer}_`;
  if (candidate.startsWith(editorPrefix)) {
    const tail = candidate.slice(editorPrefix.length);
    if (
      tail.length > 9 &&
      tail[8] === "_" &&
      HERMES_EDITOR_HEX_PATTERN.test(tail.slice(0, 8))
    ) {
      return tail.slice(9);
    }
  }
  return undefined;
}

export function matchHermesFoundryMcpTool(
  toolCall: AcpPermissionToolCall,
  serverName: string,
  registeredTools: ReadonlySet<string>
): string | undefined {
  const canonical = matchFoundryMcpToolCall(
    toolCall,
    serverName,
    registeredTools,
    HERMES_TOOL_CALL_DIALECT
  );
  if (canonical !== undefined) {
    return canonical;
  }
  if (
    (toolCall.kind !== undefined && toolCall.kind !== "other") ||
    hasConflictingAcpServerProvenance(
      toolCall,
      serverName,
      HERMES_TOOL_CALL_DIALECT
    )
  ) {
    return undefined;
  }
  const rawName = toolCall.name?.trim() || toolCall.title?.trim();
  if (!rawName || WHITESPACE_PATTERN.test(rawName)) {
    return undefined;
  }
  const extracted = extractHermesSingleUnderscoreTool(rawName, serverName);
  if (extracted === undefined) {
    return undefined;
  }
  return matchRegisteredHermesTool(extracted, registeredTools);
}

registerAcpToolMatcherDialect(
  matchHermesFoundryMcpTool,
  HERMES_TOOL_CALL_DIALECT
);

const HERMES_NATIVE_TOOL_SET = new Set(
  HERMES_NATIVE_CODING_TOOLS.map((tool) => tool.toLowerCase())
);

function isHermesNativeCodingTool(tool: string): boolean {
  const base = baseHarnessRuleToolName(tool);
  return base.length > 0 && HERMES_NATIVE_TOOL_SET.has(base.toLowerCase());
}

function assertHermesDisallowedToolsEnforceable(
  profile: HarnessPermissionProfile,
  registeredTools: Readonly<Record<string, unknown>> | undefined
): void {
  const registeredLower =
    registeredTools === undefined
      ? undefined
      : new Set(
          Object.keys(registeredTools).map((name) => name.trim().toLowerCase())
        );
  const unsupported = profile.disallowedTools.find((toolName) => {
    const base = baseHarnessRuleToolName(toolName).toLowerCase();
    return (
      base.length === 0 ||
      isHermesNativeCodingTool(base) ||
      registeredLower === undefined ||
      !registeredLower.has(base)
    );
  });
  if (unsupported !== undefined) {
    throw new Error(
      `Hermes ACP cannot enforce disallowed native tool "${unsupported}" because built-in coding tools bypass ACP permission checks. Remove this restriction or use Claude Code.`
    );
  }
}

async function assertHermesPolicyEnforceable(
  context: HarnessPolicyPreflightContext
): Promise<void> {
  validateHarnessProfile(context.profile);
  if (context.hasCallerApprovalHook) {
    throw new Error(
      "Hermes ACP cannot enforce a caller approvalHook on built-in coding tools. Omit approvalHook or use Claude Code."
    );
  }
  const attachedHostToolsLower =
    context.attachedHostTools === undefined
      ? undefined
      : new Set(
          context.attachedHostTools.map((tool) => tool.trim().toLowerCase())
        );
  const unsupported = context.profile.disallowedTools.find((toolName) => {
    const base = baseHarnessRuleToolName(toolName).toLowerCase();
    return (
      base.length === 0 ||
      isHermesNativeCodingTool(base) ||
      (attachedHostToolsLower !== undefined &&
        !attachedHostToolsLower.has(base))
    );
  });
  if (unsupported !== undefined) {
    throw new Error(
      `Hermes ACP cannot enforce disallowed native tool "${unsupported}" because built-in coding tools bypass ACP permission checks. Remove this restriction or use Claude Code.`
    );
  }
  await assertNativeBypassPolicyEnforceable(context, {
    formatRestrictionError: (restriction) =>
      `Hermes ACP cannot enforce Authorization ${restriction.kind} restriction (${restriction.reason}) on built-in coding tools. Remove this restriction or use Claude Code.`,
    isNativeTool: isHermesNativeCodingTool,
  });
}

export function createHermesDriver(
  options: HermesDriverOptions
): HarnessTurnDriver {
  const binPath = options.binPath ?? "hermes-acp";
  const encodedModelId =
    options.modelId === undefined
      ? undefined
      : encodeHermesModelId(options.modelId, options.upstreamProvider);
  const {
    argv,
    matchFoundryMcpTool,
    modelId: _ignoredModelId,
    upstreamProvider: _ignoredProvider,
    ...rest
  } = options;
  const inner = createAcpDriver({
    ...rest,
    allowResumeSession: false,
    argv: resolveHermesArgv(binPath, argv),
    binPath,
    capabilities: HERMES_CAPABILITIES,
    id: options.id ?? "hermes",
    matchFoundryMcpTool: matchFoundryMcpTool ?? matchHermesFoundryMcpTool,
    mcpServerName: options.mcpServerName ?? HERMES_MCP_SERVER_NAME,
    mcpTransport: options.mcpTransport ?? "http",
    ...(encodedModelId ? { modelId: encodedModelId } : {}),
    postLoadDrainMs:
      options.postLoadDrainMs ?? HERMES_DEFAULT_POST_LOAD_DRAIN_MS,
    postPromptSettleMs:
      options.postPromptSettleMs ?? HERMES_DEFAULT_POST_PROMPT_SETTLE_MS,
    preferResumeSession: false,
    toolCallDialect: HERMES_TOOL_CALL_DIALECT,
  });

  return {
    ...inner,
    assertPolicyEnforceable: assertHermesPolicyEnforceable,
    async run(run) {
      assertHermesDisallowedToolsEnforceable(run.profile, run.tools);
      return await inner.run(run);
    },
  };
}
