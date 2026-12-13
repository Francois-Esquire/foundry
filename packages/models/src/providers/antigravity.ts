import type { AntigravityAuthMethod } from "../drivers/antigravity";
import type { ModelKind, ProviderModelDefinition } from "../model-definition";
import type { Provider } from "../provider";
import { createAntigravityTextGenerator } from "./antigravity/text-generator";

// biome-ignore lint/performance/noBarrelFile: The provider subpath exposes its Antigravity driver, discovery, and text generator.
export {
  ANTIGRAVITY_ACCEPTED_PROTOCOL_VERSIONS,
  ANTIGRAVITY_APP_DATA_DIR,
  ANTIGRAVITY_AUTH_METHODS,
  ANTIGRAVITY_CAPABILITIES,
  ANTIGRAVITY_SUPPORTED_RUNTIME_MODES,
  type AntigravityAuthMethod,
  type AntigravityEnvironmentOptions,
  type AntigravityThinkingConfig,
  type AntigravityThinkingOption,
  antigravityAcpArgv,
  antigravitySupportsAutoMode,
  antigravitySupportsSystemPromptAppend,
  antigravityThoughtLevelConfigOption,
  buildAntigravityEnvironment,
  buildAntigravitySessionMeta,
  extractAntigravityThinkingConfig,
  isAntigravityOAuthMethod,
  matchAntigravityFoundryMcpTool,
  type PortableAntigravityDriverOptions,
  resolveAntigravityRuntimeModeId,
} from "../drivers/antigravity";
export {
  type AntigravityDriverOptions,
  createAntigravityDriver,
  resolveAntigravityGeminiHome,
} from "./antigravity/driver";
export {
  type AntigravityModelsOptions,
  type AntigravityThoughtLevelScope,
  antigravityModels,
  antigravityThoughtLevels,
} from "./antigravity/models";
export {
  type AntigravityTextGeneratorOptions,
  createAntigravityTextGenerator,
} from "./antigravity/text-generator";

export interface AntigravityProviderConfig {
  readonly authMethodId?: AntigravityAuthMethod;
  readonly available?: boolean;
  readonly binPath?: string;
  readonly geminiHome?: string;
  readonly thoughtLevel?: string;
}

export interface AntigravityProviderOptions {
  readonly config?: AntigravityProviderConfig;
  readonly defaults?: Partial<Record<ModelKind, string>>;
  readonly env?: Readonly<Record<string, string>>;
  readonly id?: string;
  readonly models?: ProviderModelDefinition[];
}

export function antigravityProvider(
  options: AntigravityProviderOptions = {}
): Provider {
  const id = options.id ?? "antigravity";
  const config = options.config ?? {};
  const textGenerator = createAntigravityTextGenerator({
    ...(config.authMethodId === undefined
      ? {}
      : { authMethodId: config.authMethodId }),
    ...(config.binPath === undefined ? {} : { binPath: config.binPath }),
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(config.geminiHome === undefined
      ? {}
      : { geminiHome: config.geminiHome }),
    id,
    ...(config.thoughtLevel === undefined
      ? {}
      : { thoughtLevel: config.thoughtLevel }),
  });

  return {
    get available() {
      return config.available ?? false;
    },
    ...(options.defaults ? { defaults: options.defaults } : {}),
    id,
    models: options.models ?? [],
    textGenerator,
    turnLimit: "unsupported",
  };
}
