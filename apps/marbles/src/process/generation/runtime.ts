import { z } from "zod";
import { busyError } from "~/database/busy";
import { onResourceChange } from "~/database/resource-changes";
import { Channel, type Transport } from "~/process/channel";
import { DaemonCommandError } from "~/process/contract";
import {
  CLIENT_NOTIFICATIONS,
  clientClosedParamsSchema,
  clientRequestParamsSchema,
  DAEMON_METHODS,
  GENERATION_METHODS,
  type LoadResult,
  PEER_GONE_CODE,
  PEER_TIMEOUT_CODE,
  peersNotificationSchema,
  RemoteError,
  retireParamsSchema,
  STEWARD_METHODS,
  STEWARD_NOTIFICATIONS,
  STEWARD_RETRY_RETIRING_CODE,
  type StartResult,
  type StewardPeer,
  startParamsSchema,
  subscriptionParamsSchema,
  wireError,
} from "~/process/protocol";
import { codedError } from "~/process/transport";

export type Phase =
  | "idle"
  | "staged"
  | "active"
  | "retiring"
  | "stopping"
  | "orphaned";

export class GenerationRetiringError extends Error {
  override readonly name = "GenerationRetiringError";
}

interface RuntimeCollaborators {
  readonly coordinator: {
    escalateOrphanStop(): void;
    leave(cancel: boolean): Promise<void>;
    load(raw: unknown): Promise<LoadResult>;
    recoverRuns(): Promise<void>;
    retireHosts(
      successor: StewardPeer
    ): readonly Promise<{ readonly ended: Promise<void> }>[];
    start(params: unknown): Promise<StartResult>;
  };
  readonly router: {
    handlePeerRequest(raw: unknown): Promise<unknown>;
    routeClientCommand(method: string, params: unknown): Promise<unknown>;
  };
  readonly watcher: {
    start(): void;
    stop(): void;
  };
}

const registerReplySchema = z.object({ id: z.string().min(1) });

const LEGACY_PEER_UNHOST_TIMEOUT_RE =
  /^peer call peer\.unhost to generation \S+ timed out$/;

export const isPeerGone = (error: unknown): boolean =>
  error instanceof RemoteError && error.code === PEER_GONE_CODE;

export const isPeerTimeout = (error: unknown): boolean =>
  error instanceof RemoteError &&
  (error.code === PEER_TIMEOUT_CODE ||
    (error.code === "failed" &&
      LEGACY_PEER_UNHOST_TIMEOUT_RE.test(error.message)));

export class GenerationRuntime {
  #channel: Channel | undefined;
  readonly #changeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  #deps!: RuntimeCollaborators;
  readonly #finished = Promise.withResolvers<void>();
  #id = "0";
  readonly #inFlight = new Set<Promise<unknown>>();
  #peers: readonly StewardPeer[] = [];
  #phase: Phase = "idle";
  #retireHanding: Promise<unknown> | undefined;
  #retiring: Promise<void> | undefined;
  #stewardStopping: boolean;
  #stopChanges: (() => void) | undefined;
  #stopping: Promise<void> | undefined;
  readonly #subscriptions = new Map<string, Set<string>>();

  constructor(subscribe = onResourceChange) {
    this.#stewardStopping = false;
    this.#stopChanges = subscribe((id) => this.#scheduleChange(id));
  }

  get id(): string {
    return this.#id;
  }
  get phase(): Phase {
    return this.#phase;
  }
  get peers(): readonly StewardPeer[] {
    return this.#peers;
  }
  get stopping(): boolean {
    return this.#phase === "stopping" || this.#phase === "orphaned";
  }
  get closing(): boolean {
    return this.#phase === "retiring" || this.stopping;
  }
  get acceptingWork(): boolean {
    return !(this.#stewardStopping || this.closing);
  }
  get finished(): Promise<void> {
    return this.#finished.promise;
  }

  bind(deps: RuntimeCollaborators): void {
    this.#deps = deps;
  }

  async connect(transport: Transport, token: string): Promise<void> {
    this.#channel = new Channel(transport, {
      formatError: (error) => {
        const busy = busyError(error);
        return busy
          ? { code: "not_ready", message: busy.message, name: busy.name }
          : wireError(error);
      },
      notification: (method, params) => this.handleNotification(method, params),
      request: (method, params) => this.handleRequest(method, params),
    });
    const reply = registerReplySchema.safeParse(
      await this.#channel.request(DAEMON_METHODS.register, { token })
    );
    if (reply.success) {
      this.#id = reply.data.id;
    }
    this.#channel.closed.then(() => this.orphan()).catch(() => undefined);
  }

  assertNotRetiring(message = "this generation is retiring"): void {
    if (this.#phase === "retiring") {
      throw new GenerationRetiringError(message);
    }
  }

  assertActiveForCommit(message: string): void {
    if (this.closing) {
      throw new GenerationRetiringError(message);
    }
  }

  requestSteward(method: string, params?: unknown): Promise<unknown> {
    return this.#channel
      ? this.#channel.request(method, params)
      : Promise.reject(new Error("steward channel is not connected"));
  }

  peerCall(
    genId: string,
    method: string,
    params?: unknown,
    timeoutMs?: number
  ): Promise<unknown> {
    return this.requestSteward(STEWARD_METHODS.peerCall, {
      genId,
      method,
      ...(params === undefined ? {} : { params }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
  }

  notifySteward(to: string, method: string, params?: unknown): void {
    this.#send(STEWARD_NOTIFICATIONS.notify, {
      method,
      ...(params === undefined ? {} : { params }),
      to,
    });
  }

  forwardLine(id: string | undefined, line: string): void {
    this.#send(STEWARD_NOTIFICATIONS.log, {
      line: `[${id ?? `generation ${this.#id}`}] ${line}`,
    });
    if (id !== undefined) {
      this.#notifySubscribers(id, CLIENT_NOTIFICATIONS.line, { id, line });
    }
  }

  stopChanges(): void {
    this.#stopChanges?.();
    this.#stopChanges = undefined;
    for (const timer of this.#changeTimers.values()) {
      clearTimeout(timer);
    }
    this.#changeTimers.clear();
  }

  handleNotification(method: string, params: unknown): void {
    if (method === STEWARD_NOTIFICATIONS.peers) {
      const parsed = peersNotificationSchema.safeParse(params);
      if (!parsed.success) {
        return;
      }
      const prev = this.#peers;
      this.#peers = parsed.data.peers;
      const live = new Set(this.#peers.map((p) => p.id));
      if (prev.some((p) => !live.has(p.id))) {
        this.#deps.coordinator.recoverRuns().catch(() => undefined);
      }
    } else if (method === STEWARD_NOTIFICATIONS.stopping) {
      this.#stewardStopping = true;
      this.#deps.watcher.stop();
    } else if (method === STEWARD_NOTIFICATIONS.clientClosed) {
      const parsed = clientClosedParamsSchema.safeParse(params);
      if (parsed.success) {
        this.#subscriptions.delete(parsed.data.clientId);
      }
    }
  }

  handleRequest(method: string, raw: unknown): Promise<unknown> {
    switch (method) {
      case GENERATION_METHODS.stop:
        return this.stop();
      case GENERATION_METHODS.load:
        return this.#load(raw);
      case GENERATION_METHODS.start:
        return this.#start(raw);
      case GENERATION_METHODS.retire:
        return this.retire(raw);
      case GENERATION_METHODS.peerRequest:
        return this.#track(() => this.#deps.router.handlePeerRequest(raw));
      case GENERATION_METHODS.clientRequest:
        return this.#handleClientRequest(raw);
      default:
        return Promise.reject(
          new DaemonCommandError(
            "unknown_command",
            `no generation method "${method}"`
          )
        );
    }
  }

  async retire(raw: unknown): Promise<void> {
    const { successor } = retireParamsSchema.parse(raw);
    if (this.closing) {
      throw new Error("this generation is already retiring or stopping");
    }
    this.#phase = "retiring";
    this.#deps.watcher.stop();
    this.stopChanges();
    const handing = this.#deps.coordinator.retireHosts(successor);
    const handingSettled = Promise.allSettled(handing);
    this.#retireHanding = handingSettled;
    this.#retiring = this.#settle(
      (async () => {
        const retired = await handingSettled;
        await Promise.all(
          retired.map((r) =>
            r.status === "fulfilled" ? r.value.ended : undefined
          )
        );
        while (this.#inFlight.size > 0) {
          await Promise.allSettled([...this.#inFlight]);
        }
        await this.#deps.coordinator.leave(false);
        this.#subscriptions.clear();
      })()
    );
    await Promise.all(handing);
  }

  stop(): Promise<void> {
    this.#stewardStopping = true;
    this.#deps.watcher.stop();
    this.stopChanges();
    this.#subscriptions.clear();
    if (this.#phase === "orphaned") {
      this.#deps.coordinator.escalateOrphanStop();
    } else if (this.#phase === "retiring") {
      const handing = this.#retireHanding ?? Promise.resolve();
      handing
        .then(() => {
          this.#deps.coordinator.escalateOrphanStop();
        })
        .catch(() => undefined);
    } else {
      this.#phase = "stopping";
    }
    this.#stopping ??= this.#retiring ?? this.#deps.coordinator.leave(true);
    return this.#settle(this.#stopping);
  }

  orphan(): Promise<void> {
    if (this.#stopping === undefined) {
      if (this.#retiring === undefined) {
        this.#phase = "orphaned";
        this.#stewardStopping = true;
        this.#deps.watcher.stop();
        this.#stopping = this.#deps.coordinator.leave(false).finally(() => {
          this.stopChanges();
          this.#subscriptions.clear();
        });
      } else {
        this.#stopping = this.#retiring;
      }
    }
    return this.#settle(this.#stopping);
  }

  #settle(promise: Promise<void>): Promise<void> {
    promise.then(this.#finished.resolve, this.#finished.reject);
    return promise;
  }

  #send(method: string, payload?: unknown): void {
    if (this.#channel?.open) {
      this.#channel.notify(method, payload);
    }
  }

  async #load(raw: unknown): Promise<LoadResult> {
    if (this.#phase !== "idle") {
      throw new Error("this generation has loaded its workspaces already");
    }
    const result = await this.#deps.coordinator.load(raw);
    if (result.ok && this.#phase === "idle") {
      this.#phase = "staged";
    }
    return result;
  }

  async #start(raw: unknown): Promise<StartResult> {
    const parsed = startParamsSchema.parse(raw ?? {});
    this.#peers = parsed.peers ?? [];
    if (this.#phase !== "staged") {
      throw new Error("this generation has nothing loaded to start");
    }
    const result = await this.#deps.coordinator.start(parsed.params);
    if (result.ok && this.#phase === "staged") {
      this.#phase = "active";
      this.notifySteward("*", CLIENT_NOTIFICATIONS.generation, {});
      this.#deps.watcher.start();
    }
    return result;
  }

  #handleClientRequest(raw: unknown): Promise<unknown> {
    const { clientId, method, params } = clientRequestParamsSchema.parse(raw);
    const isSub =
      method === DAEMON_METHODS.subscribe ||
      method === DAEMON_METHODS.unsubscribe;
    const run = async (): Promise<unknown> => {
      try {
        this.assertNotRetiring("this generation is retiring");
        if (!isSub) {
          return await this.#deps.router.routeClientCommand(method, params);
        }
        const { id } = subscriptionParamsSchema.parse(params);
        const ids = this.#subscriptions.get(clientId);
        if (method === DAEMON_METHODS.subscribe) {
          this.#subscriptions.set(clientId, (ids ?? new Set()).add(id));
        } else {
          ids?.delete(id);
          if (ids?.size === 0) {
            this.#subscriptions.delete(clientId);
          }
        }
        return undefined;
      } catch (error) {
        if (
          error instanceof GenerationRetiringError ||
          (error instanceof Error && error.name === "EngineRetiringError")
        ) {
          throw codedError(STEWARD_RETRY_RETIRING_CODE, error.message);
        }
        throw error;
      }
    };
    return isSub ? run() : this.#track(run);
  }

  #notifySubscribers(id: string, method: string, params?: unknown): void {
    for (const [clientId, ids] of this.#subscriptions) {
      if (ids.has(id)) {
        this.notifySteward(clientId, method, params);
      }
    }
  }

  #scheduleChange(workspaceId: string): void {
    if (
      this.#changeTimers.has(workspaceId) ||
      ![...this.#subscriptions.values()].some((ids) => ids.has(workspaceId))
    ) {
      return;
    }
    const timer = setTimeout(() => {
      this.#changeTimers.delete(workspaceId);
      this.#notifySubscribers(workspaceId, CLIENT_NOTIFICATIONS.changed, {
        workspace: workspaceId,
      });
    }, 50);
    timer.unref();
    this.#changeTimers.set(workspaceId, timer);
  }

  #track<T>(work: () => Promise<T>): Promise<T> {
    const running = work();
    this.#inFlight.add(running);
    const done = () => this.#inFlight.delete(running);
    running.then(done, done);
    return running;
  }
}
