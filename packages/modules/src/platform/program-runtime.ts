import type {
  SandboxEndpoint,
  SandboxServiceReadiness,
} from "@foundry/sandbox";
import { createBackgroundTasks, type WaitUntil } from "../background-tasks";
import { runtimeInstanceIdSchema } from "../domain";
import type { ModuleTransport } from "../gateway/types";
import { rethrowAfterCleanup } from "./container-cleanup";
import type {
  ModuleProgramRuntimeAdapter,
  ModuleProgramRuntimeAttachInput,
  ModuleProgramRuntimeHandle,
} from "./contracts";

export const MODULE_FILES_ROOT = "/foundry/files";
export const MODULE_PROGRAM_PORT = 3000;
export const MODULE_PROGRAM_ROOT = "/foundry/program";

const MODULE_PROGRAM_SERVICE_ID = "module-program";
const MODULE_GATEWAY_PATH = "/_foundry/module-gateway";
const MODULE_HEALTH_PATH = "/_foundry/health";

export interface ModuleProgramEndpoint {
  readonly access?: SandboxEndpoint["access"];
  readonly expiresAt?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly host?: string;
  readonly port?: number;
  readonly protocol?: SandboxEndpoint["protocol"];
  readonly url?: string;
}

export interface ModuleProgramContainer {
  close(): Promise<void>;
  detach?(): Promise<void>;
  readonly id: string;
  readonly ports: {
    endpoint(port: number): Promise<ModuleProgramEndpoint | undefined>;
  };
  readonly services: {
    start(input: {
      readonly id: string;
      readonly argv: readonly [string, ...string[]];
      readonly cwd: string;
      readonly environment: Readonly<Record<string, string>>;
      readonly readiness: SandboxServiceReadiness;
      readonly terminationGraceMs: number;
    }): Promise<{
      readonly startedAt: number;
      wait(): Promise<{
        readonly exitCode: number;
        readonly stdout: string;
        readonly stderr: string;
        readonly finishedAt: number;
      }>;
    }>;
    stop(id: string): Promise<void>;
  };
  stop?(): Promise<void>;
}

export interface CreateModuleProgramRuntimeOptions {
  readonly acquire: (
    input: Parameters<ModuleProgramRuntimeAdapter["start"]>[0]
  ) => Promise<ModuleProgramContainer>;
  readonly acquireExisting?: (
    input: ModuleProgramRuntimeAttachInput
  ) => Promise<ModuleProgramContainer>;
  readonly fetch?: typeof globalThis.fetch;
  readonly healthCheckTimeoutMs?: number;
  readonly readiness?: SandboxServiceReadiness;
  readonly transport: {
    connect(input: {
      readonly headers?: Readonly<Record<string, string>>;
      readonly url: URL;
      readonly signal?: AbortSignal;
    }): Promise<ModuleTransport>;
  };
  readonly waitUntil?: WaitUntil;
}

export type ModuleProgramRuntimeErrorCode =
  | "mount-mismatch"
  | "port-unavailable"
  | "health-check-failed";

export class ModuleProgramRuntimeError extends Error {
  readonly code: ModuleProgramRuntimeErrorCode;

  constructor(
    code: ModuleProgramRuntimeErrorCode,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.code = code;
    this.name = "ModuleProgramRuntimeError";
  }
}

const DEFAULT_READINESS: SandboxServiceReadiness = Object.freeze({
  intervalMs: 50,
  kind: "http",
  path: MODULE_HEALTH_PATH,
  port: MODULE_PROGRAM_PORT,
  timeoutMs: 30_000,
});

export function createModuleProgramRuntime(
  options: CreateModuleProgramRuntimeOptions
): ModuleProgramRuntimeAdapter {
  const fetchImplementation = options.fetch ?? globalThis.fetch;
  const healthCheckTimeoutMs = options.healthCheckTimeoutMs ?? 5000;
  const readiness = options.readiness ?? DEFAULT_READINESS;
  if (
    !Number.isSafeInteger(healthCheckTimeoutMs) ||
    healthCheckTimeoutMs <= 0
  ) {
    throw new TypeError(
      "Module health-check timeout must be a positive integer"
    );
  }

  async function connectToProgram(
    container: ModuleProgramContainer,
    signal: AbortSignal | undefined
  ): Promise<{
    readonly headers: Readonly<Record<string, string>> | undefined;
    readonly origin: URL;
    readonly transport: ModuleTransport;
  }> {
    const endpoint = await container.ports.endpoint(MODULE_PROGRAM_PORT);
    const resolved = resolveProgramEndpoint(endpoint);
    await probeProgramHealth(
      fetchImplementation,
      resolved.origin,
      resolved.headers,
      healthCheckTimeoutMs,
      signal
    );
    const transport = await options.transport.connect({
      ...(resolved.headers === undefined ? {} : { headers: resolved.headers }),
      url: resolved.gatewayUrl,
      ...(signal === undefined ? {} : { signal }),
    });
    return { headers: resolved.headers, origin: resolved.origin, transport };
  }

  const adapter: ModuleProgramRuntimeAdapter = {
    ...(options.acquireExisting === undefined
      ? {}
      : {
          async attach(
            input: ModuleProgramRuntimeAttachInput
          ): Promise<ModuleProgramRuntimeHandle> {
            const container = await options.acquireExisting?.(input);
            if (container === undefined) {
              throw runtimeError(
                "port-unavailable",
                `Could not attach to container ${input.containerId}`
              );
            }
            const background = createBackgroundTasks(options.waitUntil);
            try {
              input.signal?.throwIfAborted();
              const { headers, origin, transport } = await connectToProgram(
                container,
                input.signal
              );
              let stopPromise: Promise<void> | undefined;
              let detachPromise: Promise<void> | undefined;
              return Object.freeze({
                detach(reason: string): Promise<void> {
                  detachPromise ??= detachProgramRuntime(
                    container,
                    transport,
                    background,
                    reason
                  ).catch((error: unknown) => {
                    detachPromise = undefined;
                    throw error;
                  });
                  return detachPromise;
                },
                ...(headers === undefined ? {} : { programHeaders: headers }),
                programOrigin: origin.toString(),
                runtimeInstanceId: input.runtimeInstanceId,
                stop(): Promise<void> {
                  stopPromise ??= stopProgramRuntime(
                    container.services,
                    container,
                    true,
                    background
                  ).catch((error: unknown) => {
                    stopPromise = undefined;
                    throw error;
                  });
                  return stopPromise;
                },
                transport,
              });
            } catch (error) {
              return rethrowAfterCleanup(
                error,
                () =>
                  container.detach === undefined
                    ? container.close()
                    : container.detach(),
                "Module attach and cleanup failed"
              );
            }
          },
        }),
    async start(
      input: Parameters<ModuleProgramRuntimeAdapter["start"]>[0]
    ): Promise<ModuleProgramRuntimeHandle> {
      const container = await options.acquire(input);
      const background = createBackgroundTasks(options.waitUntil);

      let serviceStarted = false;
      try {
        input.signal?.throwIfAborted();

        const { services } = container;
        const service = await services.start({
          argv: ["bun", input.version.manifest.program.entry],
          cwd: MODULE_PROGRAM_ROOT,
          environment: {
            FOUNDRY_FILES_PATH: MODULE_FILES_ROOT,
            FOUNDRY_MODULE_DATA_PATH: `${MODULE_FILES_ROOT}/data.sqlite`,
            NODE_ENV: "production",
            PORT: String(MODULE_PROGRAM_PORT),
          },
          id: MODULE_PROGRAM_SERVICE_ID,
          readiness,
          terminationGraceMs: 5000,
        });
        serviceStarted = true;

        const { headers, origin, transport } = await connectToProgram(
          container,
          input.signal
        );
        let stopping = false;
        let stopPromise: Promise<void> | undefined;
        let detachPromise: Promise<void> | undefined;
        service.wait().then(
          (exit) => {
            if (stopping) {
              return;
            }
            console.warn(
              `[module-program] ${container.id} exited on its own: code ${String(exit.exitCode)} after ${exit.finishedAt - service.startedAt}ms\n` +
                `stderr tail: ${exit.stderr.slice(-2000)}\nstdout tail: ${exit.stdout.slice(-2000)}`
            );
            background.track(transport.close("Module Program exited"));
          },
          (error: unknown) => {
            if (stopping) {
              return;
            }
            console.warn(
              `[module-program] ${container.id} exec session lost:`,
              error
            );
            background.track(transport.close("Module Program exited"));
          }
        );

        return Object.freeze({
          detach(reason: string): Promise<void> {
            if (detachPromise !== undefined) {
              return detachPromise;
            }
            stopping = true;
            detachPromise = detachProgramRuntime(
              container,
              transport,
              background,
              reason
            ).catch((error: unknown) => {
              detachPromise = undefined;
              throw error;
            });
            return detachPromise;
          },
          ...(headers === undefined ? {} : { programHeaders: headers }),
          programOrigin: origin.toString(),
          runtimeInstanceId: runtimeInstanceIdSchema.parse(container.id),
          stop(): Promise<void> {
            if (stopPromise !== undefined) {
              return stopPromise;
            }
            stopping = true;
            stopPromise = stopProgramRuntime(
              services,
              container,
              true,
              background
            ).catch((error: unknown) => {
              stopPromise = undefined;
              throw error;
            });
            return stopPromise;
          },
          transport,
        });
      } catch (error) {
        return rethrowAfterCleanup(
          error,
          () =>
            stopProgramRuntime(
              container.services,
              container,
              serviceStarted,
              background
            ),
          "Module startup and cleanup failed"
        );
      }
    },
  };

  return Object.freeze(adapter);
}

interface ResolvedProgramEndpoint {
  readonly gatewayUrl: URL;
  readonly headers: Readonly<Record<string, string>> | undefined;
  readonly origin: URL;
}

export function resolveProgramEndpoint(
  endpoint: ModuleProgramEndpoint | undefined,
  now = Date.now()
): ResolvedProgramEndpoint {
  if (endpoint === undefined) {
    throw runtimeError(
      "port-unavailable",
      `Module Program guest port ${String(MODULE_PROGRAM_PORT)} has no endpoint binding`
    );
  }
  if (endpoint.expiresAt !== undefined) {
    const expiresAtMs = Date.parse(endpoint.expiresAt);
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now) {
      throw runtimeError(
        "port-unavailable",
        "Module Program endpoint binding has expired"
      );
    }
  }
  const access =
    endpoint.access ?? (endpoint.url === undefined ? "loopback" : undefined);
  const origin = endpointOrigin(endpoint, access);
  const gatewayUrl = new URL(MODULE_GATEWAY_PATH, origin);
  gatewayUrl.protocol = websocketProtocol(origin.protocol, endpoint.protocol);
  const headers =
    endpoint.headers === undefined
      ? undefined
      : Object.freeze({ ...endpoint.headers });
  return { gatewayUrl, headers, origin };
}

function endpointOrigin(
  endpoint: ModuleProgramEndpoint,
  access: SandboxEndpoint["access"] | undefined
): URL {
  if (endpoint.url !== undefined) {
    let parsed: URL;
    try {
      parsed = new URL(endpoint.url);
    } catch (error) {
      throw runtimeError(
        "port-unavailable",
        "Module Program endpoint URL is invalid",
        error
      );
    }
    if (
      parsed.protocol !== "http:" &&
      parsed.protocol !== "https:" &&
      parsed.protocol !== "ws:" &&
      parsed.protocol !== "wss:"
    ) {
      throw runtimeError(
        "port-unavailable",
        `Module Program endpoint protocol "${parsed.protocol}" is unsupported`
      );
    }
    if (access === "loopback" && !isLoopbackHost(parsed.hostname)) {
      throw runtimeError(
        "port-unavailable",
        "Module Program host binding must be private loopback ingress"
      );
    }
    const normalized = new URL(parsed.origin);
    if (normalized.protocol === "ws:") {
      normalized.protocol = "http:";
    } else if (normalized.protocol === "wss:") {
      normalized.protocol = "https:";
    }
    return normalized;
  }
  if (endpoint.host === undefined || endpoint.port === undefined) {
    throw runtimeError(
      "port-unavailable",
      `Module Program guest port ${String(MODULE_PROGRAM_PORT)} has no host binding`
    );
  }
  if (access === "loopback" && !isLoopbackHost(endpoint.host)) {
    throw runtimeError(
      "port-unavailable",
      "Module Program host binding must be private loopback ingress"
    );
  }
  const scheme =
    endpoint.protocol === "https" || endpoint.protocol === "wss"
      ? "https"
      : "http";
  const origin = new URL(`${scheme}://127.0.0.1`);
  origin.hostname = endpoint.host;
  origin.port = String(endpoint.port);
  return origin;
}

function websocketProtocol(
  originProtocol: string,
  declared: SandboxEndpoint["protocol"] | undefined
): "ws:" | "wss:" {
  if (
    originProtocol === "https:" ||
    declared === "https" ||
    declared === "wss"
  ) {
    return "wss:";
  }
  return "ws:";
}

async function probeProgramHealth(
  fetchImplementation: typeof globalThis.fetch,
  origin: URL,
  headers: Readonly<Record<string, string>> | undefined,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<void> {
  const healthUrl = new URL(MODULE_HEALTH_PATH, origin);
  const deadline = Date.now() + timeoutMs;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const fetchSignal =
    signal === undefined
      ? timeoutSignal
      : AbortSignal.any([signal, timeoutSignal]);
  const requestHeaders: Record<string, string> = {
    ...(headers ?? {}),
    connection: "close",
  };
  let lastFailure: unknown;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    try {
      const response = await fetchImplementation(healthUrl, {
        headers: requestHeaders,
        method: "GET",
        redirect: "error",
        signal: fetchSignal,
      });
      await response.body?.cancel().catch(() => undefined);
      if (response.ok) {
        return;
      }
      lastFailure = new Error(
        `Module Program health endpoint returned HTTP ${String(response.status)}`
      );
    } catch (error) {
      signal?.throwIfAborted();
      lastFailure = error;
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs > 0) {
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(50, remainingMs))
      );
    }
  }
  throw runtimeError(
    "health-check-failed",
    "Module Program did not answer its private health endpoint",
    lastFailure
  );
}

async function detachProgramRuntime(
  container: ModuleProgramContainer,
  transport: ModuleTransport,
  background: ReturnType<typeof createBackgroundTasks>,
  reason: string
): Promise<void> {
  const failures: unknown[] = [];
  await transport.close(reason).catch((error: unknown) => {
    failures.push(error);
  });
  await (container.detach === undefined
    ? container.close()
    : container.detach()
  ).catch((error: unknown) => {
    failures.push(error);
  });
  await background.drain();
  if (failures.length === 1) {
    throw failures[0];
  }
  if (failures.length > 1) {
    throw new AggregateError(failures, "Module Program runtime detach failed");
  }
}

async function stopProgramRuntime(
  services: ModuleProgramContainer["services"],
  container: ModuleProgramContainer,
  serviceStarted = true,
  background?: ReturnType<typeof createBackgroundTasks>
): Promise<void> {
  const failures: unknown[] = [];
  if (serviceStarted) {
    await services.stop(MODULE_PROGRAM_SERVICE_ID).catch((error: unknown) => {
      failures.push(error);
    });
  }
  try {
    await (container.stop === undefined ? container.close() : container.stop());
  } catch (error) {
    await background?.drain();
    // biome-ignore lint/style/useErrorCause: AggregateError accepts ErrorOptions as its third argument.
    throw new AggregateError(
      [...failures, error],
      "Module Program runtime cleanup failed",
      { cause: error }
    );
  }
  await background?.drain();
}

function isLoopbackHost(host: string): boolean {
  return (
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "[::1]" ||
    host === "localhost"
  );
}

function runtimeError(
  code: ModuleProgramRuntimeErrorCode,
  message: string,
  cause?: unknown
): ModuleProgramRuntimeError {
  return new ModuleProgramRuntimeError(
    code,
    message,
    cause === undefined ? undefined : { cause }
  );
}
