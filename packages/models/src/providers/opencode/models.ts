import type { ProviderModelDefinition } from "../../model-definition";
import { runEphemeralAcp } from "../acp/ephemeral";
import { flattenAcpSelectOptions } from "../acp/session";
import type { AcpClientInfo } from "../acp/types";
import type { CliSpawn } from "../harness/cli-process";
import { nonEmpty, record } from "../harness/payload";
import { opencodeModelVendor } from "./driver";

const DEFAULT_INITIALIZE_TIMEOUT_MS = 15_000;

export interface OpencodeModelsOptions {
  readonly argv?: readonly string[];
  readonly binPath?: string;
  readonly clientInfo?: AcpClientInfo;
  readonly env: Readonly<Record<string, string>>;
  readonly initializeTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly spawn?: CliSpawn;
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
    vendor: opencodeModelVendor(modelId),
  });
}

function collectConfigOptionModels(
  rawOptions: unknown,
  listed: Map<string, ProviderModelDefinition>
): string | undefined {
  if (!Array.isArray(rawOptions)) {
    return undefined;
  }
  let currentModelId: string | undefined;
  for (const rawOption of rawOptions) {
    const option = record(rawOption);
    if (option.category !== "model" && option.id !== "model") {
      continue;
    }
    for (const choice of flattenAcpSelectOptions(option.options)) {
      addModelEntry(listed, choice.value, choice.name, choice.description);
    }
    const optionCurrent = nonEmpty(option.currentValue);
    if (optionCurrent !== undefined) {
      currentModelId ??= optionCurrent;
      addModelEntry(listed, optionCurrent);
    }
  }
  return currentModelId;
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

function extractOpencodeModels(
  sessionResponse: Record<string, unknown>
): ProviderModelDefinition[] {
  const listed = new Map<string, ProviderModelDefinition>();
  const configCurrent = collectConfigOptionModels(
    sessionResponse.configOptions,
    listed
  );
  const modelsPayload = record(sessionResponse.models);
  const payloadCurrent = nonEmpty(modelsPayload.currentModelId);
  if (listed.size === 0) {
    collectAvailableModels(modelsPayload.availableModels, listed);
  }
  const currentModelId = configCurrent ?? payloadCurrent;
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

export async function opencodeModels(
  options: OpencodeModelsOptions
): Promise<readonly ProviderModelDefinition[]> {
  options.signal?.throwIfAborted();
  if (!(options.env.XDG_DATA_HOME || options.env.HOME)) {
    throw new Error(
      "OpenCode discovery requires HOME or XDG_DATA_HOME in the provider environment"
    );
  }
  const binPath = options.binPath ?? "opencode";
  const initializeTimeoutMs =
    options.initializeTimeoutMs ?? DEFAULT_INITIALIZE_TIMEOUT_MS;
  try {
    return await runEphemeralAcp({
      argv: [binPath, ...(options.argv ?? ["acp"])],
      clientInfo: options.clientInfo,
      env: options.env,
      initializeTimeoutMs,
      label: "opencode",
      requireSessionId: false,
      run: async ({ opened }) => extractOpencodeModels(opened.response),
      sessionTimeoutMs: initializeTimeoutMs,
      signal: options.signal,
      spawn: options.spawn,
      spawnLabel: "OpenCode model discovery",
      tempPrefix: "foundry-opencode-models-",
    });
  } catch {
    options.signal?.throwIfAborted();
    // biome-ignore lint/style/useErrorCause: Omit raw upstream ACP diagnostics so secrets cannot leak through error.cause.
    throw new Error("OpenCode ACP could not list models.");
  }
}
