import type {
  HarnessCapabilities,
  HarnessTurnDriver,
} from "@foundry/core/agents";
import { createAcpDriver } from "../acp/driver";
import {
  hasConflictingAcpServerProvenance,
  hasMatchingAcpMetaServer,
  matchFoundryMcpToolCall,
  registerAcpToolMatcherDialect,
} from "../acp/ledger";
import type {
  AcpDriverOptions,
  AcpModeConfigOption,
  AcpPermissionToolCall,
  AcpToolCallDialect,
} from "../acp/types";
import { record } from "../harness/payload";
import { withOpencodePermissionConfig } from "./env";

const OPENCODE_DEFAULT_POST_LOAD_DRAIN_MS = 100;
const OPENCODE_DEFAULT_POST_PROMPT_SETTLE_MS = 250;
export const OPENCODE_MCP_SERVER_NAME = "foundry";

const OPENCODE_MCP_SANITIZE_PATTERN = /[^A-Za-z0-9_]/g;
const WHITESPACE_PATTERN = /\s/;

export const OPENCODE_NATIVE_CODING_TOOLS = [
  "shell",
  "execute",
  "bash",
  "read",
  "edit",
  "write",
  "patch",
  "glob",
  "grep",
  "list",
  "webfetch",
  "websearch",
  "todowrite",
  "todoread",
  "task",
  "skill",
] as const;

export const OPENCODE_CAPABILITIES = {
  deferredApprovals: true,
  deferredQuestions: false,
  detach: false,
  enforcesApprovalHook: true,
  interruption: true,
  nativeAutoReview: false,
  nativeCodingTools: true,
  nativeQuestions: false,
  nativeTools: OPENCODE_NATIVE_CODING_TOOLS,
  resume: true,
  steering: false,
  structuredOutput: false,
  supportedRuntimeModes: [
    "approval-required",
    "auto-accept-edits",
    "auto",
    "full-access",
  ],
} as const satisfies HarnessCapabilities;

const OPENCODE_TOOL_CALL_DIALECT: AcpToolCallDialect = {};

export function opencodeModelVendor(modelId: string): string {
  const trimmed = modelId.trim();
  const hashIndex = trimmed.indexOf("#");
  const base = hashIndex >= 0 ? trimmed.slice(0, hashIndex) : trimmed;
  const slashIndex = base.indexOf("/");
  if (slashIndex > 0 && slashIndex + 1 < base.length) {
    const provider = base.slice(0, slashIndex).trim().toLowerCase();
    if (provider.length > 0) {
      return provider;
    }
  }
  return "opencode";
}

export function encodeOpencodeModelId(
  modelId: string,
  upstreamProvider?: string
): string {
  const trimmed = modelId.trim();
  if (trimmed.length === 0) {
    return "";
  }
  const slashIndex = trimmed.indexOf("/");
  if (slashIndex > 0 && slashIndex + 1 < trimmed.length) {
    return trimmed;
  }
  const provider = upstreamProvider?.trim().toLowerCase();
  if (provider && provider.length > 0) {
    return `${provider}/${trimmed}`;
  }
  return trimmed;
}

function sanitizeOpencodeMcpComponent(value: string): string {
  return value.replaceAll(OPENCODE_MCP_SANITIZE_PATTERN, "_");
}

function matchRegisteredOpencodeTool(
  candidateTool: string,
  registeredTools: ReadonlySet<string>
): string | undefined {
  if (registeredTools.has(candidateTool)) {
    return candidateTool;
  }
  let matched: string | undefined;
  for (const toolName of registeredTools) {
    if (sanitizeOpencodeMcpComponent(toolName) === candidateTool) {
      if (matched !== undefined) {
        return undefined;
      }
      matched = toolName;
    }
  }
  return matched;
}

function extractOpencodePrefixedTool(
  candidate: string,
  serverName: string
): string | undefined {
  const directPrefix = `${sanitizeOpencodeMcpComponent(serverName)}_`;
  if (candidate.startsWith(directPrefix)) {
    const suffix = candidate.slice(directPrefix.length);
    return suffix.length > 0 ? suffix : undefined;
  }
  return undefined;
}

export function matchOpencodeFoundryMcpTool(
  toolCall: AcpPermissionToolCall,
  serverName: string,
  registeredTools: ReadonlySet<string>
): string | undefined {
  const canonical = matchFoundryMcpToolCall(
    toolCall,
    serverName,
    registeredTools,
    OPENCODE_TOOL_CALL_DIALECT
  );
  if (canonical !== undefined) {
    return canonical;
  }
  if (
    (toolCall.kind !== undefined && toolCall.kind !== "other") ||
    hasConflictingAcpServerProvenance(
      toolCall,
      serverName,
      OPENCODE_TOOL_CALL_DIALECT
    ) ||
    !hasMatchingAcpMetaServer(record(toolCall._meta), serverName)
  ) {
    return undefined;
  }
  const rawName = toolCall.name?.trim() || toolCall.title?.trim();
  if (!rawName || WHITESPACE_PATTERN.test(rawName)) {
    return undefined;
  }
  const extracted = extractOpencodePrefixedTool(rawName, serverName);
  if (extracted === undefined) {
    return undefined;
  }
  return matchRegisteredOpencodeTool(extracted, registeredTools);
}

registerAcpToolMatcherDialect(
  matchOpencodeFoundryMcpTool,
  OPENCODE_TOOL_CALL_DIALECT
);

export type PortableOpencodeDriverOptions = Omit<
  AcpDriverOptions,
  | "allowResumeSession"
  | "binPath"
  | "capabilities"
  | "modeConfigOption"
  | "preferResumeSession"
  | "runtimeModeMap"
  | "toolCallDialect"
> & {
  readonly agent?: string;
  readonly binPath?: string;
  readonly upstreamProvider?: string;
};

function agentModeConfigOption(agent: string | undefined): AcpModeConfigOption {
  const target = agent?.trim() || "build";
  return {
    configId: "mode",
    values: {
      "approval-required": target,
      auto: target,
      "auto-accept-edits": target,
      "full-access": target,
    },
  };
}

export function createOpencodeDriver(
  options: PortableOpencodeDriverOptions
): HarnessTurnDriver {
  const binPath = options.binPath ?? "opencode";
  const encodedModelId =
    options.modelId === undefined
      ? undefined
      : encodeOpencodeModelId(options.modelId, options.upstreamProvider);
  const {
    agent,
    argv,
    env,
    matchFoundryMcpTool,
    modelId: _ignoredModelId,
    upstreamProvider: _ignoredProvider,
    ...rest
  } = options;
  return createAcpDriver({
    ...rest,
    allowResumeSession: true,
    argv: argv === undefined ? ["acp"] : [...argv],
    binPath,
    capabilities: OPENCODE_CAPABILITIES,
    env: withOpencodePermissionConfig(env),
    id: options.id ?? "opencode",
    matchFoundryMcpTool: matchFoundryMcpTool ?? matchOpencodeFoundryMcpTool,
    mcpServerName: options.mcpServerName ?? OPENCODE_MCP_SERVER_NAME,
    mcpTransport: options.mcpTransport ?? "http",
    modeConfigOption: agentModeConfigOption(agent),
    ...(encodedModelId ? { modelId: encodedModelId } : {}),
    postLoadDrainMs:
      options.postLoadDrainMs ?? OPENCODE_DEFAULT_POST_LOAD_DRAIN_MS,
    postPromptSettleMs:
      options.postPromptSettleMs ?? OPENCODE_DEFAULT_POST_PROMPT_SETTLE_MS,
    preferResumeSession: true,
    toolCallDialect: OPENCODE_TOOL_CALL_DIALECT,
  });
}
