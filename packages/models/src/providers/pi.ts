import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HarnessTurnDriver } from "@foundry/core/agents";
import type { ModelKind, ProviderModelDefinition } from "../model-definition";
import type { Provider } from "../provider";
import {
  createPiDriver as createPortablePiDriver,
  PI_DEFAULT_MODEL,
  type PiDriverOptions as PortablePiDriverOptions,
} from "./pi/driver";

// biome-ignore lint/performance/noBarrelFile: Provider subpath re-exports Pi driver constants and types.
export { PI_DEFAULT_MODEL, type PiExtensionFile } from "./pi/driver";

export type PiDriverOptions = Omit<
  PortablePiDriverOptions,
  "writeExtension"
> & {
  writeExtension?: PortablePiDriverOptions["writeExtension"];
};

export function createLocalPiExtensionWriter(): (
  source: string
) => Promise<{ readonly cleanup: () => Promise<void>; readonly path: string }> {
  return async (source: string) => {
    const dir = await mkdtemp(join(tmpdir(), "foundry-pi-ext-"));
    const filePath = join(dir, "extension.mjs");
    try {
      await writeFile(filePath, source, { encoding: "utf8", mode: 0o600 });
    } catch (error) {
      await rm(dir, { force: true, recursive: true }).catch(() => undefined);
      throw error;
    }
    return {
      cleanup: async () => {
        await rm(dir, { force: true, recursive: true });
      },
      path: filePath,
    };
  };
}

export function createPiDriver(options: PiDriverOptions): HarnessTurnDriver {
  return createPortablePiDriver({
    ...options,
    writeExtension: options.writeExtension ?? createLocalPiExtensionWriter(),
  });
}

export interface PiProviderConfig {
  apiKey?: string;
  assertAccount?: (modelId: string) => void;
  available?: boolean;
  defaultSettings?: {
    agentDir?: string;
    cwd?: string;
    defaultProvider?: string;
    instructions?: string;
    maxToolResultSize?: number;
    sessionId?: string;
    sessionPersistence?: "memory" | "disk";
    thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
    tools?: "coding" | "readOnly" | "all";
    verbose?: boolean;
  };
}

export interface PiProviderOptions {
  config?: PiProviderConfig;
  defaults?: Partial<Record<ModelKind, string>>;
  id?: string;
  models?: ProviderModelDefinition[];
}

export const PI_DEFAULT_MODELS: ProviderModelDefinition[] = [
  {
    capabilities: { functionCalling: true, reasoning: true, vision: true },
    id: PI_DEFAULT_MODEL,
    kind: "text",
    label: "Claude Sonnet via Pi",
    modelId: PI_DEFAULT_MODEL,
    vendor: "anthropic",
  },
];

export function piProvider(options: PiProviderOptions = {}): Provider {
  const models = options.models ?? PI_DEFAULT_MODELS;
  const preferredText = models.find(
    (row) =>
      row.kind === "text" &&
      (row.id === PI_DEFAULT_MODEL || row.modelId === PI_DEFAULT_MODEL)
  )?.id;
  const defaults = preferredText
    ? { ...options.defaults, text: options.defaults?.text ?? preferredText }
    : options.defaults;
  return {
    get available() {
      return options.config?.available ?? false;
    },
    ...(defaults ? { defaults } : {}),
    id: options.id ?? "pi",
    models,
    turnLimit: "unsupported",
  };
}
