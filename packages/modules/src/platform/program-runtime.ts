import { type Clock, systemClock } from "@foundry/lib/time";
import type {
  SandboxEndpoint,
  SandboxServiceReadiness,
} from "@foundry/sandbox";
import { createBackgroundTasks, type WaitUntil } from "../background-tasks";
import type { RuntimeInstanceId } from "../domain";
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
const MODULE_GATEWAY_PATH = "_foundry/module-gateway";
const MODULE_HEALTH_PATH = "_foundry/health";

const HTTP_PROTOCOLS = {
  "http:": "http:",
  "https:": "https:",
  "ws:": "http:",
  "wss:": "https:",
} as const;

const WS_PROTOCOLS = {
  "http:": "ws:",
  "https:": "wss:",
  "ws:": "ws:",
  "wss:": "wss:",
} as const;

type SupportedUrlProtocol = keyof typeof HTTP_PROTOCOLS;

const LOOPBACK_IPV4 = /^127\.(?:\d{1,3}\.){2}\d{1,3}$/;

export interface ModuleProgramContainer {
  assertDetachable?(): void;
  close(): Promise<void>;
  detach?(): Promise<void>;
  readonly id: string;
  readonly ports: {
    endpoint(port: number): Promise<SandboxEndpoint | undefined>;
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
  readonly now?: Clock;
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
  | "health-check-failed"
  | "detach-unsupported"
  | "network-unauthorized";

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
  path: `/${MODULE_HEALTH_PATH}`,
  port: MODULE_PROGRAM_PORT,
  timeoutMs: 30_000,
});

export function createModuleProgramRuntime(
  options: CreateModuleProgramRuntimeOptions
): ModuleProgramRuntimeAdapter {
  const fetchImplementation = options.fetch ?? globalThis.fetch;
  const healthCheckTimeoutMs = options.healthCheckTimeoutMs ?? 5000;
  const nowMs = options.now ?? systemClock;
  const readiness = options.readiness ?? DEFAULT_READINESS;
  const { acquireExisting } = options;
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
    readonly endpoint: ResolvedProgramEndpoint;
    readonly transport: ModuleTransport;
  }> {
    const raw = await container.ports.endpoint(MODULE_PROGRAM_PORT);
    const endpoint = resolveProgramEndpoint(raw, nowMs());
    await probeProgramHealth(
      fetchImplementation,
      endpoint.healthUrl,
      endpoint.headers,
      healthCheckTimeoutMs,
      signal
    );
    const transport = await options.transport.connect({
      ...(endpoint.headers === undefined ? {} : { headers: endpoint.headers }),
      url: endpoint.gatewayUrl,
      ...(signal === undefined ? {} : { signal }),
    });
    return { endpoint, transport };
  }

  const adapter: ModuleProgramRuntimeAdapter = {
    ...(acquireExisting === undefined
      ? {}
      : {
          async attach(
            input: ModuleProgramRuntimeAttachInput
          ): Promise<ModuleProgramRuntimeHandle> {
            const container = await acquireExisting(input);
            const background = createBackgroundTasks(options.waitUntil);
            try {
              input.signal?.throwIfAborted();
              const { endpoint, transport } = await connectToProgram(
                container,
                input.signal
              );
              return createProgramHandle({
                background,
                container,
                initialEndpoint: endpoint,
                runtimeInstanceId: input.runtimeInstanceId,
                transport,
              });
            } catch (error) {
              return rethrowAfterCleanup(
                error,
                () => releaseAfterFailedAttach(container),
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

        const { endpoint, transport } = await connectToProgram(
          container,
          input.signal
        );
        let stopping = false;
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

        return createProgramHandle({
          background,
          container,
          initialEndpoint: endpoint,
          onStopping: () => {
            stopping = true;
          },
          runtimeInstanceId: runtimeInstanceIdSchema.parse(container.id),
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

function createProgramHandle(input: {
  readonly background: ReturnType<typeof createBackgroundTasks>;
  readonly container: ModuleProgramContainer;
  readonly initialEndpoint: ResolvedProgramEndpoint;
  readonly onStopping?: () => void;
  readonly runtimeInstanceId: RuntimeInstanceId;
  readonly transport: ModuleTransport;
}): ModuleProgramRuntimeHandle {
  const { background, container, onStopping, runtimeInstanceId, transport } =
    input;
  let currentEndpoint = input.initialEndpoint;
  let stopPromise: Promise<void> | undefined;
  let detachPromise: Promise<void> | undefined;

  const assertDetachable = () => {
    if (container.assertDetachable !== undefined) {
      container.assertDetachable();
      return;
    }
    if (container.detach === undefined) {
      throw runtimeError(
        "detach-unsupported",
        `Container ${container.id} does not support non-destructive detach`
      );
    }
  };

  return Object.freeze({
    assertDetachable,
    detach(reason: string): Promise<void> {
      if (detachPromise !== undefined) {
        return detachPromise;
      }
      try {
        assertDetachable();
      } catch (error) {
        return Promise.reject(error);
      }
      onStopping?.();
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
    get programExpiresAt() {
      return currentEndpoint.expiresAt;
    },
    get programHeaders() {
      return currentEndpoint.headers;
    },
    get programOrigin() {
      return currentEndpoint.origin.toString();
    },
    runtimeInstanceId,
    stop(): Promise<void> {
      if (stopPromise !== undefined) {
        return stopPromise;
      }
      onStopping?.();
      stopPromise = stopProgramRuntime(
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
    async viewEndpoint(now = Date.now()) {
      if (isEndpointExpired(currentEndpoint.expiresAt, now)) {
        const refreshed = await container.ports.endpoint(MODULE_PROGRAM_PORT);
        currentEndpoint = resolveProgramEndpoint(refreshed, now);
      }
      return {
        ...(currentEndpoint.headers === undefined
          ? {}
          : { headers: currentEndpoint.headers }),
        origin: currentEndpoint.origin.toString(),
      };
    },
  });
}

export interface ResolvedProgramEndpoint {
  readonly expiresAt: string | undefined;
  readonly gatewayUrl: URL;
  readonly headers: Readonly<Record<string, string>> | undefined;
  readonly healthUrl: URL;
  readonly origin: URL;
}

export function resolveProgramEndpoint(
  endpoint: SandboxEndpoint | undefined,
  now = Date.now()
): ResolvedProgramEndpoint {
  if (endpoint === undefined) {
    throw runtimeError(
      "port-unavailable",
      `Module Program guest port ${String(MODULE_PROGRAM_PORT)} has no endpoint binding`
    );
  }
  if (isEndpointExpired(endpoint.expiresAt, now)) {
    throw runtimeError(
      "port-unavailable",
      "Module Program endpoint binding has expired"
    );
  }
  const parsed = parseEndpointUrl(endpoint.url);
  const protocol = parsed.protocol as SupportedUrlProtocol;
  if (
    endpoint.access !== "private" &&
    endpoint.access !== "public" &&
    !isLoopbackHostname(parsed.hostname)
  ) {
    throw runtimeError(
      "port-unavailable",
      "Module Program host binding must be private loopback ingress"
    );
  }

  const origin = new URL(parsed.href);
  origin.protocol = HTTP_PROTOCOLS[protocol];
  origin.hash = "";
  if (!origin.pathname.endsWith("/")) {
    origin.pathname = `${origin.pathname}/`;
  }

  const healthUrl = resolveRelativeEndpoint(origin, MODULE_HEALTH_PATH);
  const gatewayUrl = resolveRelativeEndpoint(origin, MODULE_GATEWAY_PATH);
  gatewayUrl.protocol = WS_PROTOCOLS[protocol];

  const headers =
    endpoint.headers === undefined
      ? undefined
      : Object.freeze({ ...endpoint.headers });
  return {
    expiresAt: endpoint.expiresAt,
    gatewayUrl,
    headers,
    healthUrl,
    origin,
  };
}

function parseEndpointUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (error) {
    throw runtimeError(
      "port-unavailable",
      "Module Program endpoint URL is invalid",
      error
    );
  }
  if (!Object.hasOwn(HTTP_PROTOCOLS, parsed.protocol)) {
    throw runtimeError(
      "port-unavailable",
      `Module Program endpoint protocol "${parsed.protocol}" is unsupported`
    );
  }
  return parsed;
}

function resolveRelativeEndpoint(base: URL, relativePath: string): URL {
  const resolved = new URL(relativePath, base);
  resolved.search = base.search;
  resolved.hash = "";
  return resolved;
}

function isEndpointExpired(
  expiresAt: string | undefined,
  now: number
): boolean {
  if (expiresAt === undefined) {
    return false;
  }
  const expiresAtMs = Date.parse(expiresAt);
  return !Number.isFinite(expiresAtMs) || expiresAtMs <= now;
}

function isLoopbackHostname(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "[::1]" ||
    LOOPBACK_IPV4.test(hostname)
  );
}

async function probeProgramHealth(
  fetchImplementation: typeof globalThis.fetch,
  healthUrl: URL,
  headers: Readonly<Record<string, string>> | undefined,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<void> {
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

function releaseAfterFailedAttach(
  container: ModuleProgramContainer
): Promise<void> {
  if (container.detach !== undefined && isDetachable(container)) {
    return container.detach();
  }
  return container.close();
}

function isDetachable(container: ModuleProgramContainer): boolean {
  try {
    container.assertDetachable?.();
    return true;
  } catch {
    return false;
  }
}

async function detachProgramRuntime(
  container: ModuleProgramContainer,
  transport: ModuleTransport,
  background: ReturnType<typeof createBackgroundTasks>,
  reason: string
): Promise<void> {
  if (container.detach === undefined) {
    throw runtimeError(
      "detach-unsupported",
      `Container ${container.id} does not support non-destructive detach`
    );
  }
  const failures: unknown[] = [];
  await transport.close(reason).catch((error: unknown) => {
    failures.push(error);
  });
  await container.detach().catch((error: unknown) => {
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
