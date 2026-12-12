import type {
  HarnessCapabilities,
  HarnessTurnDriver,
} from "@foundry/core/agents";
import { createAcpDriver } from "../acp/driver";
import type { AcpDriverOptions } from "../acp/types";

export const HERMES_DEFAULT_POST_PROMPT_SETTLE_MS = 250;
export const HERMES_DEFAULT_POST_LOAD_DRAIN_MS = 100;
export const HERMES_MCP_SERVER_NAME = "foundry";

const HERMES_ACP_BIN_PATTERN = /(?:^|[\\/])hermes-acp(?:\.(?:exe|cmd|bat))?$/i;
const HERMES_PROVIDER_PREFIX_PATTERN = /^[a-z0-9][a-z0-9._-]*:/i;

export const HERMES_CAPABILITIES = {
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
  supportedRuntimeModes: ["approval-required"],
} as const satisfies HarnessCapabilities;

export type HermesDriverOptions = Omit<
  AcpDriverOptions,
  | "binPath"
  | "capabilities"
  | "modeConfigOption"
  | "preferResumeSession"
  | "runtimeModeMap"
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
  const prefixMatch = HERMES_PROVIDER_PREFIX_PATTERN.exec(rawModel);
  if (prefixMatch !== null) {
    const existingProvider = prefixMatch[0].slice(0, -1).toLowerCase();
    if (existingProvider === rawProvider) {
      return `${rawProvider}:${rawModel.slice(prefixMatch[0].length)}`;
    }
    return rawModel;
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
    modelId: _ignoredModelId,
    upstreamProvider: _ignoredProvider,
    ...rest
  } = options;
  return createAcpDriver({
    ...rest,
    argv: resolveHermesArgv(binPath, argv),
    binPath,
    capabilities: HERMES_CAPABILITIES,
    id: options.id ?? "hermes",
    mcpServerName: options.mcpServerName ?? HERMES_MCP_SERVER_NAME,
    mcpTransport: options.mcpTransport ?? "http",
    ...(encodedModelId ? { modelId: encodedModelId } : {}),
    postLoadDrainMs:
      options.postLoadDrainMs ?? HERMES_DEFAULT_POST_LOAD_DRAIN_MS,
    postPromptSettleMs:
      options.postPromptSettleMs ?? HERMES_DEFAULT_POST_PROMPT_SETTLE_MS,
    preferResumeSession: false,
  });
}
