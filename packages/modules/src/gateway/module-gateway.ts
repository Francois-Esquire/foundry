import { createBackgroundTasks, type WaitUntil } from "../background-tasks";
import type { ModuleCapabilityRequest } from "../manifest";
import type { ModuleCommands } from "../modules";
import { ModuleGatewayContractError } from "./catalog";
import {
  advanceGatewayHeartbeat,
  assertFrameSize,
  completeGatewayRequest,
  createGatewaySessionState,
  DEFAULT_MAXIMUM_FRAME_BYTES,
  DEFAULT_MAXIMUM_IN_FLIGHT,
  DEFAULT_MAXIMUM_SEEN_REQUEST_IDS,
  dispatchGatewayInvocation,
  type GatewayFrameEffect,
  isReadyFrame,
  type ModuleGatewaySessionState,
  normalizeCloseReason,
  processProgramFrame,
} from "./frame-processor";
import { loadRuntimeGatewayContext } from "./runtime-context";
import type {
  ModuleCapabilityCatalog,
  ModuleGateway,
  ModuleGatewayBinding,
  ModuleGatewayClose,
  ModuleGatewayHelloFrame,
  ModuleGatewayHostFrame,
  ModuleGatewayInvocationFrame,
  ModuleGatewayRuntimeDispatcher,
  ModuleGatewaySession,
  ModuleGatewaySessionMode,
  ModuleRuntimeIdentity,
  ModuleTransport,
} from "./types";
import { ModuleGatewayError } from "./types";

export interface CreateModuleGatewayOptions {
  readonly closeTimeoutMs?: number;
  readonly handshakeTimeoutMs?: number;
  readonly heartbeat?: boolean;
  readonly heartbeatIntervalMs?: number;
  readonly maximumFrameBytes?: number;
  readonly maximumInFlight?: number;
  readonly maximumSeenRequestIds?: number;
  readonly runtimeDispatcher?: ModuleGatewayRuntimeDispatcher;
  readonly store: ModuleCommands;
  readonly waitUntil?: WaitUntil;
}

export const DEFAULT_MODULE_GATEWAY_CLOSE_TIMEOUT_MS = 10_000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;

export function createModuleGateway(
  options: CreateModuleGatewayOptions
): ModuleGateway {
  const settings = gatewaySettings(options);
  return new DefaultModuleGateway(
    options.store,
    settings,
    options.runtimeDispatcher,
    options.waitUntil
  );
}

interface GatewaySettings {
  readonly closeTimeoutMs: number;
  readonly handshakeTimeoutMs: number;
  readonly heartbeat: boolean;
  readonly heartbeatIntervalMs: number;
  readonly maximumFrameBytes: number;
  readonly maximumInFlight: number;
  readonly maximumSeenRequestIds: number;
}

class DefaultModuleGateway implements ModuleGateway {
  readonly #sessions = new Map<string, DefaultModuleGatewaySession>();
  readonly #connecting = new Set<string>();

  private readonly store: ModuleCommands;
  private readonly settings: GatewaySettings;
  private readonly runtimeDispatcher:
    | ModuleGatewayRuntimeDispatcher
    | undefined;
  private readonly waitUntil: WaitUntil | undefined;

  constructor(
    store: ModuleCommands,
    settings: GatewaySettings,
    runtimeDispatcher: ModuleGatewayRuntimeDispatcher | undefined,
    waitUntil: WaitUntil | undefined
  ) {
    this.store = store;
    this.settings = settings;
    this.runtimeDispatcher = runtimeDispatcher;
    this.waitUntil = waitUntil;
  }

  async connect(input: {
    readonly runtime: ModuleRuntimeIdentity;
    readonly capabilities: readonly ModuleCapabilityRequest[];
    readonly transport: ModuleTransport;
  }): Promise<ModuleGatewaySession> {
    const context = await loadRuntimeGatewayContext(this.store, input.runtime);
    return this.#connect(
      {
        capabilities: input.capabilities,
        mode: "runtime",
        moduleId: context.installation.moduleId,
        runtime: input.runtime,
      },
      input.transport,
      runtimeSessionKey(input.runtime)
    );
  }

  connectDevelopment(input: {
    readonly developmentId: string;
    readonly catalog: ModuleCapabilityCatalog;
    readonly transport: ModuleTransport;
  }): Promise<ModuleGatewaySession> {
    if (!validIdentity(input.developmentId)) {
      return Promise.reject(
        new ModuleGatewayError(
          "invalid-frame",
          "Gateway development identity must be a bounded non-empty string"
        )
      );
    }
    return this.#connect(
      {
        catalog: input.catalog,
        developmentId: input.developmentId,
        mode: "development",
      },
      input.transport,
      `development:${input.developmentId}`
    );
  }

  async #connect(
    binding: ModuleGatewayBinding,
    transport: ModuleTransport,
    key: string
  ): Promise<ModuleGatewaySession> {
    if (this.#sessions.has(key) || this.#connecting.has(key)) {
      throw new ModuleGatewayError(
        "duplicate-request",
        `Gateway session ${key} already exists`
      );
    }
    this.#connecting.add(key);
    const iterator = transport.incoming[Symbol.asyncIterator]();
    try {
      await sendBounded(transport, helloFrame(binding), this.settings);
      await waitForReady(
        iterator,
        transport.closed,
        binding.mode,
        this.settings.handshakeTimeoutMs
      );
      if (binding.mode === "runtime") {
        await loadRuntimeGatewayContext(this.store, binding.runtime);
      }
      if (binding.mode === "development") {
        await sendBounded(
          transport,
          { catalog: binding.catalog, kind: "catalog.snapshot" },
          this.settings
        );
      }
    } catch (error) {
      await iterator.return?.();
      await closeAfterRejectedHandshake(transport);
      throw error;
    } finally {
      this.#connecting.delete(key);
    }

    const session = new DefaultModuleGatewaySession({
      binding,
      iterator,
      runtimeDispatcher: this.runtimeDispatcher,
      settings: this.settings,
      transport,
      waitUntil: this.waitUntil,
    });
    this.#sessions.set(key, session);
    session.closed.then(() => {
      if (this.#sessions.get(key) === session) {
        this.#sessions.delete(key);
      }
    });
    session.observe();
    return session;
  }
}

class DefaultModuleGatewaySession implements ModuleGatewaySession {
  readonly mode: ModuleGatewaySessionMode;
  readonly closed: Promise<ModuleGatewayClose>;
  readonly #resolveClosed: (close: ModuleGatewayClose) => void;
  readonly #requests = new Map<string, AbortController>();
  readonly #settings: GatewaySettings;
  readonly #transport: ModuleTransport;
  readonly #iterator: AsyncIterator<unknown>;
  readonly #binding: ModuleGatewayBinding;
  readonly #runtimeDispatcher: ModuleGatewayRuntimeDispatcher | undefined;
  readonly #work;
  readonly #waitUntil: WaitUntil | undefined;
  #state: ModuleGatewaySessionState;
  #settled = false as boolean;
  #abandoned = false as boolean;
  #closePromise: Promise<void> | undefined;
  #sendTail: Promise<void> = Promise.resolve();
  #heartbeatTimer: ReturnType<typeof setInterval> | undefined;

  constructor(input: {
    readonly binding: ModuleGatewayBinding;
    readonly transport: ModuleTransport;
    readonly iterator: AsyncIterator<unknown>;
    readonly settings: GatewaySettings;
    readonly runtimeDispatcher: ModuleGatewayRuntimeDispatcher | undefined;
    readonly waitUntil: WaitUntil | undefined;
  }) {
    this.mode = input.binding.mode;
    this.#binding = input.binding;
    this.#transport = input.transport;
    this.#iterator = input.iterator;
    this.#settings = input.settings;
    this.#runtimeDispatcher = input.runtimeDispatcher;
    this.#work = createBackgroundTasks(input.waitUntil);
    this.#waitUntil = input.waitUntil;
    this.#state = createGatewaySessionState(input.binding.mode);
    const closed = Promise.withResolvers<ModuleGatewayClose>();
    this.closed = closed.promise;
    this.#resolveClosed = closed.resolve;
  }

  observe(): void {
    if (this.#settings.heartbeat) {
      this.#startHeartbeat();
    }
    const settling = Promise.race([
      this.#transport.closed.then(() => ({
        code: "transport-closed" as const,
        reason: "Gateway transport closed",
      })),
      this.#observeFrames(),
    ])
      .then((close) => this.#settle(close, close.code !== "transport-closed"))
      .catch(() => undefined);
    this.#waitUntil?.(settling);
  }

  close(reason: string): Promise<void> {
    return this.#settle(
      { code: "requested", reason: normalizeCloseReason(reason) },
      true
    );
  }

  publishCatalogChange(revision: string): Promise<void> {
    if (this.mode !== "development") {
      return Promise.reject(
        new ModuleGatewayError(
          "invalid-frame",
          "Only development Gateway sessions publish catalog changes"
        )
      );
    }
    if (!validIdentity(revision)) {
      return Promise.reject(
        new ModuleGatewayError(
          "invalid-frame",
          "Gateway catalog revision must be a bounded non-empty string"
        )
      );
    }
    return this.#send({ kind: "catalog.changed", revision });
  }

  async #observeFrames(): Promise<ModuleGatewayClose> {
    try {
      while (!this.#settled) {
        const next = await this.#iterator.next();
        if (this.#settled) {
          break;
        }
        if (next.done === true) {
          return { code: "transport-closed", reason: "Gateway frames ended" };
        }
        const transition = processProgramFrame(this.#state, next.value, {
          maximumFrameBytes: this.#settings.maximumFrameBytes,
          maximumInFlight: this.#settings.maximumInFlight,
          maximumSeenRequestIds: this.#settings.maximumSeenRequestIds,
        });
        this.#state = transition.state;
        const close = this.#applyEffects(transition.effects);
        if (close !== undefined) {
          return close;
        }
      }
      return { code: "requested", reason: "Gateway session closed" };
    } catch (error) {
      return {
        code:
          error instanceof ModuleGatewayError
            ? "protocol-error"
            : "transport-closed",
        reason: stableMessage(error, "Gateway transport failed"),
      };
    }
  }

  #applyEffects(
    effects: readonly GatewayFrameEffect[]
  ): ModuleGatewayClose | undefined {
    for (const effect of effects) {
      if (effect.kind === "close") {
        return effect.close;
      }
      if (effect.kind === "send") {
        this.#work.track(this.#send(effect.frame));
      } else if (effect.kind === "cancel") {
        this.#cancel(effect.id);
      } else if (effect.kind === "invoke") {
        this.#beginInvocation(effect.request);
      }
    }
    return undefined;
  }

  #beginInvocation(request: ModuleGatewayInvocationFrame): void {
    const controller = new AbortController();
    this.#requests.set(request.id, controller);
    this.#work.track(
      dispatchGatewayInvocation({
        binding: this.#binding,
        request,
        runtimeDispatcher: this.#runtimeDispatcher,
        send: (frame) => this.#send(frame),
        signal: controller.signal,
      }).finally(() => {
        this.#requests.delete(request.id);
        this.#state = completeGatewayRequest(this.#state, request.id);
      })
    );
  }

  #cancel(id: string): void {
    const request = this.#requests.get(id);
    if (request === undefined) {
      return;
    }
    request.abort();
  }

  #startHeartbeat(): void {
    this.#heartbeatTimer = setInterval(() => {
      if (this.#settled) {
        return;
      }
      const transition = advanceGatewayHeartbeat(this.#state);
      this.#state = transition.state;
      const close = this.#applyEffects(transition.effects);
      if (close !== undefined) {
        const settling = this.#settle(close, true);
        this.#waitUntil?.(settling.catch(() => undefined));
      }
    }, this.#settings.heartbeatIntervalMs);
  }

  #send(frame: ModuleGatewayHostFrame): Promise<void> {
    if (this.#abandoned) {
      return Promise.reject(abandonedSessionError());
    }
    const send = this.#sendTail.then(() => {
      if (this.#abandoned) {
        throw abandonedSessionError();
      }
      return sendBounded(this.#transport, frame, this.#settings);
    });
    this.#sendTail = send.catch(() => undefined);
    return send;
  }

  #settle(close: ModuleGatewayClose, closeTransport: boolean): Promise<void> {
    if (this.#closePromise !== undefined) {
      return this.#closePromise;
    }
    this.#settled = true;
    const teardown = Promise.withResolvers<void>();
    this.#closePromise = teardown.promise;
    this.#teardown(close, closeTransport).then(
      teardown.resolve,
      teardown.reject
    );
    return this.#closePromise;
  }

  async #teardown(
    close: ModuleGatewayClose,
    closeTransport: boolean
  ): Promise<void> {
    const deadline = closeDeadline(this.#settings.closeTimeoutMs);
    if (this.#heartbeatTimer !== undefined) {
      clearInterval(this.#heartbeatTimer);
      this.#heartbeatTimer = undefined;
    }
    for (const request of this.#requests.values()) {
      request.abort();
    }
    this.#requests.clear();
    let failure: unknown;
    const recordingFailure = async (work: () => unknown) => {
      try {
        await work();
      } catch (error) {
        failure ??= error;
      }
    };
    const transportClosed =
      !closeTransport ||
      (await deadline.race(
        recordingFailure(() => this.#transport.close(close.reason))
      ));
    const iteratorReturned = await deadline.race(
      recordingFailure(() => this.#iterator.return?.())
    );
    const drained = await deadline.race(this.#work.drain());
    deadline.clear();
    this.#abandoned = !(transportClosed && iteratorReturned && drained);
    this.#resolveClosed(Object.freeze(close));
    if (failure instanceof Error) {
      throw failure;
    }
    if (failure !== undefined) {
      throw new ModuleGatewayError(
        "transport-closed",
        "Gateway transport cleanup failed"
      );
    }
  }
}

function closeDeadline(timeoutMs: number): {
  readonly clear: () => void;
  readonly race: (work: Promise<void>) => Promise<boolean>;
} {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  return {
    clear: () => clearTimeout(timer),
    race: (work) =>
      Promise.race([
        work.then(
          () => true,
          () => true
        ),
        expired,
      ]),
  };
}

function abandonedSessionError(): ModuleGatewayError {
  return new ModuleGatewayError(
    "transport-closed",
    "Gateway session closed before the request finished"
  );
}

function gatewaySettings(options: CreateModuleGatewayOptions): GatewaySettings {
  const numericSettings = {
    closeTimeoutMs:
      options.closeTimeoutMs ?? DEFAULT_MODULE_GATEWAY_CLOSE_TIMEOUT_MS,
    handshakeTimeoutMs:
      options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS,
    heartbeatIntervalMs:
      options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS,
    maximumFrameBytes: options.maximumFrameBytes ?? DEFAULT_MAXIMUM_FRAME_BYTES,
    maximumInFlight: options.maximumInFlight ?? DEFAULT_MAXIMUM_IN_FLIGHT,
    maximumSeenRequestIds:
      options.maximumSeenRequestIds ?? DEFAULT_MAXIMUM_SEEN_REQUEST_IDS,
  };
  for (const [name, value] of Object.entries(numericSettings)) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new ModuleGatewayContractError(
        `Gateway ${name} must be a positive safe integer`
      );
    }
  }
  return Object.freeze({
    ...numericSettings,
    heartbeat: options.heartbeat ?? true,
  });
}

function helloFrame(binding: ModuleGatewayBinding): ModuleGatewayHelloFrame {
  if (binding.mode === "development") {
    return Object.freeze({
      binding: { developmentId: binding.developmentId },
      kind: "hello",
      mode: "development",
      protocol: 1,
    });
  }
  const { runtime } = binding;
  return Object.freeze({
    binding: {
      generation: runtime.generation,
      installationId: runtime.installationId,
      moduleId: binding.moduleId,
      releaseId: runtime.contentId,
      runtimeInstanceId: runtime.runtimeInstanceId,
    },
    kind: "hello",
    mode: "runtime",
    protocol: 1,
  });
}

async function waitForReady(
  iterator: AsyncIterator<unknown>,
  transportClosed: Promise<void>,
  mode: ModuleGatewaySessionMode,
  timeoutMs: number
): Promise<void> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const frame = await Promise.race([
      iterator.next(),
      transportClosed.then(() => {
        throw new ModuleGatewayError(
          "transport-closed",
          "Gateway transport closed before Program readiness"
        );
      }),
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => {
          reject(
            new ModuleGatewayError(
              "timeout",
              "Program did not complete the Gateway handshake in time"
            )
          );
        }, timeoutMs);
      }),
    ]);
    if (frame.done === true || !isReadyFrame(frame.value, mode)) {
      throw new ModuleGatewayError(
        "incompatible-protocol",
        "Program must open the Gateway with matching ready protocol and mode"
      );
    }
  } finally {
    if (timeout !== undefined) {
      clearTimeout(timeout);
    }
  }
}

async function sendBounded(
  transport: ModuleTransport,
  frame: ModuleGatewayHostFrame,
  settings: GatewaySettings
): Promise<void> {
  assertFrameSize(frame, settings.maximumFrameBytes);
  await transport.send(frame);
}

async function closeAfterRejectedHandshake(
  transport: ModuleTransport
): Promise<void> {
  try {
    await transport.close("Gateway handshake rejected");
  } catch {
    return undefined;
  }
}

function runtimeSessionKey(runtime: ModuleRuntimeIdentity): string {
  return `runtime:${runtime.runtimeInstanceId}`;
}

function validIdentity(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256;
}

function stableMessage(error: unknown, fallback: string): string {
  return error instanceof ModuleGatewayError ? error.message : fallback;
}
