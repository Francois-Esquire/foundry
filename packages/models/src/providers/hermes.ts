import type { HarnessTurnDriver } from "@foundry/core/agents";
import type { ModelKind, ProviderModelDefinition } from "../model-definition";
import type { Provider } from "../provider";
import { createNodeAcpMcpBridge } from "./acp/mcp-bridge";
import {
  createHermesDriver as createPortableHermesDriver,
  type HermesDriverOptions as PortableHermesDriverOptions,
} from "./hermes/driver";

// biome-ignore lint/performance/noBarrelFile: Node Hermes provider subpath exposes the driver, models, and provider factory.
export {
  encodeHermesModelId,
  HERMES_CAPABILITIES,
  HERMES_DEFAULT_POST_LOAD_DRAIN_MS,
  HERMES_DEFAULT_POST_PROMPT_SETTLE_MS,
  HERMES_KNOWN_PROVIDER_NAMES,
  HERMES_MCP_SERVER_NAME,
  HERMES_NATIVE_CODING_TOOLS,
  matchHermesFoundryMcpTool,
  resolveHermesArgv,
} from "./hermes/driver";
export {
  buildHermesNeutralizationDotenv,
  HERMES_STRIPPED_ACCOUNT_ENV_KEYS,
  HERMES_UPSTREAM_ENV_KEY_LIST,
  HERMES_UPSTREAM_ENV_KEYS,
  type HermesUpstreamEnvKey,
  type HermesUpstreamProvider,
  resolveHermesUpstreamEnvKey,
  resolveHermesUpstreamProvider,
} from "./hermes/env";
export {
  type HermesModelsOptions,
  hermesModels,
  hermesModelVendor,
} from "./hermes/models";

export interface HermesDriverOptions extends PortableHermesDriverOptions {
  readonly stdioBridgeCommand?: string;
}

export function createHermesDriver(
  options: HermesDriverOptions
): HarnessTurnDriver {
  const { stdioBridgeCommand, ...portableOptions } = options;
  return createPortableHermesDriver({
    ...portableOptions,
    createMcpBridge:
      options.createMcpBridge ??
      createNodeAcpMcpBridge(
        stdioBridgeCommand === undefined ? {} : { stdioBridgeCommand }
      ),
  });
}

export interface HermesProviderConfig {
  readonly argv?: readonly string[];
  readonly available?: boolean;
  readonly binPath?: string;
  readonly upstreamProvider?: string;
}

export interface HermesProviderOptions {
  readonly config?: HermesProviderConfig;
  readonly defaults?: Partial<Record<ModelKind, string>>;
  readonly env?: Readonly<Record<string, string>>;
  readonly id?: string;
  readonly models?: readonly ProviderModelDefinition[];
}

export function hermesProvider(options: HermesProviderOptions = {}): Provider {
  const id = options.id ?? "hermes";
  const config = options.config ?? {};

  return {
    get available() {
      return config.available ?? false;
    },
    ...(options.defaults ? { defaults: options.defaults } : {}),
    id,
    models: [...(options.models ?? [])],
    turnLimit: "unsupported",
  };
}
