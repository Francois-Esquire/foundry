import type { ModelKind, ProviderModelDefinition } from "../model-definition";
import type { Provider } from "../provider";
import { createCursorTextGenerator } from "./cursor/text-generator";

// biome-ignore lint/performance/noBarrelFile: The provider subpath exposes its Node driver, catalog, auth, and text generator.
export {
  CURSOR_CAPABILITIES,
  CURSOR_NATIVE_CODING_TOOLS,
  CURSOR_SUPPORTED_RUNTIME_MODES,
  type CursorDriverOptions,
  type CursorInteractionUpdate,
  type CursorRuntimePosture,
  createCursorDriver,
  isCursorNativeCodingTool,
  isCursorSessionExpiredError,
  resolveCursorPosture,
} from "../drivers/cursor";
export {
  type CursorLoginOptions,
  type CursorLoginResult,
  cursorApiKey,
  DEFAULT_CURSOR_BACKEND_URL,
  defaultCursorCredentialsPath,
  isDefaultCursorBackendUrl,
  loginCursorSdk,
  type ResolvedCursorCredentials,
  readStoredCursorCredentials,
  resolveBoundCursorBackendUrl,
  resolveCursorApiKey,
  type StoredCursorCredentials,
  validateCursorBackendUrl,
} from "./cursor/auth";
export {
  type CursorCatalogOptions,
  type CursorCatalogUser,
  cursorModels,
  fetchCursorUser,
} from "./cursor/catalog";
export {
  createNodeCursorDriver,
  defaultCursorWorkerCommand,
  defaultCursorWorkerSpawn,
  type NodeCursorDriverOptions,
  resolveCursorWorkerScriptPath,
} from "./cursor/driver";
export {
  type CursorTextGeneratorOptions,
  createCursorTextGenerator,
} from "./cursor/text-generator";
export {
  type CursorWorkerDependencies,
  type CursorWorkerIo,
  createCursorWorkerServer,
  runCursorWorkerProcess,
} from "./cursor/worker";

export interface CursorProviderConfig {
  readonly apiKey?: string;
  readonly argv?: readonly string[];
  readonly available?: boolean;
  readonly credentialsPath?: string;
  readonly executable?: string;
}

export interface CursorProviderOptions {
  readonly config?: CursorProviderConfig;
  readonly defaults?: Partial<Record<ModelKind, string>>;
  readonly env: Readonly<Record<string, string>>;
  readonly id?: string;
  readonly models?: ProviderModelDefinition[];
}

export function cursorProvider(options: CursorProviderOptions): Provider {
  const id = options.id ?? "cursor";
  const config = options.config ?? {};
  const textGenerator = createCursorTextGenerator({
    ...(config.apiKey === undefined ? {} : { apiKey: config.apiKey }),
    ...(config.argv === undefined ? {} : { argv: config.argv }),
    ...(config.credentialsPath === undefined
      ? {}
      : { credentialsPath: config.credentialsPath }),
    env: options.env,
    ...(config.executable === undefined
      ? {}
      : { executable: config.executable }),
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
