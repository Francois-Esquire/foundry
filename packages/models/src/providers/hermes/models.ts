import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderModelDefinition } from "../../model-definition";
import { AcpConnection, parseAcpCapabilities } from "../acp/rpc";
import type { AcpClientInfo } from "../acp/types";
import type { CliProcess, CliSpawn } from "../harness/cli-process";
import { nodeCliProcess } from "../harness/node-cli-process";
import { nonEmpty, record } from "../harness/payload";
import { recordManagedProcess } from "../harness/record-process";
import { HERMES_KNOWN_PROVIDER_NAMES, resolveHermesArgv } from "./driver";

const DEFAULT_PROTOCOL_VERSION = 1;
const DEFAULT_INITIALIZE_TIMEOUT_MS = 15_000;
const PROCESS_EXIT_WAIT_MS = 2000;

export interface HermesModelsOptions {
  readonly argv?: readonly string[];
  readonly binPath?: string;
  readonly clientInfo?: AcpClientInfo;
  readonly env: Readonly<Record<string, string>>;
  readonly initializeTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly spawn?: CliSpawn;
}

function defaultSpawn(): CliSpawn {
  return async (argv, { cwd, env, signal }) => {
    signal.throwIfAborted();
    const [command, ...args] = argv;
    if (!command) {
      throw new Error("Hermes model discovery argv must be non-empty.");
    }
    const child = spawn(command, args, {
      cwd,
      detached: process.platform !== "win32",
      env: { ...env },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const stop = recordManagedProcess(child, { signal });
    const handle = nodeCliProcess(child);
    return {
      ...handle,
      kill: async () => {
        await stop();
      },
    };
  };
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

async function awaitWithDeadline(
  task: Promise<unknown>,
  timeoutMs: number
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  try {
    await Promise.race([
      task.then(
        () => undefined,
        () => undefined
      ),
      deadline,
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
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
  const argv = resolveHermesArgv(binPath, options.argv);
  const usingDefaultSpawn = options.spawn === undefined;
  const spawnFn = options.spawn ?? defaultSpawn();
  const initializeTimeoutMs =
    options.initializeTimeoutMs ?? DEFAULT_INITIALIZE_TIMEOUT_MS;

  const tempDir = await mkdtemp(join(tmpdir(), "foundry-hermes-models-"));
  const abortController = new AbortController();
  const onAbort = () => abortController.abort(options.signal?.reason);
  options.signal?.addEventListener("abort", onAbort, { once: true });
  if (options.signal?.aborted) {
    onAbort();
  }
  let child: CliProcess | undefined;
  let connection: AcpConnection | undefined;
  try {
    abortController.signal.throwIfAborted();
    child = await spawnFn([binPath, ...argv], {
      cwd: tempDir,
      env: options.env,
      signal: abortController.signal,
    });
    const liveConnection = new AcpConnection(child, {
      label: "hermes",
      onClose: () => undefined,
      onMessage: (method, _params, id) => {
        if (id !== undefined) {
          liveConnection.rejectUnsupported(id, method);
        }
      },
      signal: abortController.signal,
    });
    connection = liveConnection;
    const initResponse = await liveConnection.request(
      "initialize",
      {
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: options.clientInfo ?? {
          name: "foundry",
          title: "Foundry",
          version: "0.1.0",
        },
        protocolVersion: DEFAULT_PROTOCOL_VERSION,
      },
      { timeoutMs: initializeTimeoutMs }
    );
    parseAcpCapabilities(initResponse, DEFAULT_PROTOCOL_VERSION);
    abortController.signal.throwIfAborted();
    const sessionResponse = record(
      await liveConnection.request(
        "session/new",
        { cwd: tempDir, mcpServers: [] },
        { timeoutMs: initializeTimeoutMs }
      )
    );
    abortController.signal.throwIfAborted();
    return extractHermesModels(sessionResponse);
  } catch {
    options.signal?.throwIfAborted();
    // biome-ignore lint/style/useErrorCause: Omit raw upstream ACP diagnostics so secrets cannot leak through error.cause.
    throw new Error("Hermes ACP could not list models.");
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    abortController.abort();
    connection?.close(new Error("Hermes model discovery completed."));
    const pending: Promise<unknown>[] = [];
    const killChild =
      child === undefined
        ? undefined
        : () =>
            Promise.resolve()
              .then(() => child?.kill())
              .catch(() => undefined);
    if (usingDefaultSpawn) {
      await killChild?.();
    } else if (killChild !== undefined) {
      pending.push(killChild());
    }
    if (connection !== undefined) {
      pending.push(connection.settled.catch(() => undefined));
    }
    if (child !== undefined) {
      pending.push(child.exited.catch(() => undefined));
    }
    if (pending.length > 0) {
      await awaitWithDeadline(Promise.all(pending), PROCESS_EXIT_WAIT_MS);
    }
    await rm(tempDir, { force: true, recursive: true }).catch(() => undefined);
  }
}
