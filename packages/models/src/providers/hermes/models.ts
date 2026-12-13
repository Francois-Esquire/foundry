import type { ProviderModelDefinition } from "../../model-definition";
import { runEphemeralAcp } from "../acp/ephemeral";
import type { AcpClientInfo } from "../acp/types";
import type { CliSpawn } from "../harness/cli-process";
import { nonEmpty, record } from "../harness/payload";
import { HERMES_KNOWN_PROVIDER_NAMES, resolveHermesArgv } from "./driver";

const DEFAULT_INITIALIZE_TIMEOUT_MS = 15_000;

export interface HermesModelsOptions {
  readonly argv?: readonly string[];
  readonly binPath?: string;
  readonly clientInfo?: AcpClientInfo;
  readonly env: Readonly<Record<string, string>>;
  readonly initializeTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly spawn?: CliSpawn;
}

export function hermesModelVendor(modelId: string): string {
  const colon = modelId.indexOf(":");
  if (colon > 0) {
    const candidate = modelId.slice(0, colon).trim().toLowerCase();
    if (HERMES_KNOWN_PROVIDER_NAMES.has(candidate)) {
      return candidate;
    }
  }
  return "hermes";
}

function addModelEntry(
  listed: Map<string, ProviderModelDefinition>,
  modelId: string,
  label?: string,
  description?: string
): void {
  if (listed.has(modelId)) {
    return;
  }
  listed.set(modelId, {
    capabilities: { functionCalling: true },
    ...(description ? { description } : {}),
    id: modelId,
    kind: "text",
    label: label ?? modelId,
    modelId,
    vendor: hermesModelVendor(modelId),
  });
}

function collectAvailableModels(
  rawAvailable: unknown,
  listed: Map<string, ProviderModelDefinition>
): void {
  if (!Array.isArray(rawAvailable)) {
    return;
  }
  for (const item of rawAvailable) {
    const entry = record(item);
    const modelId = nonEmpty(entry.modelId) ?? nonEmpty(entry.id);
    if (modelId !== undefined) {
      addModelEntry(
        listed,
        modelId,
        nonEmpty(entry.name),
        nonEmpty(entry.description)
      );
    }
  }
}

function collectConfigOptionModels(
  rawOptions: unknown,
  listed: Map<string, ProviderModelDefinition>
): void {
  if (!Array.isArray(rawOptions)) {
    return;
  }
  for (const rawOption of rawOptions) {
    const option = record(rawOption);
    if (option.category !== "model" && option.id !== "model") {
      continue;
    }
    const choices = Array.isArray(option.options) ? option.options : [];
    for (const rawChoice of choices) {
      const choice = record(rawChoice);
      const value = nonEmpty(choice.value);
      if (value !== undefined) {
        addModelEntry(
          listed,
          value,
          nonEmpty(choice.name),
          nonEmpty(choice.description)
        );
      }
    }
    const optionCurrent = nonEmpty(option.currentValue);
    if (optionCurrent !== undefined) {
      addModelEntry(listed, optionCurrent);
    }
  }
}

function extractHermesModels(
  sessionResponse: Record<string, unknown>
): ProviderModelDefinition[] {
  const modelsPayload = record(sessionResponse.models);
  const currentModelId = nonEmpty(modelsPayload.currentModelId);
  const listed = new Map<string, ProviderModelDefinition>();
  collectAvailableModels(modelsPayload.availableModels, listed);
  if (listed.size === 0) {
    collectConfigOptionModels(sessionResponse.configOptions, listed);
  }
  if (currentModelId !== undefined) {
    addModelEntry(listed, currentModelId);
  }
  const rows = [...listed.values()];
  if (currentModelId === undefined) {
    return rows;
  }
  return rows.sort(
    (left, right) =>
      Number(right.id === currentModelId) - Number(left.id === currentModelId)
  );
}

export async function hermesModels(
  options: HermesModelsOptions
): Promise<readonly ProviderModelDefinition[]> {
  options.signal?.throwIfAborted();
  if (!(options.env.HERMES_HOME || options.env.HOME)) {
    throw new Error(
      "Hermes discovery requires HOME or HERMES_HOME in the provider environment"
    );
  }
  const binPath = options.binPath ?? "hermes-acp";
  const initializeTimeoutMs =
    options.initializeTimeoutMs ?? DEFAULT_INITIALIZE_TIMEOUT_MS;
  try {
    return await runEphemeralAcp({
      argv: [binPath, ...resolveHermesArgv(binPath, options.argv)],
      clientInfo: options.clientInfo,
      env: options.env,
      initializeTimeoutMs,
      label: "hermes",
      run: async ({ connection, signal, tempDir }) => {
        const sessionResponse = record(
          await connection.request(
            "session/new",
            { cwd: tempDir, mcpServers: [] },
            { timeoutMs: initializeTimeoutMs }
          )
        );
        signal.throwIfAborted();
        return extractHermesModels(sessionResponse);
      },
      signal: options.signal,
      spawn: options.spawn,
      spawnLabel: "Hermes model discovery",
      tempPrefix: "foundry-hermes-models-",
    });
  } catch {
    options.signal?.throwIfAborted();
    // biome-ignore lint/style/useErrorCause: Omit raw upstream ACP diagnostics so secrets cannot leak through error.cause.
    throw new Error("Hermes ACP could not list models.");
  }
}
