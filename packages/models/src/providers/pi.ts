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
  apiKey?: string;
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
  const preferredText = models.find(
    (row) =>
      row.kind === "text" &&
      (row.id === PI_DEFAULT_MODEL || row.modelId === PI_DEFAULT_MODEL)
  )?.id;
  const defaults = preferredText
    ? { ...options.defaults, text: options.defaults?.text ?? preferredText }
    : options.defaults;
  const boundVendors = options.config?.apiKey
    ? new Set(
        models.map((row) =>
          vendorOf(
            row.modelId,
            options.config?.defaultSettings?.defaultProvider
          )
        )
      )
    : undefined;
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
              if (boundVendors) {
                const vendor = vendorOf(
                  modelId,
                  options.config?.defaultSettings?.defaultProvider
                );
                if (!boundVendors.has(vendor)) {
                  throw new Error(
                    `Pi API key account is not configured for vendor "${vendor || "unknown"}".`
                  );
                }
              }
              options.config?.assertAccount?.(modelId);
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

function vendorOf(modelId: string, defaultProvider?: string): string {
  const slash = modelId.indexOf("/");
  return slash >= 0 ? modelId.slice(0, slash) : (defaultProvider ?? "");
}

async function build(
  config: PiProviderConfig,
  models: readonly ProviderModelDefinition[]
) {
  const { createPi: create } = await import("ai-sdk-provider-pi");
  const agentDir = config.apiKey
    ? mkdtempSync(join(tmpdir(), "pi-account-"))
    : undefined;
  const cleanup = () => {
    if (agentDir) {
      rmSync(agentDir, { force: true, recursive: true });
    }
  };
  try {
    if (agentDir && config.apiKey) {
      const path = join(agentDir, "key");
      writeFileSync(path, config.apiKey, { mode: 0o600 });
      const key = fileCredential(path);
      const accounts = Object.fromEntries(
        models.map((row) => [
          vendorOf(row.modelId, config.defaultSettings?.defaultProvider),
          { key, type: "api_key" },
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

const WINDOWS_SHELL_EXPANSION = /[%!"]/;

function fileCredential(path: string): string {
  if (process.platform === "win32") {
    if (WINDOWS_SHELL_EXPANSION.test(path)) {
      throw new Error(
        "Pi requires a temporary directory without shell expansion characters."
      );
    }
    return `!type "${path}"`;
  }
  return `!/bin/cat '${path.replaceAll("'", "'\\''")}'`;
}
