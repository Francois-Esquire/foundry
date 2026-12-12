import { spawn } from "node:child_process";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordGroup } from "@foundry/lib/node/spawn-record";
import {
  ANTIGRAVITY_ACCEPTED_PROTOCOL_VERSIONS,
  type AntigravityAuthMethod,
  type AntigravityThinkingConfig,
  antigravityAcpArgv,
  buildAntigravityEnvironment,
  extractAntigravityThinkingConfig,
} from "../../drivers/antigravity";
import type { ProviderModelDefinition } from "../../model-definition";
import { permissionOutcomeCancelled } from "../acp/permissions";
import { AcpConnection, parseAcpCapabilities } from "../acp/rpc";
import type { AcpProtocolCapabilities } from "../acp/types";
import type { CliProcess, CliSpawn } from "../harness/cli-process";
import { nodeCliProcess } from "../harness/node-cli-process";
import { nonEmpty, record } from "../harness/payload";
import { resolveAntigravityGeminiHome } from "./driver";

const DEFAULT_PROTOCOL_VERSION = 1;
const DEFAULT_TIMEOUT_MS = 30_000;
const PROCESS_EXIT_WAIT_MS = 2000;

export interface AntigravityModelsOptions {
  readonly authMethodId?: AntigravityAuthMethod;
  readonly binPath: string;
  readonly env: Readonly<Record<string, string>>;
  readonly geminiHome?: string;
  readonly probeThoughtLevels?: boolean;
  readonly signal?: AbortSignal;
  readonly spawn?: CliSpawn;
  readonly timeoutMs?: number;
}

export interface AntigravityThoughtLevelScope {
  readonly authMethodId?: AntigravityAuthMethod;
  readonly binPath: string;
  readonly geminiHome: string;
}

interface ListedAntigravityModel {
  readonly name: string;
  readonly value: string;
}

interface ExtractedModelList {
  readonly currentModelId?: string;
  readonly entries: readonly ListedAntigravityModel[];
  readonly modelConfigId?: string;
}

const thoughtLevelCache = new Map<
  string,
  Map<string, AntigravityThinkingConfig | null>
>();

function cacheKeyOf(scope: AntigravityThoughtLevelScope): string {
  return `${scope.binPath}\0${scope.geminiHome}\0${scope.authMethodId ?? "oauth-personal"}`;
}

export function antigravityThoughtLevels(
  scope: AntigravityThoughtLevelScope
): ReadonlyMap<string, AntigravityThinkingConfig | null> {
  return new Map(thoughtLevelCache.get(cacheKeyOf(scope)) ?? []);
}

function defaultSpawn(): CliSpawn {
  return async (argv, { cwd, env, signal }) => {
    signal.throwIfAborted();
    const [command, ...args] = argv;
    if (!command) {
      throw new Error("Antigravity probe argv must be non-empty.");
    }
    const child = spawn(command, args, {
      cwd,
      detached: true,
      env: { ...env },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const stop = recordGroup(child, { signal });
    const handle = nodeCliProcess(child);
    return {
      ...handle,
      kill: async () => {
        await stop();
      },
    };
  };
}

function flattenSelectOptions(
  rawOptions: unknown
): readonly ListedAntigravityModel[] {
  if (!Array.isArray(rawOptions)) {
    return [];
  }
  const result: ListedAntigravityModel[] = [];
  for (const entry of rawOptions) {
    const item = record(entry);
    const value = nonEmpty(item.value);
    if (value !== undefined) {
      result.push({ name: nonEmpty(item.name) ?? value, value });
      continue;
    }
    if (Array.isArray(item.options)) {
      result.push(...flattenSelectOptions(item.options));
    }
  }
  return result;
}

function extractConfigModelList(
  rawConfig: unknown
): ExtractedModelList | undefined {
  if (!Array.isArray(rawConfig)) {
    return undefined;
  }
  for (const candidate of rawConfig) {
    const option = record(candidate);
    const isModelSelect =
      (option.id === "model" || option.category === "model") &&
      option.type === "select";
    if (!isModelSelect) {
      continue;
    }
    const modelConfigId = nonEmpty(option.id);
    const currentModelId = nonEmpty(option.currentValue);
    return {
      ...(currentModelId === undefined ? {} : { currentModelId }),
      entries: flattenSelectOptions(option.options),
      ...(modelConfigId === undefined ? {} : { modelConfigId }),
    };
  }
  return undefined;
}

function extractListedModels(
  sessionResponse: Record<string, unknown>
): ExtractedModelList {
  const fromConfig = extractConfigModelList(sessionResponse.configOptions);
  if (fromConfig !== undefined) {
    return fromConfig;
  }
  const models = record(sessionResponse.models);
  const currentModelId = nonEmpty(models.currentModelId);
  const available = Array.isArray(models.availableModels)
    ? models.availableModels
    : [];
  const entries = available.flatMap((candidate) => {
    const item = record(candidate);
    const value = nonEmpty(item.modelId);
    return value === undefined
      ? []
      : [{ name: nonEmpty(item.name) ?? value, value }];
  });
  return {
    ...(currentModelId === undefined ? {} : { currentModelId }),
    entries,
  };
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

function createProbeAbort(
  signal: AbortSignal | undefined,
  timeoutMs: number
): { readonly cleanup: () => void; readonly controller: AbortController } {
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) {
    onAbort();
  }
  const timer =
    Number.isFinite(timeoutMs) && timeoutMs > 0
      ? setTimeout(() => {
          controller.abort(
            new Error("Antigravity ACP model discovery timed out.")
          );
        }, timeoutMs)
      : undefined;
  return {
    cleanup: () => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      signal?.removeEventListener("abort", onAbort);
    },
    controller,
  };
}

function thoughtCacheFor(
  scope: AntigravityThoughtLevelScope
): Map<string, AntigravityThinkingConfig | null> {
  const key = cacheKeyOf(scope);
  let cached = thoughtLevelCache.get(key);
  if (cached === undefined) {
    cached = new Map();
    thoughtLevelCache.set(key, cached);
  }
  return cached;
}

async function probeUncachedThoughtLevels(params: {
  readonly cached: Map<string, AntigravityThinkingConfig | null>;
  readonly connection: AcpConnection;
  readonly entries: readonly ListedAntigravityModel[];
  readonly modelConfigId: string;
  readonly sessionId: string;
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
}): Promise<void> {
  for (const entry of params.entries) {
    params.signal.throwIfAborted();
    if (params.cached.has(entry.value)) {
      continue;
    }
    try {
      const updated = record(
        await params.connection.request(
          "session/set_config_option",
          {
            configId: params.modelConfigId,
            sessionId: params.sessionId,
            value: entry.value,
          },
          { timeoutMs: params.timeoutMs }
        )
      );
      params.cached.set(
        entry.value,
        extractAntigravityThinkingConfig(updated.configOptions) ?? null
      );
    } catch {
      params.signal.throwIfAborted();
    }
  }
}

function buildModelDefinitions(
  entries: readonly ListedAntigravityModel[],
  currentModelId: string | undefined,
  capabilities: AcpProtocolCapabilities,
  cached: ReadonlyMap<string, AntigravityThinkingConfig | null>
): readonly ProviderModelDefinition[] {
  const seen = new Set<string>();
  const seenNames = new Set<string>();
  const rows: ProviderModelDefinition[] = [];
  for (const entry of entries) {
    if (seen.has(entry.value)) {
      continue;
    }
    seen.add(entry.value);
    const label = seenNames.has(entry.name)
      ? `${entry.name} (${entry.value})`
      : entry.name;
    seenNames.add(entry.name);
    const thinking = cached.get(entry.value);
    rows.push({
      capabilities: {
        ...(capabilities.promptEmbeddedContext ? { fileInput: true } : {}),
        functionCalling: true,
        ...(thinking !== undefined && thinking !== null
          ? { reasoning: true }
          : {}),
        ...(capabilities.promptImage ? { vision: true } : {}),
      },
      id: entry.value,
      kind: "text",
      label,
      modelId: entry.value,
    });
  }
  return rows.sort(
    (left, right) =>
      Number(right.id === currentModelId) - Number(left.id === currentModelId)
  );
}

async function terminateProbeProcess(options: {
  readonly child: CliProcess | undefined;
  readonly connection: AcpConnection | undefined;
  readonly killChild: (() => Promise<void>) | undefined;
  readonly usingDefaultSpawn: boolean;
}): Promise<void> {
  const pending: Promise<unknown>[] = [];
  if (options.usingDefaultSpawn) {
    await options.killChild?.();
  } else if (options.killChild !== undefined) {
    pending.push(options.killChild());
  }
  if (options.connection !== undefined) {
    pending.push(options.connection.settled.catch(() => undefined));
  }
  if (options.child !== undefined) {
    pending.push(options.child.exited.catch(() => undefined));
  }
  if (pending.length > 0) {
    await awaitWithDeadline(Promise.all(pending), PROCESS_EXIT_WAIT_MS);
  }
}

async function querySessionModels(params: {
  readonly authMethodId: AntigravityAuthMethod;
  readonly binPath: string;
  readonly connection: AcpConnection;
  readonly geminiHome: string;
  readonly probeThoughtLevels: boolean;
  readonly signal: AbortSignal;
  readonly tempDir: string;
  readonly timeoutMs: number;
}): Promise<readonly ProviderModelDefinition[]> {
  const initResponse = await params.connection.request(
    "initialize",
    {
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: { name: "foundry", title: "Foundry", version: "0.1.0" },
      protocolVersion: DEFAULT_PROTOCOL_VERSION,
    },
    { timeoutMs: params.timeoutMs }
  );
  const capabilities = parseAcpCapabilities(
    initResponse,
    DEFAULT_PROTOCOL_VERSION,
    ANTIGRAVITY_ACCEPTED_PROTOCOL_VERSIONS
  );
  params.signal.throwIfAborted();

  await params.connection.request(
    "authenticate",
    { methodId: params.authMethodId },
    { timeoutMs: params.timeoutMs }
  );
  params.signal.throwIfAborted();

  const sessionResponse = record(
    await params.connection.request(
      "session/new",
      { cwd: params.tempDir, mcpServers: [] },
      { timeoutMs: params.timeoutMs }
    )
  );
  const sessionId = nonEmpty(sessionResponse.sessionId);
  if (sessionId === undefined) {
    throw new Error("Antigravity ACP server did not return a session id.");
  }
  params.signal.throwIfAborted();

  const { currentModelId, entries, modelConfigId } =
    extractListedModels(sessionResponse);
  const cached = thoughtCacheFor({
    authMethodId: params.authMethodId,
    binPath: params.binPath,
    geminiHome: params.geminiHome,
  });
  if (currentModelId !== undefined) {
    cached.set(
      currentModelId,
      extractAntigravityThinkingConfig(sessionResponse.configOptions) ?? null
    );
  }
  if (params.probeThoughtLevels && modelConfigId !== undefined) {
    await probeUncachedThoughtLevels({
      cached,
      connection: params.connection,
      entries,
      modelConfigId,
      sessionId,
      signal: params.signal,
      timeoutMs: params.timeoutMs,
    });
  }
  return buildModelDefinitions(entries, currentModelId, capabilities, cached);
}

export async function antigravityModels(
  options: AntigravityModelsOptions
): Promise<readonly ProviderModelDefinition[]> {
  options.signal?.throwIfAborted();
  const authMethodId = options.authMethodId ?? "oauth-personal";
  if (!(options.geminiHome || options.env.GEMINI_HOME || options.env.HOME)) {
    throw new Error(
      "Antigravity discovery requires HOME or GEMINI_HOME in the provider environment"
    );
  }
  const geminiHome = resolveAntigravityGeminiHome(
    options.geminiHome,
    options.env
  );
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const usingDefaultSpawn = options.spawn === undefined;
  const spawnFn = options.spawn ?? defaultSpawn();
  const childEnv = buildAntigravityEnvironment(options.env, {
    authMethodId,
    geminiHome,
  });
  const argv = [options.binPath, ...antigravityAcpArgv(geminiHome)];

  const tempDir = await mkdtemp(join(tmpdir(), "foundry-agy-models-"));
  try {
    await chmod(tempDir, 0o700);
    const { cleanup, controller } = createProbeAbort(options.signal, timeoutMs);
    let child: CliProcess | undefined;
    let killChild: (() => Promise<void>) | undefined;
    let connection: AcpConnection | undefined;
    try {
      const rawChild = await spawnFn(argv, {
        cwd: tempDir,
        env: childEnv,
        signal: controller.signal,
      });
      let killPromise: Promise<void> | undefined;
      const killOnce = (): Promise<void> => {
        killPromise ??= Promise.resolve()
          .then(() => rawChild.kill())
          .catch(() => undefined);
        return killPromise;
      };
      killChild = killOnce;
      child = { ...rawChild, kill: killOnce };
      const liveConnection = new AcpConnection(child, {
        label: "antigravity",
        onMessage: (method, _params, id) => {
          if (id === undefined) {
            return;
          }
          if (method === "session/request_permission") {
            liveConnection.respond(id, permissionOutcomeCancelled());
            return;
          }
          liveConnection.rejectUnsupported(id, method);
        },
        signal: controller.signal,
      });
      connection = liveConnection;

      return await querySessionModels({
        authMethodId,
        binPath: options.binPath,
        connection: liveConnection,
        geminiHome,
        probeThoughtLevels: options.probeThoughtLevels !== false,
        signal: controller.signal,
        tempDir,
        timeoutMs,
      });
    } catch (error) {
      options.signal?.throwIfAborted();
      throw new Error("Antigravity ACP server could not list models", {
        cause: error,
      });
    } finally {
      cleanup();
      connection?.close(new Error("Antigravity model discovery completed."));
      await terminateProbeProcess({
        child,
        connection,
        killChild,
        usingDefaultSpawn,
      });
    }
  } finally {
    await rm(tempDir, { force: true, recursive: true }).catch(() => undefined);
  }
}
