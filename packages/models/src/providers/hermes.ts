import type { HarnessTurnDriver } from "@foundry/core/agents";
import type { ModelKind, ProviderModelDefinition } from "../model-definition";
import type { Provider } from "../provider";
import { createNodeAcpMcpBridge } from "./acp/mcp-bridge";
import {
  createHermesDriver as createPortableHermesDriver,
  type HermesDriverOptions as PortableHermesDriverOptions,
} from "./hermes/driver";
import { createHermesTextGenerator } from "./hermes/text-generator";

// biome-ignore lint/performance/noBarrelFile: Node Hermes provider subpath exposes the driver, models, text generator, and provider factory.
export {
  encodeHermesModelId,
  HERMES_CAPABILITIES,
  HERMES_DEFAULT_POST_LOAD_DRAIN_MS,
  HERMES_DEFAULT_POST_PROMPT_SETTLE_MS,
  HERMES_KNOWN_PROVIDER_NAMES,
  HERMES_MCP_SERVER_NAME,
  matchHermesFoundryMcpTool,
  resolveHermesArgv,
} from "./hermes/driver";
export {
  type HermesModelsOptions,
  hermesModels,
  hermesModelVendor,
} from "./hermes/models";
export {
  createHermesTextGenerator,
  HERMES_DEFAULT_TEXT_TIMEOUT_MS,
  type HermesTextGeneratorOptions,
} from "./hermes/text-generator";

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
  const textGenerator = createHermesTextGenerator({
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
