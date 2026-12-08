import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wrapLanguageModel } from "ai";
import { deferredLanguageModel } from "../deferred-language-model";
import { createRetryableLazy } from "../lazy";
import type { ModelKind, ProviderModelDefinition } from "../model-definition";
import type { Provider } from "../provider";

import { PI_DEFAULT_MODEL } from "./pi/driver";

export type { PiDriverOptions } from "./pi/driver";
// biome-ignore lint/performance/noBarrelFile: Provider subpaths expose their native turn drivers.
export { createPiDriver, PI_DEFAULT_MODEL } from "./pi/driver";

interface PiLogger {
  debug(msg: string): void;
  error(msg: string): void;
  info(msg: string): void;
  warn(msg: string): void;
}

interface PiSettings {
  agentDir?: string;
  cwd?: string;
  defaultProvider?: string;
  instructions?: string;
  logger?: PiLogger | false;
  maxToolResultSize?: number;
  sessionId?: string;
  sessionPersistence?: "memory" | "disk";
  thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
  tools?: "coding" | "readOnly" | "all";
  verbose?: boolean;
}

export interface PiProviderConfig {
  apiKeyVariable?: string;
  assertAccount?: (modelId: string) => void;
  available?: boolean;
  defaultSettings?: PiSettings;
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
  const defaults = models.some(
    (row) => row.kind === "text" && row.id === PI_DEFAULT_MODEL
  )
    ? { ...options.defaults, text: options.defaults?.text ?? PI_DEFAULT_MODEL }
    : options.defaults;
  const client = createRetryableLazy(() => build(options.config ?? {}, models));
  return {
    get available() {
      return options.config?.available ?? false;
    },
    ...(defaults ? { defaults } : {}),
    dispose: async () => {
      const opened = await client.current()?.catch(() => undefined);
      await opened?.dispose();
    },
    id: options.id ?? "pi",
    languageModel: (modelId, selection) =>
      deferredLanguageModel("pi", modelId, async () =>
        wrapLanguageModel({
          middleware: {
            specificationVersion: "v4",
            transformParams: ({ params }) => {
              options.config?.assertAccount?.(modelId);
              const name = options.config?.apiKeyVariable;
              if (name && !process.env[name]?.trim()) {
                throw new Error(
                  `Missing configured environment variable ${name}.`
                );
              }
              return Promise.resolve(params);
            },
          },
          model: (await client.get()).languageModel(
            modelId,
            selection?.workingDirectory
              ? { cwd: selection.workingDirectory }
              : undefined
          ),
        })
      ),
    models,
    turnLimit: "unsupported",
  };
}

const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;

async function build(
  config: PiProviderConfig,
  models: readonly ProviderModelDefinition[]
) {
  const { createPi: create } = await import("ai-sdk-provider-pi");
  const reference = config.apiKeyVariable;
  if (reference !== undefined && !ENV_NAME.test(reference)) {
    throw new Error("Pi requires an API key environment variable name.");
  }
  const agentDir = reference
    ? mkdtempSync(join(tmpdir(), "pi-account-"))
    : undefined;
  const cleanup = () => {
    if (agentDir) {
      rmSync(agentDir, { force: true, recursive: true });
    }
  };
  try {
    if (agentDir) {
      const accounts = Object.fromEntries(
        models.map((row) => [
          row.modelId.includes("/")
            ? row.modelId.split("/")[0]
            : (config.defaultSettings?.defaultProvider ?? ""),
          { key: reference, type: "api_key" },
        ])
      );
      writeFileSync(join(agentDir, "auth.json"), JSON.stringify(accounts), {
        mode: 0o600,
      });
    }
    const client = create({
      defaultSettings: {
        logger: false,
        tools: "readOnly",
        ...config.defaultSettings,
        ...(agentDir ? { agentDir } : {}),
      },
    });
    return {
      dispose: async () => {
        try {
          await client.dispose();
        } finally {
          cleanup();
        }
      },
      languageModel: client.languageModel.bind(client),
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}
