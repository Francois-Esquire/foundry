import type { HarnessTurnDriver } from "@foundry/core/agents";
import type { ModelKind, ProviderModelDefinition } from "../model-definition";
import type { Provider } from "../provider";
import { createNodeAcpMcpBridge } from "./acp/mcp-bridge";
import {
  createOpencodeDriver as createPortableOpencodeDriver,
  type PortableOpencodeDriverOptions,
} from "./opencode/driver";
import { createOpencodeTextGenerator } from "./opencode/text-generator";

// biome-ignore lint/performance/noBarrelFile: Node OpenCode provider subpath exposes the driver, models, text generator, and provider factory.
export {
  encodeOpencodeModelId,
  matchOpencodeFoundryMcpTool,
  OPENCODE_CAPABILITIES,
  OPENCODE_MCP_SERVER_NAME,
  OPENCODE_NATIVE_CODING_TOOLS,
  opencodeModelVendor,
} from "./opencode/driver";
export {
  buildOpencodeEnvironment,
  OPENCODE_ASK_ALL_PERMISSION,
  OPENCODE_STRIPPED_ACCOUNT_ENV_KEYS,
  OPENCODE_UPSTREAM_ENV_KEY_LIST,
  OPENCODE_UPSTREAM_ENV_KEYS,
  type OpencodeEnvironmentOptions,
  type OpencodeUpstreamEnvKey,
  type OpencodeUpstreamProvider,
  resolveOpencodeUpstreamEnvKey,
  resolveOpencodeUpstreamProvider,
  withOpencodePermissionConfig,
} from "./opencode/env";
export { type OpencodeModelsOptions, opencodeModels } from "./opencode/models";
export {
  createOpencodeTextGenerator,
  type OpencodeTextGeneratorOptions,
} from "./opencode/text-generator";

export interface OpencodeDriverOptions extends PortableOpencodeDriverOptions {
  readonly stdioBridgeCommand?: string;
}

export function createOpencodeDriver(
  options: OpencodeDriverOptions
): HarnessTurnDriver {
  const { stdioBridgeCommand, ...portableOptions } = options;
  return createPortableOpencodeDriver({
    ...portableOptions,
    createMcpBridge:
      options.createMcpBridge ??
      createNodeAcpMcpBridge(
        stdioBridgeCommand === undefined ? {} : { stdioBridgeCommand }
      ),
  });
}

export interface OpencodeProviderConfig {
  readonly argv?: readonly string[];
  readonly available?: boolean;
  readonly binPath?: string;
  readonly upstreamProvider?: string;
}

export interface OpencodeProviderOptions {
  readonly config?: OpencodeProviderConfig;
  readonly defaults?: Partial<Record<ModelKind, string>>;
  readonly env?: Readonly<Record<string, string>>;
  readonly id?: string;
  readonly models?: readonly ProviderModelDefinition[];
}

export function opencodeProvider(
  options: OpencodeProviderOptions = {}
): Provider {
  const id = options.id ?? "opencode";
  const config = options.config ?? {};
  const textGenerator = createOpencodeTextGenerator({
    ...(config.argv === undefined ? {} : { argv: config.argv }),
    ...(config.binPath === undefined ? {} : { binPath: config.binPath }),
    ...(options.env === undefined ? {} : { env: options.env }),
    id,
    ...(config.upstreamProvider === undefined
      ? {}
      : { upstreamProvider: config.upstreamProvider }),
  });

  return {
    get available() {
      return config.available ?? false;
    },
    ...(options.defaults ? { defaults: options.defaults } : {}),
    id,
    models: [...(options.models ?? [])],
    textGenerator,
    turnLimit: "unsupported",
  };
}
